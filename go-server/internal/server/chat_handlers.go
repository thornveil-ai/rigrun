// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"

	"github.com/thornveil-ai/rigrun/internal/auditid"
	"github.com/thornveil-ai/rigrun/internal/chat"
)

// CHAT SERVICE INTEGRATION

// getChatService returns the chat service from the server, or writes a 503 problem.
// Returns nil if the service is unavailable.
func (s *Server) getChatService(w http.ResponseWriter, r *http.Request) *chat.Service {
	s.mu.RLock()
	svc := s.chatService
	s.mu.RUnlock()

	if svc == nil {
		s.writeProblem(w, ProblemServerUnavailable("chat service not configured"))
		return nil
	}
	return svc
}

// getUserID extracts the user ID from the request context.
// Delegates to getUserIDFromContext defined in streaming_handlers.go.
func getUserID(r *http.Request) string {
	return getUserIDFromContext(r)
}

// parseChatCursor extracts cursor-based pagination parameters from query string.
func parseChatCursor(r *http.Request) chat.PageCursor {
	limit := 20
	if l := r.URL.Query().Get("limit"); l != "" {
		if v, err := strconv.Atoi(l); err == nil && v > 0 {
			limit = v
		}
	}
	// Cap limit to prevent DoS via unbounded pagination requests.
	if limit > 100 {
		limit = 100
	}
	return chat.PageCursor{
		After:  r.URL.Query().Get("after"),
		Before: r.URL.Query().Get("before"),
		Limit:  limit,
	}
}

// writeChatError maps chat package errors to RFC 7807 problem responses.
func (s *Server) writeChatError(w http.ResponseWriter, r *http.Request, err error) {
	var ve *chat.ValidationError
	if errors.As(err, &ve) {
		s.writeProblem(w, ProblemValidationInvalidParameter(ve.Field, ve.Message))
		return
	}
	if errors.Is(err, chat.ErrConversationNotFound) {
		s.writeProblem(w, ProblemResourceNotFound("Conversation", r.PathValue("id")))
		return
	}
	if errors.Is(err, chat.ErrMessageNotFound) {
		s.writeProblem(w, ProblemResourceNotFound("Message", r.PathValue("msgId")))
		return
	}
	if errors.Is(err, chat.ErrAccessDenied) {
		s.writeProblem(w, ProblemResourceNotFound("Conversation", r.PathValue("id")))
		return
	}
	s.writeProblem(w, ProblemServerInternal(err))
}

// POST /api/v1/conversations — Create conversation

func (s *Server) handleChatCreateConversation(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	var req chat.CreateConversationRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	conv, err := svc.CreateConversation(getUserID(r), req)
	if err != nil {
		s.writeChatError(w, r, err)
		return
	}

	s.writeJSON(w, http.StatusCreated, conv)
}

// GET /api/v1/conversations — List conversations

func (s *Server) handleChatListConversations(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	cursor := parseChatCursor(r)
	search := r.URL.Query().Get("search")
	includeArchived := r.URL.Query().Get("include_archived") == "true"

	var result *chat.PagedResult[chat.ConversationMeta]
	var err error

	if search != "" {
		result, err = svc.SearchConversations(getUserID(r), search, cursor)
	} else {
		result, err = svc.ListConversations(getUserID(r), cursor, includeArchived)
	}

	if err != nil {
		s.writeChatError(w, r, err)
		return
	}

	s.writeJSON(w, http.StatusOK, result)
}

// GET /api/v1/conversations/{id} — Get conversation with messages

func (s *Server) handleChatGetConversation(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	convID := r.PathValue("id")
	conv, messages, err := svc.GetConversation(getUserID(r), convID)
	if err != nil {
		s.writeChatError(w, r, err)
		return
	}

	// Return conversation with embedded messages
	type conversationWithMessages struct {
		*chat.Conversation
		Messages []*chat.Message `json:"messages"`
	}

	s.writeJSON(w, http.StatusOK, conversationWithMessages{
		Conversation: conv,
		Messages:     messages,
	})
}

// PATCH /api/v1/conversations/{id} — Update conversation

func (s *Server) handleChatUpdateConversation(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	convID := r.PathValue("id")

	var req chat.UpdateConversationRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	// P0-102: a change of marking is an auditable event, and the record is
	// worthless without the value it changed FROM -- "this conversation is now
	// UNCLASSIFIED" does not tell an auditor whether something was downgraded.
	// The previous value has to be read before the update, so it is read here,
	// and only when the request actually carries a classification.
	previousClassification := ""
	if req.Classification != nil {
		if prev, _, err := svc.GetConversation(getUserID(r), convID); err == nil && prev != nil {
			previousClassification = prev.Classification
		}
	}

	conv, err := svc.UpdateConversation(getUserID(r), convID, req)
	if err != nil {
		s.writeChatError(w, r, err)
		return
	}

	if req.Classification != nil {
		s.auditReclassify(r, convID, previousClassification, conv.Classification)
	}

	s.writeJSON(w, http.StatusOK, conv)
}

