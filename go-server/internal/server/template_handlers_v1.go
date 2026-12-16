// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auditid"
	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

// REQUEST / RESPONSE TYPES (Stage 11 Wave 2)

// CreateTemplateV1Request represents the request to create a template.
type CreateTemplateV1Request struct {
	Title        string   `json:"title"`
	Description  string   `json:"description,omitempty"`
	SystemPrompt string   `json:"system_prompt"`
	Tags         []string `json:"tags,omitempty"`
	// P3-147: a template carries the SETUP of the conversation it came from.
	Model          string `json:"model,omitempty"`
	Classification string `json:"classification,omitempty"`
}

// UpdateTemplateV1Request represents the request to update a template.
type UpdateTemplateV1Request struct {
	Title          string   `json:"title,omitempty"`
	Description    string   `json:"description,omitempty"`
	SystemPrompt   string   `json:"system_prompt,omitempty"`
	Tags           []string `json:"tags,omitempty"`
	Model          string   `json:"model,omitempty"`
	Classification string   `json:"classification,omitempty"`
}

// TemplateV1Response represents a template in API responses.
type TemplateV1Response struct {
	ID             string   `json:"id"`
	Title          string   `json:"title"`
	Description    string   `json:"description,omitempty"`
	SystemPrompt   string   `json:"system_prompt"`
	Tags           []string `json:"tags,omitempty"`
	Model          string   `json:"model,omitempty"`
	Classification string   `json:"classification,omitempty"`
	CreatedAt      string   `json:"created_at"`
	UpdatedAt      string   `json:"updated_at"`
}

// UseTemplateV1Request represents the request to create a conversation from a template.
type UseTemplateV1Request struct {
	Model   string `json:"model,omitempty"`
	Summary string `json:"summary,omitempty"`
}

// HELPERS

// getTemplateStoreV1 safely returns the Stage 11 template store or writes an error.
func (s *Server) getTemplateStoreV1(w http.ResponseWriter, r *http.Request) *storage.TemplateStore {
	s.mu.RLock()
	store := s.templateStoreV1
	s.mu.RUnlock()

	if store == nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Service Unavailable",
			Status:   http.StatusServiceUnavailable,
			Detail:   "Template storage not configured",
			Instance: r.URL.Path,
		})
		return nil
	}
	return store
}

// normaliseTemplateClassification lower-cases a caller-supplied classification
// and refuses anything outside chat.ValidClassifications by returning "".
//
// P3-147: a template's classification is carried into every conversation
// created from it, so an unrecognised string here would become a marking on a
// real conversation that nothing downstream can interpret. Empty means "the
// caller's default applies", which is the safe reading of an unusable value:
// it defers to the account default rather than inventing a marking, and the
// account default is what a template was ignoring in the first place.
func normaliseTemplateClassification(c string) string {
	lowered := strings.ToLower(strings.TrimSpace(c))
	if lowered == "" || !chat.ValidClassifications[lowered] {
		return ""
	}
	return lowered
}

func templateV1ToResponse(t storage.Template) TemplateV1Response {
	return TemplateV1Response{
		ID:             t.ID,
		Title:          t.Title,
		Description:    t.Description,
		SystemPrompt:   t.SystemPrompt,
		Tags:           t.Tags,
		Model:          t.Model,
		Classification: t.Classification,
		CreatedAt:      t.CreatedAt.Format(time.RFC3339),
		UpdatedAt:      t.UpdatedAt.Format(time.RFC3339),
	}
}

// GET /v1/templates - List templates

