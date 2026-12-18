// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/research"
	"github.com/thornveil-ai/rigrun/internal/router"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

// RESEARCH MODE HANDLER
//
// Handles research_mode=true requests by running the multi-step research
// pipeline and streaming progress events via SSE.
//
// Event sequence:
//   routing_info -> research_start -> research_plan -> research_progress (×N)
//   -> research_complete -> content_delta (×N) -> content_stop -> [DONE]

func (s *Server) handleResearchMode(w http.ResponseWriter, r *http.Request, req ChatCompletionRequest) {
	ctx := r.Context()
	// P0-260: minted before the SSE stream is committed, so a mint failure is a
	// status code rather than a truncated stream.
	responseID, idErr := generateResponseID()
	if idErr != nil {
		s.writeError(w, http.StatusServiceUnavailable,
			"the system entropy source failed, so no response identifier could be minted; the request was not served")
		return
	}
	created := time.Now().Unix()

	// Extract the user's query (last user message).
	var userQuery string
	for i := len(req.Messages) - 1; i >= 0; i-- {
		if req.Messages[i].Role == "user" {
			userQuery = req.Messages[i].Content
			break
		}
	}
	if userQuery == "" {
		s.writeError(w, http.StatusBadRequest, "No user message found for research")
		return
	}

	// Strip "Research:" prefix that the frontend may prepend.
	for _, prefix := range []string{"Research: ", "Research:", "Deep Research: ", "Deep Research:"} {
		if strings.HasPrefix(userQuery, prefix) {
			userQuery = strings.TrimSpace(userQuery[len(prefix):])
			break
		}
	}

	// Resolve attached file content and prepend to user query.
	// This allows research mode to read uploaded documents (e.g. research requests).
	if len(req.FileIDs) > 0 {
		fileContent := s.resolveFileContent(req.FileIDs, getUserID(r))
		if fileContent != "" {
			userQuery = fileContent + "\n\n" + userQuery
			log.Printf("[research-handler] prepended %d chars of file content from %d files",
				len(fileContent), len(req.FileIDs))
		}
	}

	// Classification enforcement (NIST AC-4) — a decision, not a log line.
	//
	// P0-84: this block used to be `if classification >= CUI { log.Printf("...
	// forced=local") }` with no return, no tier change and no block. Execution
	// fell straight through to the pipeline and out to the external search
	// providers, while the audit trail recorded an enforcement that never
	// happened. An audit record asserting an action the code did not take is
	// worse than no record at all.
	//
	// There is nothing to downgrade TO. Every step of the research pipeline is
	// an external web search (research.DefaultPipeline -> SearxNG/Brave/DDG), so
	// "forced=local" was never an available posture. CUI and above is therefore
	// refused outright, here — before the pipeline starts, before the SSE
	// headers are written, while a real status code is still possible.
	//
	// Detection runs over userQuery as well as req.Messages: the attached-file
	// content was prepended into userQuery just above and is exactly the
	// content most likely to carry a marker. Scanning only req.Messages, as this
	// did, misses the entire document.
	headerClassification := r.Header.Get("X-Classification")
	classificationInputs := make([]ChatMessage, 0, len(req.Messages)+1)
	classificationInputs = append(classificationInputs, req.Messages...)
	classificationInputs = append(classificationInputs, ChatMessage{Role: "user", Content: userQuery})
	classification := s.detectClassification(classificationInputs, headerClassification)

	if allowed, reason := webSearchEgressAllowed(classification); !allowed {
		log.Printf("RESEARCH_BLOCKED | reason=%s classification=%s", reason, classification.String())
		// RFC 7807, not writeError's {"error":{...}} envelope -- see the note on
		// the offline refusal below. Same reason, same fix.
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			// No Title. It restated the Detail -- refusalText renders
			// "title. detail" -- and a sentence in Go reaches no locale file,
			// which is what i18n-gate is for. The Type carries the meaning and
			// the renderer keys its remedy off it.
			Type:   "urn:rigrun:error:authorization:classification_block",
			Status: http.StatusForbidden,
			Detail: fmt.Sprintf(
				"Research mode is unavailable for %s content: every step of the research pipeline is an external web search, and this content may not leave the machine (NIST AC-4).",
				classification.String()),
			Instance: r.URL.Path,
		})
		return
	}

	// SC-7: same argument for the offline posture. The composer auto-enables Web
	// Search when Research is turned on, and research mode never consulted
	// paranoid mode at all, so an offline box still reached Brave.
	if s.paranoidMode.Load() {
		log.Printf("RESEARCH_BLOCKED | reason=%s", routingReasonParanoidMode)
		// RFC 7807, NOT s.writeError.
		//
		// This sentence is correct and it never reached anyone. writeError emits
		// the OpenAI-style {"error":{"message","type","code"}} envelope;
		// packages/network's SSE client reads a 7807 body and otherwise attaches
		// problem:null, parseServerRefusal needs a top-level `type` and `status`
		// and finds neither, and describeChatFailure then falls through to its
		// readiness diagnosis -- which is written for a model-server fault. So a
		// user who pressed Research on an air-gapped box was told "The model
		// server ... is connected and lists 5 models, so this is not a
		// missing-model problem", and went to check an Ollama that was fine.
		// Confident about the wrong component, which is P0-1639's lesson.
		//
		// The type is one the renderer ALREADY knows: P3-320's table maps
		// routing:paranoid_mode to the privacy tab with retry:false, which is
		// exactly right -- a posture is not something a second press changes.
		// Nothing new is invented; research was writing in an envelope nothing
		// downstream reads.
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			// No Title -- see the note on the classification refusal above.
			Type:     "urn:rigrun:error:routing:paranoid_mode",
			Status:   http.StatusForbidden,
			Detail:   "Research needs the internet: every step is a web search. Air-gapped mode is on, so nothing was sent.",
			Instance: r.URL.Path,
		})
		return
	}

	// Set SSE headers.
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("X-Routing-Tier", "local")
	w.Header().Set("X-Routing-Reason", "research_mode")

	flusher, ok := w.(http.Flusher)
	if !ok {
		s.writeError(w, http.StatusInternalServerError, "Streaming not supported")
		return
	}

	// P0-202: take this stream off the ABSOLUTE http.Server.WriteTimeout.
	//
	// Research mode had every OTHER liveness mechanism -- a 15s heartbeat event,
	// touchStream on each beat, and a 20-minute idle watchdog on the pipeline --
	// and none of them moves an absolute deadline, so a research run was cut off
	// at a flat 300 seconds regardless. The 20-minute budget above described
	// work the transport would never allow to finish, which is the exact
	// sentence sse_deadline.go was written to stop being true.
	beginSSEStream(w, "research")

	// Send routing_info event.
	//
	// P0-104: the tier is router.TierLocal.String(), not the string literal
	// "local" that used to be here. Research mode was the ONE path in the
	// product that spelled a tier in lowercase, and it did not matter while
	// routing_info fed nothing but a toast. It matters now: the desktop records
	// the reported tier with the message, and the server validates that value
	// against chat.ValidMessageTiers, which is router.Tier's own vocabulary and
	// matches exactly. A lowercase "local" would have been refused, and the
	// refusal would have lost the whole persisted research turn rather than
	// just its tier badge.
	routingData, _ := json.Marshal(map[string]interface{}{
		"tier":            router.TierLocal.String(),
		"reason":          "research_mode",
		"override":        false,
		"requested_model": req.Model,
	})
	if _, err := fmt.Fprintf(w, "event: routing_info\ndata: %s\n\n", routingData); err != nil {
		log.Printf("[research-handler] SSE routing_info write failed: %v", err)
		return
	}
	flusher.Flush()

	// Create progress channel and pipeline.
	progressCh := make(chan research.ProgressEvent, 50)

	pipeline := research.DefaultPipeline(progressCh)

	// P3-197: the classification computed above travels INTO the pipeline.
	//
	// The AC-4 refusal a few lines up is real and stays, but it lives here and
	// the sockets live in internal/research, and nothing carried the marking
	// across that gap: every provider read it off the context, and an absent
	// one reads as UNCLASSIFIED. Setting it makes the refusal and the socket
	// agree, and makes a future caller that forgets refuse rather than send --
	// SearchAll now requires this field.
	pipeline.Search.Classification = classification.String()

	// P3-171: honour the depth the user chose. Before this, every research
	// request -- including a single-fact lookup -- was planned at "deep" and
	// run against the full three-wave budget, and there was no control anywhere
	// in the UI to say otherwise.
	//
	// SetDepth moves the strategy prompt AND the wave budget together; setting
	// either alone produces a plan and a searcher that disagree about how much
	// work this is.
	depth := research.NormaliseDepth(req.ResearchDepth)
	if req.ResearchDepth != "" && depth != req.ResearchDepth {
		log.Printf("[research-handler] unrecognised research_depth %q; using %q", req.ResearchDepth, depth)
	}
	pipeline.SetDepth(depth)
	log.Printf("RESEARCH_DEPTH | depth=%s max_waves=%d wave1_queries=%d multi_wave=%v multi_pass=%v",
		depth, pipeline.Wave.MaxWaves, pipeline.Wave.Wave1Queries, pipeline.EnableMultiWave, pipeline.EnableMultiPass)

	// Pass the user's selected model so the pipeline can use it directly
	// instead of swapping to a different model and thrashing VRAM.
	pipeline.PreferredModel = req.Model

	// Route every LLM call in the research pipeline through the server's active
	// backend (vLLM / llama.cpp OpenAI-compatible, or Ollama). Without this the
	// pipeline falls back to its legacy Ollama-native /api/chat path on port
	// 11434, which is dead after the vLLM migration — silently degrading the
	// plan, digests, and report to keyword-template fallbacks.
	s.mu.RLock()
	b := s.backend
	s.mu.RUnlock()

	isOllama := false
	if b != nil {
		isOllama = b.Type() == backend.BackendOllama

		// Backend-agnostic chat injection (returns assistant message content).
		pipeline.Chat = func(ctx context.Context, model string, messages []llm.Message, opts *llm.Options, format string) (string, error) {
			resp, err := b.ChatWithFormat(ctx, model, messages, opts, format)
			if err != nil {
				return "", err
			}
			if resp == nil {
				return "", fmt.Errorf("backend returned nil chat response")
			}
			return resp.Message.Content, nil
		}

		if isOllama {
			// Ollama: keep the legacy URL path available for unload/ps calls.
			if adapter, ok := b.(*backend.OllamaAdapter); ok {
				pipeline.OllamaURL = adapter.Inner().GetBaseURL()
			}
			// "auto" is the desktop's routing sentinel, not an installed
			// model. Left as it was, the pipeline found no preferred model
			// and took whichever model happened to be loaded, which on a
			// fresh start is the 4B classifier this server warms up itself:
			// the report was then written by that model instead of the one
			// chat would have used. Resolve it the way chat does.
			pipeline.PreferredModel = researchPreferredModel(ctx, b, req.Model)
		} else {
			// vLLM / llama.cpp serve one model — use it for every pipeline role
			// so we never request an Ollama-style tag (e.g. gemma4:e4b) the
			// backend doesn't have. "auto" is the desktop's routing sentinel, not a real
			// model id, so resolve it (and the empty case) to the served default.
			model := req.Model
			if model == "" || strings.EqualFold(model, "auto") {
				model = b.GetDefaultModel()
			}
			pipeline.PreferredModel = model
			pipeline.PlanningModel = model
			pipeline.ReportModel = model
			pipeline.ProseModel = model
			pipeline.DigestModel = model
		}
	}

	// Ollama-only: adapt pipeline models to whatever is actually installed,
	// preferring the user's already-loaded model to avoid VRAM thrashing. This
	// queries Ollama-native /api/tags + /api/ps, so skip it for other backends.
	if isOllama {
		if err := pipeline.AdaptModelsToAvailable(ctx); err != nil {
			log.Printf("[research-handler] model adaptation failed (using defaults): %v", err)
		}
	}

	// Run pipeline in goroutine, stream progress events from main goroutine.
	// Use a detached context so the pipeline keeps running even if the SSE
	// client disconnects temporarily. The pipeline has its own internal
	// timeouts (900s per Ollama call). This prevents premature cancellation
	// when the frontend safety timeout fires before the pipeline finishes.
	type pipelineResult struct {
		report *research.Report
		err    error
	}
	resultCh := make(chan pipelineResult, 1)

	// Intentionally DETACHED from r.Context() (the SSE client's own timeout must
	// not kill report generation) and given NO absolute deadline: a top-tier
	// deep run may legitimately take a long time and should always be allowed to
	// finish. Instead of a fixed budget we use an IDLE watchdog — the pipeline is
	// cancelled only if it makes zero progress for a long stretch (genuinely
	// stalled), so long runs complete while a hung goroutine still gets reaped.
	// The watchdog is reset on every pipeline progress event (see loop below).
	pipelineCtx, pipelineCancel := context.WithCancel(context.Background())

	const researchIdleTimeout = 20 * time.Minute
	idle := time.NewTimer(researchIdleTimeout)
	defer idle.Stop()
	go func() {
		select {
		case <-idle.C:
			log.Printf("[research-handler] no pipeline progress for %s — cancelling stalled research", researchIdleTimeout)
			pipelineCancel()
		case <-pipelineCtx.Done():
		}
	}()

	go func() {
		defer close(progressCh)
		defer pipelineCancel()
		report, err := pipeline.Run(pipelineCtx, userQuery)
		resultCh <- pipelineResult{report: report, err: err}
	}()

	// Stream progress events as SSE with heartbeats to keep the connection alive.
	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()

	progressDone := false
	for !progressDone {
		select {
		case event, ok := <-progressCh:
			if !ok {
				log.Printf("[research-handler] progressCh closed, exiting event loop")
				progressDone = true
				break
			}
			// Pipeline made progress — keep the idle watchdog from firing.
			idle.Reset(researchIdleTimeout)
			sseEventName := mapPhaseToSSEEvent(event.Phase)
			// FINISH.md P0-2667. This used to be
			// `if event.Data == nil { continue }`, under the comment "the frontend
			// expects valid JSON objects" -- locally correct, and it deleted
			// EXACTLY the five phase announcements, which are the only emit sites
			// in the pipeline with no Data. Each one marks the start of a phase
			// that emits nothing else until it finishes, so the product went
			// silent for 234.6 s of an 855.8 s run while the heartbeats kept
			// flowing: the socket looked alive and the feature looked stopped.
			if event.Data == nil {
				name, payload, ok := researchAnnouncementFrame(event)
				if !ok {
					continue
				}
				sseEventName = name
				event.Data = payload
			}
			if event.Phase == "complete" || event.Phase == "report" || event.Phase == "wave" {
				log.Printf("[research-handler] SSE event: %s (%s)", sseEventName, event.Status)
			}

			// Inject pdf_url and report_markdown into the complete event.
			if event.Phase == "complete" {
				if completeData, ok := event.Data.(research.CompleteData); ok {
					completeData.PDFURL = fmt.Sprintf("/research/pdf/%s", responseID)
					completeData.ResponseID = responseID
					event.Data = completeData
				}
			}

			data, err := json.Marshal(progressPayload(event))
			if err != nil {
				data = []byte(fmt.Sprintf(`{"status":"%s"}`, event.Status))
			}
			extendSSEDeadline(w)
			if _, werr := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", sseEventName, string(data)); werr != nil {
				log.Printf("[research-handler] SSE progress write failed: %v", werr)
				progressDone = true
				break
			}
			flusher.Flush()

		case <-heartbeat.C:
			// Keep SSE connection alive during long operations (digest, report generation).
			// Must be a proper SSE event (not a comment) so the frontend parser yields it.
			extendSSEDeadline(w)
			if _, err := fmt.Fprint(w, "event: heartbeat\ndata: {}\n\n"); err != nil {
				log.Printf("[research-handler] SSE heartbeat write failed: %v", err)
				progressDone = true
				break
			}
			flusher.Flush()
			// P1-8: research streams are registered now, so the idle reaper
			// applies to them. A research run is legitimately quiet for
			// minutes; this heartbeat is what says it is still alive.
			touchStream(r)

		case <-ctx.Done():
			log.Printf("[research-handler] context canceled: %v", ctx.Err())
			progressDone = true
		}
	}

	// Wait for pipeline result.
	log.Printf("[research-handler] waiting for pipeline result...")
	result := <-resultCh
	log.Printf("[research-handler] pipeline result received, err=%v", result.err)

	// P0-238: a nil error is not proof that a report exists.
	//
	// The reported incident is exactly this shape -- twelve minutes, 157
	// sources, five stages reported complete, `err=<nil>`, and
	// `persisted research report ... (0 chars markdown)`. The pipeline now
	// refuses to return an empty report at all (see research.ErrEmptyCompletion),
	// but the handler is the surface that MAKES THE CLAIM to the user, so it
	// checks the artefact it is about to advertise rather than trusting the
	// producer. A capability is proven by a completed round-trip or it is not
	// offered: no report, no "click the report panel".
	if result.err == nil && (result.report == nil || strings.TrimSpace(result.report.Content) == "") {
		sources, queries := 0, 0
		if result.report != nil {
			sources, queries = result.report.SourceCount, result.report.QueryCount
		}
		result.err = fmt.Errorf("the research pipeline finished without producing a report (%d sources, %d queries). The local model most likely returned no text for the report pass; try a larger or non-reasoning model for research", sources, queries)
		log.Printf("[research-handler] EMPTY REPORT REFUSED | sources=%d queries=%d — reporting as a failure rather than persisting a zero-byte artefact", sources, queries)
	}

	if result.err != nil {
		log.Printf("RESEARCH_ERROR | query=%s error=%v", truncateString(userQuery, 50), result.err)

		// FINISH.md P3-199. The desktop has always carried a research_error
		// handler -- it calls researchStore.setError and marks the message
		// metadata phase 'error' -- and nothing has ever emitted the event, so
		// none of that ran. A failed research run arrived as ordinary report
		// CONTENT reading "Research failed: ...", which renders as though the
		// research had succeeded and produced a report saying it failed. The
		// error state the client was built for stayed unreachable.
		//
		// The event is emitted BEFORE the content, and the content stays. A
		// consumer that does not know the event still sees exactly what it saw
		// before, so this adds a capability rather than moving one.
		if data, jerr := json.Marshal(map[string]string{
			"error": result.err.Error(),
		}); jerr == nil {
			if _, werr := fmt.Fprintf(w, "event: research_error\ndata: %s\n\n", string(data)); werr == nil {
				flusher.Flush()
			}
		}

		errorContent := fmt.Sprintf("Research failed: %v. Please try again.", result.err)
		s.streamReportContent(w, flusher, responseID, created, req.Model, errorContent)
		return
	}

	// Start PDF compilation in background.
	compilePDFAsync(responseID, result.report)

	// Index research report into RAG for future retrieval (T12-4).
	if s.ragPipeline != nil && result.report.Content != "" {
		sourceURLs := make([]string, len(result.report.Sources))
		for i, src := range result.report.Sources {
			sourceURLs[i] = src.URL
		}
		go func() {
			indexCtx, indexCancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer indexCancel()
			if err := s.ragPipeline.IndexResearchReport(indexCtx, userQuery, result.report.Content, sourceURLs, time.Now()); err != nil {
				log.Printf("[research-handler] RAG indexing failed: %v", err)
			}
		}()
	}

	log.Printf("RESEARCH_COMPLETE | query=%s sources=%d queries=%d time=%s pdf_id=%s",
		truncateString(userQuery, 50), result.report.SourceCount, result.report.QueryCount, result.report.TotalTime, responseID)
	recordNetworkCallAudit(
		r,
		responseID,
		"research_search",
		"fallback_chain",
		fmt.Sprintf("queries=%d sources=%d", result.report.QueryCount, result.report.SourceCount),
		true,
		"",
		result.report.TotalTime,
	)

	// Concise prose summary shown inline in chat (the full report lives in the panel).
	elapsed := result.report.TotalTime.Round(time.Second)
	prettyElapsed := fmt.Sprintf("%dm %02ds", int(elapsed.Minutes()), int(elapsed.Seconds())%60)
	if elapsed < time.Minute {
		prettyElapsed = fmt.Sprintf("%ds", int(elapsed.Seconds()))
	}
	summary := researchChatSummary(result.report, prettyElapsed)

	// DURABILITY (must run BEFORE any failable SSE write): persist the assistant
	// research message server-side so the report survives an SSE disconnect —
	// deep research routinely outlasts the browser stream, and a dropped client
	// makes the SSE writes below fail. The desktop defers this message to the
	// server (see conversationStore "RESEARCH-PERSIST") and rehydrates the panel
	// from metadata.research on load. Best-effort; never fails the response.
	persistedMsgID := s.persistResearchMessage(getUserID(r), req.ConversationID, responseID, userQuery, summary, result.report)

	// Send the report markdown as a dedicated SSE event so a still-connected
	// frontend stores it live. If the write fails the client is gone, but the
	// report is already durably persisted above — so just stop.
	reportSectionsTotal, reportSectionsFailed := result.report.SectionOutcome()
	reportCompleteData := research.CompleteData{
		Title:          result.report.Title,
		TotalSources:   result.report.SourceCount,
		TotalQueries:   result.report.QueryCount,
		ReportMarkdown: result.report.Content,
		PDFURL:         fmt.Sprintf("/research/pdf/%s", responseID),
		ResponseID:     responseID,
		MessageID:      persistedMsgID,
		// P0-470. The report markdown and the fact that it was built over
		// nothing travel in the SAME event. A client that gets the first
		// without the second is the client that rendered a refusal under
		// "read the full analysis".
		SectionsTotal:      reportSectionsTotal,
		SectionsFailed:     reportSectionsFailed,
		SynthesisStatus:    result.report.SynthesisStatus(),
		Verification:       result.report.Verification,
		VerificationStatus: verificationStatusOf(result.report),
	}
	reportJSON, err := json.Marshal(reportCompleteData)
	if err != nil {
		log.Printf("[research-handler] failed to marshal report data: %v", err)
		return
	}
	if _, err := fmt.Fprintf(w, "event: research_report\ndata: %s\n\n", string(reportJSON)); err != nil {
		log.Printf("[research-handler] SSE report write failed (client gone; report already persisted): %v", err)
		return
	}
	flusher.Flush()

	// Stream the prose summary so the live chat message isn't blank.
	s.streamReportContent(w, flusher, responseID, created, req.Model, summary)
}

