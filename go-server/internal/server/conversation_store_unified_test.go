// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

// The regression this whole adapter exists for.
//
// A conversation created through the /v1 CRUD surface must be visible to the
// chat service, because messages and artifacts under that SAME prefix are
// chat-backed. Before this, /v1 wrote ~/.rigrun/conversations while the
// sub-resources read ~/.rigrun/chat, so a build streamed into a /v1
// conversation fired every artifact event and persisted nothing.
func TestV1CreatedConversationIsVisibleToTheChatService(t *testing.T) {
	t.Parallel()

	s, store := newTestServerWithConvStore(t)

	id, err := store.Save(&storage.StoredConversation{Summary: "built via /v1", Model: "nemotron-3-super"})
	if err != nil {
		t.Fatalf("save: %v", err)
	}

	// The chat service — which owns messages and artifacts — must know it.
	conv, _, err := s.chatService.GetConversation(testConvUser, id)
	if err != nil {
		t.Fatalf("chat service cannot see a conversation created through /v1: %v", err)
	}
	if conv.Title != "built via /v1" {
		t.Errorf("title = %q, want %q", conv.Title, "built via /v1")
	}
}

// Artifacts streamed into a /v1-created conversation must actually persist.
// This is the exact failure: every artifact_start fired, nothing was stored.
func TestArtifactsPersistIntoAV1CreatedConversation(t *testing.T) {
	t.Parallel()

	s, store := newTestServerWithConvStore(t)
	id, err := store.Save(&storage.StoredConversation{Summary: "app build", Model: "nemotron-3-super"})
	if err != nil {
		t.Fatalf("save: %v", err)
	}

	const nonce = "noncev1"
	stream := `<artifact v="1" id="art_mainfile1" nonce="` + nonce + `" type="code" language="go" path="cmd/server/main.go" title="Main">` + "\n" +
		"package main\n" +
		`</artifact id="art_mainfile1">` + "\n"

	w := httptest.NewRecorder()
	r := httptest.NewRequest("POST", "/v1/chat/completions", nil)
	s.processArtifactBlocks(w, w, stream, r, id, nonce)

	arts, err := s.chatService.GetConversationArtifacts(testConvUser, id)
	if err != nil {
		t.Fatalf("list artifacts: %v", err)
	}
	if len(arts) != 1 {
		t.Fatalf("artifact did not persist into a /v1-created conversation: got %d", len(arts))
	}
	if arts[0].Path != "cmd/server/main.go" {
		t.Errorf("path = %q", arts[0].Path)
	}
}

// A conversation created through the chat service must be readable through the
// legacy surface, so the two views agree in both directions.
func TestChatCreatedConversationIsVisibleThroughLegacySurface(t *testing.T) {
	t.Parallel()

	s, store := newTestServerWithConvStore(t)
	created, err := s.chatService.CreateConversation(testConvUser, chat.CreateConversationRequest{
		Title: "made via chat", Model: "gemma4:e4b",
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}

	got, err := store.Load(created.ID)
	if err != nil {
		t.Fatalf("legacy surface cannot load a chat conversation: %v", err)
	}
	// "summary" is the legacy name for what the chat store calls "title".
	// Mobile parses this field, so the rename must not leak through.
	if got.Summary != "made via chat" {
		t.Errorf("Summary = %q, want %q", got.Summary, "made via chat")
	}
}

// Messages supplied to Save must survive. Dropping them would make Save
// silently lossy for the template endpoint, which creates a conversation and
// its opening messages together.
func TestSavePreservesMessages(t *testing.T) {
	t.Parallel()

	_, store := newTestServerWithConvStore(t)
	id, err := store.Save(&storage.StoredConversation{
		Summary: "with messages",
		Model:   "auto",
		Messages: []storage.StoredMessage{
			{Role: "user", Content: "first"},
			{Role: "assistant", Content: "second"},
		},
	})
	if err != nil {
		t.Fatalf("save: %v", err)
	}

	got, err := store.Load(id)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	var texts []string
	for _, m := range got.Messages {
		if m.Content != "" {
			texts = append(texts, m.Content)
		}
	}
	joined := strings.Join(texts, "|")
	if !strings.Contains(joined, "first") || !strings.Contains(joined, "second") {
		t.Errorf("messages lost through Save: %q", joined)
	}
}

// The legacy store accepted a conversation with no model; the chat service
// requires one. An unspecified model must not turn into a 500.
func TestSaveWithoutModelSucceeds(t *testing.T) {
	t.Parallel()

	_, store := newTestServerWithConvStore(t)
	id, err := store.Save(&storage.StoredConversation{Summary: "no model given"})
	if err != nil {
		t.Fatalf("save without a model failed: %v", err)
	}
	got, err := store.Load(id)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	// "auto" is the router's own sentinel for unspecified, not an invented model.
	if got.Model != "auto" {
		t.Errorf("Model = %q, want %q", got.Model, "auto")
	}
}

// A soft-deleted conversation stays loadable and can be restored. The chat
// service hides deleted records, so the adapter reads through the store.
func TestSoftDeleteKeepsRecordLoadableAndRestorable(t *testing.T) {
	t.Parallel()

	_, store := newTestServerWithConvStore(t)
	id, _ := store.Save(&storage.StoredConversation{Summary: "doomed", Model: "auto"})

	if err := store.SoftDelete(id); err != nil {
		t.Fatalf("soft delete: %v", err)
	}
	got, err := store.Load(id)
	if err != nil {
		t.Fatalf("soft-deleted record should stay loadable: %v", err)
	}
	if got.DeletedAt == nil {
		t.Error("DeletedAt not stamped")
	}

	if err := store.Restore(id); err != nil {
		t.Fatalf("restore: %v", err)
	}
	got, err = store.Load(id)
	if err != nil {
		t.Fatalf("load after restore: %v", err)
	}
	if got.DeletedAt != nil {
		t.Error("DeletedAt survived restore")
	}
}

// One user must never see another's conversations. The legacy store had no
// ownership concept at all, so this is a tightening introduced by the move.
func TestAdapterEnforcesOwnership(t *testing.T) {
	t.Parallel()

	s, store := newTestServerWithConvStore(t)
	id, _ := store.Save(&storage.StoredConversation{Summary: "mine", Model: "auto"})

	other := &chatConvStore{svc: s.chatService, userID: "someone-else"}
	if _, err := other.Load(id); err == nil {
		t.Error("another user could load this conversation")
	}
}
