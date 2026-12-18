// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// p0_217_streaming_token_totals_test.go — P0-217.
//
// ONE NUMBER NOW ANSWERS TWO DIFFERENT QUESTIONS.
//
// After P0-210's reserve fix, `promptTokensSeen` SUMS both passes: a rescued
// turn reports ~3,200 prompt tokens where the visible answer was prefilled with
// ~650. That is the honest number — it is the work the hardware did and the
// work a provider bills for — but it silently changed meaning, so every
// consumer had to be asked which of the two it wanted.
//
// Three of them were reading neither, because the streaming path passed a
// LITERAL ZERO where the measured count was already in scope:
//
//	tier.CalculateCostCents(0, uint32(totalTokens))      -> cost, and the
//	                                                       daily cloud budget
//	                                                       recordRoutingOutcome
//	                                                       debits
//	s.stats.RecordRequest(tier, int64(totalTokens), ...) -> /v1/stats total
//	s.costTracker.RecordQuery(tier, 0, totalTokens, ...) -> per-query analytics
//
// The NON-streaming path four thousand lines up passes the real numbers to the
// identical calls (`totalTokens := promptTokens + completionTokens`, then
// `CalculateCostCents(uint32(promptTokens), uint32(completionTokens))`), so one
// turn cost two different amounts and reported two different totals depending
// only on whether the client asked for a stream. On the cloud tiers the prompt
// is usually the larger half by token count, which makes the budget debit short
// by more than it charged.
//
// And the stream meter behind /streaming/metrics could not see the reserve pass
// at all: TokensDelivered is called from inside the PHASE-1 chunk callback, so a
// rescued turn counted the pass that produced nothing and missed the pass that
// produced the answer.
//
// Every one of those consumers wants the same thing — TOTAL WORK DONE — which
// is exactly what the summed `promptTokensSeen` is. The one consumer that wants
// tokens attributable to one answer is the per-message footer, and it gets them
// from the wire usage block, which is unchanged.
//
// WHY THE RESERVE PATH IS THE FIXTURE. It is the only path on which the two
// candidate meanings differ, so a test driven through it fails for the right
// reason in both directions: revert the sum and the totals drop by one prefill;
// revert the zeros and they drop by every prefill.

package server

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/metrics"
	"github.com/thornveil-ai/rigrun/internal/streaming"
)

// The measured shape of a rescued turn, as numbers this test can assert on.
// Phase 1 prefills the conversation and spends its whole budget thinking; the
// reserve pass prefills AGAIN — the conversation plus the recap of the model's
// own reasoning, which is why its prompt is the larger of the two — and answers.
const (
	p217Phase1Prompt  = 650
	p217ReservePrompt = 2550
	p217ReserveOutput = 112
)

// p217Rig is thinkingRig with a stream meter attached, because the meter is one
// of the consumers under test and thinkingRig leaves it nil.
func p217Rig(t *testing.T, b backend.FullBackend, m *streaming.StreamMetrics) *Server {
	t.Helper()
	return NewServerWithConfig(0, ServerConfig{
		Auth:          NoAuthConfig(),
		Backend:       b,
		StreamMetrics: m,
	})
}

// p217RescuedTurn is the measured P0-210 failure, wired so the test knows every
// count that went in and can therefore assert on every total that comes out.
//
// It asserts it applied: if the handler stops budgeting the thinking phase, or
// stops running the reserve pass, the stub says so instead of letting a total of
// zero look like agreement.
func p217RescuedTurn(t *testing.T, model string) (*backend.MockBackend, *int) {
	t.Helper()
	phase1Output := new(int)

	mock := backend.NewMockBackend()
	mock.DefaultModel = model
	mock.ChatStreamWithThinkingFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {

		if opts == nil || opts.NumPredict <= 0 {
			t.Errorf("native thinking was called with no token budget (opts=%+v); "+
				"without one this test cannot reproduce a rescued turn", opts)
			return nil
		}
		*phase1Output = opts.NumPredict
		for i := 0; i < 4; i++ {
			select {
			case <-ctx.Done():
				return ctx.Err()
			default:
			}
			cb(llm.StreamChunk{Thinking: "still weighing it. "})
		}
		cb(llm.StreamChunk{
			Done:             true,
			DoneReason:       backend.DoneReasonLength,
			CompletionTokens: opts.NumPredict,
			PromptTokens:     p217Phase1Prompt,
		})
		return nil
	}

	mock.ChatStreamWithOptionsFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {

		if !isReservePass(messages, opts) {
			return nil
		}
		cb(llm.StreamChunk{Content: "42."})
		cb(llm.StreamChunk{
			Done:             true,
			DoneReason:       backend.DoneReasonStop,
			CompletionTokens: p217ReserveOutput,
			PromptTokens:     p217ReservePrompt,
		})
		return nil
	}
	return mock, phase1Output
}

