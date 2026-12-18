// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"log"
	"net/http"
	"time"

	"github.com/thornveil-ai/rigrun/internal/memory"
)

// CONVERSATION INDEX ENDPOINTS (P1-12)
//
// The background conversation indexer had no HTTP surface at all, which is
// part of why nobody noticed it had no callers either: there was no way to ask
// the running server whether history was searchable, and no way to make it so.
//
// GET  /api/v1/memory/index  reports whether the index exists and how current
//                            it is, and — when it cannot work — why.
// POST /api/v1/memory/index  runs a pass now and returns what it did.
//
// The GET matters more than it looks. Without it, an empty search result is
// ambiguous between "you never discussed that" and "the indexer has never
// run", and those two are indistinguishable to a user. The status carries the
// reason so they never have to guess.

// MemoryIndexStatusResponse is returned by GET/POST /v1/memory/index.
type MemoryIndexStatusResponse struct {
	memory.IndexerStatus

	// VectorRecords is how many records the vector store holds in total,
	// including memory facts written by the chat pipeline.
	VectorRecords int `json:"vector_records"`
}

// registerMemoryIndexRoutes wires the conversation index endpoints under both
// the /v1 and /api/v1 prefixes.
func (s *Server) registerMemoryIndexRoutes() {
	s.route("GET /v1/memory/index", s.handleMemoryIndexStatus)
	s.route("POST /v1/memory/index", s.handleMemoryIndexRun)
}

// indexerOrRefuse returns the indexer, or writes an error that names the
// missing dependency.
//
// It refuses with a specific reason rather than returning an empty result.
// "Search found nothing" from a server with no indexer is exactly the silent
// failure P1-12 is about.
func (s *Server) indexerOrRefuse(w http.ResponseWriter, r *http.Request) *memory.ConversationIndexer {
	s.mu.RLock()
	idx := s.backgroundIndexer
	s.mu.RUnlock()

	if idx == nil {
		s.writeMemoryError(w, http.StatusServiceUnavailable,
			"urn:rigrun:error:memory:indexer_not_configured",
			"Conversation Indexer Not Configured",
			"No conversation indexer is wired on this server, so past conversations are not "+
				"semantically searchable. It requires a chat store, a vector store and an "+
				"embedding service; check the startup log for which one is missing.")
		return nil
	}
	return idx
}

// handleMemoryIndexStatus handles GET /v1/memory/index.
func (s *Server) handleMemoryIndexStatus(w http.ResponseWriter, r *http.Request) {
	idx := s.indexerOrRefuse(w, r)
	if idx == nil {
		return
	}
	s.writeJSON(w, http.StatusOK, s.indexStatusResponse(idx))
}

// handleMemoryIndexRun handles POST /v1/memory/index — index now.
func (s *Server) handleMemoryIndexRun(w http.ResponseWriter, r *http.Request) {
	idx := s.indexerOrRefuse(w, r)
	if idx == nil {
		return
	}

	// A full first pass over this machine's live history is ~320 embeddings;
	// the ceiling is generous so a cold index on a large store can finish in
	// one request rather than reporting partial success forever.
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()

	result, err := idx.RunOnce(ctx)
	if err != nil {
		log.Printf("MEMORY_INDEX_ERROR | %v", err)
		s.writeMemoryError(w, http.StatusInternalServerError,
			"urn:rigrun:error:memory:index_failed",
			"Indexing Failed",
			err.Error())
		return
	}

	log.Printf("MEMORY_INDEX_OK | indexed=%d chunks=%d purged=%d unchanged=%d remaining=%d",
		result.Indexed, result.Chunks, result.Purged, result.Unchanged, result.Remaining)

	s.writeJSON(w, http.StatusOK, s.indexStatusResponse(idx))
}

func (s *Server) indexStatusResponse(idx *memory.ConversationIndexer) MemoryIndexStatusResponse {
	resp := MemoryIndexStatusResponse{IndexerStatus: idx.Status()}

	s.mu.RLock()
	vs := s.vectorStore
	s.mu.RUnlock()
	if vs != nil {
		resp.VectorRecords = vs.Len()
	}
	return resp
}
