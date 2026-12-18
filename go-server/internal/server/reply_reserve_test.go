// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// reply_reserve_test.go — P0-210.
//
// THE EVENT THESE EXIST FOR. Extended thinking on a local reasoning model
// capped generation at nativeR1Max + 1024 (now nativeR1Max +
// NativeAnswerBudgetTokens), a number whose comment called the 1024 a
// "generous response buffer". Ollama's num_predict is ONE pool
// covering thinking AND content, so nothing reserved it. Measured against the
// owner's real Ollama, temperature 0, num_ctx 8192, num_predict exactly as
// the server sets it — content tokens counted with the model's own tokenizer
// via a prompt_eval_count differential, never chars/4:
//
//	model        num_predict   eval_count   thinking tok   CONTENT tok   done
//	gemma4:12b      1824          1824          1821             0        length
//	gemma4:12b      1824          1824          1820             0        length
//	gemma4:26b      1824          1824          (1824 total)     0        length
//	gemma4:e4b      1324          1324          1321             0        length
//
// completion_tokens == num_predict every time, and the user got a stream that
// opened, ran for minutes, and closed with NOTHING in it — reported as a
// normal "stop" finish. P0-202 fixed the 90-second cliff and made that stream
// run cleanly for 538 seconds; it still completed with no answer in it.
//
// The four defects covered here, one test each:
//
//  1. no answer at all           (TestReplyReserveDeliversAnAnswerWhenThinkingEatsTheBudget)
//  2. a partial answer unmarked  (TestReplyReservePartialAnswerIsMarkedAndReportedAsLength)
//  3. a silently empty stream    (TestReplyReserveRefusesRatherThanShippingAnEmptyStream)
//  4. firing when it should not  (TestReplyReserveDoesNotRunWhenTheModelAnswered)

package server

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// starvedThinkingBackend reproduces the measured failure exactly: the model
// spends every token of opts.NumPredict on thinking, emits ZERO content, and
// stops because the budget ran out.
//
// It asserts it applied — if the handler ever calls it without a NumPredict
// the stub cannot reproduce anything, and the test is told so rather than
// passing on a stub that did nothing.
func starvedThinkingBackend(t *testing.T, model string) *backend.MockBackend {
	t.Helper()
	mock := backend.NewMockBackend()
	mock.DefaultModel = model
	mock.ChatStreamWithThinkingFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {

		if opts == nil || opts.NumPredict <= 0 {
			t.Errorf("native thinking was called with no token budget (opts=%+v); "+
				"this test cannot reproduce a budget-exhaustion failure without one", opts)
			return nil
		}
		// Every token of the budget goes to thinking. This is what 1821/1824
		// and 1321/1324 look like.
		for i := 0; i < 8; i++ {
			select {
			case <-ctx.Done():
				return ctx.Err()
			default:
			}
			cb(llm.StreamChunk{Thinking: "weighing another case. "})
		}
		cb(llm.StreamChunk{
			Done:             true,
			DoneReason:       backend.DoneReasonLength,
			CompletionTokens: opts.NumPredict,
			PromptTokens:     205,
		})
		return nil
	}
	return mock
}

// isReservePass reports whether a ChatStreamWithOptions call is the reply
// reserve rather than some other helper on this handler's path. Keyed on the
// appended turn, not just the budget, so an unrelated 1024-token call cannot
// be mistaken for it.
func isReservePass(messages []llm.Message, opts *llm.Options) bool {
	if opts == nil || opts.NumPredict != NativeReplyReserveTokens {
		return false
	}
	if len(messages) == 0 {
		return false
	}
	return strings.Contains(messages[len(messages)-1].Content, "Stop reasoning now and write the final answer")
}

