// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/memory"
)

// MEMORY SEARCH TYPES

// MemorySearchRequest is the request body for POST /api/v1/memory/search.
type MemorySearchRequest struct {
	Query                 string   `json:"query"`
	TopK                  int      `json:"top_k,omitempty"`
	MinSimilarity         float64  `json:"min_similarity,omitempty"`
	SourceTypes           []string `json:"source_types,omitempty"`
	ExcludeConversationID string   `json:"exclude_conversation_id,omitempty"`
	Classification        string   `json:"classification,omitempty"`
}

// MemorySearchResponse is the response for memory search.
type MemorySearchResponse struct {
	Results         []MemorySearchResult `json:"results"`
	SearchLatencyMs int64                `json:"search_latency_ms"`
	TotalResults    int                  `json:"total_results"`
}

// MemorySearchResult is a single result in the memory search response.
type MemorySearchResult struct {
	ID             string            `json:"id"`
	SourceType     string            `json:"source_type"`
	SourceID       string            `json:"source_id"`
	ConversationID string            `json:"conversation_id,omitempty"`
	Text           string            `json:"text"`
	Similarity     float64           `json:"similarity"`
	Rank           int               `json:"rank"`
	CreatedAt      time.Time         `json:"created_at"`
	Metadata       map[string]string `json:"metadata,omitempty"`
}

// MEMORY SEARCH HANDLER

