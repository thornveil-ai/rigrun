// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/memory"
)

// ---------------------------------------------------------------------------
// FINISH.md P3-88 — semantic search returned nothing, with a 200
//
// The desktop sends ClassificationLevel.UNCLASSIFIED, which is the string
// "UNCLASSIFIED" in capitals. handleMemorySearch put that straight into
// SearchOptions.FilterClassification, and VectorStore's classificationAllowed
// looks the ceiling up in a LOWERCASE-keyed level map. The lookup missed, the
// !ok arm denied, and every record was filtered out. The endpoint answered
// 200 with an empty list, so the failure had no symptom other than
// "semantic search never finds anything".
//
// The sibling handler 100 lines below in the same file already normalised
// through memoryClassificationFilter. This one did not.
//
// These tests drive the REAL route through the REAL router, with a real
// VectorStore holding a real record, so they fail on the pre-fix handler.
// ---------------------------------------------------------------------------

// p3_88Vector is the one embedding both the stored record and the query use,
// so cosine similarity is exactly 1.0 and the classification filter is the
// only thing that can remove a result -- which is the variable under test.
// 768 dimensions because the embedding service validates the width.
func p3_88Vector() []float64 {
	v := make([]float64, 768)
	v[0] = 1
	return v
}

type p3_88Embedder struct{}

func (p3_88Embedder) GenerateEmbedding(context.Context, string, string) ([]float64, error) {
	return p3_88Vector(), nil
}

func (p3_88Embedder) ModelExists(context.Context, string) bool { return true }

func p3_88Server(t *testing.T, recordClassification string) *Server {
	t.Helper()

	store, err := memory.NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewVectorStore: %v", err)
	}
	if err := store.Insert(&memory.VectorRecord{
		ID:             "rec-1",
		SourceType:     memory.SourceTypeMemoryFact,
		SourceID:       "src-1",
		Text:           "Jesse rides a Yamaha MT-09.",
		Embedding:      p3_88Vector(),
		Classification: recordClassification,
		CreatedAt:      time.Now(),
	}); err != nil {
		t.Fatalf("Insert: %v", err)
	}

	return NewServerWithConfig(0, ServerConfig{
		VectorStore:      store,
		EmbeddingService: memory.NewEmbeddingServiceWithGenerator(p3_88Embedder{}, nil),
	})
}

func p3_88Search(t *testing.T, s *Server, classification string) MemorySearchResponse {
	t.Helper()

	body, err := json.Marshal(MemorySearchRequest{
		Query:          "what does Jesse ride",
		Classification: classification,
		MinSimilarity:  0.1,
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}

	req := httptest.NewRequest("POST", "/api/v1/memory/search", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	s.router.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/memory/search = %d, want 200. body: %s", w.Code, w.Body.String())
	}

	var resp MemorySearchResponse
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return resp
}

// The exact string the desktop sends. Pre-fix this returned zero results.
func TestMemorySearchAcceptsTheUppercaseClassificationTheDesktopSends(t *testing.T) {
	t.Parallel()

	s := p3_88Server(t, "unclassified")

	resp := p3_88Search(t, s, "UNCLASSIFIED")

	if resp.TotalResults == 0 {
		t.Fatalf("semantic search returned 0 results for an unclassified record " +
			"under an UNCLASSIFIED ceiling — the classification filter rejected " +
			"everything, which is the P3-88 defect")
	}
	if resp.Results[0].Text != "Jesse rides a Yamaha MT-09." {
		t.Errorf("unexpected result text %q", resp.Results[0].Text)
	}
}

// Every spelling of the same ceiling must reach the same records. If the
// answer depends on capitalisation, the normalisation is not at a chokepoint.
func TestMemorySearchIsInsensitiveToClassificationSpelling(t *testing.T) {
	t.Parallel()

	for _, spelling := range []string{
		"unclassified",
		"UNCLASSIFIED",
		"Unclassified",
		" unclassified ",
	} {
		t.Run(spelling, func(t *testing.T) {
			t.Parallel()
			s := p3_88Server(t, "unclassified")

			if got := p3_88Search(t, s, spelling).TotalResults; got == 0 {
				t.Errorf("ceiling %q returned 0 results; every spelling of the "+
					"same ceiling must reach the same records", spelling)
			}
		})
	}
}

// THE HALF THAT MUST NOT MOVE.
//
// Normalising spelling must not widen what is visible. A CUI record stays out
// of reach of an unclassified ceiling, in every spelling, and an unrecognised
// ceiling denies rather than admits.
func TestMemorySearchCeilingStillExcludesHigherClassifications(t *testing.T) {
	t.Parallel()

	for _, spelling := range []string{"unclassified", "UNCLASSIFIED", "Unclassified"} {
		t.Run("cui record hidden from "+spelling, func(t *testing.T) {
			t.Parallel()
			s := p3_88Server(t, "cui")

			if got := p3_88Search(t, s, spelling).TotalResults; got != 0 {
				t.Errorf("ceiling %q returned %d CUI records; the ceiling must "+
					"still exclude what is above it", spelling, got)
			}
		})
	}

	t.Run("unrecognised ceiling denies", func(t *testing.T) {
		t.Parallel()
		s := p3_88Server(t, "cui")

		// classificationForMemory's default arm is "unclassified", the LOWEST
		// ceiling, so an unknown string narrows rather than widens.
		if got := p3_88Search(t, s, "COSMIC-TOP-BANANA").TotalResults; got != 0 {
			t.Errorf("unrecognised ceiling returned %d results; it must fail closed", got)
		}
	})

	t.Run("a cui ceiling still reaches cui records", func(t *testing.T) {
		t.Parallel()
		s := p3_88Server(t, "cui")

		if got := p3_88Search(t, s, "CUI").TotalResults; got == 0 {
			t.Error("a CUI ceiling returned 0 CUI records; the fix must not " +
				"narrow legitimate access either")
		}
	})
}
