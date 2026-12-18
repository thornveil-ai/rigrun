// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"strings"
	"testing"
)

// A message roughly `tokens` tokens long (~4 chars/token).
func msgOfTokens(role string, tokens int) ChatMessage {
	return ChatMessage{Role: role, Content: strings.Repeat("a", tokens*4)}
}

// Short conversations must pass through byte-identical. Truncation that fires
// when it is not needed is history loss for no reason.
func TestBudgetTranscriptLeavesShortConversationsAlone(t *testing.T) {
	t.Parallel()

	msgs := []ChatMessage{
		{Role: "system", Content: "You are a coding assistant."},
		{Role: "user", Content: "hello"},
		{Role: "assistant", Content: "hi"},
		{Role: "user", Content: "write a function"},
	}

	got, report := budgetTranscript(msgs, "gemma4:e4b")

	if report.Applied {
		t.Errorf("truncated a short conversation: dropped=%d", report.Dropped)
	}
	if len(got) != len(msgs) {
		t.Errorf("length changed: got %d, want %d", len(got), len(msgs))
	}
}

// The point of the change: a conversation far longer than the old 100-message
// cap is trimmed to fit rather than refused.
func TestBudgetTranscriptTrimsOverlongConversation(t *testing.T) {
	t.Parallel()

	// gemma4:e4b is a 131072-token window; the budget is 75% of that.
	// 400 messages x 1000 tokens = 400k tokens, comfortably over.
	msgs := []ChatMessage{{Role: "system", Content: "sys"}}
	for i := 0; i < 400; i++ {
		msgs = append(msgs, msgOfTokens("user", 1000))
	}

	got, report := budgetTranscript(msgs, "gemma4:e4b")

	if !report.Applied {
		t.Fatal("an over-budget conversation was not trimmed")
	}
	if report.EstimatedTokensAfter > report.BudgetTokens {
		t.Errorf("still over budget after trimming: %d > %d",
			report.EstimatedTokensAfter, report.BudgetTokens)
	}
	if len(got) >= len(msgs) {
		t.Errorf("nothing was actually dropped: %d -> %d", len(msgs), len(got))
	}
}

// System messages carry identity, the artifact protocol, and classification.
// Dropping one changes what the assistant IS, not merely what it remembers.
func TestBudgetTranscriptNeverDropsSystemMessages(t *testing.T) {
	t.Parallel()

	msgs := []ChatMessage{
		{Role: "system", Content: "IDENTITY"},
		{Role: "system", Content: "ARTIFACT PROTOCOL"},
	}
	for i := 0; i < 400; i++ {
		msgs = append(msgs, msgOfTokens("user", 1000))
	}

	got, report := budgetTranscript(msgs, "gemma4:e4b")
	if !report.Applied {
		t.Fatal("expected truncation")
	}

	var systems []string
	for _, m := range got {
		if m.Role == "system" {
			systems = append(systems, m.Content)
		}
	}
	if len(systems) != 2 || systems[0] != "IDENTITY" || systems[1] != "ARTIFACT PROTOCOL" {
		t.Errorf("system messages lost or reordered: %v", systems)
	}
}

// The user's latest message is the request. Truncation that eats it would
// answer a question nobody asked.
func TestBudgetTranscriptKeepsTheMostRecentTurns(t *testing.T) {
	t.Parallel()

	msgs := []ChatMessage{{Role: "system", Content: "sys"}}
	for i := 0; i < 400; i++ {
		msgs = append(msgs, msgOfTokens("user", 1000))
	}
	msgs = append(msgs, ChatMessage{Role: "user", Content: "THE ACTUAL QUESTION"})

	got, _ := budgetTranscript(msgs, "gemma4:e4b")

	if got[len(got)-1].Content != "THE ACTUAL QUESTION" {
		t.Errorf("the newest message did not survive; last is %q", got[len(got)-1].Content)
	}
}