// auditReclassify records a change of marking in the tamper-evident chain.
//
// Not log.Printf. P0-103 established that stdout is not the audit chain, and a
// marking change is exactly the kind of event that makes an export record
// interpretable later: "why did this conversation export as UNCLASSIFIED on
// Tuesday when it was SECRET on Monday" is answerable only if both the export
// and the downgrade are in the same chain.
//
// The event name is distinct from the generic update on purpose. A reviewer
// filtering for handling changes should not have to read every title rename.
func (s *Server) auditReclassify(r *http.Request, convID, from, to string) {
	meta := map[string]string{
		"conversation_id": convID,
		"to":              to,
	}
	// An empty previous value is reported as such rather than as
	// "unclassified": the conversation may genuinely have had no marking
	// recorded, and this record is that omission being corrected.
	if from == "" {
		meta["from"] = "(none recorded)"
	} else {
		meta["from"] = from
		meta["direction"] = reclassifyDirection(from, to)
	}
	auditid.LogEvent(r.Context(), "", "conversation.reclassify", meta)
}

// reclassifyDirection names which way the marking moved.
//
// A downgrade is the event an auditor cares about -- it is the one that can
// make previously-refused exports succeed -- so the record says so in a field
// rather than requiring the reader to know the ordering of the enum.
func reclassifyDirection(from, to string) string {
	// P0-99: "fouo" shares CUI's rank rather than getting one of its own.
	// FOUO is CUI Basic under a legacy name (security.ParseClassification,
	// 32 CFR Part 2002), so cui -> fouo moves no sensitivity and the honest
	// word for it is "unchanged". The markings themselves are recorded in the
	// event's `from` and `to` fields, so an auditor reading "unchanged" can
	// still see that the text on the conversation changed -- this field
	// describes the direction, not the edit.
	//
	// Keyed by exact value with no default arm, like every other classification
	// table in the product: a level added to ValidClassifications and forgotten
	// here reports "unknown", which is wrong-but-loud, not a fabricated
	// "unchanged".
	rank := map[string]int{
		"unclassified": 0,
		"fouo":         1,
		"cui":          1,
		"confidential": 2,
		"secret":       3,
		"top_secret":   4,
	}
	f, fok := rank[from]
	t, tok := rank[to]
	if !fok || !tok {
		return "unknown"
	}
	switch {
	case t > f:
		return "upgrade"
	case t < f:
		return "downgrade"
	default:
		return "unchanged"
	}
}

// DELETE /api/v1/conversations/{id} — Permanently delete conversation and derived records

func (s *Server) handleChatDeleteConversation(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	convID := r.PathValue("id")
	userID := getUserID(r)

	fileIDs, err := svc.PurgeConversation(userID, convID)
	if err != nil {
		s.writeChatError(w, r, err)
		return
	}

	s.purgeConversationDerived(userID, convID, fileIDs)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) purgeConversationDerived(userID, convID string, fileIDs []string) {
	s.mu.RLock()
	vs := s.vectorStore
	shareStore := s.shareStore
	fileStore := s.fileStore
	fileStoragePath := s.fileStoragePath
	s.mu.RUnlock()

	(&chatConvStore{memories: vs}).purgeMemories(convID)

	if shareStore != nil {
		if shares, err := shareStore.ListByConversationID(convID); err == nil {
			for _, sh := range shares {
				if sh != nil {
					if delErr := shareStore.Delete(sh.ID); delErr != nil {
						log.Printf("SHARE_PURGE_ERR | conversation=%s share=%s: %v", convID, sh.ID, delErr)
					}
				}
			}
		} else {
			log.Printf("SHARE_PURGE_ERR | conversation=%s list: %v", convID, err)
		}
	}

	if fileStore != nil {
		for _, fid := range fileIDs {
			meta, err := fileStore.Get(fid)
			if err != nil {
				continue
			}
			if userID != "" && meta.UserID != "" && meta.UserID != userID {
				continue
			}
			if fileStoragePath != "" {
				ext := filepath.Ext(meta.Filename)
				_ = os.Remove(filepath.Join(fileStoragePath, meta.UserID, meta.ID+ext))
				if meta.ThumbnailURL != "" {
					_ = os.Remove(filepath.Join(fileStoragePath, meta.UserID, meta.ID+"_thumb.jpg"))
					if ext != ".jpg" {
						_ = os.Remove(filepath.Join(fileStoragePath, meta.UserID, meta.ID+"_thumb"+ext))
					}
				}
			}
			if delErr := fileStore.Delete(fid); delErr != nil {
				log.Printf("FILE_PURGE_ERR | conversation=%s file=%s: %v", convID, fid, delErr)
			}
		}
	}
}
