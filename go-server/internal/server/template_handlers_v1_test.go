// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

func setupTemplateV1TestServer(t *testing.T) (*Server, *storage.TemplateStore, conversationStorage) {
	t.Helper()

	tmplDir := filepath.Join(t.TempDir(), "templates")
	tmplStore, err := storage.NewTemplateStoreWithDir(tmplDir)
	if err != nil {
		t.Fatalf("failed to create template store: %v", err)
	}

	chatStore, err := chat.NewChatStoreWithDir(filepath.Join(t.TempDir(), "chat"))
	if err != nil {
		t.Fatalf("failed to create chat store: %v", err)
	}

	s := NewServer(0)
	s.templateStoreV1 = tmplStore
	s.chatService = chat.NewService(chatStore)
	convStore := &chatConvStore{svc: s.chatService, userID: testConvUser}

	return s, tmplStore, convStore
}

func TestHandleListTemplatesV1(t *testing.T) {
	t.Parallel()

	s, tmplStore, _ := setupTemplateV1TestServer(t)

	tmplStore.Create(&storage.Template{Title: "Code Review", SystemPrompt: "Review code", UserID: httputil.Unauthenticated})
	tmplStore.Create(&storage.Template{Title: "Writing", SystemPrompt: "Help write", UserID: httputil.Unauthenticated})

	req := httptest.NewRequest("GET", "/v1/templates", nil)
	w := httptest.NewRecorder()

	s.handleListTemplatesV1(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("expected status 200, got %d: %s", w.Code, w.Body.String())
	}

	var resp map[string]interface{}
	json.Unmarshal(w.Body.Bytes(), &resp)

	templates := resp["templates"].([]interface{})
	if len(templates) != 2 {
		t.Errorf("expected 2 templates, got %d", len(templates))
	}
}

func TestHandleListTemplatesV1Search(t *testing.T) {
	t.Parallel()

	s, tmplStore, _ := setupTemplateV1TestServer(t)

	tmplStore.Create(&storage.Template{Title: "Code Review", SystemPrompt: "Review code", UserID: httputil.Unauthenticated})
	tmplStore.Create(&storage.Template{Title: "Writing", SystemPrompt: "Help write", UserID: httputil.Unauthenticated})

	req := httptest.NewRequest("GET", "/v1/templates?search=code", nil)
	w := httptest.NewRecorder()

	s.handleListTemplatesV1(w, req)

	var resp map[string]interface{}
	json.Unmarshal(w.Body.Bytes(), &resp)

	total := resp["total"].(float64)
	if int(total) != 1 {
		t.Errorf("expected 1 search result, got %d", int(total))
	}
}

