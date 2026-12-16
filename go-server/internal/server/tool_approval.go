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
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auditid"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/storage"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// TOOL APPROVAL HANDLER
//
// Feature 2: Agentic Tool Use — Tool Approval Endpoint
//
// For tools with Permission: PermissionAsk, the backend pauses and waits
// for approval from the user before execution.  The agentic loop calls
// ToolApprovalRegistry.RequestApproval() which blocks for up to 60 seconds.
// POST /v1/tools/approve delivers the approve/reject decision and unblocks
// the waiting goroutine.

// ToolApprovalRequest represents a tool approval/denial from the frontend.
type ToolApprovalRequest struct {
	// ToolCallID is the unique identifier for the pending tool call
	ToolCallID string `json:"tool_call_id"`

	// ToolName is the name of the tool being approved/denied
	ToolName string `json:"tool_name"`

	// Approved indicates whether the user approved the tool execution
	Approved bool `json:"approved"`

	// AlwaysAllow if true, marks this tool as always allowed for the session
	AlwaysAllow bool `json:"always_allow,omitempty"`
}

// ToolApprovalResponse confirms the approval was received.
type ToolApprovalResponse struct {
	// Status is "accepted" or "rejected"
	Status string `json:"status"`

	// ToolCallID echoes back the tool call ID
	ToolCallID string `json:"tool_call_id"`

	// Message provides additional context
	Message string `json:"message,omitempty"`
}

// approvalDecision carries the user's approve/reject decision to a waiting
// agentic goroutine.
type approvalDecision struct {
	Approved    bool
	AlwaysAllow bool
	PolicyMode  storage.ToolApprovalMode
}

// pendingApproval is one tool call awaiting a human answer.
//
// The tool name is recorded here, at the moment the agentic loop asks, rather
// than trusted from the HTTP request. P0-77: the handler used to act on the
// caller-supplied `tool_name` without ever comparing it to the call actually
// pending, so a dialog raised for `Read` could be answered with `Bash`.
type pendingApproval struct {
	ch           chan approvalDecision
	toolName     string
	userID       string
	allowsByMode func(storage.ToolApprovalMode) bool
}

// ToolApprovalRegistry is a thread-safe registry of pending tool call approvals.
// The agentic loop calls RequestApproval to pause; the HTTP handler calls
// Deliver to unblock it.
type ToolApprovalRegistry struct {
	mu      sync.Mutex
	pending map[string]pendingApproval
}

// NewToolApprovalRegistry returns an initialized registry.
func NewToolApprovalRegistry() *ToolApprovalRegistry {
	return &ToolApprovalRegistry{
		pending: make(map[string]pendingApproval),
	}
}

// ApprovalWindow is how long RequestApproval waits before auto-rejecting.
//
// FINISH.md P3-93: this was a literal 60 * time.Second inside the select, and
// the desktop dialog showed no countdown -- so a prompt whose window had
// already closed sat on screen looking live, and clicking Approve after it
// answered a call that was no longer pending. The UI cannot render a deadline
// it is not told, and it must not hardcode a copy of this number: two
// constants for one timeout is how the countdown and the timeout drift apart.
// It travels to the client on the tool_pending_approval event instead.
const ApprovalWindow = 60 * time.Second

// RequestApproval blocks until the user delivers a decision for toolCallID,
// or until the 60-second timeout expires (auto-reject).
// Returns true if approved, false if rejected or timed out.
//
// toolName is the tool the dialog is being raised for. It is what Deliver
// matches an incoming answer against.
//
// P0-364: the wait itself now lives in requestApprovalWithOutcome
// (codemode_approval.go), which Code Mode needs because it has to tell a
// rejection from an expiry in the sentence it shows the user. This is the same
// select, called with a context that never ends -- the agentic loop's SSE
// writer is what notices a client going away, not this wait -- and it collapses
// the four outcomes back to the two booleans this caller reads. One
// implementation, two callers: a second copy of a 60-second deny-by-default
// timeout is exactly the kind of duplicate that drifts (P1-17).
func (r *ToolApprovalRegistry) RequestApproval(toolCallID, toolName string) (approved bool, alwaysAllow bool) {
	outcome, always := r.requestApprovalWithOutcome(context.Background(), toolCallID, toolName)
	// Rejected, expired and abandoned all mean the same thing here, and that
	// thing is NO. `always` is passed through UNCHANGED on every one of them:
	// the caller hands both to grantAlwaysAllow, which is the only site allowed
	// to refuse a grant, and which refuses this one because approved is false.
	// Returning `false` for it here would be a second copy of that rule.
	return outcome == codeModeAskApproved, always
}