func (s *Server) handleListTemplatesV1(w http.ResponseWriter, r *http.Request) {
	store := s.getTemplateStoreV1(w, r)
	if store == nil {
		return
	}

	userID := getUserID(r)
	query := r.URL.Query().Get("search")

	// P3-147: a brand-new profile got "No templates available" and a feature
	// that looked broken. Seeded here because this is the first place that
	// knows WHO is asking, and exactly once per user — see SeedStartersOnce for
	// why "seed whenever the list is empty" would make deletion impossible.
	// A seeding failure is logged and the list is still served: starting empty
	// is what it did before, and is not worth failing a read over.
	if n, seedErr := store.SeedStartersOnce(userID); seedErr != nil {
		log.Printf("[templates] starter seed failed for user %s: %v", userID, seedErr)
	} else if n > 0 {
		log.Printf("[templates] seeded %d starter template(s) for user %s", n, userID)
	}

	var templates []storage.Template
	var err error

	if query != "" {
		templates, err = store.Search(userID, query)
	} else {
		templates, err = store.List(userID)
	}

	if err != nil {
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	items := make([]TemplateV1Response, 0, len(templates))
	for _, t := range templates {
		items = append(items, templateV1ToResponse(t))
	}

	s.writeJSON(w, http.StatusOK, map[string]interface{}{
		"templates": items,
		"total":     len(items),
	})
}

// POST /v1/templates - Create template

func (s *Server) handleCreateTemplateV1(w http.ResponseWriter, r *http.Request) {
	store := s.getTemplateStoreV1(w, r)
	if store == nil {
		return
	}

	var req CreateTemplateV1Request
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	if req.Title == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("title", "title is required"))
		return
	}
	if req.SystemPrompt == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("system_prompt", "system_prompt is required"))
		return
	}

	userID := getUserID(r)
	tmpl := &storage.Template{
		Title:          req.Title,
		Description:    req.Description,
		SystemPrompt:   req.SystemPrompt,
		Tags:           req.Tags,
		Model:          req.Model,
		Classification: normaliseTemplateClassification(req.Classification),
		UserID:         userID,
	}

	if err := store.Create(tmpl); err != nil {
		var tmplErr *storage.TemplateError
		if errors.As(err, &tmplErr) {
			s.writeProblem(w, &ProblemDetails{
				Type:     "about:blank",
				Title:    "Bad Request",
				Status:   http.StatusBadRequest,
				Detail:   tmplErr.Message,
				Instance: r.URL.Path,
			})
			return
		}
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	// P0-1541: the audit gap was on the path people actually use.
	//
	// The /api/v1 twin of this route emitted something for a create and this
	// one emitted nothing -- and the desktop reaches THIS one, because
	// templateStore.ts passes `baseUrl: getFileApiBase()` (${backend}/v1) on
	// all four of its calls. So the only template-create a user can perform
	// produced no record, while the create nobody can reach produced one.
	//
	// (Correcting the row that sent me here: what the twin emitted was
	// `log.Printf("AUDIT | action=create_template ...")`. That is stderr. It is
	// not in the HMAC chain, not covered by VerifyIntegrity, not owner-only and
	// not retained -- the "AUDIT |" prefix made it read like the control it was
	// not. So the gap was not "one path records and the other does not"; it was
	// that NEITHER path wrote an audit record, and one of them said it did.
	// Both write real ones now.)
	//
	// A template is a system prompt plus, since P3-147, a model and a
	// classification that every conversation made from it inherits. Creating
	// one is a configuration change with a security marking attached, which is
	// what makes its absence from the trail worth closing independently of
	// which store survives the merge question.
	//
	// The error is deliberately not surfaced: the record is a consequence of a
	// create that already succeeded and is on disk, and failing the response
	// here would tell the caller their template does not exist when it does.
	// AuditLog's own failure path is loud, and the AU-4 circuit breaker is what
	// escalates a logger that has stopped writing.
	_ = auditid.LogEvent(r.Context(), "", "template.create", map[string]string{
		"template_id":    tmpl.ID,
		"title":          tmpl.Title,
		"model":          tmpl.Model,
		"classification": tmpl.Classification,
		"store":          "storage.TemplateStore",
	})

	s.writeJSON(w, http.StatusCreated, templateV1ToResponse(*tmpl))
}

// OWNERSHIP

