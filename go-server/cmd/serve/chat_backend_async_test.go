// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/server"
)

// FINISH.md P0-174 — startup must not be a function of how many model servers
// are reachable.
//
// MEASURED, on a fresh profile on the author's workstation with a local Ollama
// serving four models and nothing on the configured address:
//
//	before   CHAT_BACKEND_RESOLVED at 60.003s, /health 200 at 71.5s
//	after    chat-backend phase     at 0.001s, /health 200 at 15.8s
//
// The 60 seconds were one synchronous call whose duration was set by other
// machines. These tests hold the line that made that possible: the resolution
// entry point returns without waiting for the search, and the search still
// adopts what it finds afterwards.
//
// The search is INJECTED here rather than run for real. Doing otherwise would
// sweep the developer's machine (and the CI runner's) for model servers, which
// is neither hermetic nor kind.

// answeringStub is an OpenAI-compatible server that answers /v1/models.
func answeringStub(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"object":"list","data":[{"id":"stub-model","object":"model"}]}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(srv.Close)
	return srv
}

// deadAddress is an address nothing is listening on. A closed httptest server
// gives a real, immediately-refused port without hard-coding one.
func deadAddress(t *testing.T) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	url := srv.URL
	srv.Close()
	return url
}

func waitForState(t *testing.T, status *server.ChatBackendStatus, want string, within time.Duration) server.ChatBackendHealth {
	t.Helper()
	deadline := time.Now().Add(within)
	var last server.ChatBackendHealth
	for time.Now().Before(deadline) {
		last = status.Snapshot()
		if last.State == want {
			return last
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("chat backend state = %q after %s, want %q (detail: %q)", last.State, within, want, last.Detail)
	return last
}

// TestStartChatBackendResolutionDoesNotWaitForTheSearch is the whole item.
//
// The search below takes five seconds — a tenth of what the real one cost at
// its budget. startChatBackendResolution must return long before it finishes,
// and must leave the status saying SEARCHING so a client can render the
// difference between "still looking" and "found nothing".
//
// Revert the `go` in startChatBackendResolution and this test fails on the
// elapsed-time assertion: the call blocks for the full five seconds.
func TestStartChatBackendResolutionDoesNotWaitForTheSearch(t *testing.T) {
	found := answeringStub(t)
	release := make(chan struct{})

	slowSearch := func() (string, string, string) {
		select {
		case <-release:
		case <-time.After(5 * time.Second):
		}
		return found.URL, "stub-model", "test"
	}

	cfg := backend.Config{Type: backend.BackendVLLM, BaseURL: deadAddress(t), DefaultModel: "configured"}
	b, err := backend.New(cfg)
	if err != nil {
		t.Fatalf("backend.New: %v", err)
	}
	status := server.NewChatBackendStatus(cfg.BaseURL, cfg.DefaultModel)

	start := time.Now()
	// P0-182 split the launch out of this call: it now hands back a starter so
	// cmd/serve can order the classifier decision against the first adoption.
	// The property under test is unchanged — the RETURN must not wait for the
	// search — so the starter is invoked immediately, exactly as main does.
	answered, startSearch := startChatBackendResolution(b, cfg, status, slowSearch)
	if startSearch != nil {
		startSearch(nil)
	}
	elapsed := time.Since(start)

	if answered {
		t.Fatal("the configured address is closed; it must not report as answering")
	}
	// The one bounded probe is allowed 2s. Anything beyond that is the search
	// having been waited for.
	if elapsed > 3*time.Second {
		t.Fatalf("startChatBackendResolution took %s — it waited for the model-server search, "+
			"which is the defect P0-174 removed", elapsed)
	}

	snap := status.Snapshot()
	if snap.State != server.ChatBackendSearching {
		t.Fatalf("state = %q immediately after returning, want %q so the UI can say 'still looking'",
			snap.State, server.ChatBackendSearching)
	}

	close(release)
	adopted := waitForState(t, status, server.ChatBackendAdopted, 10*time.Second)
	if adopted.BaseURL != found.URL {
		t.Fatalf("adopted base_url = %q, want %q", adopted.BaseURL, found.URL)
	}
	target, ok := b.(backend.ChatRetargeter)
	if !ok {
		t.Fatal("backend.New returned something that cannot be retargeted")
	}
	if got := target.ChatTarget(); got != found.URL {
		t.Fatalf("the live backend is still pointed at %q; the search adopted nothing", got)
	}
}

// TestStartChatBackendResolutionShortCircuitsWhenConfiguredAnswers proves the
// common case costs nothing: an answering configured address means no search
// at all, and the status says READY rather than SEARCHING.
func TestStartChatBackendResolutionShortCircuitsWhenConfiguredAnswers(t *testing.T) {
	srv := answeringStub(t)
	cfg := backend.Config{Type: backend.BackendVLLM, BaseURL: srv.URL, DefaultModel: "stub-model"}
	b, err := backend.New(cfg)
	if err != nil {
		t.Fatalf("backend.New: %v", err)
	}
	status := server.NewChatBackendStatus(cfg.BaseURL, cfg.DefaultModel)

	answered, startSearch := startChatBackendResolution(b, cfg, status, func() (string, string, string) {
		t.Error("the search ran even though the configured address answered")
		return "", "", ""
	})
	if !answered {
		t.Fatal("a configured address that answers /v1/models must short-circuit the search")
	}
	// P0-182: nil starter IS the statement that there is nothing to search for.
	if startSearch != nil {
		t.Fatal("a configured address that answered still handed back a search to start")
	}
	snap := status.Snapshot()
	if snap.State != server.ChatBackendReady {
		t.Fatalf("state = %q, want %q", snap.State, server.ChatBackendReady)
	}
	if snap.ElapsedMS != 0 {
		t.Fatalf("elapsed_ms = %d for a search that never ran, want 0", snap.ElapsedMS)
	}
}

// TestAdoptChatBackendReportsNothingFoundDistinctly is the second half of the
// UI requirement: "looked and found nothing" has to be a DIFFERENT answer from
// "still looking", or the app cannot tell a user to start a model server.
func TestAdoptChatBackendReportsNothingFoundDistinctly(t *testing.T) {
	cfg := backend.Config{Type: backend.BackendVLLM, BaseURL: deadAddress(t), DefaultModel: "configured"}
	b, err := backend.New(cfg)
	if err != nil {
		t.Fatalf("backend.New: %v", err)
	}
	status := server.NewChatBackendStatus(cfg.BaseURL, cfg.DefaultModel)
	status.Searching("looking")

	go adoptChatBackend(b, status, func() (string, string, string) { return "", "", "" }, nil)

	none := waitForState(t, status, server.ChatBackendNone, 5*time.Second)
	if none.Detail == "" {
		t.Fatal("state none carries no detail; the UI has nothing to render")
	}
	if got := b.(backend.ChatRetargeter).ChatTarget(); got != cfg.BaseURL {
		t.Fatalf("chat was retargeted to %q on an empty search result, want it left at %q", got, cfg.BaseURL)
	}
}

// TestAdoptChatBackendKeepsLookingAfterFindingNothing is the second half of
// "still be adopted": a user who launches RigRun and THEN starts Ollama is the
// normal fresh-install order, and before P0-174 the only way for that to be
// noticed was to restart the server.
func TestAdoptChatBackendKeepsLookingAfterFindingNothing(t *testing.T) {
	prev := chatBackendRetryInterval
	chatBackendRetryInterval = 20 * time.Millisecond
	t.Cleanup(func() { chatBackendRetryInterval = prev })

	appearsLate := answeringStub(t)
	var mu sync.Mutex
	calls := 0
	search := func() (string, string, string) {
		mu.Lock()
		defer mu.Unlock()
		calls++
		if calls < 3 {
			return "", "", ""
		}
		return appearsLate.URL, "stub-model", "appeared after startup"
	}

	cfg := backend.Config{Type: backend.BackendVLLM, BaseURL: deadAddress(t), DefaultModel: "configured"}
	b, err := backend.New(cfg)
	if err != nil {
		t.Fatalf("backend.New: %v", err)
	}
	status := server.NewChatBackendStatus(cfg.BaseURL, cfg.DefaultModel)
	status.Searching("looking")

	go adoptChatBackend(b, status, search, nil)

	adopted := waitForState(t, status, server.ChatBackendAdopted, 10*time.Second)
	if adopted.BaseURL != appearsLate.URL {
		t.Fatalf("adopted %q, want the late arrival %q", adopted.BaseURL, appearsLate.URL)
	}
	if got := b.(backend.ChatRetargeter).ChatTarget(); got != appearsLate.URL {
		t.Fatalf("the live backend points at %q; a model server that appeared after startup was "+
			"not adopted", got)
	}
	mu.Lock()
	defer mu.Unlock()
	if calls < 3 {
		t.Fatalf("the search ran %d times; it must keep looking after finding nothing", calls)
	}
}