// TestReplyReserveDeliversAnAnswerWhenThinkingEatsTheBudget is the P0-210
// acceptance criterion, and the measured before/after in one assertion.
//
// BEFORE (real gemma4:12b, num_predict 1824): content tokens 0.
// AFTER  (same model, same prompt, same budget): content tokens 1024 (the
// reserve is now NativeAnswerBudgetTokens, so it can be more).
//
// Reverting the fix fails this test: ChatStreamWithOptions is never called,
// the reserve pass never runs, and the stream carries no answer — the exact
// clean empty stream that ships today.
func TestReplyReserveDeliversAnAnswerWhenThinkingEatsTheBudget(t *testing.T) {
	const answer = "RESERVED-BUDGET-ANSWER"

	mock := starvedThinkingBackend(t, "deepseek-r1:1.5b")

	var reserveRan bool
	var reserveBudget int
	var sawReasoningHandedBack bool
	mock.ChatStreamWithOptionsFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {

		if !isReservePass(messages, opts) {
			return nil
		}
		reserveRan = true
		reserveBudget = opts.NumPredict
		sawReasoningHandedBack = strings.Contains(
			messages[len(messages)-1].Content, "weighing another case")
		cb(llm.StreamChunk{Content: answer})
		cb(llm.StreamChunk{Done: true, DoneReason: backend.DoneReasonStop,
			CompletionTokens: 112, PromptTokens: 2058})
		return nil
	}

	srv := thinkingRig(t, mock, nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t,
		"deepseek-r1:1.5b", "standard", "a question hard enough to reason past the budget"))

	body := rec.Body.String()

	if !reserveRan {
		t.Fatalf("the reply-reserve pass never ran: the model spent its whole budget thinking and the stream closed with no answer in it.\nstream body:\n%s", body)
	}
	if reserveBudget != NativeReplyReserveTokens {
		t.Errorf("reserve pass budget = %d, want %d — the reserved reply budget is not what was reserved",
			reserveBudget, NativeReplyReserveTokens)
	}
	if !sawReasoningHandedBack {
		t.Errorf("the reserve pass did not receive the model's own reasoning; the work done in phase 1 was thrown away")
	}
	if !strings.Contains(body, answer) {
		t.Errorf("the answer never reached the client.\nstream body:\n%s", body)
	}
	if !strings.Contains(body, "thinking_start") {
		t.Errorf("no thinking_start event: the test did not exercise the native-thinking path at all.\nstream body:\n%s", body)
	}
	// A complete reserve answer is NOT a truncated turn. Phase 1's "length"
	// described a generation that no longer exists.
	if strings.Contains(body, `"finish_reason":"length"`) {
		t.Errorf("a complete answer was published as finish_reason \"length\".\nstream body:\n%s", body)
	}
}

// TestReplyReservePartialAnswerIsMarkedAndReportedAsLength covers the case the
// reserve does not fully solve, which is a real one: measured on gemma4:12b,
// the reserve pass produced 1024 and 1023 content tokens on two hard prompts
// and hit the cap both times.
//
// An answer that runs out has to SAY it ran out, in the content the user reads
// and in the finish_reason the client parses. Reverting the fix fails this
// test twice over: there is no answer to mark, and no marker.
func TestReplyReservePartialAnswerIsMarkedAndReportedAsLength(t *testing.T) {
	const partial = "The unique assignment begins A=2, B=4, and then"

	mock := starvedThinkingBackend(t, "deepseek-r1:1.5b")
	mock.ChatStreamWithOptionsFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {

		if !isReservePass(messages, opts) {
			return nil
		}
		cb(llm.StreamChunk{Content: partial})
		cb(llm.StreamChunk{Done: true, DoneReason: backend.DoneReasonLength,
			CompletionTokens: NativeReplyReserveTokens, PromptTokens: 2058})
		return nil
	}

	srv := thinkingRig(t, mock, nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t,
		"deepseek-r1:1.5b", "standard", "a question whose answer does not fit the reserve"))

	body := rec.Body.String()

	if !strings.Contains(body, "The unique assignment begins") {
		t.Fatalf("the partial answer never reached the client.\nstream body:\n%s", body)
	}
	if !strings.Contains(body, "Answer cut short") {
		t.Errorf("a truncated answer shipped with no marker: the user is shown an unfinished reply as though it were finished.\nstream body:\n%s", body)
	}
	if !strings.Contains(body, `"finish_reason":"length"`) {
		t.Errorf("a truncated answer was published with a finish_reason that does not say so.\nstream body:\n%s", body)
	}
}

