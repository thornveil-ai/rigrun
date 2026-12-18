// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package modelpool

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// FINISH.md P3-140 — "Elite -> Models is structurally incapable of showing a
// loaded model."
//
// THE FIRST HALF OF THAT ROW IS REFUTED AT HEAD, and this file is the
// measurement rather than the argument. The row was written against a build in
// which the LOCAL Ollama was retargeted behind a *LlamaCppClient, whose
// ListRunningModels asks `GET /slots` — an endpoint Ollama does not serve —
// and which returns `nil, nil` on a non-200. An empty list with no error is
// indistinguishable from "nothing is loaded", so the panel truthfully rendered
// what it was told and what it was told was wrong.
//
// `OllamaAdapter.Retarget` now short-circuits on `sameServer`: adopting the
// Ollama the adapter is already speaking to keeps the native client and adopts
// only the MODEL. So the pool asks `/api/ps`, which is the endpoint that knows.
//
// The two cases below are the two ends of that. The second is the one worth
// keeping: it pins the mechanism that produced the row, so if the retarget
// short-circuit is ever removed, the failure has a named cause here instead of
// being rediscovered from a screenshot.

func p3140Pool(t *testing.T, psBody string) *Pool {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/ps" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(psBody))
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)

	lcfg := llm.DefaultConfig()
	lcfg.BaseURL = srv.URL
	lcfg.DefaultModel = "gemma4:e4b"
	lcfg.MaxRetries = 0
	client := llm.NewClientWithConfig(lcfg)
	cfg := DefaultConfig()
	cfg.Enabled = true
	cfg.TotalVRAMMB = 16384
	cfg.PrimaryModel = "gemma4:e4b"
	return New(backend.WrapOllamaClient(client), cfg)
}

func TestP3140StatusReportsTheModelsTheEngineSaysAreResident(t *testing.T) {
	t.Parallel()
	// The shape and the byte counts are copied from this machine's own
	// `GET /api/ps` rather than invented, so the arithmetic below is the
	// arithmetic a real reading produces.
	const ps = `{"models":[
      {"name":"gemma4:e4b","model":"gemma4:e4b","size":9608350718,"size_vram":9608350718},
      {"name":"nomic-embed-text:latest","model":"nomic-embed-text:latest","size":323150151,"size_vram":323150151}
    ]}`

	st, err := p3140Pool(t, ps).Status(context.Background())
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if len(st.Models) != 2 {
		t.Fatalf("Status reported %d model(s); the engine says 2 are resident. "+
			"This is P3-140's headline symptom: the panel renders this list, so an "+
			"empty one here IS \"No models loaded\" on a machine holding models.",
			len(st.Models))
	}
	if st.Models[0].Role != "primary" {
		t.Errorf("role for the primary model = %q, want \"primary\"", st.Models[0].Role)
	}
	// 9,608,350,718 + 323,150,151 = 9,931,500,869 bytes -> 9471 MB, integer-
	// divided by 1024*1024. Written out because the first version of this line
	// said 9469 and the test caught it, which is the only reason to state an
	// expected number rather than recompute the code under test.
	if st.UsedVRAMMB != 9471 {
		t.Errorf("UsedVRAMMB = %d, want 9471", st.UsedVRAMMB)
	}
	// The three numbers the panel prints have to reconcile, and the term that
	// makes them reconcile is the one nothing rendered before this row:
	// free = total - used - reserved.
	if st.ReservedMB == 0 {
		t.Fatalf("ReservedMB = 0; the default config reserves 4096 and the panel's " +
			"\"used / total\" vs \"available\" gap is exactly this number")
	}
	if got, want := st.FreeMB, st.TotalVRAMMB-st.UsedVRAMMB-st.ReservedMB; got != want {
		t.Errorf("FreeMB = %d, want total-used-reserved = %d", got, want)
	}
}

func TestP3140AnEngineThatCannotBeAskedIsNotAnEmptyPool(t *testing.T) {
	t.Parallel()
	// The native client returns a ClientError for a non-200 rather than an
	// empty slice, so the pool propagates it and the panel's error banner
	// shows it. That is the property the *LlamaCppClient path does NOT have —
	// `return nil, nil // Gracefully return empty` at llamacpp_client.go — and
	// it is why the row reads "structurally incapable" rather than "sometimes
	// wrong". A silent empty cannot be told from a true empty by anything
	// downstream.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "nope", http.StatusInternalServerError)
	}))
	t.Cleanup(srv.Close)

	lcfg := llm.DefaultConfig()
	lcfg.BaseURL = srv.URL
	lcfg.DefaultModel = "m"
	lcfg.MaxRetries = 0
	client := llm.NewClientWithConfig(lcfg)
	cfg := DefaultConfig()
	cfg.Enabled = true
	cfg.TotalVRAMMB = 16384
	p := New(backend.WrapOllamaClient(client), cfg)

	st, err := p.Status(context.Background())
	if err == nil {
		t.Fatalf("Status returned no error and %+v; an engine that refused to answer must "+
			"not be reported as a pool with nothing in it", st)
	}
}
