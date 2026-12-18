// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package llm

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// FINISH.md P0-170 — ChatStream* had no timeout at all.
//
// Every one of these tests fails if the guard is removed from client.go, and
// TestHealthyLongStreamIsNotCutOff fails if the guard is replaced by the
// obvious-looking http.Client{Timeout: N}. That pair is the point: the fix has
// to bound a hang WITHOUT bounding a long, healthy answer.

const (
	testFirstByte = "RIGRUN_STREAM_FIRST_BYTE_TIMEOUT"
	testIdle      = "RIGRUN_STREAM_IDLE_TIMEOUT"
)

func tinyBudgets(t *testing.T) {
	t.Helper()
	t.Setenv(testFirstByte, "400ms")
	t.Setenv(testIdle, "400ms")
}

func clientFor(url string) *Client {
	return NewClientWithConfig(&ClientConfig{BaseURL: url, DefaultModel: "test-model"})
}

// silentServer accepts the request and then says nothing until the client goes
// away.
//
// The release channel is not decoration. A handler parked only on
// r.Context().Done() does not reliably wake on Windows when the client aborts a
// request whose body the handler never read, and httptest.Server.Close then
// blocks on that handler forever. The first run of these tests passed every
// assertion and hung in CLEANUP, which reads exactly like a broken fix and is
// not one. Cleanups run LIFO, so registering the release AFTER Close makes the
// release run FIRST. writeHeaders decides whether it commits a response first, which is the
// difference between a hang in http.Client.Do and a hang in the body read --
// both were unbounded before this item.
func silentServer(t *testing.T, writeHeaders bool) *httptest.Server {
	t.Helper()
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if writeHeaders {
			w.Header().Set("Content-Type", "application/x-ndjson")
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
		}
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(release) })
	return srv
}

func assertStall(t *testing.T, err error, wantPhrase string, took time.Duration) {
	t.Helper()
	if err == nil {
		t.Fatal("a stream that never produced anything returned no error")
	}
	if took > 5*time.Second {
		t.Fatalf("the stall took %s to report with a 400ms budget; the budget is not being applied", took)
	}
	var ce *ClientError
	if !errors.As(err, &ce) {
		t.Fatalf("error %v is not a *ClientError", err)
	}
	if ce.Type != ErrTypeTimeout {
		t.Fatalf("error type = %v, want ErrTypeTimeout — a stall is not a cancellation and is not "+
			"an absent server", ce.Type)
	}
	if !strings.Contains(err.Error(), wantPhrase) {
		t.Fatalf("error %q does not say %q; the user is told a stall happened but not which one",
			err.Error(), wantPhrase)
	}
	if strings.Contains(strings.ToLower(err.Error()), "cancel") {
		t.Fatalf("error %q reports the guard's own cancellation as the cause; the user did not "+
			"press stop", err.Error())
	}
}

// TestChatStreamBoundsTimeToFirstByteBeforeHeaders: the server accepts the
// connection and never responds. Before P0-170 this ran until the CALLER's
// deadline, which for a chat request is RIGRUN_GENERATION_TIMEOUT -- 30 minutes.
func TestChatStreamBoundsTimeToFirstByteBeforeHeaders(t *testing.T) {
	tinyBudgets(t)
	srv := silentServer(t, false)
	c := clientFor(srv.URL)

	start := time.Now()
	err := c.ChatStream(context.Background(), "test-model",
		[]Message{{Role: "user", Content: "hi"}}, func(StreamChunk) {})
	assertStall(t, err, "sent nothing for", time.Since(start))
}

// TestChatStreamBoundsTimeToFirstByteAfterHeaders is the same hang one layer
// later: headers arrive (Ollama sends them before the model has produced
// anything) and then nothing does. This is why Transport.ResponseHeaderTimeout
// is not the fix -- it would have been satisfied here.
func TestChatStreamBoundsTimeToFirstByteAfterHeaders(t *testing.T) {
	tinyBudgets(t)
	srv := silentServer(t, true)
	c := clientFor(srv.URL)

	start := time.Now()
	err := c.ChatStream(context.Background(), "test-model",
		[]Message{{Role: "user", Content: "hi"}}, func(StreamChunk) {})
	assertStall(t, err, "sent nothing for", time.Since(start))
}

