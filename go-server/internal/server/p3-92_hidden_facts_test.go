// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/memory"
)

// FINISH.md P3-92: "CUI-derived memory facts are invisible in the panel and
// therefore undeletable."
//
// handleMemoryList derives its ceiling from an X-Classification header the
// desktop never sends, so every real request resolves to unclassified and any
// record written from a CUI turn is filtered out. The filtering itself is
// defensible. What was not defensible is that the response said nothing about
// it: Total counts AFTER the filter, and the panel renders Total as "N facts
// extracted from your conversations" -- a claim about everything the product
// remembers, answered with a subset, with no signal that a subset is what it
// is. A user cannot ask for a fact they cannot see, and DELETE /v1/memory/{id}
// needs an id the panel never showed, so Reset -- which destroys everything --
// was the only way to remove a CUI-derived fact.
//
// The response now reports how many it withheld. This pins that, and pins that
// reporting the number did not smuggle the records themselves out.

func seedMemoryServer(t *testing.T) *Server {
	t.Helper()
	vs, err := memory.NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("vector store: %v", err)
	}
	for _, r := range []struct {
		id, class, text string
	}{
		{"mem_u1", "unclassified", "prefers metric units"},
		{"mem_u2", "unclassified", "works in Monterey"},
		{"mem_c1", "cui", "pier sixteen loading window is 0400"},
	} {
		if err := vs.Insert(&memory.VectorRecord{
			ID:             r.id,
			SourceType:     memory.SourceType("conversation"),
			SourceID:       "conv_1",
			Text:           r.text,
			Classification: r.class,
			Embedding:      []float64{0.1, 0.2},
			CreatedAt:      time.Now(),
		}); err != nil {
			t.Fatalf("insert %s: %v", r.id, err)
		}
	}
	srv := NewServer(0)
	srv.mu.Lock()
	srv.vectorStore = vs
	srv.mu.Unlock()
	return srv
}

// TestMemoryListReportsWhatItWithheld is the row.
func TestMemoryListReportsWhatItWithheld(t *testing.T) {
	srv := seedMemoryServer(t)

	// No X-Classification header -- exactly what the desktop sends.
	w := doRequest(t, srv, http.MethodGet, "/v1/memory", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /v1/memory: status = %d, want 200\nBody: %s", w.Code, w.Body.String())
	}
	got := decodeJSON[MemoryListResponse](t, w)

	if got.Total != 2 {
		t.Fatalf("total = %d, want 2 (the two unclassified facts). Seeded 3 records, one CUI.\nBody: %s",
			got.Total, w.Body.String())
	}

	if got.Hidden != 1 {
		t.Errorf("hidden = %d, want 1.\n"+
			"P3-92: three facts are stored and two were returned. The CUI-derived one is filtered out by a ceiling the "+
			"client never asked for, and with nothing in the response naming it, the panel reports the filtered count "+
			"as the total and the user has no id to delete and no reason to suspect there is anything to delete. "+
			"An answer that cannot carry something has to name what it dropped.",
			got.Hidden)
	}
}

// TestMemoryListDoesNotLeakWithheldRecords is the guard on the fix. Reporting a
// COUNT of withheld facts must not become a way to read them: a "fix" that
// widened the filter would satisfy the test above and defeat the ceiling.
func TestMemoryListDoesNotLeakWithheldRecords(t *testing.T) {
	srv := seedMemoryServer(t)

	w := doRequest(t, srv, http.MethodGet, "/v1/memory", nil)
	got := decodeJSON[MemoryListResponse](t, w)

	for _, rec := range got.Records {
		if rec.Classification == "cui" {
			t.Errorf("GET /v1/memory returned a CUI record (%s: %q) to a request with no clearance.\n"+
				"P3-92 asks the response to NAME what it withheld, not to hand it over.", rec.ID, rec.Text)
		}
	}
	if len(got.Records) != 2 {
		t.Errorf("returned %d records, want 2", len(got.Records))
	}
}