// handleMemorySearch handles POST /api/v1/memory/search.
func (s *Server) handleMemorySearch(w http.ResponseWriter, r *http.Request) {
	startTime := time.Now()

	// Check that memory services are configured
	s.mu.RLock()
	embedSvc := s.embeddingService
	vectorStore := s.vectorStore
	chatSvc := s.chatService
	s.mu.RUnlock()

	if embedSvc == nil || vectorStore == nil {
		s.writeMemoryError(w, http.StatusServiceUnavailable,
			"urn:rigrun:error:memory:not_configured",
			"Memory Not Configured",
			"Memory search services are not initialized")
		return
	}

	// Parse request body
	r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBodySize)

	var req MemorySearchRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeMemoryError(w, http.StatusBadRequest,
			"urn:rigrun:error:memory:invalid_request",
			"Invalid Request",
			"Failed to parse request body")
		return
	}

	// Validate query
	if req.Query == "" {
		s.writeMemoryError(w, http.StatusBadRequest,
			"urn:rigrun:error:memory:empty_query",
			"Empty Query",
			"Search query must not be empty")
		return
	}

	if len(req.Query) > MaxQueryLength {
		s.writeMemoryError(w, http.StatusBadRequest,
			"urn:rigrun:error:memory:query_too_long",
			"Query Too Long",
			fmt.Sprintf("Query exceeds maximum length of %d characters", MaxQueryLength))
		return
	}

	// Generate embedding for the query
	ctx := r.Context()
	preparedQuery := memory.PrepareForEmbedding(req.Query, 2048)

	queryEmbedding, err := embedSvc.Embed(ctx, preparedQuery)
	if err != nil {
		log.Printf("MEMORY_SEARCH_ERROR | embedding_failed: %v", err)
		s.writeMemoryError(w, http.StatusInternalServerError,
			"urn:rigrun:error:memory:embedding_failed",
			"Embedding Failed",
			"Failed to generate query embedding")
		return
	}

	// Build search options
	opts := memory.DefaultSearchOptions()
	if req.TopK > 0 {
		opts.TopK = req.TopK
	}
	if req.MinSimilarity > 0 {
		opts.MinSimilarity = req.MinSimilarity
	}
	if req.ExcludeConversationID != "" {
		opts.ExcludeConversationID = req.ExcludeConversationID
	}
	// Classification ceiling. Fail CLOSED: when the client does not specify a
	// ceiling, filter to unclassified-only rather than returning EVERYTHING —
	// an empty FilterClassification skips the filter in the vector store, so
	// an omitted field was silently returning CUI+ records to any caller.
	// A caller that legitimately needs higher-classified memory must request
	// it explicitly (and in an auth-enabled deployment that request is
	// clearance-checked upstream).
	//
	// FINISH.md P3-88. The ceiling is normalised through the SAME function the
	// sibling handler 100 lines below uses (memoryClassificationFilter ->
	// classificationForMemory). This one passed the client string through raw,
	// and the desktop sends ClassificationLevel.UNCLASSIFIED -- the string
	// "UNCLASSIFIED", uppercase -- into a lowercase-keyed level map, so the
	// lookup missed, classificationAllowed denied every record, and semantic
	// search returned zero results with a 200 and an empty list. Normalising
	// also maps the spellings the client can legitimately send ("Top Secret"
	// as well as "top_secret") onto the tags the store actually writes.
	//
	// REPORTED, NOT FIXED HERE: classificationForMemory does NOT know "FOUO",
	// which security.ParseClassification canonicalises to CUI Basic per 32 CFR
	// 2002. A FOUO ceiling therefore resolves to unclassified. That fails
	// closed -- it narrows -- so it is not a leak, but it is a second
	// classification vocabulary drifting from the app's authoritative one, and
	// widening a classification filter is a product decision, not a cleanup.
	//
	// Still fails CLOSED: classificationForMemory's default arm is
	// "unclassified", the LOWEST ceiling, so an unrecognised string narrows
	// what is returned rather than widening it.
	if req.Classification != "" {
		opts.FilterClassification = memoryClassificationFilter(req.Classification)
	} else {
		opts.FilterClassification = "unclassified"
	}
	// Use first source type filter if provided
	if len(req.SourceTypes) > 0 {
		opts.FilterSourceType = memory.SourceType(req.SourceTypes[0])
	}

	// Execute search
	searchResults, err := vectorStore.Search(queryEmbedding, opts)
	if err != nil {
		log.Printf("MEMORY_SEARCH_ERROR | search_failed: %v", err)
		s.writeMemoryError(w, http.StatusInternalServerError,
			"urn:rigrun:error:memory:search_failed",
			"Search Failed",
			"Failed to search vector store")
		return
	}

	// Apply re-ranking
	rerankConfig := memory.DefaultRerankConfig()
	searchResults = memory.Rerank(searchResults, req.Query, rerankConfig)

	// Build response
	latencyMs := time.Since(startTime).Milliseconds()

	userID := getUserID(r)
	var convTitles map[string]string
	if chatSvc != nil {
		convTitles = make(map[string]string)
	}

	results := make([]MemorySearchResult, len(searchResults))
	for i, sr := range searchResults {
		meta := make(map[string]string, len(sr.Record.Metadata)+2)
		for k, v := range sr.Record.Metadata {
			meta[k] = v
		}
		if convID := sr.Record.ConversationID; convID != "" && chatSvc != nil &&
			meta["title"] == "" && meta["conversationTitle"] == "" {
			title, seen := convTitles[convID]
			if !seen {
				if conv, _, err := chatSvc.GetConversation(userID, convID); err == nil && conv != nil {
					title = strings.TrimSpace(conv.Title)
				}
				convTitles[convID] = title
			}
			if title != "" {
				meta["title"] = title
				meta["conversationTitle"] = title
			}
		}
		var outMeta map[string]string
		if len(meta) > 0 {
			outMeta = meta
		}
		results[i] = MemorySearchResult{
			ID:             sr.Record.ID,
			SourceType:     string(sr.Record.SourceType),
			SourceID:       sr.Record.SourceID,
			ConversationID: sr.Record.ConversationID,
			Text:           sr.Record.Text,
			Similarity:     sr.Similarity,
			Rank:           sr.Rank,
			CreatedAt:      sr.Record.CreatedAt,
			Metadata:       outMeta,
		}
	}

	log.Printf("MEMORY_SEARCH | query_len=%d results=%d latency=%dms", len(req.Query), len(results), latencyMs)

	s.writeJSON(w, http.StatusOK, MemorySearchResponse{
		Results:         results,
		SearchLatencyMs: latencyMs,
		TotalResults:    len(results),
	})
}

// T11-4: MEMORY LIST HANDLER — GET /v1/memory