// persistResearchMessage writes the completed research as an assistant message
// (prose summary + metadata.research payload) into the conversation via the chat
// service, so it is durable across SSE disconnects and reloads. The metadata
// shape mirrors the desktop's live payload (camelCase keys consumed by
// researchStore.hydrateFromMessageMetadata). No-op if the chat service or
// conversation id is unavailable; errors are logged, not returned.
func isPlaceholderResearchTitle(title string) bool {
	t := strings.ToLower(strings.TrimSpace(title))
	return t == "" || t == "new conversation" || t == "new chat" || t == "untitled" || t == "untitled conversation"
}

// isProvisionalResearchTitle reports whether title is either an untouched
// placeholder ("New conversation") or a BB8 provisional prefix derived from
// the opening words of the user's query — so background research completion
// can upgrade it to the generated report title without overwriting a manual
// user rename.
func isProvisionalResearchTitle(title, query string) bool {
	if isPlaceholderResearchTitle(title) {
		return true
	}
	trimmed := strings.TrimSpace(title)
	trimmed = strings.TrimSuffix(trimmed, "\u2026")
	trimmed = strings.TrimSuffix(trimmed, "...")
	trimmed = strings.TrimSpace(trimmed)
	normQuery := strings.Join(strings.Fields(strings.TrimSpace(query)), " ")
	if trimmed == "" || normQuery == "" {
		return false
	}
	return strings.HasPrefix(strings.ToLower(normQuery), strings.ToLower(trimmed))
}

