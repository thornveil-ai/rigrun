// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// FINISH.md P0-170, the half that is easy to miss.
//
// The item names ChatStream* in internal/llm, and fixing only that would leave
// the OTHER streaming implementation unbounded -- LlamaCppClient.doSSE, which is
// what serves vLLM and llama.cpp. After P0-174 that is the path a desktop takes
// as soon as its chat is retargeted onto a model server on the network, so
// fixing only internal/llm would repair the case that happens less often and
// miss the one that happens more.

// sseData is one SSE event carrying a JSON payload.
func sseData(payload string) string {
	return fmt.Sprintf("data: %s\n\n", payload)
}

const (
	ssePartial = `{"choices":[{"index":0,"delta":{"content":"partial"}}]}`
	sseToken   = `{"choices":[{"index":0,"delta":{"content":"x"}}]}`
	sseStop    = `{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`
)

// TestSSEStreamBoundsAStalledUpstream: the server sends one SSE chunk and then
// stops. Before this, the call sat there until the caller's deadline.
func TestSSEStreamBoundsAStalledUpstream(t *testing.T) {
	t.Setenv("RIGRUN_STREAM_FIRST_BYTE_TIMEOUT", "400ms")
	t.Setenv("RIGRUN_STREAM_IDLE_TIMEOUT", "400ms")

	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		f, _ := w.(http.Flusher)
		_, _ = w.Write([]byte(sseData(ssePartial)))
		f.Flush()
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(release) })

	c := NewLlamaCppClient(LlamaCppConfig{BaseURL: srv.URL, DefaultModel: "m"})

	var got string
	start := time.Now()
	err := c.ChatStream(context.Background(), "m", []llm.Message{{Role: "user", Content: "hi"}},
		func(ch llm.StreamChunk) { got += ch.Content })
	took := time.Since(start)

	if err == nil {
		t.Fatal("a stalled SSE stream returned no error; a truncated answer was reported as a " +
			"clean completion")
	}
	if took > 5*time.Second {
		t.Fatalf("the stall took %s to report with a 400ms budget", took)
	}
	if !strings.Contains(err.Error(), "stopped mid-answer") {
		t.Fatalf("error %q does not name the stall", err.Error())
	}
	if got != "partial" {
		t.Fatalf("delivered content = %q, want the partial answer kept", got)
	}
}

// TestSSEStreamIsNotCutOffWhileHealthy rules out the wrong fix here too: a
// single http.Client{Timeout} short enough to catch the stall above would kill
// this perfectly healthy stream halfway through.
func TestSSEStreamIsNotCutOffWhileHealthy(t *testing.T) {
	t.Setenv("RIGRUN_STREAM_FIRST_BYTE_TIMEOUT", "400ms")
	t.Setenv("RIGRUN_STREAM_IDLE_TIMEOUT", "400ms")

	const chunks = 12
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		f, _ := w.(http.Flusher)
		for i := 0; i < chunks; i++ {
			select {
			case <-r.Context().Done():
				return
			case <-time.After(100 * time.Millisecond):
			}
			_, _ = w.Write([]byte(sseData(sseToken)))
			f.Flush()
		}
		_, _ = w.Write([]byte(sseData(sseStop)))
		_, _ = w.Write([]byte(sseData("[DONE]")))
		f.Flush()
	}))
	t.Cleanup(srv.Close)

	c := NewLlamaCppClient(LlamaCppConfig{BaseURL: srv.URL, DefaultModel: "m"})
	n := 0
	start := time.Now()
	err := c.ChatStream(context.Background(), "m", []llm.Message{{Role: "user", Content: "hi"}},
		func(ch llm.StreamChunk) {
			if ch.Content != "" {
				n++
			}
		})
	took := time.Since(start)
	if err != nil {
		t.Fatalf("a healthy %s SSE stream was cut off: %v", took, err)
	}
	if took < 1*time.Second {
		t.Fatalf("stream finished in %s; it was meant to outlast a single 400ms budget", took)
	}
	if n != chunks {
		t.Fatalf("received %d content chunks, want %d", n, chunks)
	}
}
