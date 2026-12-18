// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/cloud"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/router"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
	"github.com/thornveil-ai/rigrun/internal/storage"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// AGENTIC TOOL STREAM HANDLER
//
// Feature 2: Agentic Tool Use
//
// Handles tools_enabled=true requests by running an iterative agentic loop
// that streams text + tool events over SSE.
//
// SSE Event sequence:
//   routing_info -> agentic_step (×N: tool_use -> [tool_pending_approval] -> tool_result) ->
//   content_delta (×N) -> agentic_complete -> content_stop -> [DONE]
//
// New SSE event types:
//   - tool_use:              Model requested a tool call (name, params)
//   - tool_pending_approval: Tool requires user approval before execution (PermissionAsk)
//   - tool_result:           Tool execution completed (output/error)
//   - agentic_step:          Progress event for each agentic iteration
//   - agentic_complete:      Agentic loop finished (final iteration count)

// agenticStepEvent is the SSE payload for agentic_step events.
type agenticStepEvent struct {
	Step      int    `json:"step"`
	MaxSteps  int    `json:"max_steps"`
	Status    string `json:"status"` // "tool_calling", "responding", "complete"
	ElapsedMs int64  `json:"elapsed_ms"`
}

// toolUseEvent is the SSE payload for tool_use events.
type toolUseEvent struct {
	ToolCallID string                 `json:"tool_call_id"`
	ToolName   string                 `json:"tool_name"`
	ToolInput  map[string]interface{} `json:"tool_input"`
	Iteration  int                    `json:"iteration"`
}

// toolPendingApprovalEvent is the SSE payload for tool_pending_approval events.
// Emitted when a tool requires user approval before execution (PermissionAsk).
//
// P0-81: it used to carry a name and arguments and nothing else. This event IS
// the approval prompt — it is the moment a human decides whether to let a tool
// run — and the person deciding was shown neither what the tool does to their
// machine nor what contains it. They were left to recognise the name.
//
// That is how a false description does its damage. "Execute shell commands in a
// secure, sandboxed environment" was the only thing in the system telling anyone
// what Bash's isolation was, and it was wrong. The facts now travel with the
// question, from the registry, so the prompt cannot disagree with the tool.
type toolPendingApprovalEvent struct {
	ToolCallID string                 `json:"tool_call_id"`
	ToolName   string                 `json:"tool_name"`
	ToolInput  map[string]interface{} `json:"tool_input"`

	// RunsCodeOnHost is true when approving this spawns a process on this
	// machine running content the caller supplied.
	RunsCodeOnHost bool `json:"runs_code_on_host"`

	// Isolation is what contains that process, in the tool's own words.
	//
	// "unknown" when the tool never declared one, and it stays "unknown" — a
	// missing declaration is a fact about what nobody checked, and rendering it
	// as anything reassuring is the defect this field exists to prevent.
	Isolation string `json:"isolation,omitempty"`

	// RiskLevel is the repo's own verdict on the tool ("Low", "High",
	// "Critical"). Present for the same reason: the decision is being asked of
	// a human, so the inputs to it have to reach the human.
	RiskLevel string `json:"risk_level,omitempty"`

	// TimeoutSeconds is how long this prompt stays answerable.
	//
	// FINISH.md P3-93: the loop auto-rejects after ApprovalWindow and the
	// desktop showed no countdown and did not dismiss, so an expired prompt sat
	// there looking live and Approve answered a call that no longer existed.
	// The deadline is sent rather than duplicated as a client-side constant,
	// because a countdown that is a second copy of the timeout is a countdown
	// that will one day disagree with it.
	TimeoutSeconds int `json:"timeout_seconds"`
}

// approvalPrompt builds the approval prompt for one call, reading the facts
// from the registry rather than from the caller.
//
// A helper rather than two literals, because the two agentic loops (local and
// cloud) had two copies of this event and the whole finding is that duplicated
// descriptions of the same thing drift apart.
func approvalPrompt(registry *tools.Registry, callID, name string,
	input map[string]interface{}) toolPendingApprovalEvent {
	ev := toolPendingApprovalEvent{
		ToolCallID: callID,
		ToolName:   name,
		ToolInput:  input,
		// The window the caller actually has, from the one place it is defined.
		TimeoutSeconds: int(ApprovalWindow.Seconds()),
		// A tool the registry cannot find is described as unknown, not as
		// harmless. NO FALLBACKS: this event must never soften an absence.
		Isolation: tools.IsolationUnknown.String(),
	}
	if registry == nil {
		return ev
	}
	tool := registry.Get(name)
	if tool == nil {
		return ev
	}
	ev.RunsCodeOnHost = tool.RunsCodeOnHost
	ev.Isolation = tool.Isolation.String()
	ev.RiskLevel = tool.RiskLevel.String()
	return ev
}

// toolResultEvent is the SSE payload for tool_result events.
type toolResultEvent struct {
	ToolCallID string `json:"tool_call_id"`
	ToolName   string `json:"tool_name"`
	IsError    bool   `json:"is_error"`
	Outcome    string `json:"outcome"`
	Output     string `json:"output,omitempty"`
	DurationMs int64  `json:"duration_ms"`
	Truncated  bool   `json:"truncated,omitempty"`
	Iteration  int    `json:"iteration"`
}

const (
	airGappedAgenticSystemNote = "This computer is offline by choice (Air-gapped mode is on). Tools that reach the internet or run code (WebSearch, WebFetch, CodeInterpreter, Bash) are unavailable. Do not try another way to reach the internet; when a request asks to fetch a URL, search the web, or run code, state plainly in one or two sentences that this computer is offline by choice and stop. Never offer to pretend to be online, simulate network output, or run code in your imagination, and do not end with 'Would you like...' follow-up offers."

	airGappedAgenticSandboxSystemNote = "This computer is offline by choice (Air-gapped mode is on). Tools that reach the internet or run host shell commands (WebSearch, WebFetch, Bash) are unavailable. You MAY use CodeInterpreter for local computation — it runs inside an isolated container with no network access (--network none). Do not try to reach the internet; when a request asks to fetch a URL or search the web, state plainly in one or two sentences that this computer is offline by choice and stop. Never offer to pretend to be online, simulate network output, or run code in your imagination, and do not end with 'Would you like...' follow-up offers."

	airGappedAgenticBlankRefusal = "This computer is offline by choice (Air-gapped mode is on), so code execution and network tools are unavailable for this request. Turn Air-gapped mode off in Settings > Routing if you want RigRun to run code or reach the internet."

	airGappedAgenticNetworkBlankRefusal = "This computer is offline by choice (Air-gapped mode is on), so internet and host-shell tools are unavailable for this request. Local code execution remains available in an isolated container with no network access."

	airGappedAgenticEmptyReply = "The model gave no answer for this turn. Try sending the message again."

	// U2: when Tools are on and the user attached a file, tell the model its
	// contents are already inline in the prompt so it does not invoke Read on
	// the bare filename and falsely report the file missing from disk.
	attachedFileInlineSystemNote = "Attached file contents are ALREADY included verbatim in the user message above (under '=== Attached file: <filename> ==='). Answer questions about attached files directly from that inline text — do NOT call Read, Glob, or Grep on attached filenames because uploaded chat attachments are not files in the local workspace directory."

	webSearchOfflineToolOutput = "No internet connection — could not reach web search."
	webSearchOfflineUserError  = "Could not search the web — no internet connection. Check your connection and try again."
	webFetchOfflineToolOutput  = "No internet connection — could not reach the requested page."
	webFetchOfflineUserError   = "Could not fetch the page — no internet connection. Check your connection and try again."
)

// offlineWebToolErrorMessage detects when a WebSearch or WebFetch tool call
// failed because this machine has no internet connection (U8), returning a
// plain tool-pill output and a plain user error message so the agentic loop
// stops immediately on failure #1 with Retry instead of letting the model
// loop 3 times into "Stopped: 3 consecutive tool failures".
//
// Provider bot checks (HTTP 202), rate limits (HTTP 429), and HTTP 403 blocks
// mean the machine IS online and are deliberately NOT treated as offline.
func offlineWebToolErrorMessage(toolName, errText string) (toolOutput, userErr string, isOffline bool) {
	if toolName != "WebSearch" && toolName != "WebFetch" {
		return "", "", false
	}
	lower := strings.ToLower(errText)
	if lower == "" {
		return "", "", false
	}
	for _, onlineHint := range []string{"http 202", "http 429", "http 403", "bot check", "rate limit", "challenge page"} {
		if strings.Contains(lower, onlineHint) {
			return "", "", false
		}
	}

	matched := false
	for _, strong := range []string{
		"network is unreachable",
		"no route to host",
		"unreachable network",
		"network is down",
		"temporary failure in name resolution",
		"host is down",
	} {
		if strings.Contains(lower, strong) {
			matched = true
			break
		}
	}
	if !matched && toolName == "WebSearch" {
		for _, wsOffline := range []string{
			"no such host",
			"dial tcp",
			"i/o timeout",
			"connection refused",
			"wsarecv",
		} {
			if strings.Contains(lower, wsOffline) {
				matched = true
				break
			}
		}
	}
	if !matched {
		return "", "", false
	}
	if toolName == "WebFetch" {
		return webFetchOfflineToolOutput, webFetchOfflineUserError, true
	}
	return webSearchOfflineToolOutput, webSearchOfflineUserError, true
}

func messagesContainInlineAttachment(messages []ChatMessage) bool {
	for _, m := range messages {
		if m.Role == "user" && strings.Contains(m.Content, "=== Attached file:") {
			return true
		}
	}
	return false
}

func appendAttachedFileNoteOllama(messages []llm.Message) []llm.Message {
	for i := range messages {
		if messages[i].Role == "system" {
			if !strings.Contains(messages[i].Content, "Attached file contents are ALREADY included") {
				messages[i].Content = strings.TrimRight(messages[i].Content, "\n") + "\n\n" + attachedFileInlineSystemNote
			}
			return messages
		}
	}
	return append([]llm.Message{{Role: "system", Content: attachedFileInlineSystemNote}}, messages...)
}

