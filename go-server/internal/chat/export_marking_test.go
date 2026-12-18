// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// ============================================================================
// FINISH.md P0-107 -- the one ceremony the product performs for CUI produced a
// file with no CUI marking on it.
//
// `classification` appeared in the export module only as an import of the CHECK
// function: the code verified you were ALLOWED to export and then wrote a file
// with nothing on it saying what it was. JSON carried the field; Markdown --
// the format a human actually reads -- carried nothing at all.
// ============================================================================

func TestExportMarkdown_CarriesClassificationBanner(t *testing.T) {
	t.Parallel()

	cases := map[string]string{
		"unclassified": "UNCLASSIFIED",
		"cui":          "CUI",
		"confidential": "CONFIDENTIAL",
		"secret":       "SECRET",
		"top_secret":   "TOP SECRET",
	}

	for stored, banner := range cases {
		t.Run(stored, func(t *testing.T) {
			conv, messages := makeTestConversation()
			conv.Classification = stored

			md, err := ExportMarkdown(conv, messages)
			if err != nil {
				t.Fatalf("ExportMarkdown failed: %v", err)
			}

			var lines []string
			for _, l := range strings.Split(md, "\n") {
				if strings.TrimSpace(l) != "" {
					lines = append(lines, strings.TrimSpace(l))
				}
			}
			if len(lines) < 2 {
				t.Fatalf("markdown too short to be marked: %q", md)
			}
			if lines[0] != banner {
				t.Errorf("first line = %q, want the banner %q", lines[0], banner)
			}
			if lines[len(lines)-1] != banner {
				t.Errorf("last line = %q, want the banner %q", lines[len(lines)-1], banner)
			}
			if !strings.Contains(md, "**Classification:** "+banner) {
				t.Errorf("markdown header does not name the classification:\n%s", md)
			}
		})
	}
}

func TestExportJSON_CarriesClassification(t *testing.T) {
	t.Parallel()

	conv, messages := makeTestConversation()
	conv.Classification = "cui"

	data, err := ExportJSON(conv, messages)
	if err != nil {
		t.Fatalf("ExportJSON failed: %v", err)
	}
	var envelope ExportEnvelope
	if err := json.Unmarshal(data, &envelope); err != nil {
		t.Fatalf("export is not valid JSON: %v", err)
	}
	if envelope.Conversation.Classification != "cui" {
		t.Errorf("classification = %q, want %q", envelope.Conversation.Classification, "cui")
	}
}

func TestExportEncrypted_CarriesClassification(t *testing.T) {
	t.Parallel()

	conv, messages := makeTestConversation()
	conv.Classification = "cui"

	data, err := ExportEncrypted(conv, messages, "a-passphrase")
	if err != nil {
		t.Fatalf("ExportEncrypted failed: %v", err)
	}
	imported, _, err := ImportEncrypted(data, "a-passphrase")
	if err != nil {
		t.Fatalf("ImportEncrypted failed: %v", err)
	}
	if imported.Classification != "cui" {
		t.Errorf("classification = %q, want %q", imported.Classification, "cui")
	}
}

// ============================================================================
// P0-107 (second half) -- the silent assistant
//
// An assistant turn exported as "content": "" because the entire reply lived in
// metadata.thinking, which no export path read. The file showed an assistant
// that said nothing.
// ============================================================================

// makeThinkingOnlyConversation builds the shape a native-thinking model
// actually persists: empty text content, whole reply in metadata.thinking.
func makeThinkingOnlyConversation(t *testing.T) (*Conversation, []*Message, string) {
	t.Helper()

	const reply = "The whole reply lived in the reasoning channel."
	now := time.Date(2026, 8, 1, 10, 0, 0, 0, time.UTC)
	rootID := "msg_root"
	userID := "msg_user"
	asstID := "msg_asst"

	conv := &Conversation{
		ID:             "conv_thinking_only",
		UserID:         "user_alice",
		Title:          "Thinking Only",
		Model:          "gemma4:e4b",
		Classification: "cui",
		CreatedAt:      now,
		UpdatedAt:      now,
		RootID:         rootID,
	}

	metadata, err := json.Marshal(map[string]any{
		"thinking":             reply,
		"thinking_duration_ms": 4200,
	})
	if err != nil {
		t.Fatalf("marshal metadata: %v", err)
	}

	messages := []*Message{
		{
			ID:             rootID,
			ConversationID: conv.ID,
			Role:           RoleSystem,
			Content:        MessageContent{Type: "text", Text: "You are a helpful assistant."},
			CreatedAt:      now,
			Status:         StatusDelivered,
			ActiveChildID:  &userID,
		},
		{
			ID:             userID,
			ConversationID: conv.ID,
			ParentID:       &rootID,
			Role:           RoleUser,
			Content:        MessageContent{Type: "text", Text: "How many pallets fit on the pier?"},
			CreatedAt:      now.Add(time.Minute),
			Status:         StatusDelivered,
			ActiveChildID:  &asstID,
		},
		{
			ID:             asstID,
			ConversationID: conv.ID,
			ParentID:       &userID,
			Role:           RoleAssistant,
			Content:        MessageContent{Type: "text", Text: ""},
			Metadata:       metadata,
			CreatedAt:      now.Add(2 * time.Minute),
			Status:         StatusDelivered,
		},
	}

	return conv, messages, reply
}

func TestExportJSON_RecoversThinkingOnlyAssistantTurn(t *testing.T) {
	t.Parallel()

	conv, messages, reply := makeThinkingOnlyConversation(t)

	data, err := ExportJSON(conv, messages)
	if err != nil {
		t.Fatalf("ExportJSON failed: %v", err)
	}

	_, imported, err := ImportJSON(data)
	if err != nil {
		t.Fatalf("ImportJSON failed: %v", err)
	}

	var assistant *Message
	for _, m := range imported {
		if m.Role == RoleAssistant {
			assistant = m
			break
		}
	}
	if assistant == nil {
		t.Fatal("no assistant message in the export")
	}
	if assistant.Content.Text == "" {
		t.Fatal(`assistant exported as "": the file still shows an assistant that said nothing`)
	}
	if assistant.Content.Text != reply {
		t.Errorf("assistant content = %q, want %q", assistant.Content.Text, reply)
	}

	// The recovery is recorded, not hidden: the file never passes reasoning off
	// as a reply without saying so.
	if !strings.Contains(string(data), `"content_recovered_from": "metadata.thinking"`) {
		t.Error("export does not record where the recovered content came from")
	}
}

func TestExportMarkdown_RecoversThinkingOnlyAssistantTurn(t *testing.T) {
	t.Parallel()

	conv, messages, reply := makeThinkingOnlyConversation(t)

	md, err := ExportMarkdown(conv, messages)
	if err != nil {
		t.Fatalf("ExportMarkdown failed: %v", err)
	}
	if !strings.Contains(md, reply) {
		t.Errorf("markdown does not contain the reply:\n%s", md)
	}
	if !strings.Contains(md, "recovered from the model's reasoning channel") {
		t.Errorf("markdown does not say the content was recovered:\n%s", md)
	}
}
