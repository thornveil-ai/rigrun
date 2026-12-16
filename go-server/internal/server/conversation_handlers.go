// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strconv"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auditid"
	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

// RESPONSE / REQUEST TYPES

// ConversationResponse represents a conversation in API responses.
type ConversationResponse struct {
	ID           string     `json:"id"`
	Summary      string     `json:"summary"`
	Model        string     `json:"model"`
	CreatedAt    time.Time  `json:"created_at"`
	UpdatedAt    time.Time  `json:"updated_at"`
	MessageCount int        `json:"message_count"`
	Pinned       bool       `json:"pinned,omitempty"`
	PinOrder     int        `json:"pin_order,omitempty"`
	Archived     bool       `json:"archived,omitempty"`
	DeletedAt    *time.Time `json:"deleted_at,omitempty"`
	Tags         []string   `json:"tags,omitempty"`
	TotalCost    float64    `json:"total_cost,omitempty"`
	TokensUsed   int        `json:"tokens_used,omitempty"`
	FolderID     string     `json:"folder_id,omitempty"`
	// Classification is the conversation's marking. Omitted when empty, which
	// means the marking was never recorded -- NOT that the conversation is
	// unclassified. A client that renders a badge from a missing key must
	// render "unmarked", never "UNCLASSIFIED".
	Classification string `json:"classification,omitempty"`
}

// CreateConversationRequest represents the request to create a conversation.
type CreateConversationRequest struct {
	Summary string `json:"summary,omitempty"`
	Model   string `json:"model,omitempty"`
	// Classification is the marking the caller asserts for the new
	// conversation. P0-127: this field did not exist, so encoding/json dropped
	// it without a word and every /v1-created conversation took
	// CreateConversation's create-time "unclassified" default. A caller that
	// asked for `secret` got an UNCLASSIFIED record — and because both egress
	// gates permit exactly "unclassified" (share's allowlist returns false for
	// it, chat.CheckExportAllowed allows it), that record was then shareable
	// and exportable. The containment FINISH.md credits to P0-124 and 33B
	// never applied, because the conversation was not unmarked; it was
	// MISmarked. Refuse or record, never silently discard.
	Classification string `json:"classification,omitempty"`
}

// UpdateConversationRequest represents the request to update a conversation.
// Used for both PUT (full update) and PATCH (partial update).
type UpdateConversationRequest struct {
	Summary   string   `json:"summary,omitempty"`
	Pinned    *bool    `json:"pinned,omitempty"`
	PinOrder  *int     `json:"pin_order,omitempty"`
	Archived  *bool    `json:"archived,omitempty"`
	Tags      []string `json:"tags,omitempty"`
	FolderID  *string  `json:"folder_id,omitempty"`
	ProjectID *string  `json:"project_id,omitempty"`

	// Classification corrects the conversation's marking.
	//
	// FINISH.md P3-193. This field did not exist, so `PUT /v1/conversations/{id}`
	// with {"classification":"secret"} decoded cleanly into a struct with
	// nowhere to put it and answered **200** for a correction it had discarded.
	// Not a downgrade -- the adapter's update branch will not erase a marking
	// with an empty one, so the stored value survived -- but the caller was told
	// its reclassification had been applied when nothing had happened, which is
	// the same "accepts a field and drops it" shape as P0-127.
	//
	// The point of the row is the SHAPE rather than the severity: the product
	// had two update verbs on one resource that disagreed about which fields
	// exist, so which verb a client chose decided whether its marking change
	// took effect. PATCH is no longer the only working reclassify route, and
	// both now write the same `conversation.reclassify` audit record.
	//
	// A pointer, so omitting the field is distinguishable from sending one.
	// `chat.ValidateClassification` rejects "" and anything outside
	// `ValidClassifications`, so this can correct a marking and never clear one
	// -- matching `chat.UpdateConversationRequest.Classification` rather than
	// re-deciding the rule here.
	Classification *string `json:"classification,omitempty"`
}

// ForkConversationRequest represents the request to fork a conversation.
type ForkConversationRequest struct {
	AtMessageID string `json:"at_message_id,omitempty"`
	Summary     string `json:"summary,omitempty"`
}