func (s *Server) persistResearchMessage(userID, convID, responseID, query, summary string, report *research.Report) string {
	if s.chatService == nil || convID == "" || report == nil {
		return ""
	}

	researchMeta := buildResearchMetadata(responseID, query, report)

	metaJSON, err := json.Marshal(map[string]interface{}{"research": researchMeta})
	if err != nil {
		log.Printf("[research-handler] persist: marshal metadata failed: %v", err)
		return ""
	}

	// P0-238: never write a "go read the report" message with no report behind
	// it. This is the exact line that logged "(0 chars markdown)". The caller
	// already refuses an empty report, so reaching here means a new path grew;
	// it fails loudly instead of persisting the same lie a second time.
	if strings.TrimSpace(report.Content) == "" {
		log.Printf("[research-handler] persist REFUSED for conv %s: report markdown is empty (0 chars); nothing is stored and no completion message is written", convID)
		return ""
	}

	// V3: Attach the persisted assistant research message under the user's
	// research question rather than conv.RootID. Leaving ParentID nil caused
	// AddMessage to attach the assistant reply as a sibling of the user's
	// question under RootID and point root.ActiveChildID at the assistant reply,
	// hiding the user's question into an inactive branch when switching chats.
	var (
		parentID *string
		conv     *chat.Conversation
	)
	if loadedConv, msgs, getErr := s.chatService.GetConversation(userID, convID); getErr == nil && loadedConv != nil {
		conv = loadedConv
		// W1: Idempotency guard — if this research run (responseID) was already
		// persisted as an assistant message in this conversation, return its ID
		// instead of appending a duplicate sibling ("2 / 2").
		if responseID != "" {
			for i := len(msgs) - 1; i >= 0; i-- {
				if msgs[i].Role != chat.RoleAssistant || len(msgs[i].Metadata) == 0 {
					continue
				}
				var existingMeta struct {
					Research struct {
						ResponseID string `json:"responseId"`
					} `json:"research"`
				}
				if json.Unmarshal(msgs[i].Metadata, &existingMeta) == nil && existingMeta.Research.ResponseID == responseID {
					return msgs[i].ID
				}
			}
		}
		trimmedQuery := strings.TrimSpace(query)
		var fallbackUserID string
		for i := len(msgs) - 1; i >= 0; i-- {
			if msgs[i].Role != chat.RoleUser {
				continue
			}
			if fallbackUserID == "" {
				fallbackUserID = msgs[i].ID
			}
			if trimmedQuery != "" && strings.TrimSpace(msgs[i].Content.Text) == trimmedQuery {
				id := msgs[i].ID
				parentID = &id
				break
			}
		}
		if parentID == nil && fallbackUserID != "" {
			id := fallbackUserID
			parentID = &id
		}
		// If the user switched chats before the client's user-message POST
		// landed, backfill the user message first so the question stays visible.
		if parentID == nil && trimmedQuery != "" && conv.RootID != "" {
			if backfilled, addErr := s.chatService.AddMessage(userID, convID, chat.AddMessageRequest{
				Role:    chat.RoleUser,
				Content: chat.MessageContent{Type: "text", Text: trimmedQuery},
			}); addErr == nil && backfilled != nil {
				id := backfilled.ID
				parentID = &id
			}
		}
	}

	savedMsg, err := s.chatService.AddMessage(userID, convID, chat.AddMessageRequest{
		Role:     chat.RoleAssistant,
		ParentID: parentID,
		Content:  chat.MessageContent{Type: "text", Text: summary},
		Metadata: metaJSON,
	})
	if err != nil {
		log.Printf("[research-handler] persist: AddMessage failed for conv %s: %v", convID, err)
		return ""
	}

	// V3 + BB8: Update an untouched placeholder ("New conversation") or a BB8
	// provisional query-prefix title to the generated report title so background
	// research chats still get their proper report title without clobbering a
	// manual user rename.
	if conv != nil && isProvisionalResearchTitle(conv.Title, query) {
		newTitle := strings.TrimSpace(report.Title)
		if newTitle == "" {
			newTitle = strings.TrimSpace(query)
		}
		if runes := []rune(newTitle); len(runes) > 100 {
			newTitle = strings.TrimSpace(string(runes[:97])) + "..."
		}
		if newTitle != "" {
			if _, upErr := s.chatService.UpdateConversation(userID, convID, chat.UpdateConversationRequest{
				Title: &newTitle,
			}); upErr != nil {
				log.Printf("[research-handler] persist: UpdateConversation title failed for conv %s: %v", convID, upErr)
			}
		}
	}

	log.Printf("[research-handler] persisted research report to conversation %s (%d chars markdown)", convID, len(report.Content))
	if savedMsg != nil {
		return savedMsg.ID
	}
	return ""
}

