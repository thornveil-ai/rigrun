// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// chat_stream_liveness_test.go — P0-202.
//
// THE EVENT THESE EXIST FOR. On the owner's box every extended-thinking chat on
// gemma4:12b failed at 90.5 seconds with "Request failed. Please try again.",
// reproduced 4x by 41E in the packaged app and again here against real Ollama:
//
//	STREAM_ROUTE   | model=gemma4:12b tier=Local ...
//	THINKING_NATIVE| model=gemma4:12b                     [15:04:28]
//	STREAM_ERROR   | tier=local native_thinking=true
//	                 error=llamacpp: stream read error: context deadline exceeded
//	STREAM_COMPLETE| tier=Local tokens=0                  [15:05:58]
//	THINKING_CLEANUP | forced_close duration_ms=78332
//
// Ninety seconds exactly. The cause was NOT a missing SSE heartbeat — the chat
// handler has had one since Stage 6, and it fired six times during that window.
// It was an absolute wall-clock cap on native thinking:
//
//	nativeThinkTimeout := nativeGenTime * 3   // 30s * 3 = 90s for any 12B+ model
//	                                          // clamped to [30s, 120s]
//
// Wall-clock applied to work that was going perfectly. The error string is the
// tell and it is worth stating once: `context deadline exceeded` is
// context.DeadlineExceeded from that cap. A blown SSE write deadline reads
// `i/o timeout` and cannot surface from a READ of the upstream body.
//
// Four defects are covered here, one test each:
//
//	1. the wall-clock cap    (TestNativeThinkingHasNoWallClockDeadline)
//	2. thinking is progress  (TestThinkingTokensCountAsStreamProgress)
//	3. the write deadline    (TestChatStreamRearmsItsWriteDeadline)
//	4. the silent cancel     (TestHungThinkingStreamIsStillEndedByCancellation)

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/streaming"
)

// thinkingRig builds a server whose only backend is the supplied mock.
func thinkingRig(t *testing.T, b backend.FullBackend, reg *streaming.StreamRegistry) *Server {
	t.Helper()
	return NewServerWithConfig(0, ServerConfig{
		Auth:           NoAuthConfig(),
		Backend:        b,
		StreamRegistry: reg,
	})
}