// BulkOperationRequest represents a bulk operation on multiple conversations.
type BulkOperationRequest struct {
	Action string   `json:"action"` // "archive", "delete", "unarchive", "restore"
	IDs    []string `json:"ids"`
}

// BulkOperationResponse represents the result of a bulk operation.
type BulkOperationResponse struct {
	Action    string `json:"action"`
	Requested int    `json:"requested"`
	Succeeded int    `json:"succeeded"`
	Failed    int    `json:"failed"`
}

// SearchResultResponse wraps a search result with score and highlight.
//
// FINISH.md P0-247: Score is a POINTER and carries `omitempty`. A field the
// server cannot fill is not sent. See storage.SearchResult for the measurement.
type SearchResultResponse struct {
	ConversationResponse
	Score     *float64 `json:"score,omitempty"`
	Highlight string   `json:"highlight,omitempty"`
}

// HELPER: CONVERT STORED CONVERSATION TO RESPONSE

func convToResponse(conv *storage.StoredConversation) ConversationResponse {
	return ConversationResponse{
		ID:        conv.ID,
		Summary:   conv.Summary,
		Model:     conv.Model,
		CreatedAt: conv.CreatedAt,
		UpdatedAt: conv.UpdatedAt,
		// P3-218: the root sentinel is not a turn.
		//
		// chat.Service.CreateConversation writes a system-role message as the
		// root of the message tree before the user has said anything. Counting
		// it here made a brand-new, empty conversation report
		// `message_count: 1` on every /v1 read, while the metadata path
		// reported 0 for the same conversation -- two counts of one thing that
		// disagreed by exactly one, permanently.
		//
		// DIRECTION: the sentinel is EXCLUDED, so an empty conversation counts
		// 0. That is the direction the rest of the product already assumed --
		// the desktop's isEmptyConversation orphan-cleanup guard tests
		// `message_count === 0`, and because this path reported 1 that guard
		// could never fire on a conversation created through the chat service.
		// Counting the sentinel instead would have meant permanently disabling
		// that cleanup and reporting a system prompt to the user as a message
		// they sent.
		//
		// The rule itself lives in storage.CountUserMessages, once, so this
		// path and internal/chat cannot drift apart again.
		MessageCount: storage.CountUserMessages(conv.Messages),
		Pinned:       conv.Pinned,
		PinOrder:     conv.PinOrder,
		Archived:     conv.Archived,
		DeletedAt:    conv.DeletedAt,
		Tags:         conv.Tags,
		TotalCost:    conv.TotalCost,
		TokensUsed:   conv.TokensUsed,
		FolderID:     conv.FolderID,
		// P0-111: the marking travels on the read path too. A client that can
		// PATCH a classification but cannot read the current one back has to
		// guess what it is correcting FROM.
		Classification: conv.Classification,
	}
}

func metaToResponse(meta storage.ConversationMeta) ConversationResponse {
	return ConversationResponse{
		ID:           meta.ID,
		Summary:      meta.Summary,
		Model:        meta.Model,
		CreatedAt:    meta.CreatedAt,
		UpdatedAt:    meta.UpdatedAt,
		MessageCount: meta.MessageCount,
		Pinned:       meta.Pinned,
		PinOrder:     meta.PinOrder,
		Archived:     meta.Archived,
		DeletedAt:    meta.DeletedAt,
		Tags:         meta.Tags,
		TotalCost:    meta.TotalCost,
		TokensUsed:   meta.TokensUsed,
		FolderID:     meta.FolderID,
		// Same reason as convToResponse: the list has to be able to show which
		// conversations are marked and which are awaiting a decision.
		Classification: meta.Classification,
	}
}

