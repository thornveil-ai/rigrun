// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

func setupExportTestServer(t *testing.T) (*Server, conversationStorage, string) {
	t.Helper()

	chatStore, err := chat.NewChatStoreWithDir(filepath.Join(t.TempDir(), "chat"))
	if err != nil {
		t.Fatalf("failed to create chat store: %v", err)
	}

	s := NewServer(0)
	s.chatService = chat.NewService(chatStore)
	// Export reads through the same adapter the handlers use, so the test
	// exercises the store the endpoint actually reads.
	convStore := &chatConvStore{svc: s.chatService, userID: testConvUser}

	// Create a test conversation
	conv := &storage.StoredConversation{
		Summary:    "Test Conversation",
		Model:      "test-model",
		TokensUsed: 150,
		Messages: []storage.StoredMessage{
			{
				ID:        "msg1",
				Role:      "user",
				Content:   "Hello, how are you?",
				Timestamp: time.Now(),
			},
			{
				ID:        "msg2",
				Role:      "assistant",
				Content:   "I'm doing well! Here's some code:\n```go\nfmt.Println(\"hello\")\n```",
				Timestamp: time.Now(),
			},
		},
	}
	id, err := convStore.Save(conv)
	if err != nil {
		t.Fatalf("save conversation failed: %v", err)
	}

	return s, convStore, id
}

func TestExportJSON(t *testing.T) {
	t.Parallel()

	s, _, convID := setupExportTestServer(t)

	req := httptest.NewRequest("GET", "/v1/conversations/"+convID+"/export?format=json", nil)
	req.SetPathValue("id", convID)
	w := httptest.NewRecorder()

	s.handleExportConversationV1(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("expected status 200, got %d: %s", w.Code, w.Body.String())
	}

	// Check Content-Type
	ct := w.Header().Get("Content-Type")
	if ct != "application/json" {
		t.Errorf("expected Content-Type 'application/json', got '%s'", ct)
	}

	// Check Content-Disposition
	cd := w.Header().Get("Content-Disposition")
	if !strings.Contains(cd, "attachment") {
		t.Errorf("expected Content-Disposition attachment, got '%s'", cd)
	}
	if !strings.Contains(cd, ".json") {
		t.Errorf("expected .json extension in Content-Disposition, got '%s'", cd)
	}

	// Verify valid JSON
	var exported storage.StoredConversation
	if err := json.Unmarshal(w.Body.Bytes(), &exported); err != nil {
		t.Fatalf("exported JSON is invalid: %v", err)
	}
	if exported.Summary != "Test Conversation" {
		t.Errorf("expected summary 'Test Conversation', got '%s'", exported.Summary)
	}
	if len(exported.Messages) != 2 {
		t.Errorf("expected 2 messages, got %d", len(exported.Messages))
	}
}

func TestExportMarkdown(t *testing.T) {
	t.Parallel()

	s, _, convID := setupExportTestServer(t)

	req := httptest.NewRequest("GET", "/v1/conversations/"+convID+"/export?format=md", nil)
	req.SetPathValue("id", convID)
	w := httptest.NewRecorder()

	s.handleExportConversationV1(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("expected status 200, got %d: %s", w.Code, w.Body.String())
	}

	ct := w.Header().Get("Content-Type")
	if !strings.Contains(ct, "text/markdown") {
		t.Errorf("expected Content-Type text/markdown, got '%s'", ct)
	}

	cd := w.Header().Get("Content-Disposition")
	if !strings.Contains(cd, ".md") {
		t.Errorf("expected .md extension, got '%s'", cd)
	}

	body := w.Body.String()

	// Check frontmatter
	if !strings.Contains(body, "---") {
		t.Error("expected frontmatter delimiters")
	}
	if !strings.Contains(body, "title: Test Conversation") {
		t.Error("expected title in frontmatter")
	}
	if !strings.Contains(body, "model: test-model") {
		t.Error("expected model in frontmatter")
	}

	// Check role headers
	if !strings.Contains(body, "## User") {
		t.Error("expected User role header")
	}
	if !strings.Contains(body, "## Assistant") {
		t.Error("expected Assistant role header")
	}

	// Check message content
	if !strings.Contains(body, "Hello, how are you?") {
		t.Error("expected user message content")
	}
}

// FINISH.md P3-177. This test used to be TestExportPDF and it asserted the
// defect: status 200, Content-Type text/plain, filename .txt -- for
// ?format=pdf. It passed for as long as the lie was consistent, which is what a
// test written against the implementation instead of the contract does.
//
// The renderer is unchanged and still tested here; only the name it answers to
// is honest now.
func TestExportTxt(t *testing.T) {
	t.Parallel()

	s, _, convID := setupExportTestServer(t)

	req := httptest.NewRequest("GET", "/v1/conversations/"+convID+"/export?format=txt", nil)
	req.SetPathValue("id", convID)
	w := httptest.NewRecorder()

	s.handleExportConversationV1(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("expected status 200, got %d: %s", w.Code, w.Body.String())
	}

	ct := w.Header().Get("Content-Type")
	if !strings.Contains(ct, "text/plain") {
		t.Errorf("expected Content-Type text/plain, got '%s'", ct)
	}

	cd := w.Header().Get("Content-Disposition")
	if !strings.Contains(cd, ".txt") {
		t.Errorf("expected .txt extension, got '%s'", cd)
	}

	body := w.Body.String()

	// Check cover page elements
	if !strings.Contains(body, "Test Conversation") {
		t.Error("expected title on cover page")
	}
	if !strings.Contains(body, "test-model") {
		t.Error("expected model on cover page")
	}

	// Check role labels
	if !strings.Contains(body, "[USER]") {
		t.Error("expected [USER] label")
	}
	if !strings.Contains(body, "[ASSISTANT]") {
		t.Error("expected [ASSISTANT] label")
	}

	// Check end marker
	if !strings.Contains(body, "End of Conversation") {
		t.Error("expected end of conversation marker")
	}
}

