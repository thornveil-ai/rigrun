// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package memory

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

func TestR2_NotifyConversationIndexesQuicklyWithoutWaitingForInterval(t *testing.T) {
	store, err := chat.NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("chat store: %v", err)
	}
	vectors, err := NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("vector store: %v", err)
	}
	embed := NewEmbeddingServiceWithGenerator(&constEmbedder{}, DefaultEmbeddingConfig())

	idx, err := NewConversationIndexer(
		NewChatStoreSource(store),
		embed,
		vectors,
		IndexerConfig{
			Enabled:    true,
			Interval:   time.Hour, // simulate long periodic sweep (15m in prod)
			StartDelay: time.Hour, // periodic sweep has not run yet
			Debounce:   25 * time.Millisecond,
			BatchSize:  DefaultIndexBatch,
			ChunkChars: DefaultIndexChunkChars,
			StateDir:   t.TempDir(),
		},
	)
	if err != nil {
		t.Fatalf("NewConversationIndexer: %v", err)
	}
	defer idx.Stop()

	now := time.Now()
	conv := &chat.Conversation{
		ID:        "conv_r2_dog",
		UserID:    "user_1",
		Title:     "Pet note",
		CreatedAt: now,
		UpdatedAt: now,
	}
	msgs := []*chat.Message{
		{
			ID:             "m1",
			ConversationID: conv.ID,
			Role:           chat.RoleUser,
			Content:        chat.MessageContent{Type: "text", Text: "My dog is called Barnaby."},
			CreatedAt:      now,
		},
		{
			ID:             "m2",
			ConversationID: conv.ID,
			Role:           chat.RoleAssistant,
			Content:        chat.MessageContent{Type: "text", Text: "I've noted that your dog is called Barnaby."},
			CreatedAt:      now.Add(time.Second),
		},
	}
	if err := store.SaveConversation(conv, msgs); err != nil {
		t.Fatalf("SaveConversation: %v", err)
	}

	// Coalesce multiple rapid notifications (user save + assistant save).
	idx.NotifyConversation(conv.ID)
	idx.NotifyConversation(conv.ID)

	qEmb, err := embed.Embed(context.Background(), "dog called Barnaby")
	if err != nil {
		t.Fatalf("embed query: %v", err)
	}

	deadline := time.Now().Add(2 * time.Second)
	found := false
	for time.Now().Before(deadline) {
		opts := DefaultSearchOptions()
		opts.MinSimilarity = 0.01
		results, err := vectors.Search(qEmb, opts)
		if err == nil {
			for _, r := range results {
				if r.Record.ConversationID == conv.ID && strings.Contains(r.Record.Text, "Barnaby") {
					found = true
					break
				}
			}
		}
		if found {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !found {
		t.Fatalf("conversation was not indexed quickly after NotifyConversation (without waiting for periodic sweep)")
	}

	// Soft-delete the conversation and notify -> vectors must be purged promptly.
	deletedAt := time.Now()
	conv.DeletedAt = &deletedAt
	if err := store.SaveConversation(conv, msgs); err != nil {
		t.Fatalf("SaveConversation(soft delete): %v", err)
	}
	idx.NotifyConversation(conv.ID)

	deadline = time.Now().Add(2 * time.Second)
	purged := false
	for time.Now().Before(deadline) {
		opts := DefaultSearchOptions()
		opts.MinSimilarity = 0.01
		results, err := vectors.Search(qEmb, opts)
		if err == nil {
			stillThere := false
			for _, r := range results {
				if r.Record.ConversationID == conv.ID {
					stillThere = true
					break
				}
			}
			if !stillThere {
				purged = true
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !purged {
		t.Fatalf("soft-deleted conversation vectors were not purged after NotifyConversation")
	}
}