// getConvStore safely returns the conversation store or writes an error.
// getConvStore returns the conversation store backing the /v1 endpoints.
//
// This is the chat service, not the legacy internal/storage store. The two used
// to be different: /v1 wrote ~/.rigrun/conversations while /api/v1 and — under
// the same /v1 prefix — messages and artifacts wrote ~/.rigrun/chat. A
// conversation created through /v1 was invisible to its own sub-resources, so
// artifacts streamed perfectly and persisted nothing.
//
// The legacy store held 3 empty stubs against 1516 real conversations, so there
// was nothing to migrate. chatConvStore presents the chat service through the
// old store interface, which keeps every handler body, response shape and
// status code exactly as it was — the Flutter and TypeScript clients that
// consume /v1 are unaffected.
func (s *Server) getConvStore(w http.ResponseWriter, r *http.Request) conversationStorage {
	s.mu.RLock()
	svc := s.chatService
	memories := s.vectorStore
	s.mu.RUnlock()

	if svc == nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:server:unavailable",
			Title:    "Service Unavailable",
			Status:   http.StatusServiceUnavailable,
			Detail:   "Conversation storage not configured",
			Instance: r.URL.Path,
		})
		return nil
	}
	userID := getUserID(r)
	return &chatConvStore{
		svc:      svc,
		userID:   userID,
		memories: memories,
		purgeDerived: func(convID string, fileIDs []string) {
			s.purgeConversationDerived(userID, convID, fileIDs)
		},
	}
}

// GET /v1/conversations - List with pagination, sort, filter

// handleListConversations handles GET /v1/conversations.
// Query params: page, limit, sort (recent/alpha/cost/tokens), direction (asc/desc),
// search, archived (true/false).
func (s *Server) handleListConversations(w http.ResponseWriter, r *http.Request) {
	convStore := s.getConvStore(w, r)
	if convStore == nil {
		return
	}

	// Build list options from query params
	opts := storage.ListOptions{
		Page:      clamp(parseIntParam(r, "page", 1), 1, 10000),
		Limit:     clamp(parseIntParam(r, "limit", 20), 1, 100),
		Sort:      r.URL.Query().Get("sort"),
		Direction: r.URL.Query().Get("direction"),
		Search:    r.URL.Query().Get("search"),
	}

	// Also support per_page for backward compatibility
	if r.URL.Query().Get("per_page") != "" {
		opts.Limit = clamp(parseIntParam(r, "per_page", 20), 1, 100)
	}

	// Parse archived filter
	if archStr := r.URL.Query().Get("archived"); archStr != "" {
		archived := archStr == "true"
		opts.Archived = &archived
	}

	result, err := convStore.ListConversations(opts)
	if err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Internal Server Error",
			Status:   http.StatusInternalServerError,
			Detail:   "Failed to retrieve conversations",
			Instance: r.URL.Path,
		})
		return
	}

	// Convert to response format
	items := make([]ConversationResponse, 0, len(result.Items))
	for _, meta := range result.Items {
		items = append(items, metaToResponse(meta))
	}

	s.writeJSON(w, http.StatusOK, PaginatedResponse{
		Items:      items,
		Total:      result.Total,
		Page:       result.Page,
		PerPage:    result.Limit,
		TotalPages: result.TotalPages,
	})
}

// GET /v1/conversations/search - Full-text search

// handleSearchConversations handles GET /v1/conversations/search.
// Query params: q (search query), limit.
// Searches title AND message content. Returns scored results with highlights.
func (s *Server) handleSearchConversations(w http.ResponseWriter, r *http.Request) {
	convStore := s.getConvStore(w, r)
	if convStore == nil {
		return
	}

	q := r.URL.Query().Get("q")
	limit := clamp(parseIntParam(r, "limit", 20), 1, 100)

	// Audit log the search (sanitize query to prevent log injection).
	auditid.LogEvent(r.Context(), "", "conversation.search", map[string]string{
		"query": sanitizeLogValue(q),
	})

	if q == "" {
		// Empty query returns all conversations with pagination
		page := clamp(parseIntParam(r, "page", 1), 1, 10000)
		result, err := convStore.ListConversations(storage.ListOptions{
			Page:  page,
			Limit: limit,
		})
		if err != nil {
			s.writeProblem(w, &ProblemDetails{
				Type:     "urn:rigrun:error:server:internal",
				Title:    "Internal Server Error",
				Status:   http.StatusInternalServerError,
				Detail:   "Failed to search conversations",
				Instance: r.URL.Path,
			})
			return
		}

		items := make([]ConversationResponse, 0, len(result.Items))
		for _, meta := range result.Items {
			items = append(items, metaToResponse(meta))
		}

		s.writeJSON(w, http.StatusOK, PaginatedResponse{
			Items:      items,
			Total:      result.Total,
			Page:       result.Page,
			PerPage:    result.Limit,
			TotalPages: result.TotalPages,
		})
		return
	}

	// Full-text search
	results, err := convStore.SearchConversations(q, limit)
	if err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Internal Server Error",
			Status:   http.StatusInternalServerError,
			Detail:   "Failed to search conversations",
			Instance: r.URL.Path,
		})
		return
	}

	// Audit result count
	auditid.LogEvent(r.Context(), "", "conversation.search", map[string]string{
		"query":        q,
		"result_count": strconv.Itoa(len(results)),
	})

	// Convert to response
	items := make([]SearchResultResponse, 0, len(results))
	for _, sr := range results {
		items = append(items, SearchResultResponse{
			ConversationResponse: metaToResponse(sr.ConversationMeta),
			Score:                sr.Score,
			Highlight:            sr.Highlight,
		})
	}

	s.writeJSON(w, http.StatusOK, map[string]interface{}{
		"items": items,
		"total": len(items),
		"query": q,
	})
}