// deliveryResult says what happened to an answer, so the HTTP handler can
// report a refusal instead of a success it did not perform.
type deliveryResult int

const (
	// deliveryOK means a waiting goroutine received the decision.
	deliveryOK deliveryResult = iota

	// deliveryNoPendingCall means nothing was waiting for this ID: the dialog
	// expired, the run ended, or the ID was invented.
	deliveryNoPendingCall

	// deliveryToolMismatch means the answer named a different tool than the
	// pending call. This is the confused-deputy case, and it is refused.
	deliveryToolMismatch
)

// Deliver sends the user's decision to a waiting RequestApproval call.
//
// toolName, when non-empty, must match the tool the pending call was raised
// for. An answer that names a different tool is refused rather than applied to
// whatever happens to be pending.
func (r *ToolApprovalRegistry) Deliver(toolCallID, toolName string, decision approvalDecision) deliveryResult {
	r.mu.Lock()
	p, ok := r.pending[toolCallID]
	r.mu.Unlock()

	if !ok {
		return deliveryNoPendingCall
	}
	if toolName != "" && toolName != p.toolName {
		return deliveryToolMismatch
	}

	select {
	case p.ch <- decision:
		return deliveryOK
	default:
		// Channel already has a decision (race between timeout and delivery).
		return deliveryNoPendingCall
	}
}

// toolAlwaysAllowGrantedEvent is the SSE payload for tool_always_allow_granted.
//
// P0-92: "Always Allow" was two words with no stated scope, no stated duration
// and no way to find the grant afterwards. This event is the statement. It is
// emitted at the moment the grant is recorded, with the values the backend
// actually applied — not the ones the client asked for.
type toolAlwaysAllowGrantedEvent struct {
	ToolName   string `json:"tool_name"`
	ToolCallID string `json:"tool_call_id"`
	SessionID  string `json:"session_id"`
	GrantedAt  string `json:"granted_at"`
	ExpiresAt  string `json:"expires_at"`
	Scope      string `json:"scope"`
	Summary    string `json:"summary"`
}