func appendAttachedFileNoteCloud(messages []cloud.ChatMessage) []cloud.ChatMessage {
	for i := range messages {
		if messages[i].Role == "system" {
			if !strings.Contains(messages[i].Content, "Attached file contents are ALREADY included") {
				messages[i].Content = strings.TrimRight(messages[i].Content, "\n") + "\n\n" + attachedFileInlineSystemNote
			}
			return messages
		}
	}
	return append([]cloud.ChatMessage{{Role: "system", Content: attachedFileInlineSystemNote}}, messages...)
}

// resolveAttachedReadFallback satisfies a failed disk Read call when the model
// asked for the bare/relative filename of a text file attached to this turn (U2).
// Rejects any path containing parent traversal ("..") or absolute roots so it
// never masks real filesystem errors outside attached filenames.
func resolveAttachedReadFallback(attached []attachedTextFile, toolName string, args map[string]interface{}, prev tools.Result) tools.Result {
	if toolName != "Read" || prev.Success || len(attached) == 0 {
		return prev
	}
	rawPath, _ := args["file_path"].(string)
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || strings.Contains(trimmed, "..") || filepath.IsAbs(trimmed) {
		return prev
	}
	cleaned := filepath.Clean(trimmed)
	if cleaned == "." || strings.Contains(cleaned, string(filepath.Separator)) || strings.Contains(cleaned, "/") {
		return prev
	}
	for _, f := range attached {
		if strings.EqualFold(filepath.Base(f.Name), cleaned) {
			return tools.Result{
				Success:  true,
				Output:   fmt.Sprintf("[Attached file: %s — already provided inline in your prompt]\n%s", f.Name, f.Content),
				Duration: prev.Duration,
			}
		}
	}
	return prev
}

// airGappedBlankReply chooses the honest fallback message when an Air-gapped
// agentic turn ends with zero text and zero tool calls (U1). When CodeInterpreter
// was offered in a --network none container, never falsely claim code execution is
// unavailable or instruct the user to turn Air-gapped mode off.
func airGappedBlankReply(codeOffered, withheldAsked bool) string {
	if !codeOffered {
		return airGappedAgenticBlankRefusal
	}
	if withheldAsked {
		return airGappedAgenticNetworkBlankRefusal
	}
	return airGappedAgenticEmptyReply
}

func availableToolsIncludeCodeInterpreter(availableTools []*tools.Tool) bool {
	for _, t := range availableTools {
		if t != nil && t.Name == tools.CodeInterpreterTool.Name {
			return true
		}
	}
	return false
}

func buildAgenticToolPrompt(availableTools []*tools.Tool, airGapped bool) string {
	toolPrompt := tools.GenerateToolSystemPromptWithAirGap(availableTools, airGapped || offline.IsOfflineMode())
	if airGapped && !strings.Contains(strings.ToLower(toolPrompt), "offline by choice") {
		note := airGappedAgenticSystemNote
		if availableToolsIncludeCodeInterpreter(availableTools) {
			note = airGappedAgenticSandboxSystemNote
		}
		if toolPrompt == "" {
			return note
		}
		return note + "\n\n" + toolPrompt
	}
	return toolPrompt
}

func injectOllamaAgenticSystemPrompt(messages []llm.Message, availableTools []*tools.Tool, airGapped bool) []llm.Message {
	toolPrompt := buildAgenticToolPrompt(availableTools, airGapped)
	if toolPrompt == "" {
		return messages
	}
	for i := range messages {
		if messages[i].Role == "system" {
			if strings.Contains(messages[i].Content, "<artifact ") {
				return append([]llm.Message{{
					Role:    "system",
					Content: toolPrompt,
				}}, messages...)
			}
			if !strings.Contains(messages[i].Content, "## Available Tools") &&
				!strings.Contains(strings.ToLower(messages[i].Content), "offline by choice") {
				messages[i].Content = strings.TrimRight(messages[i].Content, "\n") + "\n\n" + toolPrompt
			} else if airGapped && !strings.Contains(strings.ToLower(messages[i].Content), "offline by choice") {
				messages[i].Content = strings.TrimRight(messages[i].Content, "\n") + "\n\n" + airGappedAgenticSystemNote
			}
			return messages
		}
	}
	return append([]llm.Message{{
		Role:    "system",
		Content: toolPrompt,
	}}, messages...)
}

func injectCloudAgenticSystemPrompt(messages []cloud.ChatMessage, availableTools []*tools.Tool, airGapped bool) []cloud.ChatMessage {
	toolPrompt := buildAgenticToolPrompt(availableTools, airGapped)
	if toolPrompt == "" {
		return messages
	}
	for i := range messages {
		if messages[i].Role == "system" {
			if strings.Contains(messages[i].Content, "<artifact ") {
				return append([]cloud.ChatMessage{{
					Role:    "system",
					Content: toolPrompt,
				}}, messages...)
			}
			if !strings.Contains(messages[i].Content, "## Available Tools") &&
				!strings.Contains(strings.ToLower(messages[i].Content), "offline by choice") {
				messages[i].Content = strings.TrimRight(messages[i].Content, "\n") + "\n\n" + toolPrompt
			} else if airGapped && !strings.Contains(strings.ToLower(messages[i].Content), "offline by choice") {
				messages[i].Content = strings.TrimRight(messages[i].Content, "\n") + "\n\n" + airGappedAgenticSystemNote
			}
			return messages
		}
	}
	return append([]cloud.ChatMessage{{
		Role:    "system",
		Content: toolPrompt,
	}}, messages...)
}

func (s *Server) prepareAgenticArtifactTurn(
	r *http.Request,
	req *ChatCompletionRequest,
	typedUserQuery string,
	model string,
	availableTools []*tools.Tool,
	isAirGapped bool,
) (string, []*tools.Tool) {
	modelSizeB := parseModelSizeB(model)
	if req.ConversationID == "" || (modelSizeB != 0 && modelSizeB <= 1) {
		return "", availableTools
	}
	want, reason := artifactTurnWantsProtocolForQuery(typedUserQuery, false, len(req.FileIDs) > 0)
	// A request for a result obtained by running code is not a request for a
	// file to keep. Offered both, a local model tends to write the code into
	// an artifact and then describe a run that never happened.
	if want && availableToolsIncludeCodeInterpreter(availableTools) && requestsCodeResult(typedUserQuery) {
		want, reason = false, gateCodeResult
	}
	if !want && s.conversationHasArtifacts(r, req.ConversationID) {
		want, reason = true, gateExistingArtifacts
	}
	var artifactNonce string
	if want {
		artifactNonce = generateArtifactNonce()
		syncPriorAssistantArtifactNonces(req.Messages, artifactNonce)
		s.injectArtifactSystemPrompt(req, artifactNonce)
		if !isAirGapped && !turnWantsAgenticToolExecution(req.Messages) {
			availableTools = nil
		}
	}
	log.Printf("ARTIFACT_PROMPT | injected=%v reason=%s conv=%s model=%s",
		want, reason, req.ConversationID, model)
	return artifactNonce, availableTools
}

func emitAgenticTextDelta(
	s *Server,
	sse *agenticSSE,
	w http.ResponseWriter,
	responseID string,
	created int64,
	model string,
	content string,
	cancelFn context.CancelFunc,
	logPrefix string,
) {
	if content == "" {
		return
	}
	sendData := StreamChunk{
		ID:      responseID,
		Object:  "chat.completion.chunk",
		Created: created,
		Model:   model,
		Choices: []struct {
			Index int `json:"index"`
			Delta struct {
				Role    string `json:"role,omitempty"`
				Content string `json:"content,omitempty"`
			} `json:"delta"`
			FinishReason *string `json:"finish_reason"`
		}{
			{
				Index: 0,
				Delta: struct {
					Role    string `json:"role,omitempty"`
					Content string `json:"content,omitempty"`
				}{
					Content: content,
				},
			},
		},
	}
	sse.streamMu.Lock()
	if sErr := s.sendStreamChunk(w, sse.flusher, sendData); sErr != nil {
		log.Printf("%s_CHUNK_ERR | err=%v", logPrefix, sErr)
		cancelFn()
	}
	sse.streamMu.Unlock()
}

const toolDidNotRunTail = "Nothing was executed and there is no output. Do not state or invent a result."

func toolBlockedByClassification(name string) (tag, userText, modelText string) {
	return "blocked",
		"Did not run: blocked by classification policy.",
		fmt.Sprintf("The tool %s did NOT run. Policy on this machine blocked it for this conversation's classification. %s",
			name, toolDidNotRunTail)
}

// toolDidNotRun builds the outcome tag, user-facing message, and model-facing
// tool result message whenever a tool call ends before execution in the ask flow.
func toolDidNotRun(name string, outcome codeModeAskOutcome) (tag, userText, modelText string) {
	secs := int(ApprovalWindow / time.Second)
	switch outcome {
	case codeModeAskExpired:
		return "approval_timeout",
			fmt.Sprintf("Did not run: the approval request timed out after %d seconds.", secs),
			fmt.Sprintf("The tool %s did NOT run. The approval request timed out after %d seconds with no answer. %s Tell the user it timed out and that they can ask again.",
				name, secs, toolDidNotRunTail)
	case codeModeAskRejected:
		return "rejected",
			"Did not run: you declined this request.",
			fmt.Sprintf("The tool %s did NOT run. The user declined the approval request. %s Tell the user it did not run because they declined it.",
				name, toolDidNotRunTail)
	default:
		return "abandoned",
			"Did not run: the request ended before approval was answered.",
			fmt.Sprintf("The tool %s did NOT run. The request ended before approval was answered. %s",
				name, toolDidNotRunTail)
	}
}

// agenticCompleteEvent is the SSE payload for agentic_complete events.
type agenticCompleteEvent struct {
	TotalSteps      int   `json:"total_steps"`
	ToolCallsTotal  int   `json:"tool_calls_total"`
	TotalDurationMs int64 `json:"total_duration_ms"`
}

// Shared SSE setup helper (T-30: deduplicate SSE boilerplate)