// POST /v1/conversations - Create conversation

// handleCreateConversation handles POST /v1/conversations.
func (s *Server) handleCreateConversation(w http.ResponseWriter, r *http.Request) {
	// Limit request body size to prevent DoS.
	r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBodySize)

	var req CreateConversationRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_body",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Request body must be valid JSON",
			Instance: r.URL.Path,
		})
		return
	}

	// P0-127: a marking the caller supplied is checked BEFORE the write, with
	// the same validator PATCH uses, so an unrecognised level is refused with
	// 400 instead of being flattened into "unclassified" by the create-time
	// default. An absent marking is left empty and takes that documented
	// default; asserting one here would duplicate it.
	if req.Classification != "" {
		if err := chat.ValidateClassification(req.Classification); err != nil {
			s.writeProblem(w, ProblemValidationInvalidParameter("classification", err.Error()))
			return
		}
	}

	convStore := s.getConvStore(w, r)
	if convStore == nil {
		return
	}

	conv := &storage.StoredConversation{
		Summary:        req.Summary,
		Model:          req.Model,
		Classification: req.Classification,
		Messages:       []storage.StoredMessage{},
	}

	id, err := convStore.Save(conv)
	if err != nil {
		// P0-127: a caller's bad request is a 400, not a 500. `title is
		// required` came back as "Internal Server Error", so a client could not
		// tell its own malformed body from a broken store and would retry
		// forever. The chat validators are the single source of what is
		// well-formed, so their error is translated rather than re-implemented
		// here — a second copy of the rules is how the two halves drift.
		var vErr *chat.ValidationError
		if errors.As(err, &vErr) {
			s.writeProblem(w, ProblemValidationInvalidParameter(vErr.Field, vErr.Message))
			return
		}
		// Log the cause. A bare "Failed to create conversation" 500 tells the
		// operator nothing and tells the client nothing, so a broken store
		// looks identical to a bad request — this one cost an hour of hunting.
		log.Printf("CONVERSATION_CREATE_FAILED | err=%v", err)
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Internal Server Error",
			Status:   http.StatusInternalServerError,
			Detail:   "Failed to create conversation",
			Instance: r.URL.Path,
		})
		return
	}

	// P3-193: ONE conversion, not two.
	//
	// This was a hand-built `ConversationResponse{...}` literal listing seven of
	// the fifteen fields `convToResponse` returns -- a second, lossier copy of
	// the same conversion. It omitted `Tags`, `FolderID`, `TotalCost` and
	// `TokensUsed`, so a create answered with four fields absent that the very
	// next GET of the same conversation returns, and 35A named it as "the next
	// field to go missing the same accidental way" P3-183 describes. Adding a
	// field to `ConversationResponse` used to mean remembering this literal;
	// now it cannot be forgotten, because there is nothing here to forget.
	//
	// `conv` is the struct `Save` wrote back to, not a re-read: 35A declined a
	// re-Load deliberately, because turning a SUCCESSFUL create into a 500 on a
	// read failure trades a cosmetic gap for a real one. `Save` writes both the
	// id and the EFFECTIVE marking back onto it, and `MessageCount` is
	// `len(conv.Messages)` == 0, which is the truth for a conversation that was
	// created empty -- so this literal-free version reports exactly what the
	// literal did plus the four fields it dropped.
	conv.ID = id
	s.writeJSON(w, http.StatusCreated, convToResponse(conv))
}

// GET /v1/conversations/{id} - Get conversation