// TestChatStreamBoundsInterTokenSilence: tokens arrive, then stop. Whatever
// arrived stays -- the user keeps the partial answer and gets a reason it
// ended, instead of a partial answer under a spinner that never resolves.
func TestChatStreamBoundsInterTokenSilence(t *testing.T) {
	tinyBudgets(t)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f, _ := w.(http.Flusher)
		_, _ = w.Write([]byte(`{"model":"test-model","message":{"role":"assistant","content":"partial"},"done":false}` + "\n"))
		f.Flush()
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(release) })
	c := clientFor(srv.URL)

	var mu sync.Mutex
	var got string
	start := time.Now()
	err := c.ChatStream(context.Background(), "test-model",
		[]Message{{Role: "user", Content: "hi"}}, func(ch StreamChunk) {
			mu.Lock()
			got += ch.Content
			mu.Unlock()
		})
	assertStall(t, err, "stopped mid-answer", time.Since(start))

	mu.Lock()
	defer mu.Unlock()
	if got != "partial" {
		t.Fatalf("delivered content = %q, want the partial answer %q to have been kept", got, "partial")
	}
}

// TestHealthyLongStreamIsNotCutOff is the test that rules out the wrong fix.
//
// This stream runs for well over a second in 100ms steps. A single
// http.Client{Timeout: 400ms} -- which is what "just add a timeout" produces --
// kills it at 400ms with a healthy model mid-sentence. Two budgets do not,
// because neither silence ever exceeds its own.
func TestHealthyLongStreamIsNotCutOff(t *testing.T) {
	tinyBudgets(t)
	const chunks = 12
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f, _ := w.(http.Flusher)
		for i := 0; i < chunks; i++ {
			select {
			case <-r.Context().Done():
				return
			case <-time.After(100 * time.Millisecond):
			}
			_, _ = w.Write([]byte(`{"model":"test-model","message":{"role":"assistant","content":"x"},"done":false}` + "\n"))
			f.Flush()
		}
		_, _ = w.Write([]byte(`{"model":"test-model","message":{"role":"assistant","content":""},"done":true}` + "\n"))
		f.Flush()
	}))
	t.Cleanup(srv.Close)
	c := clientFor(srv.URL)

	var mu sync.Mutex
	n := 0
	start := time.Now()
	err := c.ChatStream(context.Background(), "test-model",
		[]Message{{Role: "user", Content: "hi"}}, func(ch StreamChunk) {
			mu.Lock()
			if ch.Content != "" {
				n++
			}
			mu.Unlock()
		})
	took := time.Since(start)
	if err != nil {
		t.Fatalf("a healthy %s stream was cut off: %v", took, err)
	}
	if took < 1*time.Second {
		t.Fatalf("the stream finished in %s; it was meant to outlast a single 400ms budget", took)
	}
	mu.Lock()
	defer mu.Unlock()
	if n != chunks {
		t.Fatalf("received %d content chunks, want %d", n, chunks)
	}
}

// TestCallerCancellationIsStillReportedAsCancellation: the guard must not
// swallow the case P0-164 fixed. A user pressing stop is a cancellation, and it
// still says so.
func TestCallerCancellationIsStillReportedAsCancellation(t *testing.T) {
	tinyBudgets(t)
	t.Setenv(testFirstByte, "30s") // long, so the guard cannot be the one that fires
	srv := silentServer(t, true)
	c := clientFor(srv.URL)

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(200 * time.Millisecond)
		cancel()
	}()

	err := c.ChatStream(ctx, "test-model", []Message{{Role: "user", Content: "hi"}}, func(StreamChunk) {})
	if err == nil {
		t.Fatal("cancelled stream returned no error")
	}
	var ce *ClientError
	if errors.As(err, &ce) && ce.Type == ErrTypeTimeout {
		t.Fatalf("a cancelled request was reported as a timeout: %v", err)
	}
	if !errors.Is(err, context.Canceled) && !(errors.As(err, &ce) && ce.Type == ErrTypeCanceled) {
		t.Fatalf("cancellation reported as %v, want a cancellation", err)
	}
}

// TestStreamBudgetEnvIgnoresNonsense: zero is what a misconfiguration produces
// most often, and honouring it would mean "no budget" -- reinstating P0-170 by
// typo.
func TestStreamBudgetEnvIgnoresNonsense(t *testing.T) {
	for _, v := range []string{"0", "-5s", "banana", "0s"} {
		t.Setenv(testFirstByte, v)
		if got := streamFirstByteBudget(); got != DefaultStreamFirstByteBudget {
			t.Errorf("%s=%q gave a budget of %s, want the default %s", testFirstByte, v, got,
				DefaultStreamFirstByteBudget)
		}
	}
	t.Setenv(testIdle, "90s")
	if got := streamIdleBudget(); got != 90*time.Second {
		t.Errorf("a valid override was ignored: got %s, want 90s", got)
	}
}