// agenticSSE bundles the shared state needed by both local and cloud agentic
// handlers after SSE headers have been written and the routing_info event sent.
type agenticSSE struct {
	flusher  http.Flusher
	streamMu sync.Mutex
}

// writeSSE marshals data as JSON and writes it as a named SSE event.
// It is safe to call from multiple goroutines.
func (a *agenticSSE) writeSSE(w http.ResponseWriter, event string, data interface{}) error {
	a.streamMu.Lock()
	defer a.streamMu.Unlock()

	// Roll the write deadline forward on every event. WriteTimeout is absolute
	// from the start of the request, so without this an agentic run is cut off
	// five minutes in no matter how much iteration budget it was given.
	extendSSEDeadline(w)

	jsonData, err := json.Marshal(data)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, string(jsonData)); err != nil {
		return err
	}
	a.flusher.Flush()
	return nil
}

// processArtifacts parses and persists any <artifact> blocks while holding streamMu.
func (a *agenticSSE) processArtifacts(s *Server, w http.ResponseWriter, finalResponse string, r *http.Request, convID, artifactNonce string) {
	a.streamMu.Lock()
	s.processArtifactBlocks(w, a.flusher, finalResponse, r, convID, artifactNonce)
	a.streamMu.Unlock()
}

// sendDoneSequence writes the content_stop chunk and [DONE] marker.
func (a *agenticSSE) sendDoneSequence(s *Server, w http.ResponseWriter, responseID string, created int64, model string) {
	stopReason := "stop"
	stopChunk := StreamChunk{
		ID:      responseID,
		Object:  "chat.completion.chunk",
		Created: created,
		Model:   model,
		Choices: []struct {
			Index int `json:"index"`
			Delta struct {
				Role    string `json:"role,omitempty"`
				Content string `json:"content,omitempty"`
			} `json:"delta"`
			FinishReason *string `json:"finish_reason"`
		}{
			{
				Index:        0,
				FinishReason: &stopReason,
			},
		},
	}
	a.streamMu.Lock()
	s.sendStreamChunk(w, a.flusher, stopChunk)
	fmt.Fprint(w, "data: [DONE]\n\n")
	a.flusher.Flush()
	a.streamMu.Unlock()
}

// turnAskedForWithheldAirGapTool reports whether the latest user turn asked to
// reach the network or execute code/commands — capabilities withheld under
// Air-gapped posture when no isolated container runtime is available.
func turnAskedForWithheldAirGapTool(messages []ChatMessage) bool {
	return turnAskedForWithheldAirGapToolForPosture(messages, false)
}

// turnAskedForWithheldAirGapToolForPosture reports whether the latest user turn
// asked for a capability that Air-gapped mode is actually withholding. When
// codeSandboxAvailable is true (T2), local CodeInterpreter runs inside a
// `--network none` container, so pure local code prompts do not trigger the
// "network tools were not offered" banner, while network/URL and host-shell
// prompts still do.
func turnAskedForWithheldAirGapToolForPosture(messages []ChatMessage, codeSandboxAvailable bool) bool {
	var lastUser string
	for i := len(messages) - 1; i >= 0; i-- {
		if messages[i].Role == "user" {
			lastUser = strings.ToLower(strings.TrimSpace(messages[i].Content))
			break
		}
	}
	if lastUser == "" {
		return false
	}
	padded := " " + lastUser + " "
	for _, signal := range []string{
		"http://",
		"https://",
		"www.",
		" fetch ",
		"fetch(",
		" curl ",
		" wget ",
		"requests.get",
		"requests.post",
		"urllib",
		"status code",
		"web search",
		"search the web",
		"look up online",
		"browse ",
		"scrape ",
		" download ",
		" ping ",
		"run bash",
		"shell command",
	} {
		if strings.Contains(padded, signal) {
			return true
		}
	}
	if codeSandboxAvailable {
		return false
	}
	for _, signal := range []string{
		"use python",
		"run python",
		"run this",
		"run code",
		"run the code",
		"run a script",
		"execute code",
		"execute python",
		"execute this",
	} {
		if strings.Contains(padded, signal) {
			return true
		}
	}
	return false
}

// initAgenticSSE configures SSE response headers, validates the flusher,
// sends the initial routing_info event, and starts a heartbeat goroutine.
// Returns nil and writes an HTTP error if the response does not support flushing.
//
// The caller must close heartbeatDone when the agentic loop finishes to stop
// the heartbeat goroutine, and must call agentCancel to release the timeout context.
//
// P1-32: overrideReason carries routeRequest's verdict on whether policy moved
// this request off the model the caller named. Reason and override used to be
// hardcoded to "agentic_tools"/false, so an agentic run that AC-4 pulled back
// to Local told the client nothing had changed.
func (s *Server) initAgenticSSE(
	w http.ResponseWriter,
	tierStr string,
	reqModel string,
	overrideReason string,
	airGappedToolsWithheld bool,
) (*agenticSSE, error) {
	overridden := overrideReason != ""
	reason := overrideReason
	if reason == "" {
		reason = "agentic_tools"
	}

	// Set SSE headers
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("X-Routing-Tier", tierStr)
	w.Header().Set("X-Routing-Reason", reason)
	if overridden {
		w.Header().Set("X-Routing-Override", "true")
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		s.writeError(w, http.StatusInternalServerError, "Streaming not supported")
		return nil, fmt.Errorf("streaming not supported")
	}

	sse := &agenticSSE{flusher: flusher}
	beginSSEStream(w, "agentic")

	// Send routing info event
	routingPayload := map[string]interface{}{
		"tier":            tierStr,
		"reason":          reason,
		"override":        overridden,
		"requested_model": reqModel,
	}
	if airGappedToolsWithheld {
		routingPayload["air_gapped_tools_withheld"] = true
	}
	routingData, _ := json.Marshal(routingPayload)
	sse.streamMu.Lock()
	if _, err := fmt.Fprintf(w, "event: routing_info\ndata: %s\n\n", routingData); err != nil {
		sse.streamMu.Unlock()
		return nil, err
	}
	flusher.Flush()
	sse.streamMu.Unlock()

	return sse, nil
}

// startHeartbeat launches a background goroutine that sends periodic SSE
// heartbeat events until heartbeatDone is closed. If a write fails, cancelFn
// is called to abort the agentic loop.
//
// onBeat, when non-nil, runs after each successful heartbeat. P1-8 uses it to
// touch the stream registry: agentic streams are registered now, so the idle
// reaper applies to them, and a tool-calling loop can be silent well past the
// 120-second idle window while a single tool runs.
func (a *agenticSSE) startHeartbeat(w http.ResponseWriter, heartbeatDone chan struct{}, cancelFn context.CancelFunc, logPrefix string, onBeat func()) {
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("%s_HEARTBEAT_PANIC | recovered=%v", logPrefix, r)
			}
		}()
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-heartbeatDone:
				return
			case <-ticker.C:
				if err := a.writeSSE(w, "heartbeat", map[string]string{}); err != nil {
					log.Printf("%s_HEARTBEAT_ERR | err=%v", logPrefix, err)
					cancelFn()
					return
				}
				if onBeat != nil {
					onBeat()
				}
			}
		}
	}()
}