// handleGetConversation handles GET /v1/conversations/{id}.
func (s *Server) handleGetConversation(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_parameter",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Conversation ID is required",
			Instance: r.URL.Path,
		})
		return
	}

	convStore := s.getConvStore(w, r)
	if convStore == nil {
		return
	}

	conv, err := convStore.Load(id)
	if err != nil {
		if errors.Is(err, storage.ErrConversationNotFound) {
			s.writeProblem(w, &ProblemDetails{
				Type:     "urn:rigrun:error:resource:not_found",
				Title:    "Not Found",
				Status:   http.StatusNotFound,
				Detail:   "Conversation not found",
				Instance: r.URL.Path,
			})
			return
		}
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Internal Server Error",
			Status:   http.StatusInternalServerError,
			Detail:   "Failed to retrieve conversation",
			Instance: r.URL.Path,
		})
		return
	}

	s.writeJSON(w, http.StatusOK, convToResponse(conv))
}

// PUT /v1/conversations/{id} - Full update (legacy)

// handleUpdateConversation handles PUT /v1/conversations/{id}.
func (s *Server) handleUpdateConversation(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_parameter",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Conversation ID is required",
			Instance: r.URL.Path,
		})
		return
	}

	var req UpdateConversationRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_body",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Request body must be valid JSON",
			Instance: r.URL.Path,
		})
		return
	}

	// P3-193: a marking the caller supplied is validated BEFORE the load, with
	// the same validator PATCH uses, so PUT refuses an unrecognised level with
	// 400 rather than the 200-for-a-discarded-field it used to answer.
	if req.Classification != nil {
		if err := chat.ValidateClassification(*req.Classification); err != nil {
			s.writeProblem(w, ProblemValidationInvalidParameter("classification", err.Error()))
			return
		}
	}

	convStore := s.getConvStore(w, r)
	if convStore == nil {
		return
	}

	conv, err := convStore.Load(id)
	if err != nil {
		if errors.Is(err, storage.ErrConversationNotFound) {
			s.writeProblem(w, &ProblemDetails{
				Type:     "urn:rigrun:error:resource:not_found",
				Title:    "Not Found",
				Status:   http.StatusNotFound,
				Detail:   "Conversation not found",
				Instance: r.URL.Path,
			})
			return
		}
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Internal Server Error",
			Status:   http.StatusInternalServerError,
			Detail:   "Failed to retrieve conversation",
			Instance: r.URL.Path,
		})
		return
	}

	// Update fields
	if req.Summary != "" {
		conv.Summary = req.Summary
	}
	if req.Pinned != nil {
		conv.Pinned = *req.Pinned
	}
	if req.Archived != nil {
		conv.Archived = *req.Archived
	}
	if req.Tags != nil {
		conv.Tags = req.Tags
	}
	if req.FolderID != nil {
		conv.FolderID = *req.FolderID
	}
	if req.ProjectID != nil {
		conv.ProjectID = *req.ProjectID
	}
	// P3-193: the correction is applied instead of discarded, and it is
	// AUDITED. The previous marking is read from the record this handler just
	// loaded -- the server's own store, never the request -- which is 30C/31C's
	// rule for the audit record's classification, applied to the field that IS
	// the classification.
	previousClassification := conv.Classification
	reclassifying := req.Classification != nil && *req.Classification != previousClassification
	if req.Classification != nil {
		conv.Classification = *req.Classification
	}
	conv.UpdatedAt = time.Now()

	if _, err := convStore.Save(conv); err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Internal Server Error",
			Status:   http.StatusInternalServerError,
			Detail:   "Failed to update conversation",
			Instance: r.URL.Path,
		})
		return
	}

	// Written only after the save succeeded: an audit record for a change that
	// did not land is worse than none, because it is a record of something that
	// never happened. Same ordering as the PATCH route.
	if reclassifying {
		s.auditReclassify(r, id, previousClassification, conv.Classification)
	}

	s.writeJSON(w, http.StatusOK, convToResponse(conv))
}

// PATCH /v1/conversations/{id} - Partial update