// grantAlwaysAllow records the standing permission a user asked for when they
// approved a tool call, and returns an event stating what was actually granted.
//
// It is the ONLY place in the server that mints an always-allow grant, and it
// refuses on every path that is not "a human approved this specific, pending
// call":
//
//   - approved must be true. P0-77's core defect was that a denial carrying
//     always_allow granted the permission; here a denial returns false.
//   - callID must name the pending call the answer came back on, and it is the
//     loop's own callID, never a caller-supplied string.
//   - toolName is the tool the loop is about to run, never a caller-supplied
//     string.
//   - sessionID scopes the grant to this agentic run.
//
// The second return value is false when nothing was granted.
func grantAlwaysAllow(registry *tools.Registry, sessionID, toolName, callID string, approved, alwaysAllow bool) (toolAlwaysAllowGrantedEvent, bool) {
	if !alwaysAllow {
		return toolAlwaysAllowGrantedEvent{}, false
	}
	if !approved {
		// A denial grants nothing. Logged because a client that sends this
		// combination is either confused or probing.
		log.Printf("TOOL_ALWAYS_ALLOW_REFUSED | reason=denied tool=%s call_id=%s", toolName, callID)
		return toolAlwaysAllowGrantedEvent{}, false
	}
	if registry == nil {
		log.Printf("TOOL_ALWAYS_ALLOW_REFUSED | reason=no_registry tool=%s call_id=%s", toolName, callID)
		return toolAlwaysAllowGrantedEvent{}, false
	}

	g, err := registry.GrantAlwaysAllow(sessionID, toolName, callID, tools.DefaultAlwaysAllowTTL)
	if err != nil {
		log.Printf("TOOL_ALWAYS_ALLOW_REFUSED | reason=%v tool=%s call_id=%s", err, toolName, callID)
		return toolAlwaysAllowGrantedEvent{}, false
	}

	log.Printf("TOOL_ALWAYS_ALLOW_GRANTED | tool=%s call_id=%s session=%s expires=%s",
		g.ToolName, g.CallID, g.SessionID, g.ExpiresAt.UTC().Format(time.RFC3339))

	return toolAlwaysAllowGrantedEvent{
		ToolName:   g.ToolName,
		ToolCallID: g.CallID,
		SessionID:  g.SessionID,
		GrantedAt:  g.GrantedAt.UTC().Format(time.RFC3339),
		ExpiresAt:  g.ExpiresAt.UTC().Format(time.RFC3339),
		Scope:      "this agentic run only",
		Summary: fmt.Sprintf("%s will run without asking for the rest of this run, until %s. "+
			"It applies to no other conversation. Revoke it at any time from the tool permissions list.",
			g.ToolName, g.ExpiresAt.UTC().Format(time.RFC3339)),
	}, true
}

// PendingToolName returns the tool a pending call was raised for, and whether
// such a call exists.
func (r *ToolApprovalRegistry) PendingToolName(toolCallID string) (string, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, ok := r.pending[toolCallID]
	return p.toolName, ok
}

type pendingCandidate struct {
	callID string
	entry  pendingApproval
}

// ResolveForPolicyChange re-evaluates currently waiting approvals belonging to
// userID (or single-owner Code Mode asks with empty userID) when the user saves
// a new tool approval mode, immediately approving those calls that the new mode
// would have allowed without prompting.
func (r *ToolApprovalRegistry) ResolveForPolicyChange(userID string, mode storage.ToolApprovalMode) []string {
	if r == nil || mode == storage.ToolApprovalModeAsk {
		return nil
	}

	r.mu.Lock()
	candidates := make([]pendingCandidate, 0, len(r.pending))
	for callID, entry := range r.pending {
		if entry.allowsByMode == nil {
			continue
		}
		if entry.userID != "" && entry.userID != userID {
			continue
		}
		candidates = append(candidates, pendingCandidate{callID: callID, entry: entry})
	}
	r.mu.Unlock()

	var resolved []string
	for _, c := range candidates {
		if !c.entry.allowsByMode(mode) {
			continue
		}
		select {
		case c.entry.ch <- approvalDecision{Approved: true, PolicyMode: mode}:
			resolved = append(resolved, c.callID)
		default:
		}
	}
	sort.Strings(resolved)
	return resolved
}

// PendingCount returns the number of tool calls currently awaiting approval.
// Exposed for observability/testing.
func (r *ToolApprovalRegistry) PendingCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.pending)
}

// CHANNEL REGISTRY (Wave 9 T9-2)
//
// A general-purpose registry that maps string IDs to boolean result channels.
// Provides blocking Wait/Deliver semantics with a 60-second timeout and
// automatic cleanup on completion.

// ChannelRegistry is a thread-safe registry mapping string IDs to boolean
// result channels. It provides blocking request/deliver semantics with
// automatic 60-second timeout and cleanup on completion.
type ChannelRegistry struct {
	mu      sync.Mutex
	pending map[string]chan bool
}

// NewChannelRegistry returns an initialized ChannelRegistry.
func NewChannelRegistry() *ChannelRegistry {
	return &ChannelRegistry{
		pending: make(map[string]chan bool),
	}
}

