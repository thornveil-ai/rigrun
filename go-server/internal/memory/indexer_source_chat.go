// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package memory

import (
	"errors"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// ChatStoreSource reads the server's conversation history — ~/.rigrun/chat,
// the store behind /api/v1/conversations — for the conversation indexer.
//
// It goes through ChatStore.ScanLive rather than walking the directory itself
// for two reasons that are not stylistic. Conversations are sealed with
// AES-256-GCM under an `ENC:` prefix, so a reader that opens the files
// directly gets ciphertext; and soft-deleted conversations live in the same
// directory as live ones, so a reader that does not consult DeletedAt would
// make 1,428 of this machine's 1,555 conversations — every one of them
// deleted by the user — searchable again.
type ChatStoreSource struct {
	store *chat.ChatStore

	// TextOnly restricts indexing to text messages. Tool calls and image
	// payloads are not prose and embed as noise.
	TextOnly bool
}

// NewChatStoreSource wraps a chat store as an indexer source.
func NewChatStoreSource(store *chat.ChatStore) *ChatStoreSource {
	return &ChatStoreSource{store: store, TextOnly: true}
}

// Name identifies this source.
func (c *ChatStoreSource) Name() string { return "chat-store" }

// Scan yields every live conversation in the store.
func (c *ChatStoreSource) Scan(fn func(SourceConversation) error) (SourceStats, error) {
	var stats SourceStats
	if c == nil || c.store == nil {
		return stats, ErrIndexerNotConfigured
	}

	scan, err := c.store.ScanLive(func(lc chat.LiveConversation) error {
		conv := lc.Conversation

		out := SourceConversation{
			ID:        conv.ID,
			UserID:    conv.UserID,
			Title:     conv.Title,
			UpdatedAt: conv.UpdatedAt,
			Messages:  make([]SourceMessage, 0, len(lc.Messages)),
		}
		for _, m := range lc.Messages {
			if m == nil {
				continue
			}
			if c.TextOnly && m.Content.Type != "text" {
				continue
			}
			if m.Content.Text == "" {
				continue
			}
			out.Messages = append(out.Messages, SourceMessage{
				ID:   m.ID,
				Role: string(m.Role),
				Text: m.Content.Text,
			})
		}
		return fn(out)
	})

	stats.Total = scan.Files
	stats.Live = scan.Live
	stats.SoftDeleted = scan.SoftDeleted
	stats.Unreadable = scan.Unreadable
	return stats, err
}

// Get loads a single live conversation by ID for fast on-save indexing.
// Returns (zero, false, nil) when the conversation does not exist or is
// soft-deleted so soft-deleted records are never indexed.
func (c *ChatStoreSource) Get(conversationID string) (SourceConversation, bool, error) {
	if c == nil || c.store == nil {
		return SourceConversation{}, false, ErrIndexerNotConfigured
	}
	conv, msgs, err := c.store.LoadConversation(conversationID)
	if err != nil {
		if errors.Is(err, chat.ErrConversationNotFound) {
			return SourceConversation{}, false, nil
		}
		return SourceConversation{}, false, err
	}
	if conv == nil || conv.DeletedAt != nil {
		return SourceConversation{}, false, nil
	}

	out := SourceConversation{
		ID:        conv.ID,
		UserID:    conv.UserID,
		Title:     conv.Title,
		UpdatedAt: conv.UpdatedAt,
		Messages:  make([]SourceMessage, 0, len(msgs)),
	}
	for _, m := range msgs {
		if m == nil {
			continue
		}
		if c.TextOnly && m.Content.Type != "text" {
			continue
		}
		if m.Content.Text == "" {
			continue
		}
		out.Messages = append(out.Messages, SourceMessage{
			ID:   m.ID,
			Role: string(m.Role),
			Text: m.Content.Text,
		})
	}
	return out, true, nil
}