// TestReplyReserveRefusesRatherThanShippingAnEmptyStream covers the floor of
// the floor: even the reserved budget produced nothing.
//
// The honest outcomes are a marked partial or a refusal. A clean empty stream
// — which is what ships today — is neither. Reverting the fix fails this test:
// the body carries no assistant content at all.
func TestReplyReserveRefusesRatherThanShippingAnEmptyStream(t *testing.T) {
	mock := starvedThinkingBackend(t, "deepseek-r1:1.5b")
	mock.ChatStreamWithOptionsFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {

		if !isReservePass(messages, opts) {
			return nil
		}
		// The reserve pass produced not one token.
		cb(llm.StreamChunk{Done: true, DoneReason: backend.DoneReasonStop,
			CompletionTokens: 0, PromptTokens: 2058})
		return nil
	}

	srv := thinkingRig(t, mock, nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t,
		"deepseek-r1:1.5b", "deep", "a question this model cannot answer at all"))

	body := rec.Body.String()

	if !strings.Contains(body, "I couldn't answer this one") {
		t.Fatalf("the stream closed with no answer and no explanation — a clean empty stream.\nstream body:\n%s", body)
	}
	if !strings.Contains(body, "deep") {
		t.Errorf("the refusal does not name the thinking depth, so the user is not told which knob to turn.\nstream body:\n%s", body)
	}
}

// TestReplyReserveDoesNotRunWhenTheModelAnswered is the over-trigger guard.
//
// A model that emitted content and then hit the cap has a truncated answer,
// not a starved one; re-asking would replace a partial answer with a different
// partial answer and double the wall-clock. Measured case: gemma4:e4b on the
// Rust prompt spent 268 tokens thinking and 1051 on content, ending at
// "length". That turn must be left alone.
func TestReplyReserveDoesNotRunWhenTheModelAnswered(t *testing.T) {
	const answer = "PHASE-ONE-ANSWERED"

	mock := backend.NewMockBackend()
	mock.DefaultModel = "deepseek-r1:1.5b"
	mock.ChatStreamWithThinkingFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {
		cb(llm.StreamChunk{Thinking: "a little reasoning. "})
		cb(llm.StreamChunk{Content: answer})
		cb(llm.StreamChunk{Done: true, DoneReason: backend.DoneReasonLength,
			CompletionTokens: opts.NumPredict, PromptTokens: 126})
		return nil
	}

	var reserveRan bool
	mock.ChatStreamWithOptionsFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {
		if isReservePass(messages, opts) {
			reserveRan = true
		}
		return nil
	}

	srv := thinkingRig(t, mock, nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t,
		"deepseek-r1:1.5b", "standard", "a question the model got partway through"))

	body := rec.Body.String()

	if reserveRan {
		t.Errorf("the reserve pass ran on a turn that already had an answer in it: a truncated reply was silently re-generated.\nstream body:\n%s", body)
	}
	if !strings.Contains(body, answer) {
		t.Errorf("phase 1's own answer did not reach the client.\nstream body:\n%s", body)
	}
	if !strings.Contains(body, `"finish_reason":"length"`) {
		t.Errorf("a truncated phase-1 answer lost its finish_reason.\nstream body:\n%s", body)
	}
}

// TestReplyReserveNeededDiscriminates pins the trigger itself.
//
// All three conditions are load-bearing and each one is a separate way to get
// this wrong: rescuing a turn that already answered, rescuing a model that
// deliberately said nothing, and rescuing a turn that never reasoned at all.
func TestReplyReserveNeededDiscriminates(t *testing.T) {
	cases := []struct {
		name       string
		contentLen int
		reasoning  string
		doneReason string
		want       bool
	}{
		{"the measured failure", 0, "long reasoning", backend.DoneReasonLength, true},
		{"upstream said truncated", 0, "long reasoning", backend.DoneReasonTruncated, true},
		{"already answered", 40, "long reasoning", backend.DoneReasonLength, false},
		// Was false while the reserve only covered budget exhaustion. A "stop"
		// with reasoning and no content is an empty bubble to the user (measured
		// on gemma4:12b, 178 tokens all thinking), so it is now rescued.
		{"stopped with reasoning and no content", 0, "long reasoning", backend.DoneReasonStop, true},
		{"stopped with content", 40, "long reasoning", backend.DoneReasonStop, false},
		{"stopped, never reasoned", 0, "", backend.DoneReasonStop, false},
		{"never reasoned", 0, "", backend.DoneReasonLength, false},
		{"reasoning was whitespace", 0, "   \n\t ", backend.DoneReasonLength, false},
		{"no done reason at all", 0, "long reasoning", "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ReplyReserveNeeded(tc.contentLen, tc.reasoning, tc.doneReason); got != tc.want {
				t.Errorf("ReplyReserveNeeded(%d, %q, %q) = %v, want %v",
					tc.contentLen, tc.reasoning, tc.doneReason, got, tc.want)
			}
		})
	}
}

