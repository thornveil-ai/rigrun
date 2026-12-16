// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/memory"
)

// P1-13. Deleting a conversation left everything mined from it in the memory
// vector store.
//
// The conversation indexer that landed alongside this purges SourceTypeConversation
// vectors for anything no longer live, so the INDEX of a deleted conversation
// went away on the indexer's next pass. The facts did not: WriteBackMemory
// extracts them from every assistant turn, stores them as SourceTypeMemoryFact
// keyed to the conversation, and nothing removed them. They stayed searchable
// and kept being retrieved into later chats.
//
// This test uses the real write-back path to produce the memories and the real
// HTTP delete to remove the conversation. Inserting the records by hand would
// prove the deleter matches whatever shape the test chose; going through
// WriteBackMemory proves it matches the shape the product writes.

// fixedEmbedder is a deterministic stand-in for the inference backend. The
// vectors are irrelevant to this test — what matters is that a fact gets
// embedded and stored at all.
type fixedEmbedder struct{}

func (fixedEmbedder) GenerateEmbedding(_ context.Context, _ string, text string) ([]float64, error) {
	// 768 is DefaultEmbeddingConfig.Dimensions; the service rejects anything else.
	vec := make([]float64, 768)
	for i := range vec {
		vec[i] = float64(len(text)%7+i) / 10
	}
	return vec, nil
}

func (fixedEmbedder) ModelExists(_ context.Context, _ string) bool { return true }

// memoryDeleteRig is a server with a real vector store and a real chat store.
type memoryDeleteRig struct {
	srv    *Server
	vector *memory.VectorStore
}

func newMemoryDeleteRig(t *testing.T) *memoryDeleteRig {
	t.Helper()

	vectorStore, err := memory.NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewVectorStore: %v", err)
	}
	embedSvc := memory.NewEmbeddingServiceWithGenerator(fixedEmbedder{}, nil)

	srv := NewServerWithConfig(0, ServerConfig{
		VectorStore:      vectorStore,
		EmbeddingService: embedSvc,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	chatStore, err := chat.NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("NewChatStoreWithDir: %v", err)
	}
	srv.chatService = chat.NewService(chatStore)

	return &memoryDeleteRig{srv: srv, vector: vectorStore}
}

// createConversation makes one the way a client does.
func (rig *memoryDeleteRig) createConversation(t *testing.T, title string) string {
	t.Helper()

	body, _ := json.Marshal(map[string]any{"summary": title, "model": "local"})
	req := httptest.NewRequest("POST", "/v1/conversations", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := serve(rig.srv, req)
	if w.Code != http.StatusOK && w.Code != http.StatusCreated {
		t.Fatalf("POST /v1/conversations returned %d: %s", w.Code, w.Body.String())
	}

	var resp struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decoding the create response: %v", err)
	}
	if resp.ID == "" {
		t.Fatal("the create response carried no conversation id")
	}
	return resp.ID
}

// memoriesFor counts the vector records derived from one conversation.
func (rig *memoryDeleteRig) memoriesFor(convID string) []memory.VectorRecord {
	all, _ := rig.vector.List(0, 10000, "")
	var mine []memory.VectorRecord
	for _, r := range all {
		if r.ConversationID == convID {
			mine = append(mine, r)
		}
	}
	return mine
}