func TestHandleCreateTemplateV1(t *testing.T) {
	t.Parallel()

	s, _, _ := setupTemplateV1TestServer(t)

	body := `{"title": "New Template", "system_prompt": "You are helpful", "tags": ["test"]}`
	req := httptest.NewRequest("POST", "/v1/templates", bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()

	s.handleCreateTemplateV1(w, req)

	if w.Code != http.StatusCreated {
		t.Errorf("expected status 201, got %d: %s", w.Code, w.Body.String())
	}

	var resp TemplateV1Response
	json.Unmarshal(w.Body.Bytes(), &resp)

	if resp.Title != "New Template" {
		t.Errorf("expected title 'New Template', got '%s'", resp.Title)
	}
	if resp.SystemPrompt != "You are helpful" {
		t.Errorf("expected system_prompt mismatch")
	}
	if resp.ID == "" {
		t.Error("expected ID to be set")
	}
}

func TestHandleCreateTemplateV1MissingTitle(t *testing.T) {
	t.Parallel()

	s, _, _ := setupTemplateV1TestServer(t)

	body := `{"system_prompt": "test"}`
	req := httptest.NewRequest("POST", "/v1/templates", bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()

	s.handleCreateTemplateV1(w, req)

	if w.Code != http.StatusBadRequest {
		t.Errorf("expected status 400, got %d", w.Code)
	}
}

func TestHandleCreateTemplateV1MissingSystemPrompt(t *testing.T) {
	t.Parallel()

	s, _, _ := setupTemplateV1TestServer(t)

	body := `{"title": "Test"}`
	req := httptest.NewRequest("POST", "/v1/templates", bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()

	s.handleCreateTemplateV1(w, req)

	if w.Code != http.StatusBadRequest {
		t.Errorf("expected status 400, got %d", w.Code)
	}
}

func TestHandleUpdateTemplateV1(t *testing.T) {
	t.Parallel()

	s, tmplStore, _ := setupTemplateV1TestServer(t)

	tmpl := &storage.Template{Title: "Original", SystemPrompt: "original prompt", UserID: httputil.Unauthenticated}
	tmplStore.Create(tmpl)

	body := `{"title": "Updated", "system_prompt": "updated prompt"}`
	req := httptest.NewRequest("PUT", "/v1/templates/"+tmpl.ID, bytes.NewBufferString(body))
	req.SetPathValue("id", tmpl.ID)
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()

	s.handleUpdateTemplateV1(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("expected status 200, got %d: %s", w.Code, w.Body.String())
	}

	var resp TemplateV1Response
	json.Unmarshal(w.Body.Bytes(), &resp)
	if resp.Title != "Updated" {
		t.Errorf("expected title 'Updated', got '%s'", resp.Title)
	}
}

func TestHandleUpdateTemplateV1NotFound(t *testing.T) {
	t.Parallel()

	s, _, _ := setupTemplateV1TestServer(t)

	body := `{"title": "Updated"}`
	req := httptest.NewRequest("PUT", "/v1/templates/nonexistent", bytes.NewBufferString(body))
	req.SetPathValue("id", "nonexistent")
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()

	s.handleUpdateTemplateV1(w, req)

	if w.Code != http.StatusNotFound {
		t.Errorf("expected status 404, got %d", w.Code)
	}
}

func TestHandleDeleteTemplateV1(t *testing.T) {
	t.Parallel()

	s, tmplStore, _ := setupTemplateV1TestServer(t)

	tmpl := &storage.Template{Title: "ToDelete", SystemPrompt: "prompt", UserID: httputil.Unauthenticated}
	tmplStore.Create(tmpl)

	req := httptest.NewRequest("DELETE", "/v1/templates/"+tmpl.ID, nil)
	req.SetPathValue("id", tmpl.ID)
	w := httptest.NewRecorder()

	s.handleDeleteTemplateV1(w, req)

	if w.Code != http.StatusNoContent {
		t.Errorf("expected status 204, got %d: %s", w.Code, w.Body.String())
	}
}

func TestHandleDeleteTemplateV1NotFound(t *testing.T) {
	t.Parallel()

	s, _, _ := setupTemplateV1TestServer(t)

	req := httptest.NewRequest("DELETE", "/v1/templates/nonexistent", nil)
	req.SetPathValue("id", "nonexistent")
	w := httptest.NewRecorder()

	s.handleDeleteTemplateV1(w, req)

	if w.Code != http.StatusNotFound {
		t.Errorf("expected status 404, got %d", w.Code)
	}
}

func TestHandleUseTemplateV1(t *testing.T) {
	t.Parallel()

	s, tmplStore, convStore := setupTemplateV1TestServer(t)

	// P0-103: was UserID: "" -- incidental to what this test is about, and now
	// load-bearing. /use is ownership-checked against the same rule
	// TemplateStore.List uses (exact match, no exemption for an empty owner), so
	// an ownerless template is not usable for the same reason it is not
	// listable. Every other fixture in this file already says "anonymous", which
	// is what getUserID returns for these unauthenticated requests.
	tmpl := &storage.Template{
		Title:        "Code Expert",
		SystemPrompt: "You are a code expert.",
		UserID:       httputil.Unauthenticated,
	}
	tmplStore.Create(tmpl)

	body := `{"model": "test-model", "summary": "Code Session"}`
	req := httptest.NewRequest("POST", "/v1/templates/"+tmpl.ID+"/use", bytes.NewBufferString(body))
	req.SetPathValue("id", tmpl.ID)
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()

	s.handleUseTemplateV1(w, req)

	if w.Code != http.StatusCreated {
		t.Fatalf("expected status 201, got %d: %s", w.Code, w.Body.String())
	}

	var resp ConversationResponse
	json.Unmarshal(w.Body.Bytes(), &resp)

	if resp.Summary != "Code Session" {
		t.Errorf("expected summary 'Code Session', got '%s'", resp.Summary)
	}
	if resp.Model != "test-model" {
		t.Errorf("expected model 'test-model', got '%s'", resp.Model)
	}
	// P3-218 (37C): 0, not 1, and the two assertions below are the whole point.
	//
	// This used to expect 1 "message (system)". A conversation created from a
	// template contains exactly one record -- the system prompt, at the root --
	// and nobody has said anything in it yet. Reporting that as message_count 1
	// tells the user they have a message they never sent, and makes the
	// desktop's isEmptyConversation guard (message_count === 0) unable to fire
	// on a template-created conversation that was opened and abandoned.
	//
	// So: ONE RECORD ON DISK, ZERO TURNS. The next two checks assert both
	// numbers deliberately, because the fix must not be mistaken for the
	// system prompt having been dropped.
	if resp.MessageCount != 0 {
		t.Errorf("expected message_count 0 (the system prompt is the root sentinel, not a turn), got %d", resp.MessageCount)
	}

	// Verify the conversation has the system prompt
	conv, err := convStore.Load(resp.ID)
	if err != nil {
		t.Fatalf("failed to load conversation: %v", err)
	}
	if len(conv.Messages) != 1 {
		t.Fatalf("expected 1 stored message (the system prompt is still written), got %d", len(conv.Messages))
	}
	if conv.Messages[0].Role != "system" {
		t.Errorf("expected system role, got '%s'", conv.Messages[0].Role)
	}
	if conv.Messages[0].Content != "You are a code expert." {
		t.Errorf("expected system prompt content mismatch")
	}
}

func TestHandleUseTemplateV1DefaultSummary(t *testing.T) {
	t.Parallel()

	s, tmplStore, _ := setupTemplateV1TestServer(t)

	// P0-103: see the note in TestHandleUseTemplateV1 -- /use is now
	// ownership-checked, so the fixture needs the owner these requests resolve to.
	tmpl := &storage.Template{
		Title:        "My Template",
		SystemPrompt: "prompt",
		UserID:       httputil.Unauthenticated,
	}
	tmplStore.Create(tmpl)

	// Empty body - should use template title as summary
	body := `{}`
	req := httptest.NewRequest("POST", "/v1/templates/"+tmpl.ID+"/use", bytes.NewBufferString(body))
	req.SetPathValue("id", tmpl.ID)
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()

	s.handleUseTemplateV1(w, req)

	if w.Code != http.StatusCreated {
		t.Fatalf("expected status 201, got %d: %s", w.Code, w.Body.String())
	}

	var resp ConversationResponse
	json.Unmarshal(w.Body.Bytes(), &resp)

	if resp.Summary != "My Template" {
		t.Errorf("expected default summary 'My Template', got '%s'", resp.Summary)
	}
}

func TestHandleUseTemplateV1NotFound(t *testing.T) {
	t.Parallel()

	s, _, _ := setupTemplateV1TestServer(t)

	body := `{}`
	req := httptest.NewRequest("POST", "/v1/templates/nonexistent/use", bytes.NewBufferString(body))
	req.SetPathValue("id", "nonexistent")
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()

	s.handleUseTemplateV1(w, req)

	if w.Code != http.StatusNotFound {
		t.Errorf("expected status 404, got %d", w.Code)
	}
}