// TestReplyReserveRecapKeepsTheTailAndStaysInBounds pins the recap bound.
//
// The bound exists so the reserve pass's prompt does not overflow num_ctx and
// push the ORIGINAL QUESTION out of the front of the window — which would
// produce a confident answer to a question nobody asked. The tail is kept
// because the conclusions a model reaches last are what an answer is built
// from.
func TestReplyReserveRecapKeepsTheTailAndStaysInBounds(t *testing.T) {
	short := "brief reasoning"
	if got := replyReserveRecap(short); got != short {
		t.Errorf("a recap inside the bound was altered: got %q, want %q", got, short)
	}

	long := strings.Repeat("a", replyReserveRecapBytes*2) + "THE-LAST-CONCLUSION"
	got := replyReserveRecap(long)
	if len(got) > replyReserveRecapBytes+len("[earlier reasoning omitted]\n") {
		t.Errorf("recap length %d exceeds the bound %d", len(got), replyReserveRecapBytes)
	}
	if !strings.Contains(got, "THE-LAST-CONCLUSION") {
		t.Errorf("the recap dropped the tail of the reasoning, which is the part an answer is built from")
	}
	if !strings.Contains(got, "[earlier reasoning omitted]") {
		t.Errorf("a trimmed recap does not say it was trimmed")
	}
}

// TestNativeThinkingPoolCarriesTheAnswerBudget pins the phase-1 pool: the
// thinking budget plus NativeAnswerBudgetTokens, so an ordinary rich answer is
// not cut off at the old 1,824 tokens.
func TestNativeThinkingPoolCarriesTheAnswerBudget(t *testing.T) {
	mock := backend.NewMockBackend()
	mock.DefaultModel = "deepseek-r1:1.5b"
	var gotPredict int
	mock.ChatStreamWithThinkingFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {
		gotPredict = opts.NumPredict
		cb(llm.StreamChunk{Content: "ok"})
		cb(llm.StreamChunk{Done: true, DoneReason: backend.DoneReasonStop})
		return nil
	}
	srv := thinkingRig(t, mock, nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t,
		"deepseek-r1:1.5b", "standard", "a short question"))

	r1, _, _, _ := thinkingLimits("deepseek-r1:1.5b", "standard")
	if want := r1 + NativeAnswerBudgetTokens; gotPredict != want {
		t.Errorf("phase 1 num_predict = %d, want %d (thinking budget %d + answer budget %d)",
			gotPredict, want, r1, NativeAnswerBudgetTokens)
	}
	if NativeAnswerBudgetTokens <= 1024 {
		t.Errorf("NativeAnswerBudgetTokens = %d, the old budget that cut answers off", NativeAnswerBudgetTokens)
	}
}

// TestNativeThinkingByteBoundScalesWithDepth pins the bound's arithmetic.
func TestNativeThinkingByteBoundScalesWithDepth(t *testing.T) {
	std, _, _, _ := thinkingLimits("gemma4:12b", "standard")
	quick, _, _, _ := thinkingLimits("gemma4:12b", "quick")
	deep, _, _, _ := thinkingLimits("gemma4:12b", "deep")
	bs, bq, bd := nativeThinkingByteBound(std), nativeThinkingByteBound(quick), nativeThinkingByteBound(deep)
	if !(bq < bs && bs < bd) {
		t.Fatalf("bound does not scale with depth: quick=%d standard=%d deep=%d", bq, bs, bd)
	}
	// The old 1,824-token all-thinking run measured about 7,800 bytes.
	if bs < 7500 || bs > 8200 {
		t.Errorf("standard bound = %d bytes, want about 7,800 (where the old pool cut thinking)", bs)
	}
}

