// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"github.com/thornveil-ai/rigrun/internal/chat"
)

// Context budget management for the OpenAI-compatible chat transport.
//
// A long coding session used to die outright. Two DoS guards on the request
// path — a 100-message cap and a 1 MB body cap — were the only thing standing
// between the client and the model, and both were expressed as rejections. At
// roughly fifty turns the server started answering "Too many messages: maximum
// is 100" with HTTP 400, and there was no way forward from there: the client
// had no smaller request to make, so the conversation was simply over.
//
// Rejecting is the wrong response to a conversation that grew. The model has a
// context window, the conversation eventually exceeds it, and the job of this
// layer is to decide what to send — not to refuse.
//
// (P1-17: chat.TruncateForContext, which implemented that decision and had
// zero production callers, has since been deleted along with the third
// truncator in internal/context. This is the one that runs.)
//
// So the caps split into two ideas that were previously conflated:
//
//   - a budget, enforced by dropping the oldest turns to fit the model's
//     context window. Normal, expected, logged.
//   - an abuse ceiling, enforced by rejecting. Set high enough that no real
//     conversation reaches it.

const (
	// MaxMessageCountHard is the abuse ceiling for messages in one request.
	// Beyond this the request is refused outright: no genuine conversation
	// arrives with this many messages, and the cost of budgeting a payload
	// this large is itself the DoS.
	//
	// It replaces the old 100-message cap, which rejected ordinary
	// conversations. Length is no longer what decides: the token budget below
	// is, because a hundred short messages cost nothing while twenty long ones
	// can overflow a context window.
	MaxMessageCountHard = 4000

	// TranscriptBudgetPercent is the fraction of the model's context window a
	// request may occupy before the oldest turns are dropped. The remainder is
	// headroom for the response and for the reasoning trace, which on a
	// reasoning model is substantial and is not counted in the request.
	TranscriptBudgetPercent = 0.75

	// MinRecentMessages is the number of trailing messages never dropped, so
	// truncation can never discard the exchange actually being answered. The
	// user's latest message is the whole point of the request.
	MinRecentMessages = 4
)

// TranscriptTruncation records what budgeting did, so it can be logged and
// reported rather than happening invisibly. Silent history loss is the failure
// mode this whole path is meant to avoid: a model that has quietly forgotten
// the first half of a design discussion looks like a model that is being dense.
type TranscriptTruncation struct {
	// Applied is true when at least one message was dropped.
	Applied bool
	// Dropped is how many messages were removed.
	Dropped int
	// OriginalCount is the message count before truncation.
	OriginalCount int
	// EstimatedTokensBefore/After bracket the change, in estimated tokens.
	EstimatedTokensBefore int
	EstimatedTokensAfter  int
	// BudgetTokens is the ceiling that was applied.
	BudgetTokens int
}

// estimateTranscriptTokens estimates the token cost of a transcript using the
// same approximation the conversation store uses.
func estimateTranscriptTokens(msgs []ChatMessage) int {
	total := 0
	for _, m := range msgs {
		total += chat.EstimateTextTokens(m.Content)
	}
	return total
}

// budgetTranscript trims a transcript to fit the model's context window.
//
// System messages are always kept: they carry identity, the artifact protocol,
// and classification, and dropping them changes what the assistant IS rather
// than what it remembers. Everything else is dropped oldest-first until the
// estimate fits, except the last MinRecentMessages, which are never dropped —
// if even those exceed the budget the transcript is returned over-budget and
// the model's own limit decides, because sending the user's actual question
// truncated to nothing is worse than sending a request that may be refused
// upstream.
//
// Returns the transcript to send and a record of what happened.
func budgetTranscript(msgs []ChatMessage, model string) ([]ChatMessage, TranscriptTruncation) {
	report := TranscriptTruncation{
		OriginalCount:         len(msgs),
		EstimatedTokensBefore: estimateTranscriptTokens(msgs),
	}

	window := chat.ContextWindowFor(model)
	budget := int(float64(window) * TranscriptBudgetPercent)
	report.BudgetTokens = budget
	report.EstimatedTokensAfter = report.EstimatedTokensBefore

	if report.EstimatedTokensBefore <= budget {
		return msgs, report
	}

	// Partition, preserving original order within each group.
	systemIdx := make([]int, 0, 4)
	otherIdx := make([]int, 0, len(msgs))
	for i, m := range msgs {
		if m.Role == "system" {
			systemIdx = append(systemIdx, i)
		} else {
			otherIdx = append(otherIdx, i)
		}
	}

	// Drop oldest non-system messages until the estimate fits, never touching
	// the trailing MinRecentMessages.
	keepFrom := 0
	maxDroppable := len(otherIdx) - MinRecentMessages
	if maxDroppable < 0 {
		maxDroppable = 0
	}

	systemTokens := 0
	for _, i := range systemIdx {
		systemTokens += chat.EstimateTextTokens(msgs[i].Content)
	}

	// Suffix token sums let the fit be evaluated without rebuilding the slice
	// on every step.
	suffix := make([]int, len(otherIdx)+1)
	for i := len(otherIdx) - 1; i >= 0; i-- {
		suffix[i] = suffix[i+1] + chat.EstimateTextTokens(msgs[otherIdx[i]].Content)
	}
	for keepFrom < maxDroppable && systemTokens+suffix[keepFrom] > budget {
		keepFrom++
	}

	if keepFrom == 0 {
		// Nothing droppable; the recent tail alone is over budget.
		return msgs, report
	}

	kept := make([]ChatMessage, 0, len(systemIdx)+len(otherIdx)-keepFrom)
	// Rebuild in original order: walk the original slice and skip the dropped
	// non-system prefix. This keeps a system message that appears mid-transcript
	// in its original position rather than hoisting it to the front, which would
	// reorder the conversation the model sees.
	dropped := make(map[int]bool, keepFrom)
	for i := 0; i < keepFrom; i++ {
		dropped[otherIdx[i]] = true
	}
	for i, m := range msgs {
		if dropped[i] {
			continue
		}
		kept = append(kept, m)
	}

	report.Applied = true
	report.Dropped = len(msgs) - len(kept)
	report.EstimatedTokensAfter = estimateTranscriptTokens(kept)
	return kept, report
}
