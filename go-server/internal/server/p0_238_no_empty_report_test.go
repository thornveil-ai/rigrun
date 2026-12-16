// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/research"
)

// P0-238. The server's own log settled where the zero-byte report died:
//
//	[research-handler] persisted research report to conversation conv_... (0 chars markdown)
//
// That log line is written by persistResearchMessage, and the message it stores
// says "Click the report panel on the right to read the full analysis." So the
// product wrote a durable instruction to read something it had just decided was
// empty.
//
// This is the round-trip: persist, then reload the conversation and look. A
// completion message may exist only if the artefact it names exists.
func setupResearchPersistServer(t *testing.T) (*Server, string) {
	t.Helper()
	chatDir := filepath.Join(t.TempDir(), "chat")
	chatStore, err := chat.NewChatStoreWithDir(chatDir)
	if err != nil {
		t.Fatalf("chat store: %v", err)
	}
	s := NewServer(0)
	s.chatService = chat.NewService(chatStore)

	now := time.Now()
	conv := &chat.Conversation{
		ID:             "conv_p0238",
		UserID:         testArtifactUser,
		Title:          "Research",
		Model:          "gemma4:e4b",
		Classification: "unclassified",
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	if err := chatStore.SaveConversation(conv, nil); err != nil {
		t.Fatalf("save conversation: %v", err)
	}
	return s, conv.ID
}

func TestPersistResearchMessageRefusesAZeroCharReport(t *testing.T) {
	s, convID := setupResearchPersistServer(t)

	empty := &research.Report{
		Title:       "Some Topic",
		Content:     "", // exactly the field that logged "(0 chars markdown)"
		SourceCount: 157,
		QueryCount:  25,
		TotalTime:   12 * time.Minute,
	}
	summary := "I completed my research on **Some Topic** and found 157 sources across 25 search queries in 12m 00s. Click the report panel on the right to read the full analysis."

	s.persistResearchMessage(testArtifactUser, convID, "res_1", "some topic", summary, empty)

	_, msgs, err := s.chatService.GetConversation(testArtifactUser, convID)
	if err != nil {
		t.Fatalf("reload conversation: %v", err)
	}
	for _, m := range msgs {
		if strings.Contains(m.Content.Text, "Click the report panel") {
			t.Fatalf("a zero-char report was persisted with a message telling the user to go read it: %q", m.Content.Text)
		}
	}
	if len(msgs) != 0 {
		t.Fatalf("expected no messages stored for an empty report, got %d", len(msgs))
	}
}

// The same call with a real report still stores it — the guard refuses empties,
// it does not break persistence.
func TestPersistResearchMessageStoresARealReport(t *testing.T) {
	s, convID := setupResearchPersistServer(t)

	full := &research.Report{
		Title:       "Some Topic",
		Content:     "# Some Topic\n\nA real paragraph of findings that the user can actually read.",
		SourceCount: 157,
		QueryCount:  25,
		TotalTime:   12 * time.Minute,
	}
	s.persistResearchMessage(testArtifactUser, convID, "res_2", "some topic", "Click the report panel on the right to read the full analysis.", full)

	_, msgs, err := s.chatService.GetConversation(testArtifactUser, convID)
	if err != nil {
		t.Fatalf("reload conversation: %v", err)
	}
	if len(msgs) != 1 {
		t.Fatalf("expected the real report to be persisted, got %d messages", len(msgs))
	}
	if !strings.Contains(string(msgs[0].Metadata), "reportMarkdown") {
		t.Fatalf("persisted message carries no reportMarkdown: %s", string(msgs[0].Metadata))
	}
}