// TestNativeThinkingOverBoundGoesToTheReservePass is the trigger: thinking
// passes the byte bound with no content, phase 1 is cancelled, and the reserve
// pass answers. A cancel we issued is not reported as a stream error.
func TestNativeThinkingOverBoundGoesToTheReservePass(t *testing.T) {
	const answer = "ANSWER-AFTER-BOUNDED-THINKING"
	model := "deepseek-r1:1.5b"
	bound := func() int { r1, _, _, _ := thinkingLimits(model, "standard"); return nativeThinkingByteBound(r1) }()

	mock := backend.NewMockBackend()
	mock.DefaultModel = model
	var sentAfterCancel bool
	var cancelled bool
	mock.ChatStreamWithThinkingFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {
		piece := strings.Repeat("t", 500)
		for sent := 0; sent <= bound+2000; sent += len(piece) {
			if ctx.Err() != nil {
				cancelled = true
				return ctx.Err()
			}
			cb(llm.StreamChunk{Thinking: piece})
		}
		// Anything delivered after the cut must be ignored.
		if ctx.Err() != nil {
			cancelled = true
			sentAfterCancel = true
			cb(llm.StreamChunk{Content: "LATE-PHASE-ONE-CONTENT"})
			return ctx.Err()
		}
		cb(llm.StreamChunk{Done: true, DoneReason: backend.DoneReasonLength, CompletionTokens: opts.NumPredict})
		return nil
	}
	var reserveRan bool
	mock.ChatStreamWithOptionsFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {
		if !isReservePass(messages, opts) {
			return nil
		}
		reserveRan = true
		cb(llm.StreamChunk{Content: answer})
		cb(llm.StreamChunk{Done: true, DoneReason: backend.DoneReasonStop, CompletionTokens: 90, PromptTokens: 2058})
		return nil
	}

	srv := thinkingRig(t, mock, nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t, model, "standard", "a question that makes it think forever"))
	body := rec.Body.String()

	if !cancelled {
		t.Errorf("phase 1 was never cancelled although thinking passed the %d-byte bound", bound)
	}
	if !reserveRan {
		t.Fatalf("over-long thinking did not reach the reserve pass.\nstream body:\n%s", body)
	}
	if !strings.Contains(body, answer) {
		t.Errorf("the reserve answer never reached the client.\nstream body:\n%s", body)
	}
	if strings.Contains(body, "LATE-PHASE-ONE-CONTENT") && sentAfterCancel {
		t.Errorf("content delivered after the cut leaked into the answer.\nstream body:\n%s", body)
	}
	if strings.Contains(body, `"finish_reason":"length"`) {
		t.Errorf("a complete rescued answer was published as length.\nstream body:\n%s", body)
	}
	if strings.Contains(body, "Request failed") || strings.Contains(body, `"error"`) {
		t.Errorf("our own cancel was reported as a stream error.\nstream body:\n%s", body)
	}
	if strings.Count(body, "thinking_stop") != 1 {
		t.Errorf("thinking block should close exactly once, got %d.\nstream body:\n%s", strings.Count(body, "thinking_stop"), body)
	}
}

// TestNativeThinkingBoundIgnoredOnceContentStarts: after the first content
// byte the bound no longer applies, so a long answer is never cut by it.
func TestNativeThinkingBoundIgnoredOnceContentStarts(t *testing.T) {
	model := "deepseek-r1:1.5b"
	r1, _, _, _ := thinkingLimits(model, "standard")
	bound := nativeThinkingByteBound(r1)

	mock := backend.NewMockBackend()
	mock.DefaultModel = model
	var cancelled bool
	mock.ChatStreamWithThinkingFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {
		cb(llm.StreamChunk{Thinking: "short plan. "})
		cb(llm.StreamChunk{Content: "START "})
		// Further thinking-channel bytes beyond the bound must not cancel.
		cb(llm.StreamChunk{Thinking: strings.Repeat("x", bound+1000)})
		if ctx.Err() != nil {
			cancelled = true
			return ctx.Err()
		}
		cb(llm.StreamChunk{Content: "END"})
		cb(llm.StreamChunk{Done: true, DoneReason: backend.DoneReasonStop})
		return nil
	}
	var reserveRan bool
	mock.ChatStreamWithOptionsFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {
		reserveRan = true
		return nil
	}
	srv := thinkingRig(t, mock, nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t, model, "standard", "q"))
	body := rec.Body.String()
	if cancelled || reserveRan {
		t.Errorf("the bound fired after content started (cancelled=%v reserveRan=%v)", cancelled, reserveRan)
	}
	if !strings.Contains(body, "END") {
		t.Errorf("answer was cut after content started.\nstream body:\n%s", body)
	}
}

