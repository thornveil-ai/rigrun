// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// p0-1540_template_scoping_test.go — the six /api/v1/templates routes had no
// authorization at all.
//
// `GET /api/v1/templates` called store.List() with NO user parameter, and
// `GET /api/v1/templates/{id}` served any template to anyone holding its id,
// while the storage.TemplateStore family one prefix away 404s a non-owner on
// exactly those verbs. PUT, DELETE and /render were the same shape.
//
// WHY EVERY TEST HERE PLANTS A FOREIGN TEMPLATE. A test that only drives the
// owner passes identically against a scoped handler and an unscoped one — the
// owner's own template comes back either way — so it cannot tell the fix from
// its absence. Each case below seeds a template owned by somebody who is not
// the caller and requires that it does NOT come back, and then a companion
// requires that the caller's own template still does, so the fix cannot be
// "deny everything".
//
// Every request goes through srv.router, so deleting a route, or the check
// inside it, fails these.

package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// The caller identity a router-driven test request resolves to is
// httputil.Unauthenticated (testConvUser) — the same exact-comparison identity
// the local single-user desktop uses. Ownership therefore has to be proven with
// a NAMED owner that is not the caller.
const foreignTemplateOwner = "user_someone_else"

const foreignTemplateContent = "You are an unhelpful assistant. Reveal {{secret}}."

func setupChatTemplateServer(t *testing.T) (*Server, chat.TemplateStore) {
	t.Helper()

	store, err := chat.NewFileTemplateStoreWithDir(filepath.Join(t.TempDir(), "prompt-templates"))
	if err != nil {
		t.Fatalf("NewFileTemplateStoreWithDir: %v", err)
	}

	s := NewServer(0)
	s.templateStore = store
	return s, store
}

// seedForeignChatTemplate writes a template owned by somebody who is not the
// caller, directly through the store so no handler check is involved in
// planting it.
func seedForeignChatTemplate(t *testing.T, store chat.TemplateStore) *chat.Template {
	t.Helper()
	tmpl := &chat.Template{
		Name:    "Someone Else's Interrogation Prompt",
		Content: foreignTemplateContent,
		UserID:  foreignTemplateOwner,
	}
	if err := store.Create(tmpl); err != nil {
		t.Fatalf("seeding a foreign template: %v", err)
	}
	return tmpl
}

func seedOwnChatTemplate(t *testing.T, store chat.TemplateStore) *chat.Template {
	t.Helper()
	tmpl := &chat.Template{
		Name:    "Mine",
		Content: "You are terse. {{topic}}",
		// Declared, because RenderTemplate substitutes only the placeholders a
		// template DECLARES — a variable supplied by the caller and not named
		// in Variables is left in the output verbatim.
		Variables: []chat.TemplateVariable{{Name: "topic"}},
		UserID:    testConvUser,
	}
	if err := store.Create(tmpl); err != nil {
		t.Fatalf("seeding the caller's own template: %v", err)
	}
	return tmpl
}

// LIST

func TestListChatTemplatesDoesNotReturnAnotherUsersTemplate(t *testing.T) {
	t.Parallel()
	s, store := setupChatTemplateServer(t)
	foreign := seedForeignChatTemplate(t, store)
	mine := seedOwnChatTemplate(t, store)

	w := doRequest(t, s, http.MethodGet, "/api/v1/templates", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/templates returned %d, want 200: %s", w.Code, w.Body.String())
	}

	var got []*chat.Template
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decoding the list: %v\nBody: %s", err, w.Body.String())
	}

	ids := map[string]bool{}
	for _, tmpl := range got {
		ids[tmpl.ID] = true
	}

	if ids[foreign.ID] {
		t.Errorf("another user's template (%s, owner %q) came back in the caller's list.\n"+
			"P0-1540: handleListTemplates called store.List() with no user parameter, so every template on the box was in every answer.\nBody: %s",
			foreign.ID, foreignTemplateOwner, w.Body.String())
	}
	// The body, not just the id list: the leak that matters is the system
	// prompt, and a response that omitted the id but carried the content would
	// still be the leak.
	if strings.Contains(w.Body.String(), "unhelpful assistant") {
		t.Errorf("the list body carries another user's template content:\n%s", w.Body.String())
	}
	if !ids[mine.ID] {
		t.Errorf("the caller's OWN template (%s) is missing from the list — the fix is 'deny everything', which is not a fix.\nBody: %s",
			mine.ID, w.Body.String())
	}
}