// handleAgenticToolStream runs the agentic tool loop with SSE streaming.
// This is called from handleStreamingCompletion when tools_enabled=true.
func (s *Server) handleAgenticToolStream(
	w http.ResponseWriter,
	r *http.Request,
	req ChatCompletionRequest,
	responseID string,
	created int64,
) {
	ctx := r.Context()

	// P3-154: the attached document reaches the model on THIS path too.
	//
	// handleStreamingCompletion returns into this function above its own
	// file-injection block, so with tools_enabled every attachment used to be
	// dropped on the floor without a word to the user. Injected here, at the
	// top, for the same reason the other two paths inject before they classify:
	// the file body is the content most likely to carry a marking, and the
	// detectClassification call immediately below must see it.
	//
	// This runs before the cloud branch further down, so handleCloudAgenticStream
	// receives the already-injected req and needs no copy of this.
	typedUserQuery := lastUserContent(req.Messages)
	agenticImages := s.injectAttachedFiles(r, &req, "AGENTIC")
	attachedTextFiles := s.resolveAttachedFiles(req.FileIDs, getUserID(r))
	hasInlineAttachments := len(attachedTextFiles) > 0 || messagesContainInlineAttachment(req.Messages)
	if len(agenticImages) > 0 {
		log.Printf("AGENTIC_IMAGE_RESOLVE | images=%d total_files=%d", len(agenticImages), len(req.FileIDs))
	}
	// P0-280: the third image path, and it had no vision gate either. Same
	// helper as the streaming and non-streaming paths, so all three agree.
	if s.refuseImagesModelCannotSee(w, agenticImages, req.Model) {
		return
	}

	// Classification enforcement (NIST AC-4)
	headerClassification := r.Header.Get("X-Classification")
	classification := s.detectClassification(req.Messages, headerClassification)

	// Determine if routing to cloud or local
	var cacheKey string
	if len(req.Messages) > 0 {
		cacheKey = req.Messages[len(req.Messages)-1].Content
	}
	tier, routeOverrideReason, routeErr := s.routeRequest(req.Model, cacheKey, classification)
	if routeErr != nil {
		httputil.WriteProblem(w, routingRefusalProblem(routeErr))
		return
	}
	// U9: The agentic path never serves from the semantic cache; a trivial
	// query routed to TierCache runs live on the local model, so report
	// TierLocal rather than mislabelling a live reply "Answered by Cache".
	if tier == router.TierCache {
		tier = router.TierLocal
	}
	isCloudTier := !tier.IsLocal()
	tierStr := tier.String()

	log.Printf("AGENTIC_STREAM_START | model=%s tier=%s classification=%s tools_enabled=true",
		req.Model, tierStr, classification.String())

	// Get tool infrastructure
	s.mu.RLock()
	registry := s.toolRegistry
	executor := s.toolExecutor
	ollamaClient := s.backend
	s.mu.RUnlock()

	if registry == nil || executor == nil {
		s.writeError(w, http.StatusServiceUnavailable, "Tool infrastructure not initialized")
		return
	}

	// Filter tools by classification and Air-gapped posture (NIST AC-4, T2).
	// When Air-gapped mode is on and a container engine is reachable, keep
	// CodeInterpreter available so local Python runs inside a `--network none`
	// container; withhold it when no container engine is reachable so code
	// cannot execute directly on the host network.
	isAirGapped := s.paranoidMode.Load() || offline.IsOfflineMode()
	codeSandboxAvailable := !isCloudTier && s.codegenEngineStatus() == sandbox.EngineReachable
	classStr := strings.ToLower(classification.String())
	availableTools := tools.FilterToolsForExecution(registry, classStr, isCloudTier, isAirGapped, codeSandboxAvailable)

	if availableTools == nil {
		// Classified data — no tools allowed. Fall back to normal chat.
		log.Printf("AGENTIC_BLOCKED | classification=%s reason=classified_no_tools", classification.String())
		s.writeError(w, http.StatusForbidden, "Tool use is blocked for classified data")
		return
	}

	// Cloud/OpenRouter agentic tool calling (Wave 9 T9-1)
	if isCloudTier {
		s.handleCloudAgenticStream(w, r, req, responseID, created, availableTools,
			executor, registry, classStr, tier, tierStr)
		return
	}

	if ollamaClient == nil {
		s.writeError(w, http.StatusServiceUnavailable, "Ollama client not available")
		return
	}

	// Resolve model name.
	//
	// FINISH.md P0-430: the model lock is applied HERE for the first time.
	// POST /v1/test/lock-model says it locks "all Ollama requests" and this
	// path was the one that ignored it, so a locked server answered a
	// tools_enabled turn with a different model than the same turn without
	// tools — and, once the vision gate started applying the lock, would have
	// been the one path whose runner disagreed with the gate.
	model := s.lockedOrRequested(req.Model)

	// FINISH.md P0-321 -- THIS PATH NEVER TOOK THE VISION ROUTE AT ALL.
	//
	// The other two local paths ask visionRouteFor and move the backend and the
	// model name together (server.go streaming, and executeLocalRequest). This
	// one did not, so with a vision backend configured, agentic + an attached
	// image sent the image to the MAIN backend under the main default's name
	// and answered from a model that may not have been able to see it.
	//
	// That also made refuseImagesModelCannotSee wrong here rather than merely
	// incomplete: its first short-circuit is "a configured vision route means
	// the images go there, so there is nothing to ask" -- a statement about a
	// route THIS path did not take. The gate was answering about the other
	// paths' behaviour. Wiring the route makes the gate's premise true on all
	// three instead of adding a third variant of the rule.
	//
	// Tool support is not re-decided here: SupportsTools below already only
	// warns, and a vision model that answers about the picture without calling
	// a tool is a better outcome than a tool-capable model that never saw it.
	if len(agenticImages) > 0 {
		if vbe, vmodel, routed := s.visionRouteFor(model); routed {
			ollamaClient = vbe
			model = vmodel
			log.Printf("AGENTIC_VISION_ROUTE | images=%d model=%s", len(agenticImages), vmodel)
		}
	}

	switch {
	case isVirtualModelName(model):
		model = ollamaClient.GetDefaultModel()
	}

	// Check if model supports tools (engine /api/show first, static table only when unknown).
	if supported, known := modelSupportsToolsEngineFirst(ctx, ollamaClient, model); known && !supported {
		if len(agenticImages) > 0 || len(req.resolvedImages) > 0 {
			log.Printf("AGENTIC_VISION_WITHOUT_TOOLS | model=%s", model)
			availableTools = nil
		} else {
			toolsModels := installedToolsModels(ctx, ollamaClient)
			if isVirtualModelName(req.Model) && s.getLockedModel() == "" && len(toolsModels) > 0 {
				prevModel := model
				model = toolsModels[0]
				routeOverrideReason = fmt.Sprintf("switched from %s to %s for tool support", prevModel, model)
				log.Printf("AGENTIC_AUTO_SWITCH_TOOLS | from=%s to=%s", prevModel, model)
			} else {
				httputil.WriteProblem(w, httputil.ProblemModelCannotCallTools(model, req.Model, toolsModels, r.URL.Path))
				return
			}
		}
	}

	airGappedToolsWithheld := isAirGapped && turnAskedForWithheldAirGapToolForPosture(req.Messages, codeSandboxAvailable)
	artifactNonce, availableTools := s.prepareAgenticArtifactTurn(r, &req, typedUserQuery, model, availableTools, isAirGapped)

	// Build Ollama tool definitions from filtered tools
	ollamaTools := make([]llm.Tool, 0, len(availableTools))
	for _, t := range availableTools {
		ollamaTools = append(ollamaTools, tools.ToolToOllama(t))
	}

	toolNames := make([]string, len(availableTools))
	for i, t := range availableTools {
		toolNames[i] = t.Name
	}
	log.Printf("AGENTIC_TOOLS | count=%d tools=%v model=%s", len(ollamaTools), toolNames, model)

	// Initialize shared SSE plumbing (headers, flusher, routing_info event)
	sse, err := s.initAgenticSSE(w, tierStr, req.Model, routeOverrideReason, airGappedToolsWithheld)
	if err != nil {
		log.Printf("AGENTIC_WRITE_ERR | routing_info err=%v", err)
		return
	}

	// Convenience closure matching the old signature used throughout this function.
	writeSSE := func(event string, data interface{}) error {
		return sse.writeSSE(w, event, data)
	}

	// Build conversation messages for the agentic loop
	ollamaMessages := make([]llm.Message, len(req.Messages))
	for i, msg := range req.Messages {
		ollamaMessages[i] = llm.Message{
			Role:    msg.Role,
			Content: msg.Content,
		}
	}

	// P3-154: an attached IMAGE reaches the model too. Text attachments are
	// prepended into the message content by injectAttachedFiles above; images
	// travel in llm.Message.Images and need this second step, exactly as the
	// non-agentic stream path does it.
	if len(req.resolvedImages) > 0 {
		ollamaMessages = injectImagesToOllamaMessages(ollamaMessages, req.resolvedImages)
	}

	ollamaMessages = injectOllamaAgenticSystemPrompt(ollamaMessages, availableTools, isAirGapped)
	if hasInlineAttachments {
		ollamaMessages = appendAttachedFileNoteOllama(ollamaMessages)
	}

	// Cancellable context for the agentic loop
	agentCtx, agentCancel := context.WithTimeout(ctx, tools.DefaultLoopTimeout)
	defer agentCancel()

	// Heartbeat goroutine
	heartbeatDone := make(chan struct{})
	sse.startHeartbeat(w, heartbeatDone, agentCancel, "AGENTIC", func() { touchStream(r) })
	defer close(heartbeatDone)

	// Run the agentic loop manually (not using AgenticLoop.Run because we
	// need fine-grained SSE event emission at each step).
	maxIterations := resolveAgenticIterations(req.MaxIterations)
	const maxConsecutiveErrors = tools.DefaultMaxConsecutiveErrors
	loopStart := time.Now()
	totalToolCalls := 0
	consecutiveErrors := 0
	malformedToolCalls := 0
	var finalResponse string

	for iteration := 1; iteration <= maxIterations; iteration++ {
		// Check context
		select {
		case <-agentCtx.Done():
			log.Printf("AGENTIC_CANCELLED | iteration=%d", iteration)
			writeSSE("agentic_complete", agenticCompleteEvent{
				TotalSteps:      iteration - 1,
				ToolCallsTotal:  totalToolCalls,
				TotalDurationMs: time.Since(loopStart).Milliseconds(),
			})
			goto done
		default:
		}

		// Emit agentic_step event
		writeSSE("agentic_step", agenticStepEvent{
			Step:      iteration,
			MaxSteps:  maxIterations,
			Status:    "tool_calling",
			ElapsedMs: time.Since(loopStart).Milliseconds(),
		})

		// Call Ollama with tools — stream the text response and collect tool calls
		var responseText strings.Builder
		var toolCalls []llm.ToolCall

		streamCb := func(chunk llm.StreamChunk) {
			if chunk.Error != nil {
				return
			}

			// Collect tool calls from the final chunk
			if len(chunk.ToolCalls) > 0 {
				toolCalls = append(toolCalls, chunk.ToolCalls...)
			}

			// Stream text content to the client
			if chunk.Content != "" {
				responseText.WriteString(chunk.Content)

				// Emit as content_delta SSE event
				sendData := StreamChunk{
					ID:      responseID,
					Object:  "chat.completion.chunk",
					Created: created,
					Model:   model,
					Choices: []struct {
						Index int `json:"index"`
						Delta struct {
							Role    string `json:"role,omitempty"`
							Content string `json:"content,omitempty"`
						} `json:"delta"`
						FinishReason *string `json:"finish_reason"`
					}{
						{
							Index: 0,
							Delta: struct {
								Role    string `json:"role,omitempty"`
								Content string `json:"content,omitempty"`
							}{
								Content: chunk.Content,
							},
						},
					},
				}
				sse.streamMu.Lock()
				if sErr := s.sendStreamChunk(w, sse.flusher, sendData); sErr != nil {
					log.Printf("AGENTIC_CHUNK_ERR | err=%v", sErr)
					agentCancel()
				}
				sse.streamMu.Unlock()
			}
		}

		var err error
		codeOffered := availableToolsIncludeCodeInterpreter(availableTools)
		if len(ollamaTools) == 0 {
			err = ollamaClient.ChatStream(agentCtx, model, ollamaMessages, streamCb)
		} else {
			err = ollamaClient.ChatStreamWithTools(agentCtx, model, ollamaMessages, ollamaTools, streamCb)
			if err == nil && len(toolCalls) == 0 && strings.TrimSpace(responseText.String()) == "" {
				if !isAirGapped {
					log.Printf("AGENTIC_EMPTY_WITH_TOOLS_RETRY | iteration=%d model=%s", iteration, model)
					err = ollamaClient.ChatStream(agentCtx, model, ollamaMessages, streamCb)
				} else if codeOffered && !airGappedToolsWithheld {
					// U1: when Air-gapped is on and containerized CodeInterpreter was offered,
					// retry once with tools so a transient blank turn gets a real chance to
					// invoke CodeInterpreter instead of falling back to a false refusal.
					log.Printf("AGENTIC_EMPTY_WITH_TOOLS_RETRY | iteration=%d model=%s mode=air_gapped_sandbox", iteration, model)
					err = ollamaClient.ChatStreamWithTools(agentCtx, model, ollamaMessages, ollamaTools, streamCb)
				}
			}
		}

		// A local model sometimes emits a tool call whose arguments are not
		// valid JSON, and the model server rejects the whole reply. First tell
		// the model what went wrong and let it try again. If it still cannot
		// write the call, ask for the code as plain fenced text and build the
		// call from that; it then takes the same approval and sandbox path as
		// any other code run.
		if err != nil && isMalformedToolCallError(err) && agentCtx.Err() == nil {
			malformedToolCalls++
			switch {
			case malformedToolCalls <= maxMalformedToolCallRetries:
				log.Printf("AGENTIC_MALFORMED_TOOL_CALL_RETRY | iteration=%d attempt=%d err=%v",
					iteration, malformedToolCalls, err)
				if text := responseText.String(); strings.TrimSpace(text) != "" {
					ollamaMessages = append(ollamaMessages, llm.Message{Role: "assistant", Content: text})
				}
				ollamaMessages = append(ollamaMessages, llm.Message{
					Role:    "user",
					Content: malformedToolCallCorrection,
				})
				continue
			case codeOffered && malformedToolCalls <= maxMalformedToolCallRetries+maxFencedCodeFallbacks:
				ask := append(append([]llm.Message(nil), ollamaMessages...), llm.Message{
					Role:    "user",
					Content: fencedCodeRequest,
				})
				var fenced strings.Builder
				askErr := ollamaClient.ChatStream(agentCtx, model, ask, func(chunk llm.StreamChunk) {
					fenced.WriteString(chunk.Content)
				})
				code := extractFencedCode(fenced.String())
				log.Printf("AGENTIC_FENCED_CODE_FALLBACK | iteration=%d code_len=%d err=%v",
					iteration, len(code), askErr)
				if askErr == nil && code != "" {
					toolCalls = []llm.ToolCall{{
						Function: llm.ToolFunction{
							Name:      tools.CodeInterpreterTool.Name,
							Arguments: map[string]interface{}{"code": code},
						},
					}}
					err = nil
				}
			}
		}

		if err != nil {
			log.Printf("AGENTIC_CHAT_ERR | iteration=%d err=%v", iteration, err)
			writeSSE("error", map[string]string{
				"message": "Chat error: " + err.Error(),
			})
			break
		}

		// No tool calls — model is done, loop terminates
		if len(toolCalls) == 0 {
			if strings.TrimSpace(responseText.String()) == "" && totalToolCalls == 0 && (s.paranoidMode.Load() || offline.IsOfflineMode()) {
				blankMsg := airGappedBlankReply(codeOffered, airGappedToolsWithheld)
				responseText.WriteString(blankMsg)
				emitAgenticTextDelta(s, sse, w, responseID, created, model, blankMsg, agentCancel, "AGENTIC")
			}
			finalResponse = responseText.String()
			log.Printf("AGENTIC_COMPLETE | iteration=%d total_tool_calls=%d response_len=%d",
				iteration, totalToolCalls, len(finalResponse))

			writeSSE("agentic_complete", agenticCompleteEvent{
				TotalSteps:      iteration,
				ToolCallsTotal:  totalToolCalls,
				TotalDurationMs: time.Since(loopStart).Milliseconds(),
			})
			break
		}

		// Add assistant message with text + tool calls to conversation history
		assistantMsg := llm.Message{
			Role:      "assistant",
			Content:   responseText.String(),
			ToolCalls: toolCalls,
		}
		ollamaMessages = append(ollamaMessages, assistantMsg)

		// Execute each tool call
		allFailed := true
		for _, tc := range toolCalls {
			totalToolCalls++

			callID := fmt.Sprintf("call_%d_%d", iteration, totalToolCalls)

			// Emit tool_use event
			writeSSE("tool_use", toolUseEvent{
				ToolCallID: callID,
				ToolName:   tc.Function.Name,
				ToolInput:  tc.Function.Arguments,
				Iteration:  iteration,
			})

			isCodeTool := tc.Function.Name == tools.CodeInterpreterTool.Name
			var codeRunsOnHost bool
			var codeIsolation string
			var useCodeSandbox bool
			if isCodeTool {
				codeRunsOnHost, codeIsolation, useCodeSandbox = codeToolIsolationForPosture(s.codegenEngineStatus(), classStr, isAirGapped)
			}

			// Check classification and Air-gapped posture for this specific tool
			blockedOfflineHost := false
			if isAirGapped {
				if isCodeTool {
					blockedOfflineHost = codeRunsOnHost
				} else if regTool := registry.Get(tc.Function.Name); regTool != nil && regTool.RunsCodeOnHost {
					blockedOfflineHost = true
				}
			}
			if blockedOfflineHost || !tools.IsToolAllowedForClassification(tc.Function.Name, classStr, isCloudTier) {
				tag, userText, modelText := toolBlockedByClassification(tc.Function.Name)
				log.Printf("AGENTIC_TOOL_BLOCKED | tool=%s classification=%s outcome=%s",
					tc.Function.Name, classStr, tag)
				writeSSE("tool_result", toolResultEvent{
					ToolCallID: callID,
					ToolName:   tc.Function.Name,
					IsError:    true,
					Outcome:    tag,
					Output:     userText,
					Iteration:  iteration,
				})
				// Add tool result to conversation
				ollamaMessages = append(ollamaMessages, llm.Message{
					Role:    "tool",
					Content: modelText,
				})
				continue
			}

			// Check if this tool requires user approval (PermissionAsk flow)
			//
			// P0-34: whether the human (or W6 per-user policy) approved this
			// specific call is carried to the executor via ExecuteApproved.
			preApproved := false
			approvedBy := ""
			approvalMode := s.userToolApprovalMode(r)
			switch evaluateToolApprovalPolicy(
				registry,
				responseID,
				approvalMode,
				tc.Function.Name,
				tc.Function.Arguments,
				executor.GetWorkDir(),
				isCodeTool,
				useCodeSandbox,
				codeRunsOnHost,
			) {
			case policyApprovedByMode:
				log.Printf("AGENTIC_TOOL_APPROVED | tool=%s call_id=%s outcome=policy mode=%s",
					tc.Function.Name, callID, approvalMode)
				recordToolApprovalAudit(r, responseID, callID, tc.Function.Name, "policy_approved", "policy", string(approvalMode))
				preApproved = true
				approvedBy = "policy"

			case policyNeedsHumanPrompt:
				log.Printf("AGENTIC_TOOL_APPROVAL_NEEDED | tool=%s call_id=%s", tc.Function.Name, callID)

				// Emit tool_pending_approval SSE event to the client
				prompt := approvalPrompt(registry, callID, tc.Function.Name, tc.Function.Arguments)
				if isCodeTool {
					applyCodeToolIsolation(&prompt, codeRunsOnHost, codeIsolation, useCodeSandbox)
				}
				writeSSE("tool_pending_approval", prompt)

				// Block until the user responds via POST /v1/tools/approve (60s timeout)
				s.mu.RLock()
				approvalReg := s.toolApprovalRegistry
				s.mu.RUnlock()

				outcome, alwaysAllow, resolvedByMode := approvalReg.requestApprovalWithPolicy(
					agentCtx,
					callID,
					tc.Function.Name,
					getUserID(r),
					func(newMode storage.ToolApprovalMode) bool {
						return evaluateToolApprovalPolicy(
							registry,
							responseID,
							newMode,
							tc.Function.Name,
							tc.Function.Arguments,
							executor.GetWorkDir(),
							isCodeTool,
							useCodeSandbox,
							codeRunsOnHost,
						) == policyApprovedByMode
					},
				)
				approved := outcome == codeModeAskApproved

				// The grant is minted here and nowhere else: this is the only
				// point that holds an approved answer to a real pending call for
				// a known tool inside a known run. grantAlwaysAllow refuses if
				// approved is false.
				if ev, granted := grantAlwaysAllow(registry, responseID, tc.Function.Name, callID, approved, alwaysAllow); granted {
					writeSSE("tool_always_allow_granted", ev)
				}

				if !approved {
					tag, userText, modelText := toolDidNotRun(tc.Function.Name, outcome)
					log.Printf("AGENTIC_TOOL_REJECTED | tool=%s call_id=%s outcome=%s", tc.Function.Name, callID, tag)
					recordToolApprovalAudit(r, responseID, callID, tc.Function.Name, tag, "human", "")
					writeSSE("tool_result", toolResultEvent{
						ToolCallID: callID,
						ToolName:   tc.Function.Name,
						IsError:    true,
						Outcome:    tag,
						Output:     userText,
						Iteration:  iteration,
					})
					if outcome == codeModeAskAbandoned {
						goto done
					}
					ollamaMessages = append(ollamaMessages, llm.Message{
						Role:    "tool",
						Content: modelText,
					})
					continue
				}
				if resolvedByMode != "" {
					log.Printf("AGENTIC_TOOL_APPROVED | tool=%s call_id=%s outcome=policy mode=%s",
						tc.Function.Name, callID, resolvedByMode)
					recordToolApprovalAudit(r, responseID, callID, tc.Function.Name, "policy_approved", "policy", string(resolvedByMode))
					preApproved = true
					approvedBy = "policy"
					approvalMode = resolvedByMode
				} else {
					log.Printf("AGENTIC_TOOL_APPROVED | tool=%s call_id=%s outcome=ok", tc.Function.Name, callID)
					recordToolApprovalAudit(r, responseID, callID, tc.Function.Name, "approved", "human", "")
					preApproved = true
					approvedBy = "human"
				}
			}

			// Execute the tool
			toolCall := tools.ToolCall{
				Name:   tc.Function.Name,
				Params: tc.Function.Arguments,
				// The executor re-checks permission; give it the same scope the
				// check above used, or a granted tool would be refused there.
				SessionID:  responseID,
				ApprovedBy: approvedBy,
			}

			// P0-34: ExecuteApproved only on the branch that actually approved
			// this specific call. It does not override PermissionNever or a
			// PermissionFunc path denial.
			var result tools.Result
			if isCodeTool && useCodeSandbox {
				codeSrc, timeoutSec := extractCodeToolArgs(tc.Function.Arguments)
				result = s.runCodeToolInSandbox(agentCtx, codeSrc, timeoutSec, classStr)
				recordSandboxCodeAudit(r, responseID, tc.Function.Name, approvedBy, approvalMode, result)
			} else if preApproved {
				result = executor.ExecuteApproved(agentCtx, toolCall)
			} else {
				result = executor.Execute(agentCtx, toolCall)
			}
			result = resolveAttachedReadFallback(attachedTextFiles, tc.Function.Name, tc.Function.Arguments, result)

			if netKind, netTarget, isNet := auditNetworkToolTarget(tc.Function.Name, tc.Function.Arguments); isNet {
				recordNetworkCallAudit(r, responseID, netKind, tc.Function.Name, netTarget, result.Success, result.Error, result.Duration)
			}

			if result.Success {
				allFailed = false
			}

			// U8: Detect offline / no-connection failure on WebSearch or WebFetch
			// immediately on the first attempt instead of letting the model retry
			// 3 times into "Stopped: 3 consecutive tool failures".
			if !result.Success {
				if offlineOutput, offlineUserMsg, isOffline := offlineWebToolErrorMessage(tc.Function.Name, result.Error); isOffline {
					writeSSE("tool_result", toolResultEvent{
						ToolCallID: callID,
						ToolName:   tc.Function.Name,
						IsError:    true,
						Outcome:    "failed",
						Output:     offlineOutput,
						DurationMs: result.Duration.Milliseconds(),
						Truncated:  false,
						Iteration:  iteration,
					})
					log.Printf("AGENTIC_NETWORK_OFFLINE | tool=%s iteration=%d err=%s", tc.Function.Name, iteration, result.Error)
					writeSSE("error", map[string]string{
						"code":    "no_internet_connection",
						"message": offlineUserMsg,
					})
					writeSSE("agentic_complete", agenticCompleteEvent{
						TotalSteps:      iteration,
						ToolCallsTotal:  totalToolCalls,
						TotalDurationMs: time.Since(loopStart).Milliseconds(),
					})
					goto done
				}
			}

			// Emit tool_result event
			var toolOutput string
			runOutcome := "ok"
			if result.Success {
				toolOutput = truncateToolOutput(result.Output, 8000)
			} else {
				toolOutput = result.Error
				runOutcome = "failed"
			}
			writeSSE("tool_result", toolResultEvent{
				ToolCallID: callID,
				ToolName:   tc.Function.Name,
				IsError:    !result.Success,
				Outcome:    runOutcome,
				Output:     toolOutput,
				DurationMs: result.Duration.Milliseconds(),
				Truncated:  result.Truncated,
				Iteration:  iteration,
			})

			// Add tool result to conversation for the next model call
			var resultContent string
			if result.Success {
				resultContent = result.Output
				if result.Truncated {
					resultContent += "\n(output was truncated)"
				}
			} else {
				resultContent = "Error: " + result.Error
			}

			ollamaMessages = append(ollamaMessages, llm.Message{
				Role:    "tool",
				Content: resultContent,
			})

			log.Printf("AGENTIC_TOOL_DONE | tool=%s success=%v duration=%v iteration=%d",
				tc.Function.Name, result.Success, result.Duration, iteration)
		}

		// Track consecutive failures
		if allFailed && len(toolCalls) > 0 {
			consecutiveErrors++
		} else {
			consecutiveErrors = 0
		}

		if consecutiveErrors >= maxConsecutiveErrors {
			log.Printf("AGENTIC_CONSECUTIVE_ERRORS | count=%d limit=%d", consecutiveErrors, maxConsecutiveErrors)
			writeSSE("error", map[string]string{
				"message": fmt.Sprintf("Stopped: %d consecutive tool failures", consecutiveErrors),
			})
			writeSSE("agentic_complete", agenticCompleteEvent{
				TotalSteps:      iteration,
				ToolCallsTotal:  totalToolCalls,
				TotalDurationMs: time.Since(loopStart).Milliseconds(),
			})
			break
		}

		// Continue to next iteration (model will see tool results)
	}

done:
	if artifactNonce != "" && finalResponse != "" {
		sse.processArtifacts(s, w, finalResponse, r, req.ConversationID, artifactNonce)
	}

	// Send content_stop and [DONE] markers
	sse.sendDoneSequence(s, w, responseID, created, model)

	// R2: extract memory facts asynchronously on agentic turns too, matching
	// the non-agentic streaming path in server.go.
	if finalResponse != "" {
		s.WriteBackMemory(req.ConversationID, lastUserContent(req.Messages), finalResponse, classStr)
	}

	// Record stats (local tier, 0 cost)
	s.stats.RecordRequest(router.TierLocal, 0, 0.0)
}