// ownedTemplate loads a template and returns it only if the caller owns it.
//
// P0-103. store.List and store.Search both take a userID and scope correctly.
// store.Get and store.Delete take only an id, and the three handlers below used
// them raw -- so a template could be overwritten, deleted, or instantiated into
// a new conversation by anyone who knew its id, while the two read routes on
// the same store were fenced. That asymmetry is what makes it an omission
// rather than a design decision.
//
// A template the caller does not own is reported as not found, not forbidden.
// 403 confirms the id exists, and confirming existence is itself the leak here;
// the sibling handleDeleteShare takes the same position for the same reason.
//
// The comparison is exact, with no exemption for "anonymous" and none for an
// empty owner. That is deliberate, and it is copied from TemplateStore.List --
//
//	if userID != "" && tmpl.UserID != userID { continue }
//
// -- because the alternative is a product where a user can update a template
// they cannot see. handleDeleteShare's looser rule (skip the check when the
// caller is "anonymous") would make this function inert in exactly the
// configuration the desktop app ships in, since a local install has no login
// and resolves every request to "anonymous". It does not need an exemption:
// local templates are CREATED with UserID "anonymous" too, so the owner and the
// caller match on their own.
func (s *Server) ownedTemplate(w http.ResponseWriter, r *http.Request, store *storage.TemplateStore, id string) (*storage.Template, bool) {
	tmpl, err := store.Get(id)
	if err != nil {
		if errors.Is(err, storage.ErrTemplateNotFound) {
			s.writeProblem(w, ProblemResourceNotFound("Template", id))
			return nil, false
		}
		s.writeProblem(w, ProblemServerInternal(err))
		return nil, false
	}

	if tmpl.UserID != getUserID(r) {
		s.writeProblem(w, ProblemResourceNotFound("Template", id))
		return nil, false
	}
	return tmpl, true
}

// GET /v1/templates/{id} - Fetch one template

// handleGetTemplateV1 serves a single template.
//
// FINISH.md P3-124. This route was never registered, while PUT and DELETE on
// the same pattern were. Go's ServeMux answers a GET on a pattern registered
// only for other methods with its own 405 and a plain-text body -- so the one
// verb a client would try first returned "Method Not Allowed" in text/plain,
// bypassing writeProblem and the RFC 7807 shape every other error on this API
// uses. A client parsing the error got a JSON decode failure instead of a
// problem document, which is a worse signal than the 404 it should have had.
//
// The /api/v1 sibling subsystem has had GET /api/v1/templates/{id} since it was
// written (server.go registers handleGetTemplate); this is the asymmetry the
// row means by "two template subsystems". It does NOT merge them -- P0-36
// deliberately kept both, on separate directories, because they have
// incompatible schemas and every real template on disk is storage's. This adds
// the missing verb to the one the desktop reads, and nothing else.
//
// Ownership goes through ownedTemplate, so a template the caller does not own
// is reported as not found rather than forbidden, for the reason recorded
// there: 403 confirms the id exists, and confirming existence is the leak.
func (s *Server) handleGetTemplateV1(w http.ResponseWriter, r *http.Request) {
	store := s.getTemplateStoreV1(w, r)
	if store == nil {
		return
	}

	tmpl, ok := s.ownedTemplate(w, r, store, r.PathValue("id"))
	if !ok {
		return
	}

	s.writeJSON(w, http.StatusOK, templateV1ToResponse(*tmpl))
}

// PUT /v1/templates/{id} - Update template