// MemoryListResponse is the response for GET /v1/memory.
type MemoryListResponse struct {
	Records []MemoryListRecord `json:"records"`
	Total   int                `json:"total"`
	Offset  int                `json:"offset"`
	Limit   int                `json:"limit"`

	// Hidden is how many stored facts this response did NOT show because they
	// are classified above the ceiling this request was resolved to.
	//
	// FINISH.md P3-92. Total counts AFTER the classification filter, which is
	// correct for pagination and was verified correct -- but it made Total the
	// only number the panel had, and the panel presents it as "N facts
	// extracted from your conversations". That sentence is a claim about
	// everything the product remembers, answered with a filtered subset. A
	// fact derived from a CUI turn was not merely unlisted: there was nothing
	// anywhere in the response to indicate it existed, so the user could not
	// know to ask for it, and DELETE /v1/memory/{id} needs an id the panel
	// never showed. Reset -- which destroys everything -- was the only way to
	// remove one.
	//
	// This does not widen what is returned. Not one record crosses the ceiling
	// because of this field; it is a COUNT, of the user's own facts, on the
	// user's own machine. It is the same move the Markdown export makes for
	// P3-122: an export that cannot carry something names what it dropped
	// rather than going quiet.
	//
	// NOT FIXED HERE, and reported: the ceiling itself. It comes from an
	// X-Classification header the desktop never sends, so it resolves to
	// unclassified on every real request and CUI-derived facts are hidden from
	// their own owner by default. Whether a personal memory panel should apply
	// a prompt-injection ceiling at all is a product decision with a
	// multi-user/IL5 question inside it, and widening a classification filter
	// on a guess is the wrong way to answer it.
	Hidden int `json:"hidden"`
}

// MemoryListRecord is a single entry in the memory list.
type MemoryListRecord struct {
	ID             string            `json:"id"`
	SourceType     string            `json:"source_type"`
	SourceID       string            `json:"source_id"`
	ConversationID string            `json:"conversation_id,omitempty"`
	Text           string            `json:"text"`
	Classification string            `json:"classification,omitempty"`
	CreatedAt      time.Time         `json:"created_at"`
	Metadata       map[string]string `json:"metadata,omitempty"`
}

// handleMemoryList handles GET /v1/memory — paginated memory listing.
func (s *Server) handleMemoryList(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	vectorStore := s.vectorStore
	s.mu.RUnlock()

	if vectorStore == nil {
		s.writeMemoryError(w, http.StatusServiceUnavailable,
			"urn:rigrun:error:memory:not_configured",
			"Memory Not Configured",
			"Memory services are not initialized")
		return
	}

	// Parse pagination params.
	offset := 0
	limit := 20
	if o := r.URL.Query().Get("offset"); o != "" {
		if v, err := strconv.Atoi(o); err == nil && v >= 0 {
			offset = v
		}
	}
	if l := r.URL.Query().Get("limit"); l != "" {
		if v, err := strconv.Atoi(l); err == nil && v > 0 {
			limit = v
		}
	}
	if limit > 100 {
		limit = 100
	}

	// Classification filter (T-21): Server-side validated classification.
	// Do not trust the client-supplied X-Classification header alone — use
	// detectClassification to ensure a malicious client cannot downgrade.
	headerClassification := r.Header.Get("X-Classification")
	serverClassification := s.detectClassification(nil, headerClassification)
	classFilter := memoryClassificationFilter(serverClassification.String())

	// P0-1040: source-type restriction. The store holds four kinds of record
	// and only one of them is a fact ABOUT the user:
	//
	//   memory_fact  - WriteBackMemory's extracted sentences. Facts.
	//   conversation - the indexer's fixed-character transcript slices, which
	//                  carry raw artifact markup and security nonces and are
	//                  cut mid-token at the chunk boundary. Search index.
	//   research     - indexed research reports. Search index.
	//   message      - a single message. Search index.
	//
	// This handler returned all four, and the desktop panel titled the result
	// "Extracted Facts". Unfiltered stays the default so no existing caller
	// changes; the panel asks for source_type=memory_fact.
	sourceTypes := parseMemorySourceTypes(r.URL.Query().Get("source_type"))

	records, total := vectorStore.ListFiltered(offset, limit, classFilter, sourceTypes)

	// P3-92: what the ceiling excluded. An empty filter means "no filtering" to
	// VectorStore.List, so this is the unfiltered population; the difference is
	// the number of the user's own facts this response is not showing them.
	//
	// Measured WITHIN the same source-type scope: "hidden" answers "how many of
	// the things you asked for are you not being shown", so counting chunks the
	// caller never asked for would make it a different, misleading number.
	_, unfiltered := vectorStore.ListFiltered(0, 0, "", sourceTypes)
	hidden := unfiltered - total
	if hidden < 0 {
		hidden = 0
	}

	out := make([]MemoryListRecord, len(records))
	for i, rec := range records {
		out[i] = MemoryListRecord{
			ID:             rec.ID,
			SourceType:     string(rec.SourceType),
			SourceID:       rec.SourceID,
			ConversationID: rec.ConversationID,
			Text:           rec.Text,
			Classification: rec.Classification,
			CreatedAt:      rec.CreatedAt,
			Metadata:       rec.Metadata,
		}
	}

	s.writeJSON(w, http.StatusOK, MemoryListResponse{
		Records: out,
		Total:   total,
		Offset:  offset,
		Limit:   limit,
		Hidden:  hidden,
	})
}