// Wait registers a channel for the given ID and blocks until a result is
// delivered or the 60-second timeout expires. Returns false on timeout.
// The channel is cleaned up after completion regardless of outcome.
func (r *ChannelRegistry) Wait(id string) bool {
	ch := make(chan bool, 1)

	r.mu.Lock()
	r.pending[id] = ch
	r.mu.Unlock()

	defer func() {
		r.mu.Lock()
		delete(r.pending, id)
		r.mu.Unlock()
	}()

	select {
	case result := <-ch:
		return result
	case <-time.After(60 * time.Second):
		return false
	}
}

// Deliver sends a result to a waiting goroutine for the given ID.
// Returns true if the result was delivered, false if no goroutine is waiting.
func (r *ChannelRegistry) Deliver(id string, result bool) bool {
	r.mu.Lock()
	ch, ok := r.pending[id]
	r.mu.Unlock()

	if !ok {
		return false
	}

	select {
	case ch <- result:
		return true
	default:
		return false
	}
}

// PendingCount returns the number of IDs currently awaiting results.
func (r *ChannelRegistry) PendingCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.pending)
}

// handleToolApprove handles POST /v1/tools/approve.
func (s *Server) handleToolApprove(w http.ResponseWriter, r *http.Request) {
	// IL5: Limit request body size
	r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBodySize)

	var req ToolApprovalRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Request body must be valid JSON: " + err.Error(),
			Instance: r.URL.Path,
		})
		return
	}

	// P0-77: this handler grants nothing.
	//
	// It used to. The first thing it did was
	//
	//	if req.AlwaysAllow && req.ToolName != "" { registry.SetAlwaysAllow(...) }
	//
	// which never looked at req.Approved, never looked for a pending call with
	// req.ToolCallID, and never compared req.ToolName to the tool that call was
	// raised for. So a DENIAL carrying always_allow granted the permission, and
	// so did a request naming a tool call that had never existed. The lookup
	// twenty lines further down produced a message string, not a refusal.
	//
	// The grant now happens in the agentic loop, on the far side of
	// RequestApproval — the one place that is holding a real pending call, knows
	// which tool it is for, knows whether the human said yes, and knows which
	// run it belongs to (the grant's scope). This handler's only job is to
	// deliver the answer to that loop.
	//
	// Nothing is delivered without a pending call, so an answer to a dialog that
	// expired is a refusal rather than a 200 that quietly granted a permanent
	// permission.
	if req.ToolCallID == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "tool_call_id is required: an approval must name the tool call it answers",
			Instance: r.URL.Path,
		})
		return
	}

	s.mu.RLock()
	reg := s.toolApprovalRegistry
	s.mu.RUnlock()

	if reg == nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Approval Unavailable",
			Status:   http.StatusServiceUnavailable,
			Detail:   "This server has no tool approval registry; no tool call can be pending.",
			Instance: r.URL.Path,
		})
		return
	}

	switch reg.Deliver(req.ToolCallID, req.ToolName, approvalDecision{
		Approved:    req.Approved,
		AlwaysAllow: req.AlwaysAllow,
	}) {
	case deliveryNoPendingCall:
		s.writeProblem(w, &ProblemDetails{
			Type:   "about:blank",
			Title:  "No Pending Tool Call",
			Status: http.StatusConflict,
			Detail: "No tool call is awaiting approval under this tool_call_id. " +
				"It may have timed out or already been answered. Nothing was approved, " +
				"executed, or granted.",
			Instance: r.URL.Path,
		})
		return
	case deliveryToolMismatch:
		pendingName, _ := reg.PendingToolName(req.ToolCallID)
		log.Printf("TOOL_APPROVAL_TOOL_MISMATCH | call_id=%s claimed=%s pending=%s",
			req.ToolCallID, req.ToolName, pendingName)
		s.writeProblem(w, &ProblemDetails{
			Type:   "about:blank",
			Title:  "Tool Mismatch",
			Status: http.StatusConflict,
			Detail: "tool_name does not match the tool this call is pending for. " +
				"Nothing was approved, executed, or granted.",
			Instance: r.URL.Path,
		})
		return
	}

	status := "accepted"
	message := "Approval delivered"
	if !req.Approved {
		status = "rejected"
		message = "Rejection delivered"
		if req.AlwaysAllow {
			// Saying "no" and "always" in the same breath is not a grant. Say so.
			message += " (always_allow ignored: a denial grants nothing)"
		}
	}

	s.writeJSON(w, http.StatusOK, ToolApprovalResponse{
		Status:     status,
		ToolCallID: req.ToolCallID,
		Message:    message,
	})
}