// buildResearchMetadata renders a finished report into the metadata.research
// payload the desktop's researchStore.hydrateFromMessageMetadata reads.
//
// P3-89. This used to write twelve fields and drop nine that the client hydrate
// explicitly looks for -- followUpQuestions, sourceCredibility, digests,
// subTopics, waves, domainCounts, queriesCompleted, plan -- so reopening a
// research conversation after a restart lost the sub-agent cards, the wave
// breakdown, the digests, the domain chart and the credibility sort. The
// pipeline computed every one of them. That gap is why the desktop had grown a
// second, client-side persist call for the same message, and that call could
// never work in the packaged app: it was a bare relative fetch to /api/v1 with
// no Authorization header, which the Next dev-server rewrite proxied and the
// packaged app -- origin app://, resolving to static files under out/ --
// silently dropped. It worked on the developer's machine and was dead in the
// shipped product.
//
// KEY CASING IS PART OF THE CONTRACT. The client reads camelCase here
// (metadata.research.followUpQuestions) while the SSE events it also consumes
// are snake_case; the objects NESTED inside keep their Go json tags, because
// that is what the live SSE path stores too. Do not "tidy" one without the
// other.
//
// Fields are OMITTED when the pipeline did not produce them rather than written
// as empty containers: hydrateFromMessageMetadata falls back to existing state
// on a missing key, so an empty array is an assertion that there were none.
func buildResearchMetadata(responseID, query string, report *research.Report) map[string]interface{} {
	meta := map[string]interface{}{
		"phase":          "complete",
		"query":          query,
		"title":          report.Title,
		"reportMarkdown": report.Content,
		"pdfUrl":         fmt.Sprintf("/research/pdf/%s", responseID),
		"responseId":     responseID,
		"totalSources":   report.SourceCount,
		"totalQueries":   report.QueryCount,
		// The client sets queriesCompleted = total on completion; a finished
		// report ran every query it planned.
		"queriesCompleted": report.QueryCount,
		"queriesEmpty":     report.QueriesEmpty,
		"elapsedSeconds":   int(report.TotalTime.Seconds()),
		"sources":          report.Sources,
	}
	if report.Strategy != nil {
		meta["strategy"] = report.Strategy
	}
	if report.Verification != nil {
		meta["verification"] = report.Verification
	}
	// P3-171: ALWAYS present, including when Verification is nil — that nil is
	// exactly the case the client could not read. Without this key a reloaded
	// report cannot distinguish "the trust audit FAILED" from "no audit ran".
	meta["verificationStatus"] = verificationStatusOf(report)

	// P0-470. ALWAYS present, for the same reason verificationStatus is: a key
	// that appears only on the bad path is a key the client's hydrate falls
	// back past, and the panel would then render a reloaded broken report as a
	// good one. Both counts travel, because "4 of 6" is actionable and
	// "partial" is not.
	sectionsTotal, sectionsFailed := report.SectionOutcome()
	meta["sectionsTotal"] = sectionsTotal
	meta["sectionsFailed"] = sectionsFailed
	meta["synthesisStatus"] = report.SynthesisStatus()

	if report.StopReason != "" {
		meta["stopReason"] = report.StopReason
	}
	if len(report.Digests) > 0 {
		meta["digests"] = researchDigestsForClient(report.Digests)
		meta["subTopics"] = researchSubTopicsForClient(report.Digests)
	}
	if len(report.Waves) > 0 {
		meta["waves"] = researchWavesForClient(report.Waves)
	}
	if len(report.Sources) > 0 {
		meta["domainCounts"] = researchDomainCounts(report.Sources)
	}
	if len(report.Credibilities) > 0 {
		meta["sourceCredibility"] = report.Credibilities
	}
	if len(report.FollowUps) > 0 {
		meta["followUpQuestions"] = report.FollowUps
	}
	if report.Plan != nil {
		meta["plan"] = researchPlanForClient(report.Plan)
	}
	return meta
}

