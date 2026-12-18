// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"

	"github.com/thornveil-ai/rigrun/internal/auditid"
	"github.com/thornveil-ai/rigrun/internal/chat"
)

// TEMPLATE STORE ACCESS

// getTemplateStore returns the template store from the server, or writes a 503 problem.
func (s *Server) getTemplateStore(w http.ResponseWriter) chat.TemplateStore {
	s.mu.RLock()
	store := s.templateStore
	s.mu.RUnlock()

	if store == nil {
		s.writeProblem(w, ProblemServerUnavailable("template service not configured"))
		return nil
	}
	return store
}

// writeTemplateError maps template package errors to RFC 7807 problem responses.
func (s *Server) writeTemplateError(w http.ResponseWriter, r *http.Request, err error) {
	var ve *chat.ValidationError
	if errors.As(err, &ve) {
		s.writeProblem(w, ProblemValidationInvalidParameter(ve.Field, ve.Message))
		return
	}
	if errors.Is(err, chat.ErrTemplateNotFound) {
		s.writeProblem(w, ProblemResourceNotFound("Template", r.PathValue("id")))
		return
	}
	if errors.Is(err, chat.ErrBuiltinTemplate) {
		s.writeProblem(w, &ProblemDetails{
			Type:   "urn:rigrun:error:resource:immutable",
			Title:  "Immutable Resource",
			Status: 403,
			Detail: "Built-in templates cannot be modified or deleted.",
		})
		return
	}
	if errors.Is(err, chat.ErrMissingVariable) {
		s.writeProblem(w, ProblemValidationInvalidParameter("variables", err.Error()))
		return
	}
	s.writeProblem(w, ProblemServerInternal(err))
}

// OWNERSHIP
//
// P0-1540. Every handler below used to reach the store with an id and nothing
// else. `GET /api/v1/templates` called store.List() with NO user parameter --
// there is no scoping to get wrong, because there was none -- and
// `GET /api/v1/templates/{id}`, PUT, DELETE and /render each called
// store.Get(id) or store.Delete(id) raw. One prefix away, the
// storage.TemplateStore family answers 404 to a non-owner on the same verbs
// (see ownedTemplate in template_handlers_v1.go). That asymmetry is what makes
// this an omission rather than a decision.
//
// None of these six routes has a caller today -- not the desktop, which reaches
// /v1 because templateStore.ts passes `baseUrl: getFileApiBase()`; not the Dart
// client; not a Go test; and they appear in no openapi entry. That is exactly
// why it is worth fixing rather than leaving filed: an unauthorized route with
// no consumer is not safe, it is un-triggered, and the next UI wired to it
// inherits a leak nobody wrote.
//
// A built-in template is owned by everyone: builtinTemplates() is four compiled
// -in constants, identical in every process, carrying no user content. Update
// and Delete on one already fail with ErrBuiltinTemplate (403) inside the
// store, so "visible to all" does not mean "writable by all".
//
// A template the caller does not own is reported as NOT FOUND, not forbidden,
// for the reason recorded on ownedTemplate: 403 confirms the id exists, and
// confirming existence is itself the leak on a route whose whole defect was
// answering for objects by id alone.

// chatTemplateVisibleTo reports whether caller may read tmpl.
func chatTemplateVisibleTo(tmpl *chat.Template, caller string) bool {
	if tmpl == nil {
		return false
	}
	if tmpl.IsBuiltin {
		return true
	}
	// Exact comparison, with no exemption for an empty owner. getUserID's floor
	// is httputil.Unauthenticated, never "", so an unclaimed template on disk
	// matches no caller and is served to none -- see the UserID doc comment in
	// internal/chat/template.go for why that is the right way to be wrong.
	return tmpl.UserID == caller
}

// ownedChatTemplate loads a template and returns it only if the caller may read
// it. It writes the refusal itself and returns ok == false.
func (s *Server) ownedChatTemplate(w http.ResponseWriter, r *http.Request, store chat.TemplateStore, id string) (*chat.Template, bool) {
	tmpl, err := store.Get(id)
	if err != nil {
		s.writeTemplateError(w, r, err)
		return nil, false
	}
	if !chatTemplateVisibleTo(tmpl, getUserID(r)) {
		s.writeProblem(w, ProblemResourceNotFound("Template", id))
		return nil, false
	}
	return tmpl, true
}

// GET /api/v1/templates — List templates

func (s *Server) handleListTemplates(w http.ResponseWriter, r *http.Request) {
	store := s.getTemplateStore(w)
	if store == nil {
		return
	}

	templates, err := store.List()
	if err != nil {
		s.writeTemplateError(w, r, err)
		return
	}

	// The filter, and the reason this route is not simply `store.List()`.
	caller := getUserID(r)
	mine := make([]*chat.Template, 0, len(templates))
	unclaimed := 0
	for _, tmpl := range templates {
		switch {
		case chatTemplateVisibleTo(tmpl, caller):
			mine = append(mine, tmpl)
		case !tmpl.IsBuiltin && tmpl.UserID == "":
			unclaimed++
		}
	}
	if unclaimed > 0 {
		// Counted rather than dropped in silence: a template written before
		// this field existed is now reachable by nobody, and an operator who
		// cannot see that number cannot tell "I have no templates" apart from
		// "my templates have no owner recorded".
		log.Printf("[templates] %d prompt template(s) carry no owner and were withheld from %s; they predate the user_id field (P0-1540)", unclaimed, caller)
	}

	s.writeJSON(w, http.StatusOK, mine)
}

// GET /api/v1/templates/{id} — Get template

