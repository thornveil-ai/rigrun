// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-181 — the OpenRouter streaming client had no bound of any kind.
//
// WHAT WAS WRONG
// --------------
// `sharedStreamingClient` (client.go) carried no Timeout and the comment
// "No timeout for streaming - controlled via context". Nothing in this package
// controlled anything via the context: the context is the caller's, and for a
// cloud chat turn that is the request context with RIGRUN_GENERATION_TIMEOUT on
// it — thirty minutes by default. P0-170 found the identical comment on three
// clients in internal/llm and fixed those; this one is the same shape on the
// path that is LEAST under our control, a third party over the public internet
// through their proxy to somebody else's GPU.
//
// THE PART THAT IS NOT THE TIMEOUT
// --------------------------------
// 39C's warning, restated because it is what these cases are really for: a
// guard that fires cancels the context, which CLOSES THE BODY, and a closed
// body reads as a clean end of input. `SSEReader.ReadEvent` maps io.EOF to a
// clean finish and `processStream` maps that to `return nil`. So attaching the
// guard without checking it turns a thirty-minute hang into something worse —
// an instant, silent success carrying a truncated answer.
//
// Every case below therefore asserts BOTH halves: that it returns quickly, and
// that what it returns is an error naming the stall.
//
// SAFETY: `httptest` on an ephemeral loopback port. Nothing here touches :8787,
// :11434, or openrouter.ai.
// ---------------------------------------------------------------------------

package cloud

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// silentAfterHeaders is an upstream that accepts the request, replies 200, and
// then says nothing until the test lets it go. It is the exact failure mode:
// not a refused connection, not a slow one — an accepted one that never speaks.
func silentAfterHeaders(t *testing.T, preamble string) *httptest.Server {
	t.Helper()
	release := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		if preamble != "" {
			_, _ = w.Write([]byte(preamble))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
		}
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	// ORDER MATTERS, and getting it wrong deadlocks the whole package.
	// t.Cleanup is LIFO: srv.Close blocks until every in-flight handler
	// returns, and this handler only returns when `release` closes. So the
	// release must be registered LAST to run FIRST.
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(release) })
	return srv
}

// tinyBudgets makes the two budgets small enough to assert against in a unit
// test. It does NOT change the mechanism — the same env vars the product
// documents, read by the same functions — so a run here exercises the shipping
// code path rather than a test-only one.
func tinyBudgets(t *testing.T, firstByte, idle string) {
	t.Helper()
	t.Setenv("RIGRUN_STREAM_FIRST_BYTE_TIMEOUT", firstByte)
	t.Setenv("RIGRUN_STREAM_IDLE_TIMEOUT", idle)
}

func testClient(t *testing.T, baseURL string) *OpenRouterClient {
	t.Helper()
	c := NewOpenRouterClient("sk-or-test-abcdefghijklmnopqrstuvwxyz0123456789")
	c.WithBaseURL(baseURL)
	c.WithCertValidation(false)
	return c
}

// ---------------------------------------------------------------------------
// Nothing is ever sent
// ---------------------------------------------------------------------------

func TestChatStreamBoundsAFirstByteThatNeverArrives(t *testing.T) {
	tinyBudgets(t, "600ms", "10s")
	srv := silentAfterHeaders(t, "")
	c := testClient(t, srv.URL)

	// The caller's context is generous, exactly as the chat handler's is. If
	// the bound came from the caller this test would take a minute.
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()

	start := time.Now()
	err := c.ChatStream(ctx, []ChatMessage{NewUserMessage("hello")}, func(StreamChunk) {})
	elapsed := time.Since(start)

	if err == nil {
		t.Fatal("a stream that sent nothing returned success — the guard fired and " +
			"the closed body read as a clean end of input, which is the trap this item names")
	}
	if !strings.Contains(err.Error(), "sent nothing") {
		t.Fatalf("the error does not name the stall: %v", err)
	}
	if elapsed > 20*time.Second {
		t.Fatalf("took %s: the bound is not the first-byte budget", elapsed)
	}
	if !strings.Contains(err.Error(), srv.URL) {
		t.Errorf("the error should name the endpoint that went quiet, got: %v", err)
	}
}

// ---------------------------------------------------------------------------
// It speaks, then stops — the case that returns a WRONG SUCCESS without the
// explicit post-stream check
// ---------------------------------------------------------------------------