// verificationStatusOf never returns an empty string.
//
// An empty status renders as the same generic badge a missing one did, which
// would reintroduce P3-171 for any report written before the pipeline started
// setting the field.
func verificationStatusOf(report *research.Report) string {
	if report.VerificationStatus != "" {
		return report.VerificationStatus
	}
	if report.Verification != nil {
		return research.VerificationStatusCompleted
	}
	return research.VerificationStatusNotAttempted
}

// researchChatSummary is the sentence that appears in the chat transcript when
// a research run finishes.
//
// ---------------------------------------------------------------------------
// FINISH.md P0-470 -- THE SENTENCE IS THE DELIVERABLE'S COVER, AND IT WAS
// UNCONDITIONAL.
// ---------------------------------------------------------------------------
//
// 52A drove a real 296-source / 13m 42s run in which ALL SIX section summaries
// failed. The report model, handed six copies of "Summary generation failed.",
// refused -- correctly -- with "I cannot fulfill this request because the
// 'Research Findings' provided do not contain any information". That refusal was
// then shown to the user under this sentence:
//
//	"...found 296 sources across 30 search queries in 13m 42s. Click the report
//	 panel on the right to read the full analysis."
//
// A refusal, framed as a finished deliverable, with a source count lending it
// authority. Reproduced at 237 sources. A user who skims it has been actively
// misled -- which is worse than a blank panel and worse than an error, because
// both of those are legible as failures.
//
// The signal is NOT the text of the report. Matching "I cannot" or "I'm sorry"
// would be a hardcoded fallback in English against a model that answers in
// whatever language the user asked in, and it would also mis-fire on a genuine
// report ABOUT refusals. The signal is the section outcome the pipeline already
// computed from the summariser's own errors.
//
// Three outcomes, three sentences, and only one of them offers the analysis.
func researchChatSummary(report *research.Report, prettyElapsed string) string {
	head := fmt.Sprintf("I completed my research on **%s** and found %d sources across %d search queries in %s.",
		report.Title, report.SourceCount, report.QueryCount, prettyElapsed)

	total, failed := report.SectionOutcome()

	switch report.SynthesisStatus() {
	case research.SynthesisStatusNone:
		// There is no analysis. Saying so is the whole point of this row, and
		// the sources -- which ARE real, and took the thirteen minutes -- are
		// named as what the run actually produced.
		return fmt.Sprintf(
			"%s **None of the %d sections could be summarised**, so this run produced sources rather than an analysis. "+
				"The report panel shows what the sources were and what the summarisation step returned; there is no finished analysis to read.",
			head, total)

	case research.SynthesisStatusFallback:
		// FINISH.md P0-267. The sections are fine; the REPORT MODEL failed, and
		// what the panel holds is fallbackReport's concatenation of the section
		// digests. Every word of the old sentence was wrong about it: there is
		// no "full analysis" to read, and nothing else on screen said so.
		//
		// It is not refused, because concatenated digests are real gathered
		// text and deleting the run would throw away what it found. It is
		// labelled, which is the other option P0-267 named -- and the label
		// says what the reader is looking at, not merely that something went
		// wrong.
		if failed > 0 {
			return fmt.Sprintf(
				"%s **The report could not be written**, so the panel holds the section summaries themselves rather than an analysis of them -- "+
					"and **%d of the %d sections could not be summarised** either. What is there is the material the run gathered, not a synthesis of it.",
				head, failed, total)
		}
		return fmt.Sprintf(
			"%s **The report could not be written**, so the panel holds the %d section summaries themselves rather than an analysis of them. "+
				"They are the real gathered material; the step that draws them together did not run.",
			head, total)

	case research.SynthesisStatusPartial:
		return fmt.Sprintf(
			"%s **%d of %d sections could not be summarised**, so the analysis in the report panel covers the remaining %d. "+
				"The panel names which sections are missing.",
			head, failed, total, total-failed)

	default:
		return head + " Click the report panel on the right to read the full analysis."
	}
}