// stoppedWithoutAnswerBackend: phase 1 reasons, emits no content, and ends on a
// normal "stop" -- the measured air-gapped web-search case.
func stoppedWithoutAnswerBackend(model string) *backend.MockBackend {
	mock := backend.NewMockBackend()
	mock.DefaultModel = model
	mock.ChatStreamWithThinkingFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {
		cb(llm.StreamChunk{Thinking: "The user wants a web search. Tool: Web search (deep research). "})
		cb(llm.StreamChunk{Done: true, DoneReason: backend.DoneReasonStop,
			CompletionTokens: 178, PromptTokens: 796})
		return nil
	}
	return mock
}

func TestReplyReserveRunsOnStopWithReasoningAndNoContent(t *testing.T) {
	const answer = "I can't search the web in air-gapped mode; from memory, ..."
	mock := stoppedWithoutAnswerBackend("deepseek-r1:1.5b")
	var reserveCalls int
	mock.ChatStreamWithOptionsFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {
		if !isReservePass(messages, opts) {
			return nil
		}
		reserveCalls++
		if strings.Contains(messages[len(messages)-1].Content, "budget for this turn is exhausted") {
			t.Errorf("the reserve prompt claims a budget ran out on a turn that ended on stop")
		}
		cb(llm.StreamChunk{Content: answer})
		cb(llm.StreamChunk{Done: true, DoneReason: backend.DoneReasonStop, CompletionTokens: 40, PromptTokens: 900})
		return nil
	}
	srv := thinkingRig(t, mock, nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t, "deepseek-r1:1.5b", "standard", "search the web for the latest Go release"))
	body := rec.Body.String()
	if reserveCalls != 1 {
		t.Fatalf("reserve pass ran %d times, want exactly 1.\nstream body:\n%s", reserveCalls, body)
	}
	if !strings.Contains(body, "air-gapped mode") {
		t.Errorf("the answer never reached the client.\nstream body:\n%s", body)
	}
	if strings.Contains(body, `"finish_reason":"length"`) {
		t.Errorf("a complete rescued answer was published as length.\nstream body:\n%s", body)
	}
}

func TestReplyReserveDoesNotRunOnStopWithContent(t *testing.T) {
	mock := backend.NewMockBackend()
	mock.DefaultModel = "deepseek-r1:1.5b"
	mock.ChatStreamWithThinkingFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {
		cb(llm.StreamChunk{Thinking: "short plan. "})
		cb(llm.StreamChunk{Content: "PHASE-ONE-FINISHED"})
		cb(llm.StreamChunk{Done: true, DoneReason: backend.DoneReasonStop})
		return nil
	}
	var reserveRan bool
	mock.ChatStreamWithOptionsFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {
		if isReservePass(messages, opts) {
			reserveRan = true
		}
		return nil
	}
	srv := thinkingRig(t, mock, nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t, "deepseek-r1:1.5b", "standard", "q"))
	if reserveRan {
		t.Errorf("the reserve pass ran on a turn that finished with an answer")
	}
	if !strings.Contains(rec.Body.String(), "PHASE-ONE-FINISHED") {
		t.Errorf("phase 1's answer is missing.\nstream body:\n%s", rec.Body.String())
	}
}

func TestReplyReserveEmptyAfterStopGivesAnHonestVisibleMessage(t *testing.T) {
	mock := stoppedWithoutAnswerBackend("deepseek-r1:1.5b")
	var reserveCalls int
	mock.ChatStreamWithOptionsFunc = func(ctx context.Context, m string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {
		if !isReservePass(messages, opts) {
			return nil
		}
		reserveCalls++
		cb(llm.StreamChunk{Done: true, DoneReason: backend.DoneReasonStop})
		return nil
	}
	srv := thinkingRig(t, mock, nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t, "deepseek-r1:1.5b", "standard", "search the web"))
	body := rec.Body.String()
	if reserveCalls != 1 {
		t.Errorf("reserve pass ran %d times, want exactly 1 (no loop)", reserveCalls)
	}
	if !strings.Contains(body, "wrote no answer") {
		t.Errorf("an empty answer reached the user with no explanation.\nstream body:\n%s", body)
	}
	if strings.Contains(body, "budget") {
		t.Errorf("the message claims a budget ran out on a turn that ended on stop.\nstream body:\n%s", body)
	}
}