// truncateToolOutput limits tool output size for SSE events.
// The full output is still sent to the model; this is only for the
// frontend event payload.
func truncateToolOutput(output string, maxLen int) string {
	if len(output) <= maxLen {
		return output
	}
	return output[:maxLen] + "\n... (truncated)"
}

// CLOUD AGENTIC TOOL STREAM (Wave 9 T9-1)
//
// Handles agentic tool calling for cloud/OpenRouter models. Uses the
// Anthropic content_block_start/delta/stop SSE format for tool_use events.

// handleCloudAgenticStream runs the agentic tool loop against a cloud model.
func (s *Server) handleCloudAgenticStream(
	w http.ResponseWriter,
	r *http.Request,
	req ChatCompletionRequest,
	responseID string,
	created int64,
	availableTools []*tools.Tool,
	executor *tools.Executor,
	registry *tools.Registry,
	classStr string,
	tier router.Tier,
	tierStr string,
) {
	ctx := r.Context()

	// Get cloud client
	s.mu.RLock()
	cloudClient := s.cloud
	s.mu.RUnlock()

	if cloudClient == nil || !cloudClient.IsConfigured() {
		s.writeError(w, http.StatusServiceUnavailable, "Cloud client not available or not configured")
		return
	}

	if executor == nil {
		s.writeError(w, http.StatusServiceUnavailable, "Tool executor not initialized")
		return
	}

	// Resolve cloud model name
	model := req.Model
	if m, ok := cloud.OpenRouterModels[model]; ok {
		model = m
	}

	isAirGapped := s.paranoidMode.Load() || offline.IsOfflineMode()
	artifactNonce, availableTools := s.prepareAgenticArtifactTurn(r, &req, lastUserContent(req.Messages), model, availableTools, isAirGapped)

	// Build OpenRouter tool definitions
	cloudTools := make([]cloud.OpenRouterTool, 0, len(availableTools))
	for _, t := range availableTools {
		cloudTools = append(cloudTools, toolToOpenRouter(t))
	}

	toolNames := make([]string, len(availableTools))
	for i, t := range availableTools {
		toolNames[i] = t.Name
	}
	log.Printf("AGENTIC_CLOUD_TOOLS | count=%d tools=%v model=%s", len(cloudTools), toolNames, model)

	// Initialize shared SSE plumbing (headers, flusher, routing_info event)
	// No override reason: this function is only reached when routeRequest
	// returned a cloud tier, which is the case where nothing was overridden.
	// Every policy override in routeRequest lands on Local.
	sse, err := s.initAgenticSSE(w, tierStr, req.Model, "", false)
	if err != nil {
		log.Printf("AGENTIC_CLOUD_WRITE_ERR | routing_info err=%v", err)
		return
	}

	// Convenience closure matching the old signature used throughout this function.
	writeSSE := func(event string, data interface{}) error {
		return sse.writeSSE(w, event, data)
	}

	// Build cloud conversation messages
	cloudMessages := make([]cloud.ChatMessage, len(req.Messages))
	for i, msg := range req.Messages {
		cloudMessages[i] = cloud.ChatMessage{
			Role:    msg.Role,
			Content: msg.Content,
		}
	}

	// P3-154: same as the local leg. req arrives here already text-injected by
	// handleAgenticToolStream; images are the part that needs a second step.
	if len(req.resolvedImages) > 0 {
		cloudMessages = injectImagesToCloudMessages(cloudMessages, req.resolvedImages)
	}

	cloudAttachedTextFiles := s.resolveAttachedFiles(req.FileIDs, getUserID(r))
	cloudHasInlineAttachments := len(cloudAttachedTextFiles) > 0 || messagesContainInlineAttachment(req.Messages)
	if registry != nil {
		isAirGapped := s.paranoidMode.Load() || offline.IsOfflineMode()
		cloudMessages = injectCloudAgenticSystemPrompt(cloudMessages, availableTools, isAirGapped)
	}
	if cloudHasInlineAttachments {
		cloudMessages = appendAttachedFileNoteCloud(cloudMessages)
	}

	// Cancellable context for the agentic loop
	agentCtx, agentCancel := context.WithTimeout(ctx, tools.DefaultLoopTimeout)
	defer agentCancel()

	// Heartbeat goroutine
	heartbeatDone := make(chan struct{})
	sse.startHeartbeat(w, heartbeatDone, agentCancel, "AGENTIC_CLOUD", func() { touchStream(r) })
	defer close(heartbeatDone)

	// Run the cloud agentic loop
	maxIterations := resolveAgenticIterations(req.MaxIterations)
	const maxConsecutiveErrors = tools.DefaultMaxConsecutiveErrors
	loopStart := time.Now()
	totalToolCalls := 0
	consecutiveErrors := 0
	var finalResponse string

	for iteration := 1; iteration <= maxIterations; iteration++ {
		// Check context
		select {
		case <-agentCtx.Done():
			log.Printf("AGENTIC_CLOUD_CANCELLED | iteration=%d", iteration)
			writeSSE("agentic_complete", agenticCompleteEvent{
				TotalSteps:      iteration - 1,
				ToolCallsTotal:  totalToolCalls,
				TotalDurationMs: time.Since(loopStart).Milliseconds(),
			})
			goto done
		default:
		}

		// Emit agentic_step event
		writeSSE("agentic_step", agenticStepEvent{
			Step:      iteration,
			MaxSteps:  maxIterations,
			Status:    "tool_calling",
			ElapsedMs: time.Since(loopStart).Milliseconds(),
		})

		// Call cloud model with tools — stream text and collect tool calls
		var responseText strings.Builder
		var cloudToolCalls []cloud.ToolUseData

		err := cloudClient.ChatStreamWithTools(agentCtx, model, cloudMessages, cloudTools,
			func(chunk cloud.StreamChunk) {
				if chunk.HasError() {
					return
				}
				content := chunk.GetContent()
				if content != "" {
					responseText.WriteString(content)

					// Emit as content_delta SSE event
					sendData := StreamChunk{
						ID:      responseID,
						Object:  "chat.completion.chunk",
						Created: created,
						Model:   model,
						Choices: []struct {
							Index int `json:"index"`
							Delta struct {
								Role    string `json:"role,omitempty"`
								Content string `json:"content,omitempty"`
							} `json:"delta"`
							FinishReason *string `json:"finish_reason"`
						}{
							{
								Index: 0,
								Delta: struct {
									Role    string `json:"role,omitempty"`
									Content string `json:"content,omitempty"`
								}{
									Content: content,
								},
							},
						},
					}
					sse.streamMu.Lock()
					if sErr := s.sendStreamChunk(w, sse.flusher, sendData); sErr != nil {
						log.Printf("AGENTIC_CLOUD_CHUNK_ERR | err=%v", sErr)
						agentCancel()
					}
					sse.streamMu.Unlock()
				}
			},
			func(toolData cloud.ToolUseData) {
				cloudToolCalls = append(cloudToolCalls, toolData)
			},
		)

		if err != nil {
			log.Printf("AGENTIC_CLOUD_CHAT_ERR | iteration=%d err=%v", iteration, err)
			writeSSE("error", map[string]string{
				"message": "Cloud chat error: " + err.Error(),
			})
			break
		}

		// No tool calls — model is done, loop terminates
		if len(cloudToolCalls) == 0 {
			if strings.TrimSpace(responseText.String()) == "" && totalToolCalls == 0 && (s.paranoidMode.Load() || offline.IsOfflineMode()) {
				cloudCodeOffered := availableToolsIncludeCodeInterpreter(availableTools)
				cloudWithheldAsked := turnAskedForWithheldAirGapToolForPosture(req.Messages, cloudCodeOffered)
				blankMsg := airGappedBlankReply(cloudCodeOffered, cloudWithheldAsked)
				responseText.WriteString(blankMsg)
				emitAgenticTextDelta(s, sse, w, responseID, created, model, blankMsg, agentCancel, "AGENTIC_CLOUD")
			}
			finalResponse = responseText.String()
			log.Printf("AGENTIC_CLOUD_COMPLETE | iteration=%d total_tool_calls=%d response_len=%d",
				iteration, totalToolCalls, len(finalResponse))

			writeSSE("agentic_complete", agenticCompleteEvent{
				TotalSteps:      iteration,
				ToolCallsTotal:  totalToolCalls,
				TotalDurationMs: time.Since(loopStart).Milliseconds(),
			})
			break
		}

		// Add assistant message with tool calls to conversation history
		assistantToolCalls := make([]cloud.ChatToolCall, len(cloudToolCalls))
		for i, tc := range cloudToolCalls {
			argsJSON, _ := json.Marshal(tc.ToolInput)
			assistantToolCalls[i] = cloud.ChatToolCall{
				ID:   tc.ToolCallID,
				Type: "function",
				Function: cloud.ChatToolFunction{
					Name:      tc.ToolName,
					Arguments: string(argsJSON),
				},
			}
		}
		cloudMessages = append(cloudMessages, cloud.ChatMessage{
			Role:      "assistant",
			Content:   responseText.String(),
			ToolCalls: assistantToolCalls,
		})

		// Execute each tool call
		allFailed := true
		for _, tc := range cloudToolCalls {
			totalToolCalls++

			callID := tc.ToolCallID
			if callID == "" {
				callID = fmt.Sprintf("call_%d_%d", iteration, totalToolCalls)
			}

			// Emit tool_use event
			writeSSE("tool_use", toolUseEvent{
				ToolCallID: callID,
				ToolName:   tc.ToolName,
				ToolInput:  tc.ToolInput,
				Iteration:  iteration,
			})

			isCodeTool := tc.ToolName == tools.CodeInterpreterTool.Name
			var codeRunsOnHost bool
			var codeIsolation string
			var useCodeSandbox bool
			if isCodeTool {
				codeRunsOnHost, codeIsolation, useCodeSandbox = codeToolIsolationForPosture(s.codegenEngineStatus(), classStr, s.paranoidMode.Load() || offline.IsOfflineMode())
			}

			// Check classification and Air-gapped posture for this specific tool
			blockedOfflineHost := false
			if s.paranoidMode.Load() || offline.IsOfflineMode() {
				if isCodeTool {
					blockedOfflineHost = codeRunsOnHost
				} else if regTool := registry.Get(tc.ToolName); regTool != nil && regTool.RunsCodeOnHost {
					blockedOfflineHost = true
				}
			}
			if blockedOfflineHost || !tools.IsToolAllowedForClassification(tc.ToolName, classStr, true) {
				tag, userText, modelText := toolBlockedByClassification(tc.ToolName)
				log.Printf("AGENTIC_CLOUD_TOOL_BLOCKED | tool=%s classification=%s outcome=%s",
					tc.ToolName, classStr, tag)
				writeSSE("tool_result", toolResultEvent{
					ToolCallID: callID,
					ToolName:   tc.ToolName,
					IsError:    true,
					Outcome:    tag,
					Output:     userText,
					Iteration:  iteration,
				})
				cloudMessages = append(cloudMessages, cloud.ChatMessage{
					Role:       "tool",
					Content:    modelText,
					ToolCallID: callID,
				})
				continue
			}

			// Check if this tool requires user approval (PermissionAsk flow)
			//
			// P0-34: see the local loop above — the approval must travel with
			// the call, or closing the hole turns a user who clicked Approve
			// into a refusal.
			preApproved := false
			approvedBy := ""
			approvalMode := s.userToolApprovalMode(r)
			switch evaluateToolApprovalPolicy(
				registry,
				responseID,
				approvalMode,
				tc.ToolName,
				tc.ToolInput,
				executor.GetWorkDir(),
				isCodeTool,
				useCodeSandbox,
				codeRunsOnHost,
			) {
			case policyApprovedByMode:
				log.Printf("AGENTIC_TOOL_APPROVED | tool=%s call_id=%s outcome=policy mode=%s",
					tc.ToolName, callID, approvalMode)
				recordToolApprovalAudit(r, responseID, callID, tc.ToolName, "policy_approved", "policy", string(approvalMode))
				preApproved = true
				approvedBy = "policy"

			case policyNeedsHumanPrompt:
				log.Printf("AGENTIC_CLOUD_TOOL_APPROVAL_NEEDED | tool=%s call_id=%s", tc.ToolName, callID)

				// Emit tool_pending_approval SSE event to the client
				prompt := approvalPrompt(registry, callID, tc.ToolName, tc.ToolInput)
				if isCodeTool {
					applyCodeToolIsolation(&prompt, codeRunsOnHost, codeIsolation, useCodeSandbox)
				}
				writeSSE("tool_pending_approval", prompt)

				// Block until the user responds via POST /v1/tools/approve (60s timeout)
				s.mu.RLock()
				approvalReg := s.toolApprovalRegistry
				s.mu.RUnlock()

				outcome, alwaysAllow, resolvedByMode := approvalReg.requestApprovalWithPolicy(
					agentCtx,
					callID,
					tc.ToolName,
					getUserID(r),
					func(newMode storage.ToolApprovalMode) bool {
						return evaluateToolApprovalPolicy(
							registry,
							responseID,
							newMode,
							tc.ToolName,
							tc.ToolInput,
							executor.GetWorkDir(),
							isCodeTool,
							useCodeSandbox,
							codeRunsOnHost,
						) == policyApprovedByMode
					},
				)
				approved := outcome == codeModeAskApproved

				// See the local loop: grantAlwaysAllow is the only minting site
				// and it refuses when approved is false.
				if ev, granted := grantAlwaysAllow(registry, responseID, tc.ToolName, callID, approved, alwaysAllow); granted {
					writeSSE("tool_always_allow_granted", ev)
				}

				if !approved {
					tag, userText, modelText := toolDidNotRun(tc.ToolName, outcome)
					log.Printf("AGENTIC_CLOUD_TOOL_REJECTED | tool=%s call_id=%s outcome=%s", tc.ToolName, callID, tag)
					recordToolApprovalAudit(r, responseID, callID, tc.ToolName, tag, "human", "")
					writeSSE("tool_result", toolResultEvent{
						ToolCallID: callID,
						ToolName:   tc.ToolName,
						IsError:    true,
						Outcome:    tag,
						Output:     userText,
						Iteration:  iteration,
					})
					if outcome == codeModeAskAbandoned {
						goto done
					}
					cloudMessages = append(cloudMessages, cloud.ChatMessage{
						Role:       "tool",
						Content:    modelText,
						ToolCallID: callID,
					})
					continue
				}
				if resolvedByMode != "" {
					log.Printf("AGENTIC_TOOL_APPROVED | tool=%s call_id=%s outcome=policy mode=%s",
						tc.ToolName, callID, resolvedByMode)
					recordToolApprovalAudit(r, responseID, callID, tc.ToolName, "policy_approved", "policy", string(resolvedByMode))
					preApproved = true
					approvedBy = "policy"
					approvalMode = resolvedByMode
				} else {
					log.Printf("AGENTIC_CLOUD_TOOL_APPROVED | tool=%s call_id=%s outcome=ok", tc.ToolName, callID)
					recordToolApprovalAudit(r, responseID, callID, tc.ToolName, "approved", "human", "")
					preApproved = true
					approvedBy = "human"
				}
			}

			// Execute the tool
			toolCall := tools.ToolCall{
				Name:   tc.ToolName,
				Params: tc.ToolInput,
				// Same scope the permission check above used.
				SessionID:  responseID,
				ApprovedBy: approvedBy,
			}

			// P0-34: ExecuteApproved only on the branch that actually approved
			// this specific call. It does not override PermissionNever or a
			// PermissionFunc path denial.
			var result tools.Result
			if isCodeTool && useCodeSandbox {
				codeSrc, timeoutSec := extractCodeToolArgs(tc.ToolInput)
				result = s.runCodeToolInSandbox(agentCtx, codeSrc, timeoutSec, classStr)
				recordSandboxCodeAudit(r, responseID, tc.ToolName, approvedBy, approvalMode, result)
			} else if preApproved {
				result = executor.ExecuteApproved(agentCtx, toolCall)
			} else {
				result = executor.Execute(agentCtx, toolCall)
			}
			result = resolveAttachedReadFallback(cloudAttachedTextFiles, tc.ToolName, tc.ToolInput, result)

			if netKind, netTarget, isNet := auditNetworkToolTarget(tc.ToolName, tc.ToolInput); isNet {
				recordNetworkCallAudit(r, responseID, netKind, tc.ToolName, netTarget, result.Success, result.Error, result.Duration)
			}

			if result.Success {
				allFailed = false
			}

			// U8: Detect offline / no-connection failure on WebSearch or WebFetch
			// immediately on the first attempt instead of letting the model retry
			// 3 times into "Stopped: 3 consecutive tool failures".
			if !result.Success {
				if offlineOutput, offlineUserMsg, isOffline := offlineWebToolErrorMessage(tc.ToolName, result.Error); isOffline {
					writeSSE("tool_result", toolResultEvent{
						ToolCallID: callID,
						ToolName:   tc.ToolName,
						IsError:    true,
						Outcome:    "failed",
						Output:     offlineOutput,
						DurationMs: result.Duration.Milliseconds(),
						Truncated:  false,
						Iteration:  iteration,
					})
					log.Printf("AGENTIC_CLOUD_NETWORK_OFFLINE | tool=%s iteration=%d err=%s", tc.ToolName, iteration, result.Error)
					writeSSE("error", map[string]string{
						"code":    "no_internet_connection",
						"message": offlineUserMsg,
					})
					writeSSE("agentic_complete", agenticCompleteEvent{
						TotalSteps:      iteration,
						ToolCallsTotal:  totalToolCalls,
						TotalDurationMs: time.Since(loopStart).Milliseconds(),
					})
					goto done
				}
			}

			// Emit tool_result event
			var toolOutput string
			runOutcome := "ok"
			if result.Success {
				toolOutput = truncateToolOutput(result.Output, 8000)
			} else {
				toolOutput = result.Error
				runOutcome = "failed"
			}
			writeSSE("tool_result", toolResultEvent{
				ToolCallID: callID,
				ToolName:   tc.ToolName,
				IsError:    !result.Success,
				Outcome:    runOutcome,
				Output:     toolOutput,
				DurationMs: result.Duration.Milliseconds(),
				Truncated:  result.Truncated,
				Iteration:  iteration,
			})

			// Add tool result to conversation for the next model call
			var resultContent string
			if result.Success {
				resultContent = result.Output
				if result.Truncated {
					resultContent += "\n(output was truncated)"
				}
			} else {
				resultContent = "Error: " + result.Error
			}

			cloudMessages = append(cloudMessages, cloud.ChatMessage{
				Role:       "tool",
				Content:    resultContent,
				ToolCallID: callID,
			})

			log.Printf("AGENTIC_CLOUD_TOOL_DONE | tool=%s success=%v duration=%v iteration=%d",
				tc.ToolName, result.Success, result.Duration, iteration)
		}

		// Track consecutive failures
		if allFailed && len(cloudToolCalls) > 0 {
			consecutiveErrors++
		} else {
			consecutiveErrors = 0
		}

		if consecutiveErrors >= maxConsecutiveErrors {
			log.Printf("AGENTIC_CLOUD_CONSECUTIVE_ERRORS | count=%d limit=%d", consecutiveErrors, maxConsecutiveErrors)
			writeSSE("error", map[string]string{
				"message": fmt.Sprintf("Stopped: %d consecutive tool failures", consecutiveErrors),
			})
			writeSSE("agentic_complete", agenticCompleteEvent{
				TotalSteps:      iteration,
				ToolCallsTotal:  totalToolCalls,
				TotalDurationMs: time.Since(loopStart).Milliseconds(),
			})
			break
		}

		// Continue to next iteration (model will see tool results)
	}

done:
	if artifactNonce != "" && finalResponse != "" {
		sse.processArtifacts(s, w, finalResponse, r, req.ConversationID, artifactNonce)
	}

	// Send content_stop and [DONE] markers
	sse.sendDoneSequence(s, w, responseID, created, model)

	// R2: extract memory facts asynchronously on cloud agentic turns too.
	if finalResponse != "" {
		s.WriteBackMemory(req.ConversationID, lastUserContent(req.Messages), finalResponse, classStr)
	}

	// Record stats
	s.stats.RecordRequest(tier, 0, 0.0)
	recordNetworkCallAudit(r, responseID, "cloud_completion", "openrouter", model, true, "", time.Since(loopStart))
}

