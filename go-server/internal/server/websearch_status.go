// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// websearch_status.go -- FINISH.md P0-1642.
//
// WHAT WAS WRONG
// --------------
// Both chat handlers ran web search like this:
//
//	searchResults, searchErr := s.performWebSearch(...)
//	if searchErr != nil {
//	    log.Printf("STREAM_WEB_SEARCH_ERROR | error=%v", searchErr)
//	} else if searchResults != "" {
//	    injectSearchResultsWithBudget(...)
//	}
//
// Every non-success branch there ends in a log line and nothing else. The turn
// continues, the model answers out of training data, and the wire carries no
// trace of the fact that the search the user asked for did not happen. A
// renderer cannot retract a badge over a signal it was never sent, so the badge
// stayed lit and the answer read as sourced. That is a silent degradation
// converted into a false citation, and it is the worst shape this product can
// take.
//
// This file is the one derivation of "what happened to the search on this
// turn". It is deliberately a STATEMENT and not a boolean: "a search ran and
// found nothing", "a search was declined before it ran", "policy refused it"
// and "it was attempted and failed" are four different facts, and the product
// has to be able to say which one. A boolean would collapse them, and the
// collapse is what the row is about.
//
// WHY TOKENS AND NOT SENTENCES
// ----------------------------
// Same rule as `incomplete-answer.ts` and `parseChatFailureOffers`: the
// decision travels as `"error"` / `"search_failed"`, never as an English
// sentence. Labels are resolved in the renderer through `t()`, so the Arabic
// build renders Arabic and a status persisted on a message envelope by one
// build stays readable by a build in another language. `detail` is the one
// exception and it is machine output (the transport error), not prose we wrote.
//
// WHY ONE HELPER FOR BOTH HANDLERS
// --------------------------------
// The two handlers had DIFFERENT web-search policies: the streaming path
// declined trivial and conversational queries, the non-streaming path searched
// them. Nothing documented that, and nobody chose it. Two implementations of
// one capability is this repository's dominant defect, and a status event
// derived separately on each path would have been a third instance of it.

package server