// researchDigestsForClient mirrors the shape the SSE research_complete handler
// stores (researchStore.ResearchDigest).
func researchDigestsForClient(digests []research.Digest) []map[string]interface{} {
	out := make([]map[string]interface{}, 0, len(digests))
	for _, d := range digests {
		entry := map[string]interface{}{
			"agentIndex":  d.SubTopicIndex,
			"name":        d.Name,
			"summary":     d.Summary,
			"sourceCount": d.SourceCount,
			// P0-470: without this the client can only tell a failed section
			// from a summarised one by reading `summary`, which means matching
			// an English sentence.
			"status": d.Status,
		}
		if d.FailureReason != "" {
			entry["failureReason"] = d.FailureReason
		}
		out = append(out, entry)
	}
	return out
}

// researchSubTopicsForClient mirrors completeResearch.
//
// P0-470. The status here was the LITERAL STRING "complete", for every
// sub-topic, on the argument named in the old doc comment: "a finished report's
// sub-topics are the digests, all complete". That argument is false whenever a
// summariser call errors -- 52A's run reported six complete sub-agents over six
// failed summaries -- and it is the same shape as the sentence above it: a
// claim asserted by the serialiser rather than measured by the producer.
func researchSubTopicsForClient(digests []research.Digest) []map[string]interface{} {
	out := make([]map[string]interface{}, 0, len(digests))
	for _, d := range digests {
		out = append(out, map[string]interface{}{
			"agentIndex":  d.SubTopicIndex,
			"name":        d.Name,
			"status":      subTopicStatusFor(d.Status),
			"sourceCount": d.SourceCount,
		})
	}
	return out
}

