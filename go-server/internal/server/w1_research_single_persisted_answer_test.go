// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/research"
)

// W1: A completed Research run must leave strictly ONE persisted assistant
// message under the user's question (carrying the full metadata.research card),
// never two sibling assistant messages ("2 / 2").
func TestW1_PersistResearchMessageReturnsIDAndIsIdempotentPerResponseID(t *testing.T) {
	store, err := chat.NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("NewChatStoreWithDir: %v", err)
	}
	svc := chat.NewService(store)
	s := &Server{chatService: svc}

	conv, err := svc.CreateConversation("user-w1", chat.CreateConversationRequest{
		Title: "New conversation",
		Model: "auto",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	userMsg, err := svc.AddMessage("user-w1", conv.ID, chat.AddMessageRequest{
		Role:    chat.RoleUser,
		Content: chat.MessageContent{Type: "text", Text: "Compare heat pumps and gas furnaces"},
	})
	if err != nil {
		t.Fatalf("AddMessage(user): %v", err)
	}

	report := &research.Report{
		Title:       "Heat Pumps vs. Gas Furnaces",
		Content:     "## Heat Pumps vs. Gas Furnaces\n\nDetailed comparison [^cite:1].",
		SourceCount: 50,
		QueryCount:  20,
		Sources: []research.Source{
			{ID: 1, Title: "DOE Guide", URL: "https://energy.gov/heat-pumps", Domain: "energy.gov"},
		},
	}
	summary := "Research complete (50 sources, 6m 24s). Click the report panel on the right to read the full analysis."

	firstID := s.persistResearchMessage("user-w1", conv.ID, "res_w1_dup", "Compare heat pumps and gas furnaces", summary, report)
	if firstID == "" {
		t.Fatal("persistResearchMessage returned empty message ID")
	}

	// Calling persistResearchMessage a second time for the same responseID must
	// not create a second sibling assistant message.
	secondID := s.persistResearchMessage("user-w1", conv.ID, "res_w1_dup", "Compare heat pumps and gas furnaces", summary, report)
	if secondID != firstID {
		t.Errorf("second persistResearchMessage returned %q, want existing %q", secondID, firstID)
	}

	_, msgs, err := svc.GetConversation("user-w1", conv.ID)
	if err != nil {
		t.Fatalf("GetConversation: %v", err)
	}

	var assistantSiblings []*chat.Message
	for _, m := range msgs {
		if m.Role == chat.RoleAssistant && m.ParentID != nil && *m.ParentID == userMsg.ID {
			assistantSiblings = append(assistantSiblings, m)
		}
	}
	if len(assistantSiblings) != 1 {
		t.Fatalf("found %d sibling assistant messages under user turn %s, want strictly 1 (no 2/2 duplicate branch)", len(assistantSiblings), userMsg.ID)
	}

	var meta struct {
		Research struct {
			Phase          string `json:"phase"`
			ReportMarkdown string `json:"reportMarkdown"`
			ResponseID     string `json:"responseId"`
		} `json:"research"`
	}
	if err := json.Unmarshal(assistantSiblings[0].Metadata, &meta); err != nil {
		t.Fatalf("unmarshal assistant metadata: %v", err)
	}
	if meta.Research.Phase != "complete" || !strings.Contains(meta.Research.ReportMarkdown, "Detailed comparison") {
		t.Errorf("assistant message missing report card metadata: %+v", meta.Research)
	}
	if meta.Research.ResponseID != "res_w1_dup" {
		t.Errorf("responseId = %q, want %q", meta.Research.ResponseID, "res_w1_dup")
	}
}
