// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"
	"errors"
	"strings"
	"testing"

	"golang.org/x/crypto/pbkdf2"
)

// These tests reference the v1/v2 envelope constants introduced with the fix, so
// they exist only against the new code by construction. The tests that must fail
// on the OLD code -- the interop round trip, the markings, the recovered
// assistant turn -- use nothing but the public API and live in
// export_interop_test.go and export_marking_test.go.

// ============================================================================
// ENVELOPE VERSIONING
// ============================================================================

// TestExportEncrypted_WritesV2WithIterationCount pins the wire format the
// desktop client mirrors.
func TestExportEncrypted_WritesV2WithIterationCount(t *testing.T) {
	t.Parallel()

	conv, messages := makeTestConversation()
	data, err := ExportEncrypted(conv, messages, "pw-for-the-envelope")
	if err != nil {
		t.Fatalf("ExportEncrypted failed: %v", err)
	}
	if data[0] != encryptedVersionV2 {
		t.Errorf("version byte = %#x, want %#x", data[0], encryptedVersionV2)
	}
	got := int(data[1])<<24 | int(data[2])<<16 | int(data[3])<<8 | int(data[4])
	if got != pbkdf2Iterations {
		t.Errorf("iteration count on the wire = %d, want %d", got, pbkdf2Iterations)
	}
	if data[0] == '{' {
		t.Error("encrypted export must not begin with '{': the import sniff would misroute it")
	}
}

// TestImportEncrypted_V1EnvelopeStillReadable makes sure raising the KDF cost
// did not orphan files written by earlier builds.
func TestImportEncrypted_V1EnvelopeStillReadable(t *testing.T) {
	t.Parallel()

	conv, messages := makeTestConversation()
	plaintext, err := ExportJSON(conv, messages)
	if err != nil {
		t.Fatalf("ExportJSON failed: %v", err)
	}
	v1 := buildV1Envelope(t, plaintext, "legacy-passphrase")

	imported, _, err := ImportEncrypted(v1, "legacy-passphrase")
	if err != nil {
		t.Fatalf("a v1 envelope no longer opens: %v", err)
	}
	if imported.ID != conv.ID {
		t.Errorf("id = %q, want %q", imported.ID, conv.ID)
	}
}

// buildV1Envelope produces the pre-v2 wire format by hand: version(1) ||
// salt(32) || nonce(12) || ciphertext, key derived at the old 100k cost. This is
// what shipped builds wrote, so it is what the reader still has to open.
func buildV1Envelope(t *testing.T, plaintext []byte, passphrase string) []byte {
	t.Helper()

	salt := make([]byte, pbkdf2SaltLen)
	nonce := make([]byte, gcmNonceLen)
	for i := range salt {
		salt[i] = byte(i)
	}
	for i := range nonce {
		nonce[i] = byte(0xA0 + i)
	}

	key := pbkdf2.Key([]byte(passphrase), salt, pbkdf2IterationsV1, aesKeyLen, sha256.New)
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatalf("aes.NewCipher: %v", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatalf("cipher.NewGCM: %v", err)
	}
	ciphertext := gcm.Seal(nil, nonce, plaintext, nil)

	out := make([]byte, 0, encryptedHeaderLenV1+len(ciphertext))
	out = append(out, encryptedVersionV1)
	out = append(out, salt...)
	out = append(out, nonce...)
	out = append(out, ciphertext...)
	return out
}

// TestImportEncrypted_RejectsAbsurdIterationCount: the count is attacker-supplied
// once it is on the wire, so it is bounded on read.
func TestImportEncrypted_RejectsAbsurdIterationCount(t *testing.T) {
	t.Parallel()

	conv, messages := makeTestConversation()
	data, err := ExportEncrypted(conv, messages, "pw")
	if err != nil {
		t.Fatalf("ExportEncrypted failed: %v", err)
	}

	for name, iter := range map[string]uint32{
		"too low":  1,
		"too high": 4_000_000_000,
	} {
		tampered := make([]byte, len(data))
		copy(tampered, data)
		tampered[1] = byte(iter >> 24)
		tampered[2] = byte(iter >> 16)
		tampered[3] = byte(iter >> 8)
		tampered[4] = byte(iter)

		_, _, err := ImportEncrypted(tampered, "pw")
		if !errors.Is(err, ErrInvalidEncryptedFormat) {
			t.Errorf("%s: err = %v, want ErrInvalidEncryptedFormat", name, err)
		}
		if err != nil && !strings.Contains(err.Error(), "iteration count") {
			t.Errorf("%s: error does not name the problem: %v", name, err)
		}
	}
}