// handlePatchConversation handles PATCH /v1/conversations/{id}.
// Body: partial update (title, pinned, archived, tags).
func (s *Server) handlePatchConversation(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_parameter",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Conversation ID is required",
			Instance: r.URL.Path,
		})
		return
	}

	// Parse raw JSON to get only the fields that were sent
	var rawUpdates map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&rawUpdates); err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_body",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Request body must be valid JSON",
			Instance: r.URL.Path,
		})
		return
	}

	convStore := s.getConvStore(w, r)
	if convStore == nil {
		return
	}

	// P0-102: a marking change on THIS prefix is validated and audited exactly
	// as it is on /api/v1. Two routes that can both change a classification and
	// only one of which records it is the same hole with a smaller entrance.
	//
	// The value is checked here rather than left to the adapter's type
	// assertion, which ignores a non-string silently: {"classification": 3}
	// would have answered 200 for an update it dropped, which is the original
	// defect in miniature.
	previousClassification := ""
	reclassifying := false
	if raw, present := rawUpdates["classification"]; present {
		value, ok := raw.(string)
		if !ok {
			s.writeProblem(w, ProblemValidationInvalidParameter("classification",
				"classification must be a string"))
			return
		}
		if err := chat.ValidateClassification(value); err != nil {
			s.writeProblem(w, ProblemValidationInvalidParameter("classification", err.Error()))
			return
		}
		reclassifying = true
		if prev, loadErr := convStore.Load(id); loadErr == nil && prev != nil {
			previousClassification = prev.Classification
		}
	}

	conv, err := convStore.UpdateConversation(id, rawUpdates)
	if err != nil {
		if errors.Is(err, storage.ErrConversationNotFound) {
			s.writeProblem(w, &ProblemDetails{
				Type:     "urn:rigrun:error:resource:not_found",
				Title:    "Not Found",
				Status:   http.StatusNotFound,
				Detail:   "Conversation not found",
				Instance: r.URL.Path,
			})
			return
		}
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Internal Server Error",
			Status:   http.StatusInternalServerError,
			Detail:   "Failed to update conversation",
			Instance: r.URL.Path,
		})
		return
	}

	if reclassifying {
		s.auditReclassify(r, id, previousClassification, conv.Classification)
	}

	s.writeJSON(w, http.StatusOK, convToResponse(conv))
}

// DELETE /v1/conversations/{id} - Soft delete

// handleDeleteConversation handles DELETE /v1/conversations/{id}.
// Sets DeletedAt timestamp (soft delete), does not actually remove.
func (s *Server) handleDeleteConversation(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_parameter",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Conversation ID is required",
			Instance: r.URL.Path,
		})
		return
	}

	convStore := s.getConvStore(w, r)
	if convStore == nil {
		return
	}

	var err error
	if chatAdapter, ok := convStore.(*chatConvStore); ok {
		err = chatAdapter.Purge(id)
	} else {
		err = convStore.SoftDelete(id)
	}
	if err != nil {
		if errors.Is(err, storage.ErrConversationNotFound) {
			s.writeProblem(w, &ProblemDetails{
				Type:     "urn:rigrun:error:resource:not_found",
				Title:    "Not Found",
				Status:   http.StatusNotFound,
				Detail:   "Conversation not found",
				Instance: r.URL.Path,
			})
			return
		}
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Internal Server Error",
			Status:   http.StatusInternalServerError,
			Detail:   "Failed to delete conversation",
			Instance: r.URL.Path,
		})
		return
	}

	// Audit log
	auditid.LogEvent(r.Context(), "", "conversation.delete", map[string]string{
		"conversation_id": id,
	})

	w.WriteHeader(http.StatusNoContent)
}

// POST /v1/conversations/{id}/restore - Restore soft-deleted

// handleRestoreConversation handles POST /v1/conversations/{id}/restore.
func (s *Server) handleRestoreConversation(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_parameter",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Conversation ID is required",
			Instance: r.URL.Path,
		})
		return
	}

	convStore := s.getConvStore(w, r)
	if convStore == nil {
		return
	}

	err := convStore.Restore(id)
	if err != nil {
		if errors.Is(err, storage.ErrConversationNotFound) {
			s.writeProblem(w, &ProblemDetails{
				Type:     "urn:rigrun:error:resource:not_found",
				Title:    "Not Found",
				Status:   http.StatusNotFound,
				Detail:   "Conversation not found",
				Instance: r.URL.Path,
			})
			return
		}
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Internal Server Error",
			Status:   http.StatusInternalServerError,
			Detail:   "Failed to restore conversation",
			Instance: r.URL.Path,
		})
		return
	}

	// Audit log
	auditid.LogEvent(r.Context(), "", "conversation.restore", map[string]string{
		"conversation_id": id,
	})

	// Load and return the restored conversation
	conv, err := convStore.Load(id)
	if err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Internal Server Error",
			Status:   http.StatusInternalServerError,
			Detail:   "Failed to load restored conversation",
			Instance: r.URL.Path,
		})
		return
	}

	s.writeJSON(w, http.StatusOK, convToResponse(conv))
}

