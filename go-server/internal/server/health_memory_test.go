// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/memory"
)

// FINISH.md P3-22.
//
// The desktop used to decide whether to render "Memory layer offline" by
// probing port 8096. The rolling-memory listener in Start says in its own
// comment that the alias "adds NO behavior of its own: requests on :8096 are
// handled identically to :8787", and that memory processing is decided
// "entirely by whether cmd/serve constructed the EmbeddingService +
// VectorStore". Two independent facts, one rendered as the other.
//
// Measured on Jesse's running instance: POST /api/v1/memory/search on 8787
// returned a real result set in 1.2s of embedding work while 8096 was
// connection-refused. Red badge, working memory. RIGRUN_MEMORY_DISABLE
// produces the mirror image: memory off on both ports, 8096 still bound,
// green badge.
//
// So the server now answers the question directly, from the SAME two fields
// handleMemorySearch gates its 503 on. These tests hold those two answers
// together: if handleHealth and handleMemorySearch ever disagree about
// whether memory is available, the last case here fails.

// stubEmbedder stands in for the Ollama-backed generator cmd/serve wires up.
// The nil-backed EmbeddingService is NOT usable here: handleMemorySearch calls
// Embed, so a service that panics on first use would make the agreement test
// below assert against a crash rather than against a 503.
type stubEmbedder struct{}

func (stubEmbedder) GenerateEmbedding(context.Context, string, string) ([]float64, error) {
	return []float64{0.1, 0.2, 0.3}, nil
}

func (stubEmbedder) ModelExists(context.Context, string) bool { return true }

func wiredEmbeddingService() *memory.EmbeddingService {
	return memory.NewEmbeddingServiceWithGenerator(stubEmbedder{}, nil)
}

// healthMemoryStatus drives GET /health through the real router and returns
// the memory_status it reported.
func healthMemoryStatus(t *testing.T, s *Server) string {
	t.Helper()

	w := httptest.NewRecorder()
	s.router.ServeHTTP(w, httptest.NewRequest("GET", "/health", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("GET /health = %d, want %d", w.Code, http.StatusOK)
	}

	var resp HealthResponse
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decoding /health: %v", err)
	}
	return resp.MemoryStatus
}

func TestHealthReportsMemoryNotConfiguredWithoutAVectorStore(t *testing.T) {
	t.Parallel()

	got := healthMemoryStatus(t, NewServer(0))
	if got != "not_configured" {
		t.Errorf("memory_status = %q, want %q", got, "not_configured")
	}
}

// A vector store with no embedder is the RIGRUN_MEMORY_DISABLE shape: stored
// records stay listable, but search and context injection are off. The old
// badge could not express this state at all.
func TestHealthReportsMemoryUnavailableWithAStoreButNoEmbedder(t *testing.T) {
	t.Parallel()

	store, err := memory.NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewVectorStore: %v", err)
	}

	s := NewServerWithConfig(0, ServerConfig{VectorStore: store})

	if got := healthMemoryStatus(t, s); got != "unavailable" {
		t.Errorf("memory_status = %q, want %q", got, "unavailable")
	}
}

func TestHealthReportsMemoryOkWhenBothHalvesAreWired(t *testing.T) {
	t.Parallel()

	store, err := memory.NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewVectorStore: %v", err)
	}

	s := NewServerWithConfig(0, ServerConfig{
		VectorStore:      store,
		EmbeddingService: wiredEmbeddingService(),
	})

	if got := healthMemoryStatus(t, s); got != "ok" {
		t.Errorf("memory_status = %q, want %q", got, "ok")
	}
}

// THE ONE THAT MATTERS.
//
// /health and the search endpoint must not be able to disagree. If health says
// "ok", a search must not answer 503 "not configured"; if health says otherwise,
// it must. This is what stops the indicator drifting away from the thing it
// names a second time — the failure mode is not that the field is wrong today,
// it is that nothing would notice if it became wrong.
func TestHealthMemoryStatusAgreesWithWhatSearchActuallyDoes(t *testing.T) {
	t.Parallel()

	store, err := memory.NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewVectorStore: %v", err)
	}

	for _, tc := range []struct {
		name string
		cfg  ServerConfig
	}{
		{"nothing wired", ServerConfig{}},
		{"store only", ServerConfig{VectorStore: store}},
		{"store and embedder", ServerConfig{
			VectorStore:      store,
			EmbeddingService: wiredEmbeddingService(),
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := NewServerWithConfig(0, tc.cfg)

			reported := healthMemoryStatus(t, s)

			// Ask the search endpoint the same question. A 503 with the
			// not_configured problem type is its way of saying "no memory".
			w := httptest.NewRecorder()
			req := httptest.NewRequest("POST", "/api/v1/memory/search",
				strings.NewReader(`{"query":"anything"}`))
			req.Header.Set("Content-Type", "application/json")
			s.router.ServeHTTP(w, req)

			searchSaysUnavailable := w.Code == http.StatusServiceUnavailable
			healthSaysUnavailable := reported != "ok"

			if searchSaysUnavailable != healthSaysUnavailable {
				t.Errorf(
					"/health and /api/v1/memory/search disagree:\n"+
						"  health memory_status = %q (available=%t)\n"+
						"  search status        = %d (available=%t)",
					reported, !healthSaysUnavailable, w.Code, !searchSaysUnavailable)
			}
		})
	}
}