// toolToOpenRouter converts an internal Tool definition to OpenRouter format.
func toolToOpenRouter(t *tools.Tool) cloud.OpenRouterTool {
	properties := make(map[string]interface{})
	var required []string

	for _, param := range t.Schema.Parameters {
		prop := map[string]interface{}{
			"type":        param.Type,
			"description": param.Description,
		}
		if param.Default != nil {
			prop["default"] = param.Default
		}
		if len(param.Enum) > 0 {
			prop["enum"] = param.Enum
		}
		properties[param.Name] = prop
		if param.Required {
			required = append(required, param.Name)
		}
	}

	return cloud.OpenRouterTool{
		Type: "function",
		Function: cloud.OpenRouterFunction{
			Name:        t.Name,
			Description: t.GetShortDescription(),
			Parameters: map[string]interface{}{
				"type":       "object",
				"properties": properties,
				"required":   required,
			},
		},
	}
}

// resolveAgenticIterations turns a requested iteration budget into the value
// the loop will actually use.
//
// Zero means "unspecified", not "no iterations": a caller that omits the field
// gets the default rather than a loop that exits before its first step.
// Anything above the ceiling is clamped rather than rejected here, because the
// request validator has already refused out-of-range values — this is the
// belt to that suspenders, for internal callers that bypass validation.
func resolveAgenticIterations(requested int) int {
	if requested <= 0 {
		return AgenticDefaultMaxIterations
	}
	if requested > AgenticMaxIterationsCeiling {
		return AgenticMaxIterationsCeiling
	}
	return requested
}