// POST /v1/conversations/bulk - Bulk operations

// handleBulkConversationOperation handles POST /v1/conversations/bulk.
// Body: { "action": "archive|delete|unarchive|restore", "ids": [...] }
func (s *Server) handleBulkConversationOperation(w http.ResponseWriter, r *http.Request) {
	// Limit request body size to prevent DoS.
	r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBodySize)

	var req BulkOperationRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_body",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Request body must be valid JSON",
			Instance: r.URL.Path,
		})
		return
	}

	// Validate action
	validActions := map[string]bool{
		"archive":   true,
		"delete":    true,
		"unarchive": true,
		"restore":   true,
	}
	if !validActions[req.Action] {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_parameter",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Action must be one of: archive, delete, unarchive, restore",
			Instance: r.URL.Path,
		})
		return
	}

	if len(req.IDs) == 0 {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_parameter",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "At least one conversation ID is required",
			Instance: r.URL.Path,
		})
		return
	}

	if len(req.IDs) > 1000 {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_parameter",
			Title:    "Bad Request",
			Status:   http.StatusBadRequest,
			Detail:   "Bulk operations are limited to 1000 IDs per request",
			Instance: r.URL.Path,
		})
		return
	}

	convStore := s.getConvStore(w, r)
	if convStore == nil {
		return
	}

	succeeded, err := convStore.BulkOperation(req.IDs, req.Action)
	if err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Internal Server Error",
			Status:   http.StatusInternalServerError,
			Detail:   "Failed to execute bulk operation",
			Instance: r.URL.Path,
		})
		return
	}

	// Audit log
	auditid.LogEvent(r.Context(), "", "conversation.bulk", map[string]string{
		"action": req.Action,
		"count":  fmt.Sprintf("%d", len(req.IDs)),
	})

	s.writeJSON(w, http.StatusOK, BulkOperationResponse{
		Action:    req.Action,
		Requested: len(req.IDs),
		Succeeded: succeeded,
		Failed:    len(req.IDs) - succeeded,
	})
}

// POST /v1/conversations/{id}/archive - Archive or unarchive conversation

// ArchiveConversationRequest is the body of POST /v1/conversations/{id}/archive.
//
// FINISH.md P0-276. This type did not exist, and that absence was the defect:
// the handler read NO body at all and wrote `"archived": true` unconditionally,
// while `openapi.yaml` documented a `{ "archived": boolean }` body described as
// "Archive status to set" under an operation whose own summary said "Archive or
// unarchive". So a client generated from the document sent {"archived": false}
// to UNARCHIVE, got the conversation ARCHIVED, and was told `archived: true`
// with a 200. It is the accepts-and-drops shape of P0-127 and P3-193 -- both
// filed as defects -- except this one inverts the caller's intent rather than
// discarding it, which is why it is the dangerous member of the family.
//
// Archived is a POINTER so an absent body is distinguishable from an explicit
// false. An empty body still archives: that is the behaviour every existing
// caller has, and a route that started refusing bodiless POSTs would break them
// to fix a bug they never hit. An explicit value is honoured in both directions.
type ArchiveConversationRequest struct {
	Archived *bool `json:"archived,omitempty"`
}