// streamingThinkingRequest is the wire body for an extended-thinking chat.
func streamingThinkingRequest(t *testing.T, model, depth, prompt string) *http.Request {
	t.Helper()
	body, err := json.Marshal(map[string]any{
		"model":             model,
		"stream":            true,
		"extended_thinking": true,
		"thinking_depth":    depth,
		"messages": []map[string]string{
			{"role": "user", "content": prompt},
		},
	})
	if err != nil {
		t.Fatalf("marshalling request: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	return req
}

// TestNativeThinkingHasNoWallClockDeadline is the P0-202 acceptance criterion.
//
// The backend emits thinking tokens — and NOTHING else — for longer than the
// removed cap allowed, then answers. A stream that is producing must survive.
//
// THE 31 SECONDS ARE NOT PADDING. The removed expression was
// max(30s, min(120s, thinkingGenTime*3)), so 30 seconds was its FLOOR: no model
// name and no depth could make it smaller. deepseek-r1:1.5b at "quick" depth is
// the cheapest combination that reaches that floor (15s/2*3 = 22.5s, clamped up
// to 30s). To falsify a 30-second floor the stub has to outlive it, so this
// test costs 31 seconds and there is no shorter honest version of it.
//
// Reverting the fix fails this test: the stub's context is cancelled at 30s, it
// returns context.DeadlineExceeded, the handler writes a stream_interrupted
// error event, and the answer never arrives.
func TestNativeThinkingHasNoWallClockDeadline(t *testing.T) {
	const (
		thinkFor = 31 * time.Second
		tick     = 250 * time.Millisecond
		answer   = "SURVIVED-THE-OLD-CAP"
	)

	var reachedTheEnd bool

	mock := backend.NewMockBackend()
	mock.DefaultModel = "deepseek-r1:1.5b"
	mock.ChatStreamWithThinkingFunc = func(ctx context.Context, model string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {

		deadline := time.Now().Add(thinkFor)
		for time.Now().Before(deadline) {
			select {
			case <-ctx.Done():
				// This is the old behaviour: the cap cancelled a healthy
				// generation. Report it the way the real backend does.
				return ctx.Err()
			case <-time.After(tick):
			}
			cb(llm.StreamChunk{Thinking: "still reasoning. "})
		}
		cb(llm.StreamChunk{Content: answer})
		cb(llm.StreamChunk{Done: true, DoneReason: "stop", CompletionTokens: 7, PromptTokens: 3})
		reachedTheEnd = true
		return nil
	}

	srv := thinkingRig(t, mock, nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t,
		"deepseek-r1:1.5b", "quick", "think for a long time, then answer"))

	body := rec.Body.String()

	if !reachedTheEnd {
		t.Fatalf("the backend was cut off before it could answer — a wall-clock deadline is still capping native thinking.\nstream body:\n%s", body)
	}
	if strings.Contains(body, "stream_interrupted") {
		t.Errorf("the stream reported itself interrupted while the model was producing tokens.\nstream body:\n%s", body)
	}
	if !strings.Contains(body, answer) {
		t.Errorf("the answer never reached the client.\nstream body:\n%s", body)
	}
	if !strings.Contains(body, "thinking_start") {
		t.Errorf("no thinking_start event: the test did not exercise the native-thinking path at all.\nstream body:\n%s", body)
	}
}

// TestThinkingTokensCountAsStreamProgress covers the half of P0-202 that the
// 90-second cap was hiding.
//
// liveStream.touch() used to be called from sendChunk alone — that is, on
// CONTENT only. A native-thinking phase is by definition a stretch with no
// content, so to the P1-8 idle reaper a model reasoning hard looked exactly
// like a model that had hung, and the reaper would have cancelled it at the
// 120-second mark. That never got observed because the wall-clock cap killed
// the stream at 90 seconds first. Removing the cap without this would have
// moved the cliff from 90 seconds to 120 and changed nothing else.
//
// The assertion is direct rather than waiting for the reaper: the reaper's
// sweep interval is a fixed 30 seconds, and a test may not spend that to
// observe a timestamp it can read.
//
// Reverting the fix fails this test: LastActive never moves during thinking.
func TestThinkingTokensCountAsStreamProgress(t *testing.T) {
	reg := streaming.NewStreamRegistry(streaming.NewStreamMetrics())
	rec := httptest.NewRecorder()

	var (
		beforeThinking time.Time
		afterThinking  time.Time
		sampled        bool
	)

	// Both samples are taken on the handler's own goroutine — the mock's
	// callback is invoked synchronously — so reading LastActive here races
	// with nothing.
	sample := func() (time.Time, bool) {
		id := rec.Header().Get("X-Stream-Id")
		if id == "" {
			return time.Time{}, false
		}
		entry, ok := reg.Get(id)
		if !ok {
			return time.Time{}, false
		}
		return entry.LastActive, true
	}

	mock := backend.NewMockBackend()
	mock.DefaultModel = "deepseek-r1:1.5b"
	mock.ChatStreamWithThinkingFunc = func(ctx context.Context, model string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {

		var ok bool
		if beforeThinking, ok = sample(); !ok {
			// Loudly, not quietly: a test that cannot observe the registry has
			// not checked anything, and must say so rather than pass.
			t.Error("the stream was not registered — this test observed nothing")
			return nil
		}

		// Long enough that a moved timestamp cannot be clock granularity.
		time.Sleep(50 * time.Millisecond)
		cb(llm.StreamChunk{Thinking: "reasoning, with no content in sight. "})
		time.Sleep(50 * time.Millisecond)
		cb(llm.StreamChunk{Thinking: "still reasoning. "})

		if afterThinking, sampled = sample(); !sampled {
			t.Error("the stream left the registry mid-thought")
			return nil
		}

		cb(llm.StreamChunk{Content: "done"})
		cb(llm.StreamChunk{Done: true, DoneReason: "stop"})
		return nil
	}

	srv := thinkingRig(t, mock, reg)
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t,
		"deepseek-r1:1.5b", "quick", "think, then answer"))

	if !sampled {
		t.Fatal("never sampled the registry: the assertion below would be vacuous")
	}
	if !afterThinking.After(beforeThinking) {
		t.Errorf("thinking tokens did not register as activity: LastActive stayed at %v.\n"+
			"The 120-second idle reaper cannot tell this stream from a hung one.",
			beforeThinking)
	}
}

// TestChatStreamRearmsItsWriteDeadline covers the defect the brief named:
// /v1/chat/completions was the only streaming handler in the tree that never
// took itself off the ABSOLUTE http.Server.WriteTimeout.
//
// The agentic, orchestrator-run, build-view and artifact-event paths all call
// extendSSEDeadline. The chat path did not — not at header time, not on a
// chunk, and not on its heartbeat. Its heartbeat wrote bytes, and no number of
// bytes moves an absolute deadline; that is stated in sse_deadline.go's own
// comment and was then true of this handler for as long as the comment existed.
//
// Reverting the fix fails this test: zero deadlines are set, so the stream is
// bounded at a flat 300 seconds from the start of the request no matter how
// healthy it is. Measured live at 392 seconds after the fix.
func TestChatStreamRearmsItsWriteDeadline(t *testing.T) {
	d := &deadlineWriter{ResponseRecorder: httptest.NewRecorder()}

	mock := backend.NewMockBackend()
	mock.DefaultModel = "deepseek-r1:1.5b"
	mock.ChatStreamWithThinkingFunc = func(ctx context.Context, model string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {
		cb(llm.StreamChunk{Thinking: "brief thought. "})
		cb(llm.StreamChunk{Content: "first token "})
		cb(llm.StreamChunk{Content: "second token"})
		cb(llm.StreamChunk{Done: true, DoneReason: "stop"})
		return nil
	}

	before := time.Now()
	srv := thinkingRig(t, mock, nil)
	srv.router.ServeHTTP(d, streamingThinkingRequest(t,
		"deepseek-r1:1.5b", "quick", "answer briefly"))

	// One at beginSSEStream, one per content chunk, one per thinking token.
	if len(d.deadlines) < 3 {
		t.Fatalf("the chat stream set %d write deadlines; it must arm one when the "+
			"stream opens and rearm on every token, or a long answer dies at the "+
			"absolute WriteTimeout", len(d.deadlines))
	}
	for i, got := range d.deadlines {
		if !got.After(before.Add(SSEWriteWindow - 5*time.Second)) {
			t.Errorf("deadline %d (%v) is not ~%v past the start of the request",
				i, got, SSEWriteWindow)
		}
	}
}

// TestHungThinkingStreamIsStillEndedByCancellation is the other direction, and
// it is the test that earns the right to delete a timeout.
//
// P0-202 removes an absolute deadline. Removing a bound is only safe if some
// other mechanism still ends a generation that will never produce anything, so
// this pins the one that does: the P1-8 stream registry. The reaper cancels an
// entry that has gone idle past its timeout by calling the very same
// entry.Cancel this test calls directly — driving it through the reaper instead
// would cost the reaper's fixed 30-second sweep interval to observe nothing
// extra, since the sweep's only action IS this cancel.
//
// IT FOUND A SECOND DEFECT, which is why it is a falsifier and not just a
// guard. The cancellation itself always worked. What did not is that the
// client was never told: the post-stream block skipped every write whenever
// streamCtx was cancelled, on the reasoning that the client had hung up. That
// reasoning holds for a client disconnect and for nothing else. A reaper
// cancel, a DELETE /v1/streams/{id} and a Shutdown cancel the same context
// with the client still sitting there, and it received no error event, no
// [DONE] and no finish_reason — the response just stopped, which the desktop
// SSE client reads as a dropped connection and RECONNECTS from.
//
// That was survivable while a 90-second deadline killed thinking streams
// first. P0-202 removes that deadline and makes the reaper the primary thing
// that ends a hung thinking phase, so the silent cancel became the user-facing
// behaviour. Trading "Request failed" for "nothing ever happens" is not a fix,
// so server.go now distinguishes the two using the request context captured
// BEFORE beginStream wrapped it.
//
// Reverting that distinction fails this test: the body carries thinking_stop
// and then simply ends.
func TestHungThinkingStreamIsStillEndedByCancellation(t *testing.T) {
	reg := streaming.NewStreamRegistry(streaming.NewStreamMetrics())
	rec := httptest.NewRecorder()

	sawCancel := make(chan struct{})

	mock := backend.NewMockBackend()
	mock.DefaultModel = "deepseek-r1:1.5b"
	mock.ChatStreamWithThinkingFunc = func(ctx context.Context, model string,
		messages []llm.Message, opts *llm.Options, cb llm.StreamCallback) error {

		// One thinking token so the stream is registered and visibly "thinking",
		// then silence forever — the hung upstream this test is about.
		cb(llm.StreamChunk{Thinking: "about to hang. "})

		id := rec.Header().Get("X-Stream-Id")
		if id == "" {
			t.Error("the stream was not registered — this test observed nothing")
			return nil
		}
		go func() {
			// Stand in for the idle reaper's sweep.
			time.Sleep(100 * time.Millisecond)
			if err := reg.Cancel(id); err != nil {
				t.Errorf("cancelling the registered stream: %v", err)
			}
		}()

		select {
		case <-ctx.Done():
			close(sawCancel)
			return ctx.Err()
		case <-time.After(30 * time.Second):
			t.Error("a hung thinking phase was never cancelled: nothing bounds it any more")
			return nil
		}
	}

	srv := thinkingRig(t, mock, reg)
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t,
		"deepseek-r1:1.5b", "quick", "hang forever"))

	select {
	case <-sawCancel:
	default:
		t.Fatal("the streaming context was never cancelled")
	}

	body := rec.Body.String()
	if !strings.Contains(body, "stream_interrupted") {
		t.Errorf("a cancelled stream must tell the client it was interrupted.\nstream body:\n%s", body)
	}
	if !strings.Contains(body, "[Thinking interrupted]") {
		t.Errorf("the open thinking block must be closed on cancellation.\nstream body:\n%s", body)
	}
}