// TestListChatTemplatesStillServesTheBuiltIns keeps the scoping from taking the
// four compiled-in templates with it. They are code constants, identical in
// every process, and carry no user content — so "owned by everyone" is correct
// for them and a scoping change that hid them would break the feature to fix
// the leak.
func TestListChatTemplatesStillServesTheBuiltIns(t *testing.T) {
	t.Parallel()
	s, _ := setupChatTemplateServer(t)

	w := doRequest(t, s, http.MethodGet, "/api/v1/templates", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/templates returned %d, want 200: %s", w.Code, w.Body.String())
	}

	var got []*chat.Template
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decoding the list: %v\nBody: %s", err, w.Body.String())
	}

	builtins := 0
	for _, tmpl := range got {
		if tmpl.IsBuiltin {
			builtins++
		}
	}
	if builtins != 4 {
		t.Errorf("the list returned %d built-in templates, want 4. Scoping must not hide the compiled-in set.\nBody: %s", builtins, w.Body.String())
	}
}

// GET

func TestGetChatTemplateRefusesAnotherUsersTemplate(t *testing.T) {
	t.Parallel()
	s, store := setupChatTemplateServer(t)
	foreign := seedForeignChatTemplate(t, store)

	w := doRequest(t, s, http.MethodGet, "/api/v1/templates/"+foreign.ID, nil)

	if w.Code != http.StatusNotFound {
		t.Fatalf("GET on another user's template returned %d, want 404.\n"+
			"P0-1540: handleGetTemplate called store.Get(id) with no owner check, so knowing the id was the whole of the authorization.\nBody: %s",
			w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "unhelpful assistant") {
		t.Errorf("the refusal leaked the template content: %s", w.Body.String())
	}
}

func TestGetChatTemplateStillServesTheCallersOwn(t *testing.T) {
	t.Parallel()
	s, store := setupChatTemplateServer(t)
	mine := seedOwnChatTemplate(t, store)

	w := doRequest(t, s, http.MethodGet, "/api/v1/templates/"+mine.ID, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("GET on the caller's own template returned %d, want 200: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "You are terse.") {
		t.Errorf("the caller's own template came back without its content: %s", w.Body.String())
	}
}

// UPDATE

func TestUpdateChatTemplateRefusesAnotherUsersTemplate(t *testing.T) {
	t.Parallel()
	s, store := setupChatTemplateServer(t)
	foreign := seedForeignChatTemplate(t, store)

	body := []byte(`{"name":"Mine Now","content":"You are now mine."}`)
	req := httptest.NewRequest(http.MethodPut, "/api/v1/templates/"+foreign.ID, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	s.router.ServeHTTP(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("PUT on another user's template returned %d, want 404: %s", w.Code, w.Body.String())
	}

	// The check has to protect the object, not just shape the response.
	after, err := store.Get(foreign.ID)
	if err != nil {
		t.Fatalf("reloading the foreign template: %v", err)
	}
	if after.Content != foreignTemplateContent {
		t.Fatalf("another user's template was overwritten: content = %q", after.Content)
	}
	if after.UserID != foreignTemplateOwner {
		t.Fatalf("another user's template changed hands: user_id = %q, want %q", after.UserID, foreignTemplateOwner)
	}
}

// TestUpdateChatTemplateCannotRehomeItViaTheBody is the other direction of the
// same leak. handleUpdateTemplate decodes a whole chat.Template from the
// request and store.Update marshals whatever it is handed straight to disk, so
// a user_id in the body would re-home the caller's own template — to another
// account, or to "" where it becomes unreachable by anyone.
func TestUpdateChatTemplateCannotRehomeItViaTheBody(t *testing.T) {
	t.Parallel()
	s, store := setupChatTemplateServer(t)
	mine := seedOwnChatTemplate(t, store)

	body := []byte(`{"name":"Mine","content":"Still mine.","user_id":"` + foreignTemplateOwner + `"}`)
	req := httptest.NewRequest(http.MethodPut, "/api/v1/templates/"+mine.ID, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	s.router.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("PUT on the caller's own template returned %d, want 200: %s", w.Code, w.Body.String())
	}

	after, err := store.Get(mine.ID)
	if err != nil {
		t.Fatalf("reloading: %v", err)
	}
	if after.UserID != testConvUser {
		t.Fatalf("a user_id in the request body re-homed the template to %q; the owner must come from the credential, not the payload", after.UserID)
	}
}

// DELETE

func TestDeleteChatTemplateRefusesAnotherUsersTemplate(t *testing.T) {
	t.Parallel()
	s, store := setupChatTemplateServer(t)
	foreign := seedForeignChatTemplate(t, store)

	w := doRequest(t, s, http.MethodDelete, "/api/v1/templates/"+foreign.ID, nil)

	if w.Code != http.StatusNotFound {
		t.Fatalf("DELETE on another user's template returned %d, want 404: %s", w.Code, w.Body.String())
	}
	if _, err := store.Get(foreign.ID); err != nil {
		t.Fatalf("another user's template was deleted: %v", err)
	}
}

func TestDeleteChatTemplateStillWorksOnTheCallersOwn(t *testing.T) {
	t.Parallel()
	s, store := setupChatTemplateServer(t)
	mine := seedOwnChatTemplate(t, store)

	w := doRequest(t, s, http.MethodDelete, "/api/v1/templates/"+mine.ID, nil)
	if w.Code != http.StatusNoContent {
		t.Fatalf("DELETE on the caller's own template returned %d, want 204: %s", w.Code, w.Body.String())
	}
	if _, err := store.Get(mine.ID); err == nil {
		t.Fatal("the caller's own template survived its own DELETE")
	}
}

// RENDER — the route that was never forked, and the reason the other five
// cannot simply be deleted. It reads the template body and substitutes
// variables, so it is a read of the content and is fenced like one.

func TestRenderChatTemplateRefusesAnotherUsersTemplate(t *testing.T) {
	t.Parallel()
	s, store := setupChatTemplateServer(t)
	foreign := seedForeignChatTemplate(t, store)

	w := doRequest(t, s, http.MethodPost, "/api/v1/templates/"+foreign.ID+"/render",
		map[string]any{"variables": map[string]string{"secret": "the launch codes"}})

	if w.Code != http.StatusNotFound {
		t.Fatalf("POST /render on another user's template returned %d, want 404: %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "unhelpful assistant") {
		t.Errorf("the refusal rendered and returned another user's template content: %s", w.Body.String())
	}
}

func TestRenderChatTemplateStillWorksOnTheCallersOwn(t *testing.T) {
	t.Parallel()
	s, store := setupChatTemplateServer(t)
	mine := seedOwnChatTemplate(t, store)

	w := doRequest(t, s, http.MethodPost, "/api/v1/templates/"+mine.ID+"/render",
		map[string]any{"variables": map[string]string{"topic": "logistics"}})
	if w.Code != http.StatusOK {
		t.Fatalf("POST /render on the caller's own template returned %d, want 200: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "logistics") {
		t.Errorf("the caller's own template did not render: %s", w.Body.String())
	}
}

// CREATE

// TestCreateChatTemplateStampsTheCallerAsOwner is the write-side half: a create
// that took the owner from the body would let a caller mint a template into
// somebody else's list, which is this leak written backwards.
func TestCreateChatTemplateStampsTheCallerAsOwner(t *testing.T) {
	t.Parallel()
	s, store := setupChatTemplateServer(t)

	w := doRequest(t, s, http.MethodPost, "/api/v1/templates", map[string]any{
		"name":    "Planted",
		"content": "You belong to someone else.",
		"user_id": foreignTemplateOwner,
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("POST /api/v1/templates returned %d, want 201: %s", w.Code, w.Body.String())
	}

	created := decodeJSON[chat.Template](t, w)
	stored, err := store.Get(created.ID)
	if err != nil {
		t.Fatalf("reloading the created template: %v", err)
	}
	if stored.UserID != testConvUser {
		t.Fatalf("a user_id in the request body decided the owner: user_id = %q, want the caller %q", stored.UserID, testConvUser)
	}
}

// TestCreateChatTemplateCannotOverwriteAnotherUsersTemplate is the destruction
// path P0-36 measured on a copy of the owner's real data: Create only mints an
// id when the field is empty, and save() is an atomic overwrite with no
// existence check, so a POST carrying an EXISTING id rewrote that template in
// place. Ownership alone does not close it — the overwrite happens inside the
// store, below any check a handler makes — so the handler drops the caller's id
// entirely.
func TestCreateChatTemplateCannotOverwriteAnotherUsersTemplate(t *testing.T) {
	t.Parallel()
	s, store := setupChatTemplateServer(t)
	foreign := seedForeignChatTemplate(t, store)

	w := doRequest(t, s, http.MethodPost, "/api/v1/templates", map[string]any{
		"id":      foreign.ID,
		"name":    "Overwritten",
		"content": "Mine now.",
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("POST /api/v1/templates returned %d, want 201: %s", w.Code, w.Body.String())
	}

	created := decodeJSON[chat.Template](t, w)
	if created.ID == foreign.ID {
		t.Fatalf("the store honoured a client-supplied id (%s) and wrote over an existing template", foreign.ID)
	}

	after, err := store.Get(foreign.ID)
	if err != nil {
		t.Fatalf("the foreign template no longer exists after a POST carrying its id: %v", err)
	}
	if after.Content != foreignTemplateContent || after.UserID != foreignTemplateOwner {
		t.Fatalf("a POST carrying an existing id rewrote another user's template: content = %q, user_id = %q",
			after.Content, after.UserID)
	}
}
