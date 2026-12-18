// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

// Done reasons: ONE vocabulary, in one place, for why a generation stopped.
//
// ===========================================================================
// THE MEASUREMENT THIS EXISTS FOR (P0-211)
// ===========================================================================
// An e4b run ended mid-sentence — "...then CAS attempts" — and the final SSE
// chunk carried finish_reason "stop". Nothing the user or a client could see
// said the answer was cut off. It was: num_predict ran out.
//
// Three files held three different opinions and none of them was checked
// against the other two:
//
//   - llamacpp_translate.go set DoneReason = "length" faithfully, from the
//     upstream finish_reason.
//   - server.go tested ONLY for "truncated" when deciding what finish_reason to
//     publish. "length" matched nothing, so it fell through to the "stop"
//     default and the mechanical cut-off was published as a clean finish.
//   - stream_abort.go's doc comment asserted that "stop" and "length" are
//     "both the model deciding to end". That is true of "stop" and FALSE of
//     "length": "length" is the reply budget running out with the model in
//     mid-word. The comment is why nobody looked: it told the next reader that
//     "length" needed no handling.
//
// This is a MECHANICAL LIMIT RENDERED AS AN INTENTION — the same shape as the
// previous wave's finding where a selection was rendered as a provenance. A
// client that trusts "stop" will not offer to continue, will not warn, and will
// persist a half-answer as complete.
//
// So the vocabulary is declared once, and the question every reader actually
// wants answered — "is the text on screen finished?" — is a function here
// rather than a string comparison repeated at four call sites with three
// different notions of the answer.
const (
	// DoneReasonStop is the only reason that means the model finished saying
	// what it had to say. It is the ONLY complete outcome in this vocabulary.
	DoneReasonStop = "stop"

	// DoneReasonLength is the reply budget (num_predict / max_tokens) running
	// out. The model did not choose to stop; it was stopped, usually mid-word.
	DoneReasonLength = "length"

	// DoneReasonToolCalls is the model pausing to call a tool. The turn is not
	// over, but the text so far is a complete unit — the continuation arrives
	// after the tool result, not by resuming a severed sentence.
	DoneReasonToolCalls = "tool_calls"

	// DoneReasonContentFilter is an upstream safety filter cutting the
	// generation off. Whatever is on screen is a fragment.
	DoneReasonContentFilter = "content_filter"

	// DoneReasonTruncated marks a stream that ended without the upstream ever
	// declaring why it stopped — a policy gate, a crashed worker, a proxy
	// timeout. Something else ended it and did not say so, and the answer on
	// screen is incomplete despite looking finished.
	//
	// Not an OpenAI value. RigRun mints it because the alternative is reporting
	// an unexplained end as "stop", which is a claim the upstream never made.
	DoneReasonTruncated = "truncated"
)

// IsIncompleteDoneReason reports whether the text a client has already rendered
// is UNFINISHED — whether it stops in the middle of what the model was saying.
//
// This is the predicate every reader wanted and none of them had. Before
// P0-211, server.go open-coded `== DoneReasonTruncated` at four sites, which
// silently answered "no, it is complete" for the single most common way a
// local generation gets cut off.
//
// DoneReasonToolCalls is deliberately NOT incomplete: the turn continues, but
// the emitted text is a whole unit and offering the user a "continue" is wrong
// there. DoneReasonStop is not incomplete by definition.
func IsIncompleteDoneReason(reason string) bool {
	switch reason {
	case DoneReasonLength, DoneReasonContentFilter, DoneReasonTruncated:
		return true
	default:
		return false
	}
}

// IsKnownDoneReason reports whether reason is a member of this vocabulary.
//
// Used by the contract test that keeps openapi.yaml's finish_reason enum and
// this declaration from drifting apart, which is how "truncated" came to be
// published by the server while the spec said it could not exist.
func IsKnownDoneReason(reason string) bool {
	switch reason {
	case DoneReasonStop, DoneReasonLength, DoneReasonToolCalls,
		DoneReasonContentFilter, DoneReasonTruncated:
		return true
	default:
		return false
	}
}

// AllDoneReasons is the vocabulary as data, in the order openapi.yaml declares
// it. Kept beside the constants so a new reason cannot be added to one without
// the other being right there.
func AllDoneReasons() []string {
	return []string{
		DoneReasonStop,
		DoneReasonLength,
		DoneReasonToolCalls,
		DoneReasonContentFilter,
		DoneReasonTruncated,
	}
}
