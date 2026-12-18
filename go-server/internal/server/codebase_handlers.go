// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/index"
)

// Codebase index HTTP API.
//
// The index package was reachable from nothing at all. The TUI could not run
// /index because the command was never registered; desktop and mobile could
// not reach it because the server exposed no route for it. These two endpoints
// are the HTTP half of that repair.
//
// Both endpoints fail loudly. There is no branch here that returns an empty
// result set when the index is missing: an empty "results" array is
// indistinguishable from a genuine zero-match search, and the whole defect
// being fixed is that an ungrounded answer looked exactly like a grounded one.

// CodebaseStatus describes the index a request was served from. It is attached
// to every successful response, including zero-match searches, so that a
// client can always tell how much was searched.
type CodebaseStatus struct {
	Root        string `json:"root"`
	FileCount   int    `json:"file_count"`
	SymbolCount int    `json:"symbol_count"`
	LastIndexed string `json:"last_indexed,omitempty"`
	Database    string `json:"database"`
}

// CodebaseIndexResponse is returned by POST /v1/codebase/index.
type CodebaseIndexResponse struct {
	Status     CodebaseStatus `json:"status"`
	DurationMs int64          `json:"duration_ms"`
}

// CodebaseSearchHit is one symbol match.
type CodebaseSearchHit struct {
	Name      string `json:"name"`
	Type      string `json:"type"`
	File      string `json:"file"`
	Line      int    `json:"line"`
	Signature string `json:"signature,omitempty"`
	Doc       string `json:"doc,omitempty"`
}

// CodebaseSearchResponse is returned by GET /v1/codebase/search.
type CodebaseSearchResponse struct {
	Query   string              `json:"query"`
	Status  CodebaseStatus      `json:"status"`
	Count   int                 `json:"count"`
	Results []CodebaseSearchHit `json:"results"`
}

// registerCodebaseRoutes wires the codebase index endpoints.
func (s *Server) registerCodebaseRoutes() {
	s.route("POST /v1/codebase/index", s.handleCodebaseIndex)
	s.route("GET /v1/codebase/search", s.handleCodebaseSearch)
	s.route("GET /v1/codebase/status", s.handleCodebaseStatus)
}

// codebaseStatusOf snapshots an index for a response.
func codebaseStatusOf(idx *index.CodebaseIndex) CodebaseStatus {
	stats := idx.Stats()
	st := CodebaseStatus{
		Root:        idx.Root(),
		FileCount:   stats.FileCount,
		SymbolCount: stats.SymbolCount,
		Database:    idx.DatabasePath(),
	}
	if !stats.LastIndexed.IsZero() {
		st.LastIndexed = stats.LastIndexed.UTC().Format(time.RFC3339)
	}
	return st
}

// codebaseIndexFor resolves the index for a request. The optional "root" query
// parameter selects a repository other than the server's configured default.
func codebaseIndexFor(r *http.Request) (*index.CodebaseIndex, error) {
	return index.Shared(r.URL.Query().Get("root"))
}

// handleCodebaseIndex handles POST /v1/codebase/index.
func (s *Server) handleCodebaseIndex(w http.ResponseWriter, r *http.Request) {
	idx, err := codebaseIndexFor(r)
	if err != nil {
		s.writeErrorFrom(w, http.StatusServiceUnavailable, "codebase index unavailable", err)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), index.Timeout())
	defer cancel()

	start := time.Now()
	if err := idx.Index(ctx); err != nil {
		if errors.Is(err, index.ErrIndexing) {
			s.writeError(w, http.StatusConflict, httputil.Messagef("indexing already in progress for %s", idx.Root()))
			return
		}
		s.writeErrorFrom(w, http.StatusInternalServerError,
			httputil.Messagef("indexing %s failed", idx.Root()), err)
		return
	}
	elapsed := time.Since(start)

	status := codebaseStatusOf(idx)
	if status.FileCount == 0 {
		// Reported as a failure. "Indexed 0 files" as a 200 would leave every
		// subsequent search returning nothing, with no indication why.
		s.writeError(w, http.StatusUnprocessableEntity,
			httputil.Messagef("no parseable source files under %s (set %s or pass ?root=<path>)",
				idx.Root(), index.EnvRoot))
		return
	}

	s.writeJSON(w, http.StatusOK, CodebaseIndexResponse{
		Status:     status,
		DurationMs: elapsed.Milliseconds(),
	})
}

// handleCodebaseSearch handles GET /v1/codebase/search?q=<symbol>.
func (s *Server) handleCodebaseSearch(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query().Get("q")
	if query == "" {
		s.writeError(w, http.StatusBadRequest, "query parameter 'q' is required")
		return
	}

	idx, err := codebaseIndexFor(r)
	if err != nil {
		s.writeErrorFrom(w, http.StatusServiceUnavailable, "codebase index unavailable", err)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), index.Timeout())
	defer cancel()

	// Index on demand. A search against a repository that has never been
	// indexed should return that repository's symbols, not an error telling
	// the user to go run another endpoint first.
	if err := idx.EnsureFresh(ctx, index.Refresh()); err != nil {
		s.writeErrorFrom(w, http.StatusServiceUnavailable,
			httputil.Messagef("codebase index unavailable: indexing %s failed", idx.Root()), err)
		return
	}

	status := codebaseStatusOf(idx)
	if status.FileCount == 0 {
		s.writeError(w, http.StatusUnprocessableEntity,
			httputil.Messagef("no parseable source files under %s (set %s or pass ?root=<path>)",
				idx.Root(), index.EnvRoot))
		return
	}

	opts := index.DefaultSearchOptions()
	if v := r.URL.Query().Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			opts.MaxResults = n
		}
	}

	results, err := idx.Search(query, opts)
	if err != nil {
		s.writeErrorFrom(w, http.StatusInternalServerError, "codebase search failed", err)
		return
	}

	hits := make([]CodebaseSearchHit, 0, len(results))
	for _, res := range results {
		hits = append(hits, CodebaseSearchHit{
			Name:      res.Name,
			Type:      res.Type.String(),
			File:      res.FilePath,
			Line:      res.Line,
			Signature: res.Signature,
			Doc:       res.Doc,
		})
	}

	s.writeJSON(w, http.StatusOK, CodebaseSearchResponse{
		Query:   query,
		Status:  status,
		Count:   len(hits),
		Results: hits,
	})
}

// handleCodebaseStatus handles GET /v1/codebase/status. It reports what the
// index currently holds without building or refreshing it, so a client can
// distinguish "never indexed" from "indexed and empty" before searching.
func (s *Server) handleCodebaseStatus(w http.ResponseWriter, r *http.Request) {
	idx, err := codebaseIndexFor(r)
	if err != nil {
		s.writeErrorFrom(w, http.StatusServiceUnavailable, "codebase index unavailable", err)
		return
	}
	s.writeJSON(w, http.StatusOK, codebaseStatusOf(idx))
}