func (s *Server) handleUpdateTemplateV1(w http.ResponseWriter, r *http.Request) {
	store := s.getTemplateStoreV1(w, r)
	if store == nil {
		return
	}

	id := r.PathValue("id")
	if id == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("id", "template ID is required"))
		return
	}

	// AC-3: a template is only updatable by the user who owns it.
	existing, ok := s.ownedTemplate(w, r, store, id)
	if !ok {
		return
	}

	var req UpdateTemplateV1Request
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	// Apply partial updates
	if req.Title != "" {
		existing.Title = req.Title
	}
	if req.Description != "" {
		existing.Description = req.Description
	}
	if req.SystemPrompt != "" {
		existing.SystemPrompt = req.SystemPrompt
	}
	if req.Tags != nil {
		existing.Tags = req.Tags
	}
	if req.Model != "" {
		existing.Model = req.Model
	}
	if req.Classification != "" {
		existing.Classification = normaliseTemplateClassification(req.Classification)
	}

	if err := store.Update(existing); err != nil {
		var tmplErr *storage.TemplateError
		if errors.As(err, &tmplErr) {
			s.writeProblem(w, &ProblemDetails{
				Type:     "about:blank",
				Title:    "Bad Request",
				Status:   http.StatusBadRequest,
				Detail:   tmplErr.Message,
				Instance: r.URL.Path,
			})
			return
		}
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	// Same gap as create, same reason: an update can change the system prompt,
	// the model and the classification marking that every conversation made
	// from this template will carry.
	_ = auditid.LogEvent(r.Context(), "", "template.update", map[string]string{
		"template_id":    existing.ID,
		"classification": existing.Classification,
		"store":          "storage.TemplateStore",
	})

	s.writeJSON(w, http.StatusOK, templateV1ToResponse(*existing))
}

// DELETE /v1/templates/{id} - Delete template

func (s *Server) handleDeleteTemplateV1(w http.ResponseWriter, r *http.Request) {
	store := s.getTemplateStoreV1(w, r)
	if store == nil {
		return
	}

	id := r.PathValue("id")
	if id == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("id", "template ID is required"))
		return
	}

	// AC-3: a template is only deletable by the user who owns it. store.Delete
	// takes no userID, so the check has to happen here or not at all.
	if _, ok := s.ownedTemplate(w, r, store, id); !ok {
		return
	}

	if err := store.Delete(id); err != nil {
		if errors.Is(err, storage.ErrTemplateNotFound) {
			s.writeProblem(w, ProblemResourceNotFound("Template", id))
			return
		}
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	_ = auditid.LogEvent(r.Context(), "", "template.delete", map[string]string{
		"template_id": id,
		"store":       "storage.TemplateStore",
	})

	w.WriteHeader(http.StatusNoContent)
}

// POST /v1/templates/{id}/use - Create conversation from template

func (s *Server) handleUseTemplateV1(w http.ResponseWriter, r *http.Request) {
	tmplStore := s.getTemplateStoreV1(w, r)
	if tmplStore == nil {
		return
	}

	id := r.PathValue("id")
	if id == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("id", "template ID is required"))
		return
	}

	// AC-3: instantiating a template copies its system prompt into a
	// conversation the caller can then read back, so /use is a read of the
	// template's contents and is fenced like one.
	tmpl, ok := s.ownedTemplate(w, r, tmplStore, id)
	if !ok {
		return
	}

	var req UseTemplateV1Request
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		// Allow empty body
		req = UseTemplateV1Request{}
	}

	convStore := s.getConvStore(w, r)
	if convStore == nil {
		return
	}

	summary := req.Summary
	if summary == "" {
		summary = tmpl.Title
	}

	// P3-147: the template's model unless the caller names one. A template that
	// does not carry the model it was made on is not a template of that
	// conversation.
	model := req.Model
	if model == "" {
		model = tmpl.Model
	}

	now := time.Now()
	conv := &storage.StoredConversation{
		Summary:   summary,
		Model:     model,
		CreatedAt: now,
		UpdatedAt: now,
		Messages: []storage.StoredMessage{
			{
				ID:        "system_" + tmpl.ID,
				Role:      "system",
				Content:   tmpl.SystemPrompt,
				Timestamp: now,
			},
		},
	}

	convID, err := convStore.Save(conv)
	if err != nil {
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	s.writeJSON(w, http.StatusCreated, ConversationResponse{
		ID:           convID,
		Summary:      conv.Summary,
		Model:        conv.Model,
		CreatedAt:    conv.CreatedAt,
		UpdatedAt:    conv.UpdatedAt,
		// P3-218: the root sentinel is not a turn. A conversation created from
		// a template carries one like any other, and reporting it here would
		// make the create response disagree with the GET that follows it.
		MessageCount: storage.CountUserMessages(conv.Messages),
	})
}