// subTopicStatusFor maps a section outcome onto the client's SubTopicProgress
// status vocabulary.
//
// A digest with NO status is one persisted before P0-470 landed. It reports
// "complete", deliberately: an old report the user has already read must not
// retroactively grow a warning this server cannot actually substantiate.
func subTopicStatusFor(sectionStatus string) string {
	switch sectionStatus {
	case research.SectionStatusFailed:
		return "failed"
	case research.SectionStatusNoSources:
		return "no_sources"
	default:
		return "complete"
	}
}

// researchWavesForClient mirrors researchStore.ResearchWave.
func researchWavesForClient(waves []research.WaveSummary) []map[string]interface{} {
	out := make([]map[string]interface{}, 0, len(waves))
	for _, w := range waves {
		entry := map[string]interface{}{
			"waveNumber":   w.WaveNumber,
			"reason":       w.Reason,
			"sourcesAdded": w.SourcesAdded,
			"totalSources": w.TotalSources,
		}
		if len(w.OpenQuestions) > 0 {
			entry["openQuestions"] = w.OpenQuestions
		}
		out = append(out, entry)
	}
	return out
}

// researchDomainCounts derives the domain chart the same way the client does
// on the live path — by counting the report's own sources — so a reloaded
// conversation and a live one cannot disagree about it.
func researchDomainCounts(sources []research.Source) map[string]int {
	counts := make(map[string]int, len(sources))
	for _, src := range sources {
		if src.Domain == "" {
			continue
		}
		counts[src.Domain]++
	}
	return counts
}

// researchPlanForClient mirrors researchStore.setPlan's stored shape.
func researchPlanForClient(plan *research.ResearchPlan) map[string]interface{} {
	subTopics := make([]map[string]interface{}, 0, len(plan.SubTopics))
	for i, st := range plan.SubTopics {
		subTopics = append(subTopics, map[string]interface{}{
			"name":       st.Name,
			"queries":    st.Queries,
			"agentIndex": i,
		})
	}
	return map[string]interface{}{
		"title":        plan.Title,
		"subTopics":    subTopics,
		"totalQueries": plan.TotalQueries(),
	}
}

// streamReportContent streams the report content using standard OpenAI-compatible
// content_delta events, so the existing frontend streaming infrastructure handles it.
func (s *Server) streamReportContent(w http.ResponseWriter, flusher http.Flusher,
	responseID string, created int64, model string, content string) {

	// Send MESSAGE_START (role chunk).
	startChunk := StreamChunk{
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
				}{Role: "assistant"},
				FinishReason: nil,
			},
		},
	}
	if err := s.sendStreamChunk(w, flusher, startChunk); err != nil {
		log.Printf("[research-handler] SSE write failed: %v", err)
		return
	}

	// Stream content in chunks (~50 chars each to simulate token-by-token).
	chunkSize := 50
	for i := 0; i < len(content); i += chunkSize {
		end := i + chunkSize
		if end > len(content) {
			end = len(content)
		}
		chunk := content[i:end]

		contentChunk := StreamChunk{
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
					}{Content: chunk},
					FinishReason: nil,
				},
			},
		}
		if err := s.sendStreamChunk(w, flusher, contentChunk); err != nil {
			log.Printf("[research-handler] SSE content write failed: %v", err)
			return
		}

		// Small delay to simulate streaming.
		time.Sleep(10 * time.Millisecond)
	}

	// Send CONTENT_STOP.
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
	_ = s.sendStreamChunk(w, flusher, stopChunk)

	// Send [DONE].
	if _, err := fmt.Fprintf(w, "data: [DONE]\n\n"); err != nil {
		log.Printf("[research-handler] SSE [DONE] write failed: %v", err)
	}
	flusher.Flush()
}

// researchAnnouncementFrame turns a Data-less progress event into something
// the renderer can consume, and says when it cannot.
//
// FINISH.md P0-2667. The SSE NAME is forced to `research_progress` rather than
// derived from the phase, and that is the load-bearing part rather than a
// detail. mapPhaseToSSEEvent turns the phase "plan" into `research_plan`, and
// the renderer's `research_plan` arm is `store.setPlan(d)`, which does
// `data.sub_topics.map(...)`. Sending a status-only body under that name
// throws in the renderer -- the obvious fix, measured against the consumer
// before it was written. `research_progress` is the tolerant arm: every field
// of ResearchProgressEvent is optional and an unrecognised phase updates
// nothing, so a client that has not been taught about announcements ignores
// this frame instead of breaking on it.
//
// An announcement with no text is still dropped. There is nothing to say.
func researchAnnouncementFrame(event research.ProgressEvent) (string, research.AnnouncementData, bool) {
	if strings.TrimSpace(event.Status) == "" {
		return "", research.AnnouncementData{}, false
	}
	return "research_progress", research.AnnouncementData{
		Phase:  event.Phase,
		Status: event.Status,
	}, true
}

// mapPhaseToSSEEvent converts pipeline phase names to SSE event names.
func mapPhaseToSSEEvent(phase string) string {
	switch phase {
	case "start":
		return "research_start"
	case "plan":
		return "research_plan"
	case "search", "digest":
		return "research_progress"
	case "wave":
		return "research_wave"
	case "report":
		return "research_progress"
	case "complete":
		return "research_complete"
	// Feature 5: Enhanced Deep Research events
	//
	// FINISH.md P3-199. "query_refinement" and "synthesis_progress" arms used to
	// sit here. No Phase field anywhere in internal/research ever held either
	// string, so neither arm could be reached and neither event has ever left
	// this server -- while the desktop carried an SSE case, a typed payload and
	// a researchStore action for both. A dead arm in a mapper is the most
	// convincing possible evidence that a feature is alive: it reads exactly
	// like the arms beside it that work.
	case "strategy":
		return "research_strategy"
	case "credibility":
		return "research_credibility"
	case "followup":
		return "research_followup"
	default:
		return "research_progress"
	}
}