func TestChatStreamBoundsSilenceAfterPartialOutput(t *testing.T) {
	tinyBudgets(t, "10s", "600ms")
	srv := silentAfterHeaders(t, "data: {\"choices\":[{\"delta\":{\"content\":\"par\"}}]}\n\n")
	c := testClient(t, srv.URL)

	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()

	var got strings.Builder
	start := time.Now()
	err := c.ChatStream(ctx, []ChatMessage{NewUserMessage("hello")}, func(chunk StreamChunk) {
		got.WriteString(chunk.GetContent())
	})
	elapsed := time.Since(start)

	if err == nil {
		t.Fatal("a stream that stopped mid-answer reported SUCCESS. The partial content " +
			"would be saved as the model's complete reply")
	}
	if !strings.Contains(err.Error(), "stopped mid-answer") {
		t.Fatalf("the error does not name the stall: %v", err)
	}
	if elapsed > 20*time.Second {
		t.Fatalf("took %s: the bound is not the idle budget", elapsed)
	}
	// What arrived is kept. The guard reports why it stopped; it does not throw
	// away the answer so far.
	if got.String() != "par" {
		t.Errorf("partial content should survive the stall, got %q", got.String())
	}
}

func TestChatStreamWithToolsBoundsAFirstByteThatNeverArrives(t *testing.T) {
	// The agentic path. It runs many turns back to back, so one silent turn
	// used to stall an entire run.
	tinyBudgets(t, "600ms", "10s")
	srv := silentAfterHeaders(t, "")
	c := testClient(t, srv.URL)

	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()

	start := time.Now()
	err := c.ChatStreamWithTools(ctx, "anthropic/claude-3-haiku",
		[]ChatMessage{NewUserMessage("hello")}, nil,
		func(StreamChunk) {}, func(ToolUseData) {})
	elapsed := time.Since(start)

	if err == nil {
		t.Fatal("the tool-streaming path returned success on a stream that sent nothing")
	}
	if !strings.Contains(err.Error(), "sent nothing") {
		t.Fatalf("the error does not name the stall: %v", err)
	}
	if elapsed > 20*time.Second {
		t.Fatalf("took %s: the bound is not the first-byte budget", elapsed)
	}
}

// ---------------------------------------------------------------------------
// The bound must not cut a healthy stream
// ---------------------------------------------------------------------------

func TestAHealthyStreamIsNotCutByTheGuard(t *testing.T) {
	// The reason this is a guard and not http.Client.Timeout. Total duration
	// here is well past the idle budget; no individual silence is.
	tinyBudgets(t, "5s", "700ms")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		f, _ := w.(http.Flusher)
		for i := 0; i < 8; i++ {
			_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"x\"}}]}\n\n"))
			if f != nil {
				f.Flush()
			}
			time.Sleep(250 * time.Millisecond)
		}
		_, _ = w.Write([]byte("data: [DONE]\n\n"))
		if f != nil {
			f.Flush()
		}
	}))
	defer srv.Close()

	c := testClient(t, srv.URL)
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()

	var got strings.Builder
	if err := c.ChatStream(ctx, []ChatMessage{NewUserMessage("hello")}, func(chunk StreamChunk) {
		got.WriteString(chunk.GetContent())
	}); err != nil {
		t.Fatalf("a healthy 2-second stream was cut: %v", err)
	}
	if got.String() != "xxxxxxxx" {
		t.Fatalf("lost content from a healthy stream: %q", got.String())
	}
}

// ---------------------------------------------------------------------------
// The caller's own cancellation still reads as cancellation
// ---------------------------------------------------------------------------

func TestCallerCancellationIsNotReportedAsAStall(t *testing.T) {
	// The guard adds a reason; it does not take one away. A user pressing stop
	// must not be told the far end went quiet.
	tinyBudgets(t, "30s", "30s")
	srv := silentAfterHeaders(t, "")
	c := testClient(t, srv.URL)

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(300 * time.Millisecond)
		cancel()
	}()

	err := c.ChatStream(ctx, []ChatMessage{NewUserMessage("hello")}, func(StreamChunk) {})
	if err == nil {
		t.Fatal("a cancelled stream returned success")
	}
	if strings.Contains(err.Error(), "sent nothing") || strings.Contains(err.Error(), "stopped mid-answer") {
		t.Fatalf("a caller cancellation was reported as a stall: %v", err)
	}
}
