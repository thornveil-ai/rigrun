// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package auth

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	auditfile "github.com/thornveil-ai/rigrun/internal/security/audit"
)

// P1-30. auth/apikeys.json must be owner-only the moment it is written.
//
// The store wrote its state with os.WriteFile(..., 0600) and stopped there.
// That argument is not the control it looks like:
//
//   - it applies only when the file is CREATED, and only after the umask;
//   - on Windows Go maps it onto the read-only attribute and nothing else, so
//     the real access control -- the NTFS DACL -- is inherited from whatever
//     directory the file happens to land in.
//
// Nothing else covered the gap either. security.RigrunSecretNames, the list the
// startup sweep walks, does not contain "auth/apikeys.json" or the HMAC key
// beside it, so a key minted between two starts stayed at whatever the parent
// directory handed out until someone noticed.
//
// These tests assert with auditfile.VerifyFileSecurity / VerifyDirSecurity --
// the same read-back the rest of the codebase uses -- rather than with a mode
// comparison, because a mode comparison on Windows is a comparison of a
// constant and passes for a world-readable file.

// hostileStore builds a store whose parent directory has deliberately been left
// wide open, which is the state a real machine is in: ~/.rigrun/auth may have
// been created months ago by an older build under a umask of 022.
func hostileStore(t *testing.T) (*APIKeyStore, string, string) {
	t.Helper()

	root := t.TempDir()
	dir := filepath.Join(root, "auth")
	if err := os.MkdirAll(dir, 0777); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	// os.MkdirAll on an existing directory returns nil having changed nothing,
	// so a later MkdirAll(dir, 0700) will NOT tighten this. That is the defect.
	if err := os.Chmod(dir, 0777); err != nil {
		t.Fatalf("Chmod: %v", err)
	}

	storePath := filepath.Join(dir, "apikeys.json")
	authAudit, _ := newTestAuthAudit(t)
	store, err := OpenAPIKeyStore(storePath, authAudit)
	if err != nil {
		t.Fatalf("OpenAPIKeyStore: %v", err)
	}
	return store, storePath, dir
}

// TestAPIKeyStoreIsOwnerOnlyImmediatelyAfterWrite is the ledger item for the
// key store: create a key, then look at the bytes on disk before anything else
// gets a chance to sweep them.
func TestAPIKeyStoreIsOwnerOnlyImmediatelyAfterWrite(t *testing.T) {
	store, storePath, dir := hostileStore(t)

	if _, err := store.CreateKey("user-1", "test-key", []string{"read"}, time.Now().Add(time.Hour)); err != nil {
		t.Fatalf("CreateKey: %v", err)
	}

	if _, err := os.Stat(storePath); err != nil {
		t.Fatalf("the store was not written at all: %v", err)
	}

	if err := auditfile.VerifyFileSecurity(storePath); err != nil {
		t.Fatalf("apikeys.json is readable by principals other than its owner immediately after being written: %v", err)
	}
	if err := auditfile.VerifyDirSecurity(dir); err != nil {
		t.Fatalf("the directory holding apikeys.json is not owner-only, so the file widens whenever it does: %v", err)
	}
}

// TestAPIKeyHMACKeyIsOwnerOnlyImmediatelyAfterWrite covers the integrity key.
//
// apikey_store.key is what makes the store tamper-evident. A reader who can
// forge it can add a key with any scope and re-sign the file, so it is the more
// valuable of the two secrets, and it was written by the same unenforced
// os.WriteFile(..., 0600).
func TestAPIKeyHMACKeyIsOwnerOnlyImmediatelyAfterWrite(t *testing.T) {
	_, storePath, dir := hostileStore(t)

	keyPath := hmacKeyPathFor(storePath)
	if _, err := os.Stat(keyPath); err != nil {
		t.Fatalf("the HMAC key was not written at all: %v", err)
	}

	if err := auditfile.VerifyFileSecurity(keyPath); err != nil {
		t.Fatalf("apikey_store.key is readable by principals other than its owner immediately after being written: %v", err)
	}
	if err := auditfile.VerifyDirSecurity(dir); err != nil {
		t.Fatalf("the directory holding apikey_store.key is not owner-only: %v", err)
	}
}
