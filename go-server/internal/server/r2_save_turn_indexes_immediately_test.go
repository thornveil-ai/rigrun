// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/memory"
)

func TestR2_SavingATurnMakesConversationImmediatelySearchableAndInMemory(t *testing.T) {
	store, err := chat.NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("chat store: %v", err)
	}
	vectors, err := memory.NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("vector store: %v", err)
	}
	embed := memory.NewEmbeddingServiceWithGenerator(bagOfWordsEmbedder{}, memory.DefaultEmbeddingConfig())

	idx, err := memory.NewConversationIndexer(
		memory.NewChatStoreSource(store), embed, vectors,
		memory.IndexerConfig{
			Enabled:    true,
			Interval:   time.Hour, // periodic sweep will not fire during this test
			StartDelay: time.Hour,
			Debounce:   25 * time.Millisecond,
			BatchSize:  memory.DefaultIndexBatch,
			ChunkChars: memory.DefaultIndexChunkChars,
			StateDir:   t.TempDir(),
		},
	)
	if err != nil {
		t.Fatalf("conversation indexer: %v", err)
	}

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:              NoAuthConfig(),
		ChatService:       chat.NewService(store),
		VectorStore:       vectors,
		EmbeddingService:  embed,
		BackgroundIndexer: idx,
	})
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })

	rig := &indexRig{srv: srv, store: store, vectors: vectors, indexer: idx}

	// Create a new conversation via HTTP.
	createRec := rig.do(t, http.MethodPost, "/api/v1/conversations", map[string]any{
		"title": "Dog name chat",
		"model": "gemma3:4b",
	})
	if createRec.Code != http.StatusCreated {
		t.Fatalf("create conversation = %d: %s", createRec.Code, createRec.Body.String())
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(createRec.Body.Bytes(), &created); err != nil || created.ID == "" {
		t.Fatalf("decode created conversation: %v body=%s", err, createRec.Body.String())
	}

	// Save user turn and assistant turn via POST /api/v1/conversations/{id}/messages.
	for _, msg := range []map[string]any{
		{
			"role":    "user",
			"content": map[string]string{"type": "text", "text": "Please remember my dog is called Barnaby."},
		},
		{
			"role":    "assistant",
			"content": map[string]string{"type": "text", "text": "I've noted that your dog is called Barnaby."},
		},
	} {
		rec := rig.do(t, http.MethodPost, "/api/v1/conversations/"+created.ID+"/messages", msg)
		if rec.Code != http.StatusCreated {
			t.Fatalf("add message = %d: %s", rec.Code, rec.Body.String())
		}
	}

	// Without calling POST /api/v1/memory/index and without waiting 15 minutes,
	// semantic search must find the new chat within ~1s.
	deadline := time.Now().Add(2 * time.Second)
	foundInSearch := false
	for time.Now().Before(deadline) {
		res := rig.searchMemory(t, "dog called Barnaby", 0.05)
		for _, item := range res.Results {
			if item.ConversationID == created.ID && strings.Contains(item.Text, "Barnaby") {
				foundInSearch = true
				break
			}
		}
		if foundInSearch {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !foundInSearch {
		t.Fatalf("newly saved chat was invisible to semantic search before the periodic sweep")
	}

	// Cross-chat memory injection in the next chat must also find it immediately.
	nextReq := &ChatCompletionRequest{
		ConversationID: "conv_next_chat",
		Messages: []ChatMessage{
			{Role: "user", Content: "What is my dog called Barnaby?"},
		},
	}
	memInfo := srv.injectMemoryContext(context.Background(), nextReq, "")
	if memInfo == nil || memInfo.Count == 0 {
		t.Fatalf("injectMemoryContext returned nothing for the next chat right after saving turn")
	}
	if len(nextReq.Messages) < 2 || !strings.Contains(nextReq.Messages[0].Content, "Barnaby") {
		t.Fatalf("injected memory context did not contain saved fact: %+v", nextReq.Messages)
	}
}
