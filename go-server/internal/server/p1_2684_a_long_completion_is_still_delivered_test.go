// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/router"
)

// FINISH.md P1-2684. http.Server.WriteTimeout is 300 s and is ABSOLUTE,
// measured from the start of the request. Every SSE path in this tree resets
// its own deadline as it goes; handleNonStreamingCompletion did not, while
// granting the backend generationTimeout() -- thirty minutes by default.
//
// Observed: a two-image request on a cold local model ran 458.881 s, the
// client received RemoteDisconnected with zero bytes, and server.log recorded
// `POST /v1/chat/completions | 200 | 458.881s`.
//
// These drive the REAL mux with ServeHTTP, so the ResponseWriter the handler
// gets is the one under test. httptest.NewServer could not be used: the
// deadline is set on the writer, and a real socket hides it.

// recordingDeadlineWriter already exists in pull_model_liveness_test.go, built
// for exactly this question on the model-pull stream. It is reused rather than
// copied: a second writer recording the same thing is the duplicate-
// implementation defect this repository files more than any other.
//
// It exposes count(); this row needs the VALUE, because the assertion is not
// "a deadline was set" -- that is the call count P0-2002 was wrongly closed on
// -- but "the deadline set covers the inference budget".
func furthestDeadline(d *recordingDeadlineWriter) (time.Time, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if len(d.deadlines) == 0 {
		return time.Time{}, false
	}
	out := d.deadlines[0]
	for _, ts := range d.deadlines[1:] {
		if ts.After(out) {
			out = ts
		}
	}
	return out, true
}

func p12684PostChat(t *testing.T, srv *Server, w http.ResponseWriter) {
	t.Helper()
	body, err := json.Marshal(ChatCompletionRequest{
		Model:    "gemma4:e4b",
		Messages: []ChatMessage{{Role: "user", Content: "p1-2684: a long completion"}},
	})
	if err != nil {
		t.Fatalf("marshalling the request: %v", err)
	}
	req := httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(string(body)))
	req.Header.Set("Content-Type", "application/json")
	srv.router.ServeHTTP(w, req)
}

// The deadline must be pushed past the INFERENCE budget, not past some
// separate constant. A completion the server is willing to spend
// generationTimeout() computing is one it must still be able to deliver.
func TestP12684NonStreamingChatOutlivesTheAbsoluteWriteTimeout(t *testing.T) {
	mockOllama := mockOllamaServer(t, defaultMockChatHandler(t))
	defer mockOllama.Close()

	srv, _ := newV2TestServer(t, mockOllama.URL, router.EngineConfig{SliderPosition: 0}, 0)

	d := &recordingDeadlineWriter{ResponseRecorder: httptest.NewRecorder()}
	before := time.Now()
	p12684PostChat(t, srv, d)

	if d.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", d.Code, d.Body.String())
	}

	furthest, any := furthestDeadline(d)
	if !any {
		t.Fatal("the non-streaming chat path never set a write deadline, so it is still " +
			"bounded by the absolute serverWriteTimeout and a completion slower than that " +
			"is computed in full and thrown away")
	}

	// The furthest deadline set must cover the whole inference budget.
	want := before.Add(generationTimeout())
	if furthest.Before(want) {
		t.Errorf("the furthest write deadline is %v after the request started, but this handler "+
			"grants the backend %v; a completion between the two is computed and undeliverable",
			furthest.Sub(before), generationTimeout())
	}
	if furthest.Sub(before) <= serverWriteTimeout {
		t.Errorf("the write deadline (%v out) does not exceed serverWriteTimeout (%v), "+
			"so nothing changed for the request this row is about",
			furthest.Sub(before), serverWriteTimeout)
	}
}

// The ORDERING is the row, and it is the half a call count cannot see: a
// deadline set after the model returns protects nothing, because the 300
// seconds have already elapsed by then. The assertion is made from INSIDE the
// mock model server, while the handler is blocked waiting for it.
func TestP12684TheDeadlineIsSetBeforeTheModelIsCalledNotAfter(t *testing.T) {
	var (
		d           = &recordingDeadlineWriter{ResponseRecorder: httptest.NewRecorder()}
		seenAtModel int
		modelHit    bool
	)

	mockOllama := mockOllamaServer(t, func(w http.ResponseWriter, r *http.Request) {
		modelHit = true
		seenAtModel = d.count()
		defaultMockChatHandler(t)(w, r)
	})
	defer mockOllama.Close()

	srv, _ := newV2TestServer(t, mockOllama.URL, router.EngineConfig{SliderPosition: 0}, 0)
	p12684PostChat(t, srv, d)

	if !modelHit {
		t.Fatal("the mock model was never called; this test is not exercising the inference path")
	}
	if seenAtModel == 0 {
		t.Error("the model was already running before any write deadline was set; a deadline " +
			"raised after the blocking call cannot save a completion that outlives WriteTimeout")
	}
}