// TestStreamingTotalsCountEveryPrefillTheHardwareDid is the P0-217 acceptance
// criterion for the three consumers that were being handed a zero.
//
// Reverting the fix fails it in the way the fix was made: restore
// `CalculateCostCents(0, ...)` / `RecordRequest(tier, int64(totalTokens), ...)`
// / `RecordQuery(tier, 0, totalTokens, ...)` and the recorded total loses the
// entire prompt side — 3,200 tokens of prefill on the fixture below, reported
// as if the model had been handed nothing.
func TestStreamingTotalsCountEveryPrefillTheHardwareDid(t *testing.T) {
	mock, phase1Output := p217RescuedTurn(t, "deepseek-r1:1.5b")
	meter := streaming.NewStreamMetrics()

	srv := p217Rig(t, mock, meter)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t,
		"deepseek-r1:1.5b", "standard", "a question hard enough to starve the budget"))

	body := rec.Body.String()
	if *phase1Output == 0 {
		t.Fatalf("the native-thinking phase never ran, so there is no rescued turn to measure.\nstream body:\n%s", body)
	}
	if !strings.Contains(body, "42.") {
		t.Fatalf("the reserve pass never produced an answer, so this is not the path under test.\nstream body:\n%s", body)
	}

	wantPrompt := p217Phase1Prompt + p217ReservePrompt
	wantCompletion := *phase1Output + p217ReserveOutput

	// The wire usage block is the number a client renders per answer. It is
	// P0-210's behaviour, pinned here because everything below is derived from
	// it and a silent change to it would make the rest of this test agree with
	// the wrong number.
	if !strings.Contains(body, `"prompt_tokens":`) {
		t.Fatalf("the final chunk carried no usage block at all.\nstream body:\n%s", body)
	}

	// /v1/stats. This is the consumer that was told `int64(totalTokens)` — the
	// completion half — under a field named TotalTokens, while the
	// non-streaming path put prompt+completion in the same field.
	stats := srv.stats.GetStats()
	if got, want := stats.TotalTokens, int64(wantPrompt+wantCompletion); got != want {
		t.Errorf("stats TotalTokens = %d, want %d (prompt %d + completion %d).\n"+
			"A streamed turn and a non-streamed turn must put the same thing in the same field; "+
			"this one was reporting the completion half alone.",
			got, want, wantPrompt, wantCompletion)
	}

	// /streaming/metrics. TokensDelivered is called from inside the phase-1
	// chunk callback, so before this fix a rescued turn counted the pass that
	// produced nothing and missed the pass that produced the answer.
	snap := meter.Snapshot()
	if got, want := snap.TotalTokens, int64(wantPrompt+wantCompletion); got != want {
		t.Errorf("stream meter TotalTokens = %d, want %d.\n"+
			"The reserve pass's %d prompt + %d completion tokens are work the hardware did "+
			"and the session meter could not see them.",
			got, want, p217ReservePrompt, p217ReserveOutput)
	}
}

// TestStreamingCostTrackerSeesTheMeasuredPrompt is the third consumer, and the
// one whose evidence survives a free tier.
//
// `costTracker.RecordQuery(tier.String(), 0, totalTokens, ...)` stored the
// literal zero in a field named InputTokens and then priced the query from it,
// so the per-query analytics and the "savings vs all-cloud" figure derived from
// them were computed against a prompt of nothing. The count is recorded whatever
// the tier costs, which is what makes it assertable here where a cost of zero
// would not be.
//
// Reverting the fix fails this test: LocalTokens.Input goes back to 0 while 3,200
// tokens of prefill actually happened.
func TestStreamingCostTrackerSeesTheMeasuredPrompt(t *testing.T) {
	mock, phase1Output := p217RescuedTurn(t, "deepseek-r1:1.5b")
	tracker, err := metrics.NewCostTracker(t.TempDir())
	if err != nil {
		t.Fatalf("building a cost tracker in a temp dir: %v", err)
	}

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:        NoAuthConfig(),
		Backend:     mock,
		CostTracker: tracker,
	})
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t,
		"deepseek-r1:1.5b", "standard", "a question hard enough to starve the budget"))

	body := rec.Body.String()
	if *phase1Output == 0 || !strings.Contains(body, "42.") {
		t.Fatalf("this is not a rescued turn, so there is nothing to measure.\nstream body:\n%s", body)
	}

	session := tracker.GetCurrentSession()
	if session == nil {
		t.Fatalf("the cost tracker has no current session; nothing was recorded")
	}
	total := session.LocalTokens.Input + session.CloudTokens.Input + session.CacheTokens.Input
	if want := p217Phase1Prompt + p217ReservePrompt; total != want {
		t.Errorf("cost tracker recorded %d input tokens, want %d.\n"+
			"The streaming path passed a literal 0 in the parameter named inputTokens "+
			"while promptTokensSeen held the measured count in the same scope.",
			total, want)
	}
	outputs := session.LocalTokens.Output + session.CloudTokens.Output + session.CacheTokens.Output
	if want := *phase1Output + p217ReserveOutput; outputs != want {
		t.Errorf("cost tracker recorded %d output tokens, want %d — "+
			"the completion half must still be the sum of both passes", outputs, want)
	}
}