// handleArchiveConversation handles POST /v1/conversations/{id}/archive.
func (s *Server) handleArchiveConversation(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_parameter",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Conversation ID is required",
			Instance: r.URL.Path,
		})
		return
	}

	// P0-276: read the body. Absent or empty means archive; an explicit
	// {"archived": false} unarchives. Malformed JSON is a 400 rather than a
	// silent fall-through to `true` -- falling through is how the original
	// defect would come back wearing a decoder error.
	archived := true
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxRequestBodySize))
	if err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_body",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Could not read request body",
			Instance: r.URL.Path,
		})
		return
	}
	if len(bytes.TrimSpace(body)) > 0 {
		var req ArchiveConversationRequest
		if err := json.Unmarshal(body, &req); err != nil {
			s.writeProblem(w, &ProblemDetails{
				Type:     "urn:rigrun:error:validation:invalid_body",
				Title:    "Invalid Request",
				Status:   http.StatusBadRequest,
				Detail:   "Request body must be valid JSON",
				Instance: r.URL.Path,
			})
			return
		}
		if req.Archived != nil {
			archived = *req.Archived
		}
	}

	convStore := s.getConvStore(w, r)
	if convStore == nil {
		return
	}

	conv, err := convStore.UpdateConversation(id, map[string]interface{}{
		"archived": archived,
	})
	if err != nil {
		if errors.Is(err, storage.ErrConversationNotFound) {
			s.writeProblem(w, &ProblemDetails{
				Type:     "urn:rigrun:error:resource:not_found",
				Title:    "Not Found",
				Status:   http.StatusNotFound,
				Detail:   "Conversation not found",
				Instance: r.URL.Path,
			})
			return
		}
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Internal Server Error",
			Status:   http.StatusInternalServerError,
			Detail:   "Failed to update archive status",
			Instance: r.URL.Path,
		})
		return
	}

	// Audit log. The record carries the DIRECTION, because "conversation.archive"
	// with no value is the same record for both outcomes -- which is how an
	// operation that only ever archived looked correct in the audit chain.
	auditid.LogEvent(r.Context(), "", "conversation.archive", map[string]string{
		"conversation_id": id,
		"archived":        strconv.FormatBool(archived),
	})

	s.writeJSON(w, http.StatusOK, convToResponse(conv))
}

// POST /v1/conversations/{id}/fork - Fork conversation

// handleForkConversation handles POST /v1/conversations/{id}/fork.
func (s *Server) handleForkConversation(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_parameter",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Conversation ID is required",
			Instance: r.URL.Path,
		})
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBodySize)
	var req ForkConversationRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_body",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Request body must be valid JSON",
			Instance: r.URL.Path,
		})
		return
	}

	convStore := s.getConvStore(w, r)
	if convStore == nil {
		return
	}

	conv, err := convStore.Load(id)
	if err != nil {
		if errors.Is(err, storage.ErrConversationNotFound) {
			s.writeProblem(w, &ProblemDetails{
				Type:     "urn:rigrun:error:resource:not_found",
				Title:    "Not Found",
				Status:   http.StatusNotFound,
				Detail:   "Conversation not found",
				Instance: r.URL.Path,
			})
			return
		}
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Internal Server Error",
			Status:   http.StatusInternalServerError,
			Detail:   "Failed to retrieve conversation",
			Instance: r.URL.Path,
		})
		return
	}

	// Create fork
	fork := &storage.StoredConversation{
		Summary:        req.Summary,
		Model:          conv.Model,
		Classification: conv.Classification,
		Tags:           append([]string(nil), conv.Tags...),
		CreatedAt:      time.Now(),
		UpdatedAt:      time.Now(),
		Messages:       make([]storage.StoredMessage, 0),
	}

	// Copy messages up to the fork point
	if req.AtMessageID != "" {
		for _, msg := range conv.Messages {
			fork.Messages = append(fork.Messages, msg)
			if msg.ID == req.AtMessageID {
				break
			}
		}
	} else {
		fork.Messages = append(fork.Messages, conv.Messages...)
	}

	if fork.Summary == "" {
		fork.Summary = "Fork of " + conv.Summary
	}

	forkID, err := convStore.Save(fork)
	if err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Internal Server Error",
			Status:   http.StatusInternalServerError,
			Detail:   "Failed to create fork",
			Instance: r.URL.Path,
		})
		return
	}

	// P3-193: one conversion, not two. The hand-built literal omitted
	// Classification and Tags, so a fork of a `secret` conversation was
	// stored and reported as unclassified — the same mismarking shape as
	// P0-127, arriving through the fork path. convToResponse carries every
	// field, so adding a field to ConversationResponse cannot be forgotten.
	fork.ID = forkID
	s.writeJSON(w, http.StatusCreated, convToResponse(fork))
}
