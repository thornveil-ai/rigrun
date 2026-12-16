// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

// FINISH.md P0-174. The model-server search now outlives the boot gate, so the
// gate's 503 phase channel can no longer carry it — the gate stops answering
// the instant the real handler is promoted. /health is the channel that exists
// afterwards, and these tests hold it to the one requirement the UI has: STILL
// LOOKING and LOOKED AND FOUND NOTHING must be different answers.

func healthChatBackend(t *testing.T, s *Server) ChatBackendHealth {
	t.Helper()
	w := httptest.NewRecorder()
	s.router.ServeHTTP(w, httptest.NewRequest("GET", "/health", nil))
	if w.Code != 200 {
		t.Fatalf("/health = %d, want 200", w.Code)
	}
	var body HealthResponse
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode /health: %v (body %s)", err, w.Body.String())
	}
	return body.ChatBackend
}

// TestHealthDistinguishesSearchingFromNothingFound is the requirement, stated
// as a test. Before P0-174 there was nothing to distinguish: the search
// finished before the server answered anything at all.
func TestHealthDistinguishesSearchingFromNothingFound(t *testing.T) {
	status := NewChatBackendStatus("http://127.0.0.1:8000", "configured-model")
	s := NewServerWithConfig(0, ServerConfig{ChatBackendStatus: status})

	status.Searching("looking for a model server")
	searching := healthChatBackend(t, s)
	if searching.State != ChatBackendSearching {
		t.Fatalf("state = %q while searching, want %q", searching.State, ChatBackendSearching)
	}
	if searching.Detail == "" {
		t.Error("searching carries no detail; the UI has nothing to render next to the spinner")
	}

	status.None("no model server answered")
	none := healthChatBackend(t, s)
	if none.State != ChatBackendNone {
		t.Fatalf("state = %q after an empty search, want %q", none.State, ChatBackendNone)
	}
	if none.State == searching.State {
		t.Fatal("'still looking' and 'found nothing' report the same state; the UI cannot tell " +
			"the user to start a model server")
	}
}

// TestHealthReportsAdoptedTargetFromTheLiveBackend proves /health reads the
// address off the object that is actually going to be called, not off the
// search's own record of what it found. The two can disagree — anything else
// that retargets the backend would make the record stale — and the one that
// matters is where the next request will go.
func TestHealthReportsAdoptedTargetFromTheLiveBackend(t *testing.T) {
	status := NewChatBackendStatus("http://127.0.0.1:8000", "configured-model")
	live := backend.NewLlamaCppClient(backend.LlamaCppConfig{BaseURL: "http://127.0.0.1:8000"})
	s := NewServerWithConfig(0, ServerConfig{ChatBackendStatus: status, Backend: live})

	status.Adopted("http://127.0.0.1:9999", "adopted-model", "found on this machine")
	live.RetargetChat("http://rig.example:8088", "adopted-model")

	got := healthChatBackend(t, s)
	if got.State != ChatBackendAdopted {
		t.Fatalf("state = %q, want %q", got.State, ChatBackendAdopted)
	}
	if got.BaseURL != "http://rig.example:8088" {
		t.Fatalf("base_url = %q, want the LIVE backend's target http://rig.example:8088", got.BaseURL)
	}
	if got.Model != "adopted-model" {
		t.Fatalf("model = %q, want adopted-model", got.Model)
	}
}

// TestChatBackendStatusReadyCostsNoElapsedTime: a configured backend that
// answered did not search for anything, and reporting seconds of search time
// for a search that never ran would be a number with no referent.
func TestChatBackendStatusReadyCostsNoElapsedTime(t *testing.T) {
	status := NewChatBackendStatus("http://127.0.0.1:11434", "m")
	status.Ready("http://127.0.0.1:11434", "m")
	snap := status.Snapshot()
	if snap.State != ChatBackendReady {
		t.Fatalf("state = %q, want %q", snap.State, ChatBackendReady)
	}
	if snap.ElapsedMS != 0 {
		t.Fatalf("elapsed_ms = %d, want 0", snap.ElapsedMS)
	}
}

// TestChatBackendStatusSearchingElapsedAdvances: the UI renders this number as
// "Looking for a model server (12s)", so it has to move while the search is
// running and stop when it ends.
func TestChatBackendStatusSearchingElapsedAdvances(t *testing.T) {
	status := NewChatBackendStatus("http://127.0.0.1:8000", "m")
	status.Searching("looking")
	first := status.Snapshot().ElapsedMS
	for status.Snapshot().ElapsedMS == first {
		// A millisecond of real time, not a sleep guess.
	}
	status.None("nothing")
	settled := status.Snapshot().ElapsedMS
	if status.Snapshot().ElapsedMS != settled {
		t.Fatal("elapsed_ms kept advancing after the search ended")
	}
}
