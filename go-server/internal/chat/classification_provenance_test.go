// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"encoding/json"
	"strings"
	"testing"
)

// Phase 0.5 tests: Message.Classification optional provenance.
//
// Conversation.Classification remains the enforcement ceiling. The new
// Message.Classification field is OPTIONAL provenance — nil means "inherit
// from conversation" (the default for every message). Set explicitly when
// a human attests that a specific message contributed a higher classification.

func TestMessage_Classification_NilByDefault(t *testing.T) {
	// A freshly-constructed Message should have nil Classification —
	// inheriting from the parent conversation per the field's semantics.
	m := Message{
		ID:             "msg_1",
		ConversationID: "conv_1",
		Role:           RoleUser,
	}
	if m.Classification != nil {
		t.Errorf("default Message.Classification should be nil, got %v", m.Classification)
	}
}

func TestMessage_Classification_JSONOmittedWhenNil(t *testing.T) {
	// When Classification is nil, the JSON output must not contain the
	// "classification" key — backward-compatible with existing stored
	// messages that predate the field.
	m := Message{
		ID:             "msg_1",
		ConversationID: "conv_1",
		Role:           RoleUser,
	}
	buf, err := json.Marshal(m)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if strings.Contains(string(buf), "classification") {
		t.Errorf("nil Classification should be omitted via omitempty, got %s", buf)
	}
}

func TestMessage_Classification_JSONIncludedWhenSet(t *testing.T) {
	classification := "cui"
	m := Message{
		ID:             "msg_1",
		ConversationID: "conv_1",
		Role:           RoleUser,
		Classification: &classification,
	}
	buf, err := json.Marshal(m)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if !strings.Contains(string(buf), `"classification":"cui"`) {
		t.Errorf("explicit Classification should appear in JSON, got %s", buf)
	}
}

func TestMessage_Classification_RoundTripPreservesValue(t *testing.T) {
	classification := "secret"
	original := Message{
		ID:             "msg_1",
		ConversationID: "conv_1",
		Role:           RoleUser,
		Classification: &classification,
	}
	buf, err := json.Marshal(original)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var roundtripped Message
	if err := json.Unmarshal(buf, &roundtripped); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if roundtripped.Classification == nil {
		t.Fatalf("classification dropped in round-trip")
	}
	if *roundtripped.Classification != "secret" {
		t.Errorf("classification = %q, want %q", *roundtripped.Classification, "secret")
	}
}

func TestMessage_Classification_BackwardCompat_NoFieldUnmarshalsToNil(t *testing.T) {
	// A historical stored message has no "classification" key. Unmarshaling
	// it must leave the field nil — inheriting from conversation per the
	// field's semantics.
	in := `{
		"id":"msg_1",
		"conversation_id":"conv_1",
		"parent_id":null,
		"role":"user",
		"content":{"type":"text","text":"hi"},
		"created_at":"2026-01-01T00:00:00Z",
		"status":"delivered"
	}`
	var m Message
	if err := json.Unmarshal([]byte(in), &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if m.Classification != nil {
		t.Errorf("missing classification should unmarshal to nil, got %v", *m.Classification)
	}
}

// EffectiveClassification is a small helper documenting the inheritance
// rule for readers. If Phase 0.5 grows to need server-side enforcement
// (e.g., "the high-water mark is MAX(conversation, all messages, all
// artifacts)"), this is where that rule should land.

func effectiveClassification(m *Message, convClassification string) string {
	if m.Classification != nil && *m.Classification != "" {
		return *m.Classification
	}
	return convClassification
}

func TestEffectiveClassification_NilInheritsFromConversation(t *testing.T) {
	m := &Message{}
	got := effectiveClassification(m, "cui")
	if got != "cui" {
		t.Errorf("effective classification = %q, want %q", got, "cui")
	}
}

func TestEffectiveClassification_ExplicitOverridesInheritance(t *testing.T) {
	c := "secret"
	m := &Message{Classification: &c}
	got := effectiveClassification(m, "cui")
	if got != "secret" {
		t.Errorf("effective classification = %q, want %q (explicit should win)", got, "secret")
	}
}