// parseMemorySourceTypes reads the comma-separated `source_type` query
// parameter into the store's SourceType values. Unknown names are dropped
// rather than erroring: a client asking for a kind this build does not have
// should get nothing of that kind, not a 400. An empty or all-unknown
// parameter returns nil, which means "no source-type filtering" and is the
// pre-P0-1040 behaviour.
func parseMemorySourceTypes(raw string) []memory.SourceType {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	known := map[string]memory.SourceType{
		string(memory.SourceTypeMessage):      memory.SourceTypeMessage,
		string(memory.SourceTypeConversation): memory.SourceTypeConversation,
		string(memory.SourceTypeMemoryFact):   memory.SourceTypeMemoryFact,
		string(memory.SourceTypeChunk):        memory.SourceTypeChunk,
		string(memory.SourceTypeResearch):     memory.SourceTypeResearch,
	}
	var out []memory.SourceType
	seen := make(map[memory.SourceType]bool)
	for _, part := range strings.Split(raw, ",") {
		st, ok := known[strings.ToLower(strings.TrimSpace(part))]
		if !ok || seen[st] {
			continue
		}
		seen[st] = true
		out = append(out, st)
	}
	return out
}

// T11-4: MEMORY DELETE HANDLER — DELETE /v1/memory/{id}

// handleMemoryDelete handles DELETE /v1/memory/{id}.
func (s *Server) handleMemoryDelete(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	vectorStore := s.vectorStore
	s.mu.RUnlock()

	if vectorStore == nil {
		s.writeMemoryError(w, http.StatusServiceUnavailable,
			"urn:rigrun:error:memory:not_configured",
			"Memory Not Configured",
			"Memory services are not initialized")
		return
	}

	id := r.PathValue("id")
	if id == "" {
		s.writeMemoryError(w, http.StatusBadRequest,
			"urn:rigrun:error:memory:missing_id",
			"Missing ID",
			"Memory record ID is required")
		return
	}

	if err := vectorStore.Delete(id); err != nil {
		s.writeMemoryError(w, http.StatusNotFound,
			"urn:rigrun:error:memory:not_found",
			"Not Found",
			fmt.Sprintf("Memory record not found: %s", id))
		return
	}

	// Persist deletion to disk.
	if err := vectorStore.Flush(); err != nil {
		log.Printf("MEMORY_DELETE_FLUSH_ERR | id=%s err=%v", id, err)
	}

	log.Printf("MEMORY_DELETE | id=%s", id)
	w.WriteHeader(http.StatusNoContent)
}

// T11-4 / P3-1580: POST /v1/memory/search used to be `handleMemorySearchV1`,
// a function whose whole body was `s.handleMemorySearch(w, r)`. Both prefixes
// are now registered against handleMemorySearch directly. A delegating wrapper
// is a second NAME for one handler, and a route census cannot tell that apart
// from a second IMPLEMENTATION -- which is the defect it was sitting in a list
// of. Register the alias at the router, where the aliasing is visible.

// writeMemoryError writes an RFC 7807 ProblemDetails error response.
func (s *Server) writeMemoryError(w http.ResponseWriter, status int, errType, title, detail string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(&ProblemDetails{
		Type:   errType,
		Title:  title,
		Status: status,
		Detail: detail,
	}); err != nil {
		log.Printf("MEMORY_ENCODE_ERROR | status=%d err=%v", status, err)
	}
}
