// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// ============================================================================
// FINISH.md P0-101 -- the encrypted export must be readable by the product that
// wrote it.
//
// The desktop client writes the encrypted export itself (Web Crypto, in
// features/sidebar/export-utils.ts). Before this fix it wrote a bespoke JSON
// envelope that appeared at exactly one line in the repository -- the writer --
// and the server's importer, which sniffs encrypted-vs-plain on the first byte
// being '{', routed it to the plaintext path where it died. The dialog REQUIRES
// a passphrase for CUI, so the one class of content the product insists on
// protecting was the one class it rendered permanently unreadable.
//
// The fixture read here is REGENERATED on every run of the desktop suite by
// apps/desktop/src/features/sidebar/__tests__/export-roundtrip.test.tsx, from
// bytes captured off the real Download button. It is the only evidence that the
// two languages agree; a same-language round trip cannot show it.
// ============================================================================

// desktopFixtureMeta is the sidecar the desktop test writes alongside the
// envelope: the desktop's own statement of what the file contains, so this test
// asserts against that rather than against a copy kept here that could drift.
type desktopFixtureMeta struct {
	Passphrase         string `json:"passphrase"`
	ConversationID     string `json:"conversation_id"`
	Title              string `json:"title"`
	Classification     string `json:"classification"`
	AssistantMessageID string `json:"assistant_message_id"`
	AssistantText      string `json:"assistant_text"`
	EnvelopeVersion    int    `json:"envelope_version"`
	PBKDF2Iterations   int    `json:"pbkdf2_iterations"`
	SchemaVersion      string `json:"schema_version"`
}

// desktopFixture loads the desktop-written envelope and its sidecar.
func desktopFixture(t *testing.T) (envelope []byte, meta desktopFixtureMeta) {
	t.Helper()

	dir := "testdata"
	binPath := filepath.Join(dir, "desktop-encrypted-export.bin")
	jsonPath := filepath.Join(dir, "desktop-encrypted-export.json")

	envelope, err := os.ReadFile(binPath)
	if err != nil {
		t.Fatalf("desktop interop fixture missing (%v).\n"+
			"Regenerate it by running the desktop suite:\n"+
			"  cd rigrun-desktop && npx vitest run apps/desktop/src/features/sidebar/__tests__/export-roundtrip.test.tsx",
			err)
	}
	raw, err := os.ReadFile(jsonPath)
	if err != nil {
		t.Fatalf("desktop interop sidecar missing: %v", err)
	}
	if err := json.Unmarshal(raw, &meta); err != nil {
		t.Fatalf("desktop interop sidecar is not valid JSON: %v", err)
	}
	return envelope, meta
}

// TestImportEncrypted_DesktopClientEnvelope proves the server reads what the
// desktop wrote: same wire format, same KDF parameters, same schema inside.
func TestImportEncrypted_DesktopClientEnvelope(t *testing.T) {
	t.Parallel()

	envelope, meta := desktopFixture(t)

	// The server's import handler sniffs on the first byte. A file that begins
	// with '{' is routed to the plaintext importer -- which is exactly how the
	// old client envelope was destroyed.
	if envelope[0] == '{' {
		t.Fatalf("desktop envelope starts with '{'; the server importer would route it to the plaintext path")
	}

	conv, messages, err := ImportEncrypted(envelope, meta.Passphrase)
	if err != nil {
		t.Fatalf("server could not read the desktop's encrypted export: %v", err)
	}

	if conv.ID != meta.ConversationID {
		t.Errorf("id = %q, want %q", conv.ID, meta.ConversationID)
	}
	if conv.Title != meta.Title {
		t.Errorf("title = %q, want %q", conv.Title, meta.Title)
	}
	// P0-107: the marking survived the round trip.
	if conv.Classification != meta.Classification {
		t.Errorf("classification = %q, want %q", conv.Classification, meta.Classification)
	}
	// The envelope header is the contract both sides implement; the sidecar is
	// what the desktop says it wrote.
	if int(envelope[0]) != meta.EnvelopeVersion {
		t.Errorf("envelope version byte = %d, desktop says %d", envelope[0], meta.EnvelopeVersion)
	}
	if meta.SchemaVersion != ExportSchemaVersion {
		t.Errorf("desktop schema version = %q, server expects %q", meta.SchemaVersion, ExportSchemaVersion)
	}

	// A classification the store would reject is not a marking, it is a string.
	if err := ValidateClassification(conv.Classification); err != nil {
		t.Errorf("desktop wrote a classification the server rejects: %v", err)
	}

	// P0-107: the assistant turn whose whole reply lived in metadata.thinking
	// is not empty in the file.
	var assistant *Message
	for _, m := range messages {
		if m.ID == meta.AssistantMessageID {
			assistant = m
			break
		}
	}
	if assistant == nil {
		t.Fatalf("assistant message %q missing from the imported conversation", meta.AssistantMessageID)
	}
	if assistant.Content.Text != meta.AssistantText {
		t.Errorf("assistant content = %q, want %q", assistant.Content.Text, meta.AssistantText)
	}
	if assistant.Content.Text == "" {
		t.Error("assistant turn imported as empty: the export still shows an assistant that said nothing")
	}
}

// TestImportEncrypted_DesktopEnvelopeWrongPassphrase confirms the interop path
// fails the same way the native one does -- one error, no guess about whether
// the passphrase or the file was wrong.
func TestImportEncrypted_DesktopEnvelopeWrongPassphrase(t *testing.T) {
	t.Parallel()

	envelope, _ := desktopFixture(t)
	_, _, err := ImportEncrypted(envelope, "not the passphrase")
	if !errors.Is(err, ErrDecryptionFailed) {
		t.Fatalf("err = %v, want ErrDecryptionFailed", err)
	}
}