// waitForMemories blocks until the async write-back has stored something, or
// the deadline passes. WriteBackMemory deliberately runs off the request path.
func (rig *memoryDeleteRig) waitForMemories(t *testing.T, convID string) []memory.VectorRecord {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		if got := rig.memoriesFor(convID); len(got) > 0 {
			return got
		}
		if time.Now().After(deadline) {
			t.Fatalf("no memories were extracted for conversation %s; the fixture cannot show that deleting removes them", convID)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// TestDeletingAConversationRemovesItsExtractedMemories is the item, driven the
// way a user drives it.
//
// Revert the purge in chatConvStore.SoftDelete and this fails: the conversation
// is gone from the list and its facts are still in the store.
func TestDeletingAConversationRemovesItsExtractedMemories(t *testing.T) {
	rig := newMemoryDeleteRig(t)

	convID := rig.createConversation(t, "memory purge subject")

	// The real write-back path, with text the fact heuristics actually match:
	// a preference pattern, a proper-noun phrase and a version number.
	rig.srv.WriteBackMemory(convID,
		"which editor should I use?",
		"I prefer Visual Studio Code version 1.85 for editing Go. Our team always pins the toolchain.",
		"unclassified")

	before := rig.waitForMemories(t, convID)
	t.Logf("write-back stored %d memory record(s) for %s", len(before), convID)

	// Delete it the way the UI does.
	w := serve(rig.srv, httptest.NewRequest("DELETE", "/v1/conversations/"+convID, nil))
	if w.Code != http.StatusNoContent {
		t.Fatalf("DELETE /v1/conversations/%s returned %d: %s", convID, w.Code, w.Body.String())
	}

	if after := rig.memoriesFor(convID); len(after) != 0 {
		t.Errorf("%d memory record(s) survived deletion of conversation %s.\n"+
			"The conversation is gone from the user's view and what was mined out of it is still searchable; first survivor: %q",
			len(after), convID, after[0].Text)
	}
}

// TestDeletingOneConversationLeavesAnotherConversationsMemories is the guard on
// the other side. A purge keyed too broadly would be worse than no purge.
func TestDeletingOneConversationLeavesAnotherConversationsMemories(t *testing.T) {
	rig := newMemoryDeleteRig(t)

	doomed := rig.createConversation(t, "doomed")
	keeper := rig.createConversation(t, "keeper")

	rig.srv.WriteBackMemory(doomed, "q", "I prefer Visual Studio Code version 1.85.", "unclassified")
	rig.srv.WriteBackMemory(keeper, "q", "I prefer JetBrains GoLand version 2025.2.", "unclassified")
	rig.waitForMemories(t, doomed)
	kept := rig.waitForMemories(t, keeper)

	w := serve(rig.srv, httptest.NewRequest("DELETE", "/v1/conversations/"+doomed, nil))
	if w.Code != http.StatusNoContent {
		t.Fatalf("DELETE returned %d: %s", w.Code, w.Body.String())
	}

	if got := rig.memoriesFor(keeper); len(got) != len(kept) {
		t.Errorf("deleting %s took %d of the %d memories belonging to %s with it",
			doomed, len(kept)-len(got), len(kept), keeper)
	}
}

// TestBulkDeletingConversationsRemovesTheirMemories covers the other delete a
// user can reach: POST /v1/conversations/bulk with action "delete". It routes
// through the same SoftDelete, which is why the purge hangs there rather than
// in the single-delete handler.
func TestBulkDeletingConversationsRemovesTheirMemories(t *testing.T) {
	rig := newMemoryDeleteRig(t)

	first := rig.createConversation(t, "bulk one")
	second := rig.createConversation(t, "bulk two")
	rig.srv.WriteBackMemory(first, "q", "I prefer Visual Studio Code version 1.85.", "unclassified")
	rig.srv.WriteBackMemory(second, "q", "I prefer JetBrains GoLand version 2025.2.", "unclassified")
	rig.waitForMemories(t, first)
	rig.waitForMemories(t, second)

	body, _ := json.Marshal(map[string]any{
		"action": "delete",
		"ids":    []string{first, second},
	})
	req := httptest.NewRequest("POST", "/v1/conversations/bulk", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := serve(rig.srv, req)
	if w.Code != http.StatusOK {
		t.Fatalf("POST /v1/conversations/bulk returned %d: %s", w.Code, w.Body.String())
	}

	for _, id := range []string{first, second} {
		if got := rig.memoriesFor(id); len(got) != 0 {
			t.Errorf("%d memory record(s) survived the bulk delete of conversation %s", len(got), id)
		}
	}
}

func TestWriteBackDoesNotStoreUserRequests(t *testing.T) {
	rig := newMemoryDeleteRig(t)
	convID := rig.createConversation(t, "request vs preference")

	rig.srv.WriteBackMemory(
		convID,
		"Use Python to compute the SHA-256 hash of the text rigrun. I prefer metric units.",
		"",
		"unclassified",
	)

	records := rig.waitForMemories(t, convID)
	foundPreference := false
	for _, rec := range records {
		if bytes.Contains([]byte(rec.Text), []byte("SHA-256")) {
			t.Fatalf("user request sentence was stored as a memory fact: %q", rec.Text)
		}
		if bytes.Contains([]byte(rec.Text), []byte("I prefer metric units")) {
			foundPreference = true
		}
	}
	if !foundPreference {
		t.Fatalf("expected user preference sentence to be stored; got %+v", records)
	}
}

func TestDeletingThroughApiV1RemovesExtractedMemories(t *testing.T) {
	rig := newMemoryDeleteRig(t)

	convID := rig.createConversation(t, "api v1 delete subject")
	rig.srv.WriteBackMemory(
		convID,
		"I prefer Visual Studio Code version 1.85 for editing Go.",
		"Noted.",
		"unclassified",
	)
	rig.waitForMemories(t, convID)

	w := serve(rig.srv, httptest.NewRequest("DELETE", "/api/v1/conversations/"+convID, nil))
	if w.Code != http.StatusNoContent {
		t.Fatalf("DELETE /api/v1/conversations/%s returned %d: %s", convID, w.Code, w.Body.String())
	}

	if after := rig.memoriesFor(convID); len(after) != 0 {
		t.Fatalf("%d memory record(s) survived DELETE /api/v1/conversations/%s; first: %q",
			len(after), convID, after[0].Text)
	}
}
