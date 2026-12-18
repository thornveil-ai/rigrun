// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/research"
)

func walkActivePath(conv *chat.Conversation, msgs []*chat.Message) []*chat.Message {
	byID := make(map[string]*chat.Message, len(msgs))
	for _, m := range msgs {
		byID[m.ID] = m
	}
	var path []*chat.Message
	cur := byID[conv.RootID]
	seen := make(map[string]bool)
	for cur != nil && !seen[cur.ID] {
		seen[cur.ID] = true
		path = append(path, cur)
		if cur.ActiveChildID == nil || *cur.ActiveChildID == "" {
			break
		}
		cur = byID[*cur.ActiveChildID]
	}
	return path
}

// TestV3_PersistResearchMessageAttachesUnderUserQuestionAndSetsTitle verifies V3:
// when Research completes on the server (including after the user switched
// chats), persistResearchMessage attaches the assistant message as a child of
// the user's question rather than conv.RootID (so the user's question stays on
// the active path instead of disappearing into an inactive branch), and updates
// a placeholder "New conversation" title to report.Title.
func TestV3_PersistResearchMessageAttachesUnderUserQuestionAndSetsTitle(t *testing.T) {
	store, err := chat.NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("chat.NewChatStoreWithDir: %v", err)
	}
	svc := chat.NewService(store)
	srv := NewServerWithConfig(0, ServerConfig{
		Auth:        NoAuthConfig(),
		ChatService: svc,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	const userID = "local"
	conv, err := svc.CreateConversation(userID, chat.CreateConversationRequest{
		Title: "New conversation",
		Model: "auto",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	query := "What are the main differences between LFP and NMC home batteries?"
	userMsg, err := svc.AddMessage(userID, conv.ID, chat.AddMessageRequest{
		Role:    chat.RoleUser,
		Content: chat.MessageContent{Type: "text", Text: query},
	})
	if err != nil {
		t.Fatalf("AddMessage(user): %v", err)
	}

	report := &research.Report{
		Title:       "LFP vs NMC Home Energy Storage",
		Content:     "# LFP vs NMC Home Energy Storage\n\nLFP offers longer cycle life [^cite:1].",
		SourceCount: 20,
		QueryCount:  10,
		TotalTime:   3 * time.Minute,
	}
	summary := "I completed my research on **LFP vs NMC Home Energy Storage**."

	srv.persistResearchMessage(userID, conv.ID, "resp-v3", query, summary, report)

	reloadedConv, msgs, err := svc.GetConversation(userID, conv.ID)
	if err != nil {
		t.Fatalf("GetConversation: %v", err)
	}

	path := walkActivePath(reloadedConv, msgs)
	var sawUser, sawAssistant bool
	var assistantMsg *chat.Message
	for _, m := range path {
		if m.ID == userMsg.ID && m.Role == chat.RoleUser {
			sawUser = true
		}
		if m.Role == chat.RoleAssistant {
			sawAssistant = true
			assistantMsg = m
		}
	}

	if !sawUser {
		t.Fatalf("V3: user question vanished from active path after persistResearchMessage (path len=%d)", len(path))
	}
	if !sawAssistant || assistantMsg == nil {
		t.Fatalf("V3: research assistant message missing from active path")
	}
	if assistantMsg.ParentID == nil || *assistantMsg.ParentID != userMsg.ID {
		gotParent := "<nil>"
		if assistantMsg.ParentID != nil {
			gotParent = *assistantMsg.ParentID
		}
		t.Errorf("V3: research assistant ParentID = %q, want userMsg.ID %q", gotParent, userMsg.ID)
	}
	if reloadedConv.Title != "LFP vs NMC Home Energy Storage" {
		t.Errorf("V3: conversation title = %q, want %q", reloadedConv.Title, "LFP vs NMC Home Energy Storage")
	}
}

// TestV3_PersistResearchMessagePreservesCustomTitle ensures a user-renamed
// conversation title is not overwritten when Research finishes.
func TestV3_PersistResearchMessagePreservesCustomTitle(t *testing.T) {
	store, err := chat.NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("chat.NewChatStoreWithDir: %v", err)
	}
	svc := chat.NewService(store)
	srv := NewServerWithConfig(0, ServerConfig{
		Auth:        NoAuthConfig(),
		ChatService: svc,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	const userID = "local"
	conv, err := svc.CreateConversation(userID, chat.CreateConversationRequest{
		Title: "Battery notes",
		Model: "auto",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	query := "Compare LFP and NMC"
	if _, err := svc.AddMessage(userID, conv.ID, chat.AddMessageRequest{
		Role:    chat.RoleUser,
		Content: chat.MessageContent{Type: "text", Text: query},
	}); err != nil {
		t.Fatalf("AddMessage(user): %v", err)
	}

	report := &research.Report{
		Title:   "LFP vs NMC Home Energy Storage",
		Content: "# Report\n\nBody [^cite:1].",
	}
	srv.persistResearchMessage(userID, conv.ID, "resp-v3-custom", query, "Summary", report)

	reloadedConv, _, err := svc.GetConversation(userID, conv.ID)
	if err != nil {
		t.Fatalf("GetConversation: %v", err)
	}
	if reloadedConv.Title != "Battery notes" {
		t.Errorf("V3: custom title was overwritten: got %q, want %q", reloadedConv.Title, "Battery notes")
	}
}

// TestV3_PersistResearchMessageBackfillsMissingUserMessage verifies that even
// if the client switched chats before the user-message POST landed, the user's
// question is persisted above the research answer so it is never lost.
func TestV3_PersistResearchMessageBackfillsMissingUserMessage(t *testing.T) {
	store, err := chat.NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("chat.NewChatStoreWithDir: %v", err)
	}
	svc := chat.NewService(store)
	srv := NewServerWithConfig(0, ServerConfig{
		Auth:        NoAuthConfig(),
		ChatService: svc,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	const userID = "local"
	conv, err := svc.CreateConversation(userID, chat.CreateConversationRequest{
		Title: "New conversation",
		Model: "auto",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	query := "Compare LFP and NMC batteries"
	report := &research.Report{
		Title:   "LFP vs NMC Comparison",
		Content: "# LFP vs NMC Comparison\n\nBody [^cite:1].",
	}
	srv.persistResearchMessage(userID, conv.ID, "resp-v3-backfill", query, "Summary", report)

	reloadedConv, msgs, err := svc.GetConversation(userID, conv.ID)
	if err != nil {
		t.Fatalf("GetConversation: %v", err)
	}
	path := walkActivePath(reloadedConv, msgs)
	var userText string
	var assistantParent string
	var userIDMsg string
	for _, m := range path {
		if m.Role == chat.RoleUser {
			userIDMsg = m.ID
			userText = m.Content.Text
		}
		if m.Role == chat.RoleAssistant && m.ParentID != nil {
			assistantParent = *m.ParentID
		}
	}
	if userText != query {
		t.Fatalf("V3: expected backfilled user message %q on active path, got %q", query, userText)
	}
	if assistantParent != userIDMsg {
		t.Errorf("V3: assistant ParentID = %q, want backfilled user message ID %q", assistantParent, userIDMsg)
	}
}

func TestBB8_ProvisionalResearchTitleUpgrade(t *testing.T) {
	query := "Compare SQLite WAL mode vs PostgreSQL for a local desktop assistant"
	if !isProvisionalResearchTitle("New conversation", query) {
		t.Error("expected untouched placeholder title to be upgradeable")
	}
	if !isProvisionalResearchTitle("Compare SQLite WAL mode vs PostgreSQL for a local\u2026", query) {
		t.Error("expected BB8 provisional prefix title to be upgradeable to report title")
	}
	if isProvisionalResearchTitle("My Custom Database Notes", query) {
		t.Error("expected manually renamed title NOT to be treated as provisional")
	}
}