func TestQuickEffortSkipsTheSimulatedThinkingPass(t *testing.T) {
	reg := streaming.NewStreamRegistry(streaming.NewStreamMetrics())
	rec := httptest.NewRecorder()

	mock := backend.NewMockBackend()
	mock.DefaultModel = "gemma3:4b"

	srv := thinkingRig(t, mock, reg)
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t,
		"gemma3:4b", "adaptive", "What is the capital of Japan? One word."))

	body := rec.Body.String()
	if strings.Contains(body, "event: thinking_start") {
		t.Fatalf("expected adaptive quick prompt on non-thinking model to skip simulated thinking pass; got:\n%s", body)
	}
}

func TestAdaptiveDeepStillRunsThePass(t *testing.T) {
	reg := streaming.NewStreamRegistry(streaming.NewStreamMetrics())
	rec := httptest.NewRecorder()

	mock := backend.NewMockBackend()
	mock.DefaultModel = "gemma3:4b"

	srv := thinkingRig(t, mock, reg)
	srv.router.ServeHTTP(rec, streamingThinkingRequest(t,
		"gemma3:4b", "adaptive",
		"Compare the trade-offs between consensus replication and asynchronous primary-replica failover under network partitions in detail."))

	body := rec.Body.String()
	if !strings.Contains(body, "event: thinking_start") {
		t.Fatalf("expected adaptive deep prompt on non-thinking model to run simulated thinking pass; got:\n%s", body)
	}
}