// handleListResearchSessions returns a list of past research sessions.
// GET /v1/research/sessions
func (s *Server) handleListResearchSessions(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	store := s.researchSessionStore
	s.mu.RUnlock()

	if store == nil {
		s.writeJSON(w, http.StatusOK, []interface{}{})
		return
	}

	sessions, err := store.List(50)
	if err != nil {
		s.writeErrorFrom(w, http.StatusInternalServerError, "Failed to list research sessions", err)
		return
	}

	if sessions == nil {
		sessions = []storage.ResearchSessionMeta{}
	}

	s.writeJSON(w, http.StatusOK, sessions)
}

// handleGetResearchSession returns a single research session by ID.
// GET /v1/research/sessions/{id}
func (s *Server) handleGetResearchSession(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		s.writeError(w, http.StatusBadRequest, "Missing session ID")
		return
	}

	s.mu.RLock()
	store := s.researchSessionStore
	s.mu.RUnlock()

	if store == nil {
		s.writeError(w, http.StatusNotFound, "Research session store not initialized")
		return
	}

	session, err := store.Get(id)
	if err != nil {
		s.writeErrorFrom(w, http.StatusNotFound, "Research session not found", err)
		return
	}

	s.writeJSON(w, http.StatusOK, session)
}

// mapPhaseToSSEEvent and other helpers use types from server.go in the same package.

// textMimeTypes lists MIME types whose content can be read as plain text
// and prepended to research queries.
var textMimeTypes = map[string]bool{
	"text/plain":       true,
	"text/markdown":    true,
	"text/csv":         true,
	"text/html":        true,
	"text/x-python":    true,
	"text/x-go":        true,
	"text/x-java":      true,
	"text/x-c":         true,
	"text/x-c++":       true,
	"text/x-rust":      true,
	"text/javascript":  true,
	"text/typescript":  true,
	"text/x-yaml":      true,
	"text/x-toml":      true,
	"application/json": true,
	"application/xml":  true,
}

type attachedTextFile struct {
	Name    string
	Content string
}

// resolveAttachedFiles reads the text content of uploaded files by their IDs,
// preserving each original filename alongside its extracted text content.
func (s *Server) resolveAttachedFiles(fileIDs []string, userID string) []attachedTextFile {
	s.mu.RLock()
	store := s.fileStore
	storagePath := s.fileStoragePath
	s.mu.RUnlock()

	if store == nil || storagePath == "" {
		return nil
	}

	var out []attachedTextFile
	for _, fileID := range fileIDs {
		meta, err := store.Get(fileID)
		if err != nil {
			log.Printf("[research-handler] file %s not found: %v", fileID, err)
			continue
		}

		// Verify ownership
		if userID != "" && meta.UserID != userID {
			log.Printf("[research-handler] file %s ownership mismatch", fileID)
			continue
		}

		// Resolve file path on disk.
		ext := filepath.Ext(meta.Filename)
		filePath := filepath.Join(storagePath, meta.UserID, meta.ID+ext)

		var content string

		// Binary format extraction (PDF, DOCX, PPTX, XLSX).
		if files.HasExtractor(meta.MimeType) {
			text, err := files.ExtractText(filePath, meta.MimeType)
			if err != nil {
				log.Printf("[research-handler] extraction failed for %s (%s): %v", fileID, meta.MimeType, err)
				continue
			}
			content = text
		} else if textMimeTypes[meta.MimeType] {
			// Text-based files: read raw bytes.
			data, err := os.ReadFile(filePath)
			if err != nil {
				log.Printf("[research-handler] failed to read file %s: %v", fileID, err)
				continue
			}
			content = string(data)
		} else {
			log.Printf("[research-handler] skipping unsupported file %s (%s)", fileID, meta.MimeType)
			continue
		}

		if len(content) > 100_000 {
			content = content[:100_000] + "\n... [truncated]"
		}

		out = append(out, attachedTextFile{
			Name:    meta.OriginalFilename,
			Content: content,
		})
	}

	return out
}

// resolveFileContent reads the text content of uploaded files by their IDs.
// Returns the concatenated file content with filename headers, or "" if no
// readable content was found. Silently skips binary files and missing files.
func (s *Server) resolveFileContent(fileIDs []string, userID string) string {
	resolved := s.resolveAttachedFiles(fileIDs, userID)
	if len(resolved) == 0 {
		return ""
	}
	parts := make([]string, 0, len(resolved))
	for _, f := range resolved {
		parts = append(parts, fmt.Sprintf("=== Attached file: %s ===\n%s", f.Name, f.Content))
	}
	return strings.Join(parts, "\n\n")
}

// progressPayload copies event.Status onto search and digest progress structs
// so the client's status row advances beyond "Creating plan..." during long
// search and digest phases without dropping structured progress counters.
func progressPayload(event research.ProgressEvent) interface{} {
	switch d := event.Data.(type) {
	case research.SearchProgressData:
		if d.Status == "" && event.Status != "" {
			d.Status = event.Status
		}
		return d
	case *research.SearchProgressData:
		if d != nil {
			cp := *d
			if cp.Status == "" && event.Status != "" {
				cp.Status = event.Status
			}
			return cp
		}
	case research.DigestProgressData:
		if d.Status == "" && event.Status != "" {
			d.Status = event.Status
		}
		return d
	case *research.DigestProgressData:
		if d != nil {
			cp := *d
			if cp.Status == "" && event.Status != "" {
				cp.Status = event.Status
			}
			return cp
		}
	}
	return event.Data
}

// researchPreferredModel is the model research should prefer on the Ollama
// path. A real model name is kept. A routing hint ("auto", "local", "") becomes
// the model chat would pick for a question that needs reasoning, so research
// and chat do not disagree about what "Auto" means. If nothing can be chosen
// the hint is returned unchanged and the pipeline falls back as before.
func researchPreferredModel(ctx context.Context, b backend.ModelManager, requested string) string {
	if !isVirtualModelName(requested) {
		return requested
	}
	if best := selectModelForQuery(ctx, b, true); best != "" {
		return best
	}
	return requested
}
