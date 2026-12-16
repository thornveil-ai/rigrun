// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package folders_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/server/folders"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

// Deleting a folder that still contains conversations must be refused unless
// forced, so the conversations are not silently orphaned.
//
// This went uncovered, which is how it broke silently: the folders service read
// internal/storage while the /v1 conversation endpoints moved to the chat
// store, so the contents check saw an empty list and answered "no
// conversations" every time. The warning simply stopped happening.
func setupWithChat(t *testing.T) (*http.ServeMux, *chat.Service, string) {
	t.Helper()
	dir := t.TempDir()

	folderStore, err := storage.NewFolderStoreWithDir(filepath.Join(dir, "folders"))
	if err != nil {
		t.Fatalf("folder store: %v", err)
	}
	chatStore, err := chat.NewChatStoreWithDir(filepath.Join(dir, "chat"))
	if err != nil {
		t.Fatalf("chat store: %v", err)
	}
	svc := chat.NewService(chatStore)

	mux := http.NewServeMux()
	folders.NewService(folderStore, chat.NewFolderLister(svc)).RegisterRoutes(mux)

	// Match whatever identity the handlers will see for an unauthenticated
	// request, or the lister looks at a different user's conversations.
	userID := httputil.GetUserID(httptest.NewRequest("GET", "/", nil))
	return mux, svc, userID
}

func newFolder(t *testing.T, mux *http.ServeMux, name string) string {
	t.Helper()
	req := httptest.NewRequest("POST", "/v1/folders", strings.NewReader(`{"name":"`+name+`"}`))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	if w.Code != http.StatusCreated && w.Code != http.StatusOK {
		t.Fatalf("create folder: %d %s", w.Code, w.Body.String())
	}
	var resp folders.FolderResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode folder: %v", err)
	}
	return resp.ID
}

// putConversationInFolder creates a conversation and assigns it to a folder.
func putConversationInFolder(t *testing.T, svc *chat.Service, userID, folderID string) string {
	t.Helper()
	conv, err := svc.CreateConversation(userID, chat.CreateConversationRequest{
		Title: "lives in a folder", Model: "auto",
	})
	if err != nil {
		t.Fatalf("create conversation: %v", err)
	}
	conv.FolderID = &folderID
	if _, err := svc.UpdateConversationFull(userID, conv, nil); err != nil {
		t.Fatalf("assign folder: %v", err)
	}
	return conv.ID
}

func TestDeletingAFolderWithConversationsIsRefused(t *testing.T) {
	t.Parallel()

	mux, svc, userID := setupWithChat(t)
	folderID := newFolder(t, mux, "has stuff")
	putConversationInFolder(t, svc, userID, folderID)

	req := httptest.NewRequest("DELETE", "/v1/folders/"+folderID, nil)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)

	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected the folder-contents warning (400), got %d: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "force=true") {
		t.Errorf("the refusal should say how to proceed: %s", w.Body.String())
	}
}

func TestForceDeleteMovesConversationsToRoot(t *testing.T) {
	t.Parallel()

	mux, svc, userID := setupWithChat(t)
	folderID := newFolder(t, mux, "doomed")
	convID := putConversationInFolder(t, svc, userID, folderID)

	req := httptest.NewRequest("DELETE", "/v1/folders/"+folderID+"?force=true", nil)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)

	if w.Code != http.StatusOK && w.Code != http.StatusNoContent {
		t.Fatalf("force delete failed: %d %s", w.Code, w.Body.String())
	}

	// The conversation must survive, unparented rather than orphaned.
	conv, _, err := svc.GetConversation(userID, convID)
	if err != nil {
		t.Fatalf("conversation was lost with its folder: %v", err)
	}
	if conv.FolderID != nil && *conv.FolderID != "" {
		t.Errorf("conversation still points at the deleted folder: %v", *conv.FolderID)
	}
}

func TestDeletingAnEmptyFolderIsAllowed(t *testing.T) {
	t.Parallel()

	mux, _, _ := setupWithChat(t)
	folderID := newFolder(t, mux, "empty")

	req := httptest.NewRequest("DELETE", "/v1/folders/"+folderID, nil)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)

	if w.Code == http.StatusBadRequest {
		t.Errorf("an empty folder was refused: %s", w.Body.String())
	}
}
