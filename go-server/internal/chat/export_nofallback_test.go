// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

// These tests reference ErrMissingClassification and recoverContent, which the
// fix introduces, so they exist only against the new code by construction. The
// tests that must fail on the OLD code use nothing but the public API and live
// in export_marking_test.go.

// ============================================================================
// NO FALLBACKS
// ============================================================================

// TestExport_RefusesUnmarkableConversation: a classification that cannot be
// determined stops the export. It does NOT become "unclassified" -- writing a
// marking onto content whose handling caveat is unknown is worse than writing
// no file at all.
func TestExport_RefusesUnmarkableConversation(t *testing.T) {
	t.Parallel()

	for _, classification := range []string{"", "probably fine", "UNCLASSIFIED"} {
		t.Run("classification="+classification, func(t *testing.T) {
			conv, messages := makeTestConversation()
			conv.Classification = classification

			if _, err := ExportJSON(conv, messages); !errors.Is(err, ErrMissingClassification) {
				t.Errorf("ExportJSON err = %v, want ErrMissingClassification", err)
			}
			if _, err := ExportMarkdown(conv, messages); !errors.Is(err, ErrMissingClassification) {
				t.Errorf("ExportMarkdown err = %v, want ErrMissingClassification", err)
			}
			if _, err := ExportEncrypted(conv, messages, "pw"); !errors.Is(err, ErrMissingClassification) {
				t.Errorf("ExportEncrypted err = %v, want ErrMissingClassification", err)
			}
		})
	}
}

// TestRecoverContent_LeavesRealContentAlone: recovery must not overwrite a turn
// that actually has content, and must not invent content where there is none.
func TestRecoverContent_LeavesRealContentAlone(t *testing.T) {
	t.Parallel()

	metadata := json.RawMessage(`{"thinking":"internal notes"}`)

	spoken := &Message{
		Role:     RoleAssistant,
		Content:  MessageContent{Type: "text", Text: "Forty-two pallets."},
		Metadata: metadata,
	}
	content, meta := recoverContent(spoken)
	if content.Text != "Forty-two pallets." {
		t.Errorf("content = %q, want the real reply", content.Text)
	}
	if strings.Contains(string(meta), "content_recovered_from") {
		t.Error("a turn with real content was marked as recovered")
	}

	silent := &Message{
		Role:    RoleAssistant,
		Content: MessageContent{Type: "text", Text: ""},
	}
	content, _ = recoverContent(silent)
	if content.Text != "" {
		t.Errorf("content = %q, want empty: there was nothing to recover", content.Text)
	}
}
