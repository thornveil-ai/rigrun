// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"reflect"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// FINISH.md P3-183: "Worth auditing the whole adapter against both structs
// rather than adding one field."
//
// This is that audit, executable. chatToStored had lost Classification (P0-111)
// and ProjectID (P3-183) by the same route -- both were found by someone who
// happened to be editing a NEIGHBOURING field -- so the next missing one would
// have been found the same accidental way. A conversion written by hand against
// a struct that keeps growing needs a check that grows with the struct.
//
// The test populates every field of chat.Conversation with a distinguishable
// non-zero value, converts, and asserts that no field of
// storage.StoredConversation came out zero except the ones on the allowlist
// below. Adding a field to StoredConversation without mapping it therefore
// FAILS here, naming the field, instead of shipping as a silent drop.

// storedFieldsWithNoChatSource are the StoredConversation fields that
// deliberately have nothing to map FROM, each with the reason.
//
// This is an allowlist, not a skip list: adding a name here is a deliberate
// statement that chat.Conversation cannot supply the field, and is meant to be
// harder than mapping it.
var storedFieldsWithNoChatSource = map[string]string{
	// Legacy-store concept. chat.Conversation has no equivalent and nothing
	// reads it on the chat-backed path.
	"Mentions": "no counterpart on chat.Conversation",
	// Pin ORDER (an int) is distinct from Pinned (a bool). The chat store
	// records only the boolean, so an ordering cannot be invented here.
	"PinOrder": "chat.Conversation records Pinned but not an ordering",
}

func TestChatToStoredCarriesEveryStorageField(t *testing.T) {
	now := time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC)
	deleted := now.Add(time.Hour)
	folder := "folder_abc"
	project := "proj_xyz"

	conv := &chat.Conversation{
		ID:             "conv_1",
		UserID:         "user_1",
		Title:          "a title",
		Model:          "a-model",
		SystemPrompt:   "a prompt",
		Classification: "secret",
		FolderID:       &folder,
		ProjectID:      &project,
		Pinned:         true,
		Archived:       true,
		DeletedAt:      &deleted,
		Tags:           []string{"t"},
		CreatedAt:      now,
		UpdatedAt:      now,
		MessageCount:   1,
		TotalTokens:    42,
		TotalCost:      3.5,
		RootID:         "msg_root",
	}
	msgs := []*chat.Message{{
		ID:             "msg_1",
		ConversationID: "conv_1",
		Role:           chat.RoleUser,
		Content:        chat.MessageContent{Type: "text", Text: "hello"},
		CreatedAt:      now,
	}}

	got := chatToStored(conv, msgs)
	if got == nil {
		t.Fatal("chatToStored returned nil for a non-nil conversation")
	}

	v := reflect.ValueOf(*got)
	typ := v.Type()
	for i := 0; i < typ.NumField(); i++ {
		f := typ.Field(i)
		if reason, ok := storedFieldsWithNoChatSource[f.Name]; ok {
			if !v.Field(i).IsZero() {
				t.Errorf("storage.StoredConversation.%s is on the no-source allowlist (%q) but chatToStored populated it; remove it from the allowlist", f.Name, reason)
			}
			continue
		}
		if v.Field(i).IsZero() {
			t.Errorf("storage.StoredConversation.%s was NOT populated by chatToStored -- every source field above is non-zero, so this field is being dropped on every /v1 read. Map it, or add it to storedFieldsWithNoChatSource with a reason.", f.Name)
		}
	}
}

// The same audit for the list projection. chat.ConversationMeta is a SMALLER
// struct than storage.ConversationMeta, so this one is allowed a longer
// allowlist -- but each entry still has to say why, and a field that gains a
// source on the chat side will fail here until it is mapped.
var storedMetaFieldsWithNoChatSource = map[string]string{
	"Mentions":  "no counterpart on chat.ConversationMeta",
	"PinOrder":  "chat.ConversationMeta records Pinned but not an ordering",
	"DeletedAt": "chat.ConversationMeta has no DeletedAt; the list excludes deleted rows",
	"Tags":      "chat.ConversationMeta carries no Tags field",
}

func TestChatMetaToStoredMetaCarriesEveryStorageField(t *testing.T) {
	now := time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC)
	folder := "folder_work"
	project := "proj_xyz"

	meta := chat.ConversationMeta{
		ID:             "conv_1",
		Title:          "a title",
		Model:          "a-model",
		Preview:        "hello",
		Classification: "secret",
		Pinned:         true,
		Archived:       true,
		FolderID:       &folder,
		ProjectID:      &project,
		MessageCount:   1,
		TotalTokens:    42,
		TotalCost:      3.5,
		CreatedAt:      now,
		UpdatedAt:      now,
	}

	v := reflect.ValueOf(chatMetaToStoredMeta(meta))
	typ := v.Type()
	for i := 0; i < typ.NumField(); i++ {
		f := typ.Field(i)
		if reason, ok := storedMetaFieldsWithNoChatSource[f.Name]; ok {
			if !v.Field(i).IsZero() {
				t.Errorf("storage.ConversationMeta.%s is on the no-source allowlist (%q) but chatMetaToStoredMeta populated it; remove it from the allowlist", f.Name, reason)
			}
			continue
		}
		if v.Field(i).IsZero() {
			t.Errorf("storage.ConversationMeta.%s was NOT populated by chatMetaToStoredMeta. Map it, or add it to storedMetaFieldsWithNoChatSource with a reason.", f.Name)
		}
	}
}