import (
	"context"
	"errors"
	"fmt"
	"log"

	"github.com/thornveil-ai/rigrun/internal/router"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// Status values carried on the wire. The renderer switches on these.
const (
	// webSearchStatusOK -- a query left the machine, results came back, and
	// they were injected into the prompt the model answered from.
	webSearchStatusOK = "ok"
	// webSearchStatusEmpty -- a query left the machine and the chain returned
	// nothing. The answer is unsourced, and the old code was indistinguishable
	// from success because `searchResults == ""` fell off the end of the
	// if/else with no log line at all.
	webSearchStatusEmpty = "empty"
	// webSearchStatusSkipped -- the server declined to search before opening a
	// socket. The user asked for a search; they did not get one.
	webSearchStatusSkipped = "skipped"
	// webSearchStatusBlocked -- policy refused it (AC-4 classification ceiling,
	// SC-7 paranoid/offline mode). Distinct from an error: nothing is broken
	// and retrying will not help.
	webSearchStatusBlocked = "blocked"
	// webSearchStatusError -- it was attempted and it failed. This is the
	// measured case: a refused proxy connection.
	webSearchStatusError = "error"
)

// Machine-readable reasons. One per branch that can end a turn's search.
const (
	webSearchReasonNoUserQuery    = "no_user_query"
	webSearchReasonTrivial        = "trivial"
	webSearchReasonConversational = "conversational"
	webSearchReasonPolicy         = "policy"
	webSearchReasonSearchFailed   = "search_failed"
	webSearchReasonNoResults      = "no_results"
	webSearchReasonResults        = "results_injected"
)

// THE EVENT NAME IS A LITERAL AT THE EMIT SITE, NOT A CONSTANT.
//
// `web_search_status` is written out in full inside the `WriteEventBuffered`
// call in server.go, and that is deliberate. `scripts/wiring-gate.mjs` reads
// the name straight out of the call expression; given a constant it reports
// `internal/server/server.go undefined(undefined)` under its own heading "SSE
// emits whose event name this gate cannot resolve", and its header says why
// that matters: "An emit with an unreadable name is a hole in RULE 1, not a
// pass." A named constant here would buy one tidy reference and cost the gate
// that holds this event to its client consumer.
//
// Measured, not assumed: with the constant, the gate reported this emit as
// unresolvable AND reported the client's case arm as a consumer with no
// producer (RULE 2). With the literal it resolves and both rules pass.
//
// The client half is `SSE_EVENT.WEB_SEARCH_STATUS` in
// `packages/network/src/sse-constants.ts`.

// webSearchTurnStatus is what happened to web search on one turn.
//
// `Searched` and `ResultsInjected` are separate on purpose. A search that ran
// and returned nothing has Searched=true, ResultsInjected=false, and the model
// answered from training data -- which the renderer has to be able to say.
type webSearchTurnStatus struct {
	Status          string `json:"status"`
	Reason          string `json:"reason"`
	Detail          string `json:"detail,omitempty"`
	Searched        bool   `json:"searched"`
	ResultsInjected bool   `json:"results_injected"`
}

// webSearchRefusal marks an error as a POLICY refusal rather than a failure.
//
// performWebSearch returns an error for both, and the caller has to tell them
// apart to say anything true about them: "we would not" and "we could not" are
// different sentences and only one of them means something is broken. It is a
// typed error and not a string match on the message, because a string match is
// exactly the hardcoded fallback this effort refuses -- it would silently start
// classifying refusals as failures the day someone rewords one.
type webSearchRefusal struct {
	err error
}

func (e *webSearchRefusal) Error() string { return e.err.Error() }
func (e *webSearchRefusal) Unwrap() error { return e.err }

// refuseWebSearch wraps a policy refusal so the caller can classify it.
func refuseWebSearch(format string, args ...interface{}) error {
	return &webSearchRefusal{err: fmt.Errorf(format, args...)}
}

// isWebSearchRefusal reports whether err is a policy refusal.
func isWebSearchRefusal(err error) bool {
	var refusal *webSearchRefusal
	return errors.As(err, &refusal)
}

// runTurnWebSearch performs the turn's web search, injects any results into
// req, and returns a statement of what happened.
//
// It is the ONLY place either chat handler decides whether to search. The
// caller is responsible for putting the returned status on the wire; returning
// it and dropping it is the defect this exists to close, and
// `p0_1642_web_search_failure_is_announced_test.go` asserts on the SSE body
// rather than on this return value for that reason.
//
// `logPrefix` distinguishes the two handlers in the server log and nothing
// else; it is not a behaviour switch.
func (s *Server) runTurnWebSearch(
	ctx context.Context,
	req *ChatCompletionRequest,
	typedUserQuery string,
	classification security.ClassificationLevel,
	logPrefix string,
) webSearchTurnStatus {
	if typedUserQuery == "" {
		log.Printf("%sWEB_SEARCH_SKIP | reason=%s", logPrefix, webSearchReasonNoUserQuery)
		return webSearchTurnStatus{Status: webSearchStatusSkipped, Reason: webSearchReasonNoUserQuery}
	}

	if router.ClassifyComplexity(typedUserQuery) == router.ComplexityTrivial {
		log.Printf("%sWEB_SEARCH_SKIP | reason=%s query=%s", logPrefix, webSearchReasonTrivial, truncateString(typedUserQuery, 50))
		return webSearchTurnStatus{Status: webSearchStatusSkipped, Reason: webSearchReasonTrivial}
	}

	if isConversationalQuery(typedUserQuery) {
		log.Printf("%sWEB_SEARCH_SKIP | reason=%s query=%s", logPrefix, webSearchReasonConversational, truncateString(typedUserQuery, 50))
		return webSearchTurnStatus{Status: webSearchStatusSkipped, Reason: webSearchReasonConversational}
	}

	searchResults, searchErr := s.performWebSearch(ctx, typedUserQuery, classification)
	if searchErr != nil {
		status := webSearchStatusError
		reason := webSearchReasonSearchFailed
		if isWebSearchRefusal(searchErr) {
			status = webSearchStatusBlocked
			reason = webSearchReasonPolicy
		}
		log.Printf("%sWEB_SEARCH_ERROR | status=%s error=%v", logPrefix, status, searchErr)
		return webSearchTurnStatus{Status: status, Reason: reason, Detail: searchErr.Error()}
	}

	if searchResults == "" {
		// The branch that used to have no log line at all: the chain answered,
		// answered with nothing, and the turn proceeded exactly as if it had
		// never been asked.
		log.Printf("%sWEB_SEARCH_EMPTY | query=%s", logPrefix, truncateString(typedUserQuery, 50))
		return webSearchTurnStatus{Status: webSearchStatusEmpty, Reason: webSearchReasonNoResults, Searched: true}
	}

	budget := maxSearchContextChars(parseModelSizeB(req.Model))
	log.Printf("%sWEB_SEARCH_OK | query=%s results_len=%d budget=%d", logPrefix, truncateString(typedUserQuery, 50), len(searchResults), budget)
	injectSearchResultsWithBudget(req, searchResults, budget)
	return webSearchTurnStatus{
		Status:          webSearchStatusOK,
		Reason:          webSearchReasonResults,
		Searched:        true,
		ResultsInjected: true,
	}
}

// webSearchStatusPayload renders an optional outcome for a JSON response
// body, and nil when there was no web search on this turn.
//
// FINISH.md P0-1660. It is the SAME payload() the SSE event uses, deliberately:
// P0-1642's whole subject was two handlers deciding the same thing differently,
// and a second renderer here would restore that on the reporting side instead
// of the deciding side.
func webSearchStatusPayload(w *webSearchTurnStatus) map[string]interface{} {
	if w == nil {
		return nil
	}
	return w.payload()
}

// payload renders the status for the wire.
func (w webSearchTurnStatus) payload() map[string]interface{} {
	out := map[string]interface{}{
		"status":           w.Status,
		"reason":           w.Reason,
		"searched":         w.Searched,
		"results_injected": w.ResultsInjected,
	}
	if w.Detail != "" {
		out["detail"] = w.Detail
	}
	return out
}