func modelSupportsToolsEngineFirst(ctx context.Context, b backend.FullBackend, model string) (supported, known bool) {
	if b != nil {
		if sup, ok := llm.AskEngineCapability(ctx, b, model, llm.CapabilityTools); ok {
			return sup, true
		}
	}
	return tools.ToolSupport(model)
}

func installedToolsModels(ctx context.Context, b backend.FullBackend) []string {
	out := []string{}
	if b == nil {
		return out
	}
	models, err := b.ListModels(ctx)
	if err != nil {
		return out
	}
	for _, m := range models {
		name := strings.TrimSpace(m.Name)
		if name == "" {
			continue
		}
		if sup, _ := modelSupportsToolsEngineFirst(ctx, b, name); sup {
			out = append(out, name)
		}
	}
	return out
}

func codeToolIsolation(engine sandbox.EngineStatus, classification string) (runsOnHost bool, isolation string, useSandbox bool) {
	return codeToolIsolationForPosture(engine, classification, offline.IsOfflineMode())
}

func codeToolIsolationForPosture(engine sandbox.EngineStatus, classification string, airGapped bool) (runsOnHost bool, isolation string, useSandbox bool) {
	if engine != sandbox.EngineReachable {
		return tools.CodeInterpreterTool.RunsCodeOnHost, tools.CodeInterpreterTool.Isolation.String(), false
	}
	args, err := sandbox.SecurityArgsForClassification(classification)
	if err != nil {
		return tools.CodeInterpreterTool.RunsCodeOnHost, tools.CodeInterpreterTool.Isolation.String(), false
	}
	netMode := "none"
	if !airGapped {
		for i := 0; i+1 < len(args); i++ {
			if args[i] == "--network" {
				netMode = args[i+1]
				break
			}
		}
	}
	return false, fmt.Sprintf("container (network: %s, read-only root filesystem)", netMode), true
}

// applyCodeToolIsolation overlays runtime container isolation facts onto a
// CodeInterpreter approval prompt. When the code will run inside a read-only
// container rather than directly on the host, the per-call risk drops below
// Critical so a direct host run remains unmistakably the stronger warning (M6).
func applyCodeToolIsolation(prompt *toolPendingApprovalEvent, runsOnHost bool, isolation string, useSandbox bool) {
	if prompt == nil {
		return
	}
	prompt.RunsCodeOnHost = runsOnHost
	prompt.Isolation = isolation
	if useSandbox && !runsOnHost {
		prompt.RiskLevel = tools.RiskMedium.String()
	}
}

func extractCodeToolArgs(args map[string]interface{}) (code string, timeoutSec int) {
	if args == nil {
		return "", 60
	}
	code, _ = args["code"].(string)
	switch v := args["timeout"].(type) {
	case float64:
		timeoutSec = int(v)
	case int:
		timeoutSec = v
	default:
		timeoutSec = 60
	}
	return code, timeoutSec
}