// W6: PER-USER PERSISTENT TOOL APPROVAL MODE

// ToolApprovalModeRequest updates the caller's standing tool approval policy.
type ToolApprovalModeRequest struct {
	ToolApprovalMode string `json:"tool_approval_mode"`
}

// ToolApprovalModeResponse reports the caller's standing tool approval policy.
type ToolApprovalModeResponse struct {
	ToolApprovalMode    string   `json:"tool_approval_mode"`
	ResolvedToolCallIDs []string `json:"resolved_tool_call_ids,omitempty"`
}

type toolPolicyDecision int

const (
	policyAlreadyAuto toolPolicyDecision = iota
	policyNeedsHumanPrompt
	policyApprovedByMode
	policyDenied
)

func (s *Server) ensureToolSettingsStore() (*storage.ToolSettingsStore, error) {
	s.mu.RLock()
	store := s.toolSettingsStore
	s.mu.RUnlock()
	if store != nil {
		return store, nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.toolSettingsStore != nil {
		return s.toolSettingsStore, nil
	}
	created, err := storage.NewToolSettingsStore()
	if err != nil {
		return nil, err
	}
	s.toolSettingsStore = created
	return created, nil
}

func (s *Server) userToolApprovalMode(r *http.Request) storage.ToolApprovalMode {
	store, err := s.ensureToolSettingsStore()
	if err != nil || store == nil {
		return storage.ToolApprovalModeAsk
	}
	mode, err := store.GetApprovalMode(getUserID(r))
	if err != nil {
		return storage.ToolApprovalModeAsk
	}
	return mode
}

// handleGetToolApprovalMode handles GET /v1/tools/approval-mode.
func (s *Server) handleGetToolApprovalMode(w http.ResponseWriter, r *http.Request) {
	mode := s.userToolApprovalMode(r)
	s.writeJSON(w, http.StatusOK, ToolApprovalModeResponse{
		ToolApprovalMode: string(mode),
	})
}

// handlePutToolApprovalMode handles PUT /v1/tools/approval-mode.
func (s *Server) handlePutToolApprovalMode(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBodySize)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()

	var req ToolApprovalModeRequest
	if err := dec.Decode(&req); err != nil {
		s.writeProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	mode, err := storage.ParseToolApprovalMode(req.ToolApprovalMode)
	if err != nil {
		s.writeProblem(w, ProblemValidationInvalidParameter("tool_approval_mode", err.Error()))
		return
	}

	store, err := s.ensureToolSettingsStore()
	if err != nil {
		s.writeProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	userID := getUserID(r)
	if err := store.SetApprovalMode(userID, mode); err != nil {
		s.writeProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	log.Printf("[AUDIT] tool_approval_mode_update | user=%s mode=%s", sanitizeLogValue(userID), mode)
	_ = auditid.LogUserEvent(userID, "", "TOOL_APPROVAL_MODE_UPDATE", map[string]string{
		"tool_approval_mode": string(mode),
	})

	s.mu.RLock()
	approvalReg := s.toolApprovalRegistry
	s.mu.RUnlock()
	var resolvedIDs []string
	if approvalReg != nil {
		resolvedIDs = approvalReg.ResolveForPolicyChange(userID, mode)
	}

	s.writeJSON(w, http.StatusOK, ToolApprovalModeResponse{
		ToolApprovalMode:    string(mode),
		ResolvedToolCallIDs: resolvedIDs,
	})
}

// evaluateToolApprovalPolicy decides at the single agentic approval gate whether
// a tool call runs automatically, prompts the user, is policy-approved under
// W6's per-user mode, or must remain denied.
//
// Invariants (FIX_MAP_PART2.md W6):
//   - PermissionNever and path-traversal / PermissionFunc denials ALWAYS return
//     policyDenied, even when mode == "all".
//   - Executor.SetAutoApproveLevel remains capped at PermissionAuto (P0-34),
//     and no process-wide grant is minted (P0-77).
//   - "sandboxed" skips the prompt ONLY for CodeInterpreter when container
//     isolation is used (!codeRunsOnHost && useCodeSandbox) and for workspace
//     file tools (Read, Write, Edit, Glob, Grep) targeting non-sensitive paths
//     inside workDir. Host execution (Bash, host-fallback CodeInterpreter) and
//     network tools still prompt.
func evaluateToolApprovalPolicy(
	registry *tools.Registry,
	sessionID string,
	mode storage.ToolApprovalMode,
	toolName string,
	params map[string]interface{},
	workDir string,
	isCodeTool bool,
	useCodeSandbox bool,
	codeRunsOnHost bool,
) toolPolicyDecision {
	if registry == nil {
		return policyNeedsHumanPrompt
	}

	perm := registry.GetPermissionInSession(sessionID, toolName, params)
	if perm >= tools.PermissionNever {
		return policyDenied
	}

	if hasPathDenial(toolName, params) {
		return policyDenied
	}

	if perm < tools.PermissionAsk {
		return policyAlreadyAuto
	}

	switch mode {
	case storage.ToolApprovalModeAll:
		return policyApprovedByMode

	case storage.ToolApprovalModeSandboxed:
		if isCodeTool {
			if useCodeSandbox && !codeRunsOnHost {
				return policyApprovedByMode
			}
			return policyNeedsHumanPrompt
		}
		regTool := registry.Get(toolName)
		if regTool == nil || regTool.RunsCodeOnHost || regTool.NetworkEgress {
			return policyNeedsHumanPrompt
		}
		if isWorkspaceConfinedFileTool(toolName, params, workDir) {
			return policyApprovedByMode
		}
		return policyNeedsHumanPrompt

	default:
		return policyNeedsHumanPrompt
	}
}

func extractFileToolPath(toolName string, params map[string]interface{}) (string, bool) {
	switch toolName {
	case tools.ReadTool.Name, tools.WriteTool.Name, tools.EditTool.Name:
		raw, _ := params["file_path"].(string)
		return strings.TrimSpace(raw), true
	case tools.GlobTool.Name, tools.GrepTool.Name:
		raw, _ := params["path"].(string)
		return strings.TrimSpace(raw), true
	default:
		return "", false
	}
}

func hasPathDenial(toolName string, params map[string]interface{}) bool {
	target, isFileTool := extractFileToolPath(toolName, params)
	if !isFileTool || target == "" {
		return false
	}
	for _, seg := range strings.FieldsFunc(filepath.ToSlash(target), func(r rune) bool { return r == '/' }) {
		if seg == ".." {
			return true
		}
	}
	if _, err := tools.ValidatePathSecure(target); err != nil {
		return true
	}
	return false
}

func isWorkspaceConfinedFileTool(toolName string, params map[string]interface{}, workDir string) bool {
	target, isFileTool := extractFileToolPath(toolName, params)
	if !isFileTool {
		return false
	}
	cleanWorkDir := strings.TrimSpace(workDir)
	if cleanWorkDir == "" {
		return false
	}
	absWorkDir, err := tools.ValidatePathSecure(cleanWorkDir)
	if err != nil {
		return false
	}

	if target == "" || target == "." {
		return (toolName == tools.GlobTool.Name || toolName == tools.GrepTool.Name) &&
			tools.GetPermissionForPath(absWorkDir) == tools.PermissionAuto
	}

	candidate := target
	if !filepath.IsAbs(candidate) {
		candidate = filepath.Join(absWorkDir, candidate)
	}
	absTarget, err := tools.ValidatePathSecure(candidate)
	if err != nil {
		return false
	}

	rel, err := filepath.Rel(absWorkDir, absTarget)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return false
	}

	return tools.GetPermissionForPath(absTarget) == tools.PermissionAuto
}