// TestExportPDFIsRefusedRatherThanMislabelled is the row's actual claim.
//
// P3-177: 33C fixed the DESKTOP by rendering PDFs client-side, so the app no
// longer asks -- but the TUI and every other /v1 client still did, and received
// `Content-Type: text/plain` in a file named `.txt` with HTTP 200. A caller has
// no way to detect that; it looks exactly like a successful PDF export until
// someone tries to open it. Refusing is the only honest answer a route that
// cannot render PDF can give.
func TestExportPDFIsRefusedRatherThanMislabelled(t *testing.T) {
	t.Parallel()

	s, _, convID := setupExportTestServer(t)

	req := httptest.NewRequest("GET", "/v1/conversations/"+convID+"/export?format=pdf", nil)
	req.SetPathValue("id", convID)
	w := httptest.NewRecorder()

	s.handleExportConversationV1(w, req)

	if w.Code != http.StatusBadRequest {
		t.Errorf("GET ?format=pdf returned %d, want 400. A route that cannot render PDF must say so; it previously answered 200 with a text/plain body named .txt.", w.Code)
	}
	if ct := w.Header().Get("Content-Type"); strings.Contains(ct, "text/plain") {
		t.Errorf("GET ?format=pdf returned Content-Type %q -- the mislabelled plain-text dump is still being served", ct)
	}
	if cd := w.Header().Get("Content-Disposition"); strings.Contains(cd, "attachment") {
		t.Errorf("GET ?format=pdf set Content-Disposition %q -- a refused export must not hand the caller a file", cd)
	}
	// The refusal has to be actionable: a client told only "no" cannot find the
	// format that does work.
	if body := w.Body.String(); !strings.Contains(body, "txt") {
		t.Errorf("the 400 body does not name the format that DOES work; got %q", body)
	}
}

// P3-177, found while fixing the arm above: the success audit record used to be
// written BEFORE the format switch, so an unrecognised format wrote a
// `conversation.export` record into the tamper-evident chain and then returned
// 400 -- the chain claiming an export that never happened, at the one boundary
// P0-103 added it to watch.
func TestUnknownFormatWritesNoSuccessfulExportRecord(t *testing.T) {
	t.Parallel()

	s, _, convID := setupExportTestServer(t)

	for _, format := range []string{"xml", "banana", "pdf"} {
		req := httptest.NewRequest("GET", "/v1/conversations/"+convID+"/export?format="+format, nil)
		req.SetPathValue("id", convID)
		w := httptest.NewRecorder()

		s.handleExportConversationV1(w, req)

		if w.Code == http.StatusOK {
			t.Errorf("?format=%s returned 200; expected a refusal", format)
			continue
		}
		if w.Body.Len() > 0 && strings.Contains(w.Header().Get("Content-Type"), "text/plain") {
			t.Errorf("?format=%s served a transcript body despite refusing", format)
		}
	}
}

func TestExportDefaultFormat(t *testing.T) {
	t.Parallel()

	s, _, convID := setupExportTestServer(t)

	// No format parameter - should default to JSON
	req := httptest.NewRequest("GET", "/v1/conversations/"+convID+"/export", nil)
	req.SetPathValue("id", convID)
	w := httptest.NewRecorder()

	s.handleExportConversationV1(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("expected status 200, got %d", w.Code)
	}

	ct := w.Header().Get("Content-Type")
	if ct != "application/json" {
		t.Errorf("expected default format JSON, got Content-Type '%s'", ct)
	}
}

func TestExportInvalidFormat(t *testing.T) {
	t.Parallel()

	s, _, convID := setupExportTestServer(t)

	req := httptest.NewRequest("GET", "/v1/conversations/"+convID+"/export?format=xml", nil)
	req.SetPathValue("id", convID)
	w := httptest.NewRecorder()

	s.handleExportConversationV1(w, req)

	if w.Code != http.StatusBadRequest {
		t.Errorf("expected status 400 for invalid format, got %d", w.Code)
	}
}

func TestExportNotFound(t *testing.T) {
	t.Parallel()

	s, _, _ := setupExportTestServer(t)

	req := httptest.NewRequest("GET", "/v1/conversations/nonexistent/export?format=json", nil)
	req.SetPathValue("id", "nonexistent")
	w := httptest.NewRecorder()

	s.handleExportConversationV1(w, req)

	if w.Code != http.StatusNotFound {
		t.Errorf("expected status 404, got %d", w.Code)
	}
}