func (s *Server) handleGetTemplate(w http.ResponseWriter, r *http.Request) {
	store := s.getTemplateStore(w)
	if store == nil {
		return
	}

	tmpl, ok := s.ownedChatTemplate(w, r, store, r.PathValue("id"))
	if !ok {
		return
	}

	s.writeJSON(w, http.StatusOK, tmpl)
}

// POST /api/v1/templates — Create template

func (s *Server) handleCreateTemplate(w http.ResponseWriter, r *http.Request) {
	store := s.getTemplateStore(w)
	if store == nil {
		return
	}

	var tmpl chat.Template
	if err := json.NewDecoder(r.Body).Decode(&tmpl); err != nil {
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	userID := getUserID(r)

	// The owner comes from the credential, never from the body. A create that
	// honoured a client-supplied user_id would let a caller mint a template
	// into somebody else's list, which is the same leak this change closes,
	// written the other way round.
	tmpl.UserID = userID

	// And the ID is minted by the store, never accepted from the body. Create
	// only generates one when the field is empty and save() is an atomic
	// overwrite with no existence check, so a POST carrying an EXISTING id
	// rewrote that template in place -- the exact destruction P0-36 measured on
	// a copy of the owner's real data (a 448-byte template rewritten to 213,
	// title, prompt, tags and owner gone). Ownership alone does not close that:
	// the overwrite happens inside the store, below any check a handler makes.
	tmpl.ID = ""

	if err := chat.ValidateTemplate(&tmpl); err != nil {
		s.writeTemplateError(w, r, err)
		return
	}

	if err := store.Create(&tmpl); err != nil {
		s.writeTemplateError(w, r, err)
		return
	}

	// A real audit record, not a log line. This used to be
	// `log.Printf("AUDIT | action=create_template ...")`, which is stderr: not
	// in the HMAC chain, not covered by VerifyIntegrity, not owner-only, not
	// retained. The prefix made it read like the control it was not.
	_ = auditid.LogEvent(r.Context(), "", "template.create", map[string]string{
		"template_id": tmpl.ID,
		"name":        tmpl.Name,
		"store":       "chat.TemplateStore",
	})

	s.writeJSON(w, http.StatusCreated, tmpl)
}

// PUT /api/v1/templates/{id} — Update template

func (s *Server) handleUpdateTemplate(w http.ResponseWriter, r *http.Request) {
	store := s.getTemplateStore(w)
	if store == nil {
		return
	}

	tmplID := r.PathValue("id")

	// Ownership BEFORE the body is read, so a refusal cannot depend on what the
	// caller sent. A built-in resolves as visible here and is then refused with
	// 403 by the store, which is the distinction that belongs at each layer:
	// "you may not see it" is a 404, "it exists and is immutable" is a 403.
	existing, ok := s.ownedChatTemplate(w, r, store, tmplID)
	if !ok {
		return
	}

	var tmpl chat.Template
	if err := json.NewDecoder(r.Body).Decode(&tmpl); err != nil {
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	tmpl.ID = tmplID
	// The owner is carried over from the stored template, not taken from the
	// body: Update marshals whatever it is handed straight to disk, so a
	// user_id in the request would otherwise re-home the template -- either
	// handing it to another account or orphaning it with "".
	tmpl.UserID = existing.UserID

	if err := chat.ValidateTemplate(&tmpl); err != nil {
		s.writeTemplateError(w, r, err)
		return
	}

	if err := store.Update(&tmpl); err != nil {
		s.writeTemplateError(w, r, err)
		return
	}

	_ = auditid.LogEvent(r.Context(), "", "template.update", map[string]string{
		"template_id": tmplID,
		"store":       "chat.TemplateStore",
	})

	s.writeJSON(w, http.StatusOK, tmpl)
}

// DELETE /api/v1/templates/{id} — Delete template

func (s *Server) handleDeleteTemplate(w http.ResponseWriter, r *http.Request) {
	store := s.getTemplateStore(w)
	if store == nil {
		return
	}

	tmplID := r.PathValue("id")

	if _, ok := s.ownedChatTemplate(w, r, store, tmplID); !ok {
		return
	}

	if err := store.Delete(tmplID); err != nil {
		s.writeTemplateError(w, r, err)
		return
	}

	_ = auditid.LogEvent(r.Context(), "", "template.delete", map[string]string{
		"template_id": tmplID,
		"store":       "chat.TemplateStore",
	})

	w.WriteHeader(http.StatusNoContent)
}

// POST /api/v1/templates/{id}/render — Render template with variables

func (s *Server) handleRenderTemplate(w http.ResponseWriter, r *http.Request) {
	store := s.getTemplateStore(w)
	if store == nil {
		return
	}

	tmplID := r.PathValue("id")

	// /render returns the template's CONTENT with variables substituted, so it
	// is a read of the template body and is fenced like one -- the same
	// position handleUseTemplateV1 takes about instantiating a system prompt.
	tmpl, ok := s.ownedChatTemplate(w, r, store, tmplID)
	if !ok {
		return
	}

	var req struct {
		Variables map[string]string `json:"variables"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	if req.Variables == nil {
		req.Variables = make(map[string]string)
	}

	rendered, err := chat.RenderTemplate(tmpl, req.Variables)
	if err != nil {
		s.writeTemplateError(w, r, err)
		return
	}

	type renderResponse struct {
		TemplateID string `json:"template_id"`
		Rendered   string `json:"rendered"`
	}

	s.writeJSON(w, http.StatusOK, renderResponse{
		TemplateID: tmplID,
		Rendered:   rendered,
	})
}
