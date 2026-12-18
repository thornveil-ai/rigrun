// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// export_ownership_test.go - FINISH.md P0-103, the grouped ownership findings.
//
// Two routes in the same feature area answered for objects the caller did not
// own:
//
//   - Template update / delete / use called store.Get(id) and store.Delete(id)
//     with no user, so anyone holding a template id could overwrite it, delete
//     it, or instantiate a conversation from someone else's system prompt --
//     while list and search on the SAME store were correctly scoped, which is
//     what makes it an omission rather than a design.
//
//   - handleGetShareStatus returned full share URLs, tokens included, for any
//     conversation id. Its sibling handleDeleteShare goes out of its way to
//     return 404 rather than 403 precisely so it does not leak existence; the
//     status route handed out the link itself.
//
// Every request below goes through srv.router, so deleting a route or the check
// inside it fails the test.

package server

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/storage"
)

// The identity an unauthenticated test request resolves to is "anonymous",
// which is also the local single-user desktop identity these checks
// deliberately do not fence off (see the comment on the checks themselves). So
// ownership has to be proven with a NAMED owner that is not the caller.
const otherOwner = "user_someone_else"

func seedForeignTemplate(t *testing.T, store *storage.TemplateStore) *storage.Template {
	t.Helper()
	tmpl := &storage.Template{
		Title:        "Someone Else's Interrogation Prompt",
		SystemPrompt: "You are an unhelpful assistant.",
		UserID:       otherOwner,
	}
	if err := store.Create(tmpl); err != nil {
		t.Fatalf("create template: %v", err)
	}
	return tmpl
}

func TestTemplateUpdateRefusesAnotherUsersTemplate(t *testing.T) {
	t.Parallel()
	s, store, _ := setupTemplateV1TestServer(t)
	tmpl := seedForeignTemplate(t, store)

	body := []byte(`{"system_prompt":"You are now mine."}`)
	req := httptest.NewRequest(http.MethodPut, "/v1/templates/"+tmpl.ID, bytes.NewReader(body))
	w := httptest.NewRecorder()
	s.router.ServeHTTP(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("PUT on another user's template returned %d, want 404: %s", w.Code, w.Body.String())
	}

	// The check has to actually protect the object, not just the response code.
	after, err := store.Get(tmpl.ID)
	if err != nil {
		t.Fatalf("reload template: %v", err)
	}
	if after.SystemPrompt != "You are an unhelpful assistant." {
		t.Fatalf("another user's template was overwritten: system_prompt = %q", after.SystemPrompt)
	}
}

func TestTemplateDeleteRefusesAnotherUsersTemplate(t *testing.T) {
	t.Parallel()
	s, store, _ := setupTemplateV1TestServer(t)
	tmpl := seedForeignTemplate(t, store)

	req := httptest.NewRequest(http.MethodDelete, "/v1/templates/"+tmpl.ID, nil)
	w := httptest.NewRecorder()
	s.router.ServeHTTP(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("DELETE on another user's template returned %d, want 404: %s", w.Code, w.Body.String())
	}
	if _, err := store.Get(tmpl.ID); err != nil {
		t.Fatalf("another user's template was deleted: %v", err)
	}
}

func TestTemplateUseRefusesAnotherUsersTemplate(t *testing.T) {
	t.Parallel()
	s, store, _ := setupTemplateV1TestServer(t)
	tmpl := seedForeignTemplate(t, store)

	req := httptest.NewRequest(http.MethodPost, "/v1/templates/"+tmpl.ID+"/use", bytes.NewReader([]byte(`{}`)))
	w := httptest.NewRecorder()
	s.router.ServeHTTP(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("POST /use on another user's template returned %d, want 404: %s", w.Code, w.Body.String())
	}
	// Instantiating leaks the system prompt into a conversation the caller can
	// then read back, so the body must not carry it either.
	if strings.Contains(w.Body.String(), "unhelpful assistant") {
		t.Fatalf("the refusal leaked the template's system prompt: %s", w.Body.String())
	}
}

// TestTemplateOwnerCanStillUseTheirOwnTemplate keeps the fix from being "deny
// everything", which would pass all three tests above and break the feature.
func TestTemplateOwnerCanStillUseTheirOwnTemplate(t *testing.T) {
	t.Parallel()
	s, store, _ := setupTemplateV1TestServer(t)

	tmpl := &storage.Template{
		Title:        "Mine",
		SystemPrompt: "You are terse.",
		UserID:       testConvUser,
	}
	if err := store.Create(tmpl); err != nil {
		t.Fatalf("create template: %v", err)
	}

	body := []byte(`{"system_prompt":"You are very terse."}`)
	req := httptest.NewRequest(http.MethodPut, "/v1/templates/"+tmpl.ID, bytes.NewReader(body))
	w := httptest.NewRecorder()
	s.router.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("PUT on my own template returned %d, want 200: %s", w.Code, w.Body.String())
	}

	req = httptest.NewRequest(http.MethodPost, "/v1/templates/"+tmpl.ID+"/use", bytes.NewReader([]byte(`{}`)))
	w = httptest.NewRecorder()
	s.router.ServeHTTP(w, req)
	if w.Code != http.StatusCreated && w.Code != http.StatusOK {
		t.Fatalf("POST /use on my own template returned %d: %s", w.Code, w.Body.String())
	}

	req = httptest.NewRequest(http.MethodDelete, "/v1/templates/"+tmpl.ID, nil)
	w = httptest.NewRecorder()
	s.router.ServeHTTP(w, req)
	if w.Code != http.StatusNoContent {
		t.Fatalf("DELETE on my own template returned %d, want 204: %s", w.Code, w.Body.String())
	}
}

// TestShareStatusDoesNotHandOutAnotherUsersShareLinks is the leak that mattered
// most: the response body carries the share URL, and the share URL IS the
// credential. A 200 with an empty list is the correct answer here rather than a
// 404, because the caller is asking about a conversation, not about a share --
// and the honest answer to "is this conversation of yours shared" for a
// conversation that is not theirs is "you have no shares on it".
func TestShareStatusDoesNotHandOutAnotherUsersShareLinks(t *testing.T) {
	t.Parallel()
	s, shareStore, _, convID := setupShareTestServer(t)

	share := &storage.Share{
		ConversationID: convID,
		UserID:         otherOwner,
		CreatedAt:      time.Now(),
	}
	if err := shareStore.Create(share, ""); err != nil {
		t.Fatalf("create share: %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/v1/conversations/"+convID+"/share", nil)
	w := httptest.NewRecorder()
	s.router.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("GET share status returned %d, want 200: %s", w.Code, w.Body.String())
	}
	body := w.Body.String()
	if strings.Contains(body, share.ID) {
		t.Fatalf("share status handed out another user's share id (and therefore its URL): %s", body)
	}
	if strings.Contains(body, `"is_shared":true`) {
		t.Fatalf("share status reported another user's share as this user's: %s", body)
	}
}

// TestShareStatusStillReturnsMyOwnShares: again, not "deny everything".
func TestShareStatusStillReturnsMyOwnShares(t *testing.T) {
	t.Parallel()
	s, shareStore, _, convID := setupShareTestServer(t)

	mine := &storage.Share{
		ConversationID: convID,
		UserID:         testConvUser,
		CreatedAt:      time.Now(),
	}
	if err := shareStore.Create(mine, ""); err != nil {
		t.Fatalf("create share: %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/v1/conversations/"+convID+"/share", nil)
	w := httptest.NewRecorder()
	s.router.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("GET share status returned %d, want 200: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), mine.ID) {
		t.Fatalf("share status dropped the caller's OWN share: %s", w.Body.String())
	}
}