// Drop oldest-first: recent context is worth more than distant context.
func TestBudgetTranscriptDropsOldestFirst(t *testing.T) {
	t.Parallel()

	msgs := []ChatMessage{{Role: "system", Content: "sys"}}
	msgs = append(msgs, ChatMessage{Role: "user", Content: "OLDEST" + strings.Repeat("a", 4000)})
	for i := 0; i < 400; i++ {
		msgs = append(msgs, msgOfTokens("user", 1000))
	}
	msgs = append(msgs, ChatMessage{Role: "user", Content: "NEWEST"})

	got, _ := budgetTranscript(msgs, "gemma4:e4b")

	for _, m := range got {
		if strings.HasPrefix(m.Content, "OLDEST") {
			t.Error("oldest message survived while newer ones were dropped")
		}
	}
}

// Relative order must be preserved. A transcript that arrives shuffled is worse
// than one that arrives short.
func TestBudgetTranscriptPreservesOrder(t *testing.T) {
	t.Parallel()

	msgs := []ChatMessage{{Role: "system", Content: "sys"}}
	for i := 0; i < 400; i++ {
		msgs = append(msgs, msgOfTokens("user", 1000))
	}
	// Tag the tail so order is checkable after trimming.
	msgs = append(msgs,
		ChatMessage{Role: "user", Content: "A"},
		ChatMessage{Role: "assistant", Content: "B"},
		ChatMessage{Role: "user", Content: "C"},
	)

	got, _ := budgetTranscript(msgs, "gemma4:e4b")

	var tail []string
	for _, m := range got {
		if m.Content == "A" || m.Content == "B" || m.Content == "C" {
			tail = append(tail, m.Content)
		}
	}
	if strings.Join(tail, "") != "ABC" {
		t.Errorf("order not preserved: %v", tail)
	}
}

// A model with a large window should not be trimmed at a size that would
// overflow a small one. This is why the model table matters: an unknown model
// resolves to 8192 tokens and would be truncated constantly and wrongly.
func TestBudgetTranscriptRespectsTheModelWindow(t *testing.T) {
	t.Parallel()

	// ~50k tokens: over an 8K window, well under Nemotron's 256K.
	msgs := []ChatMessage{{Role: "system", Content: "sys"}}
	for i := 0; i < 50; i++ {
		msgs = append(msgs, msgOfTokens("user", 1000))
	}

	if _, report := budgetTranscript(msgs, "nemotron-3-super"); report.Applied {
		t.Errorf("trimmed a 50k-token transcript for a 256k-context model (dropped %d)", report.Dropped)
	}

	// The same transcript against a small-window model must be trimmed.
	if _, report := budgetTranscript(msgs, "gpt-3.5-turbo"); !report.Applied {
		t.Error("did not trim a 50k-token transcript for a 16k-context model")
	}
}

// When even the protected tail exceeds the budget, the transcript is passed
// through rather than gutted — the upstream model's own limit decides. Sending
// the user's question truncated to nothing is the worse failure.
func TestBudgetTranscriptPassesThroughWhenOnlyTheTailRemains(t *testing.T) {
	t.Parallel()

	msgs := []ChatMessage{
		{Role: "system", Content: "sys"},
		msgOfTokens("user", 500000),
		msgOfTokens("assistant", 500000),
	}

	got, report := budgetTranscript(msgs, "gpt-3.5-turbo")

	if report.Applied {
		t.Errorf("gutted a transcript whose tail alone is over budget (dropped %d)", report.Dropped)
	}
	if len(got) != len(msgs) {
		t.Errorf("messages lost: %d -> %d", len(msgs), len(got))
	}
}

// The report is what makes truncation visible in the logs; if it lies, silent
// history loss is back.
func TestBudgetTranscriptReportIsAccurate(t *testing.T) {
	t.Parallel()

	msgs := []ChatMessage{{Role: "system", Content: "sys"}}
	for i := 0; i < 400; i++ {
		msgs = append(msgs, msgOfTokens("user", 1000))
	}

	got, report := budgetTranscript(msgs, "gemma4:e4b")

	if report.OriginalCount != len(msgs) {
		t.Errorf("OriginalCount = %d, want %d", report.OriginalCount, len(msgs))
	}
	if report.Dropped != len(msgs)-len(got) {
		t.Errorf("Dropped = %d, but %d messages actually disappeared",
			report.Dropped, len(msgs)-len(got))
	}
	if report.EstimatedTokensAfter >= report.EstimatedTokensBefore {
		t.Errorf("token estimate did not fall: %d -> %d",
			report.EstimatedTokensBefore, report.EstimatedTokensAfter)
	}
}
