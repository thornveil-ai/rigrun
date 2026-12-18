// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-63(1) — the audit signing key survives the process.
//
// The README told operators to mint a key per shell with `openssl rand -hex 32`
// and nothing persisted it, so session two signed with a different key and every
// record from session one reported:
//
//	CRITICAL: audit-log line 1 fails its content signature under every retained
//	key — the record was modified or forged without the HMAC key
//
// The property that fixes it is not "a key exists" but "the SAME key exists next
// time", so that is what these tests assert: the bytes are compared, not the
// presence of a file.
package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// auditLogIn returns the audit-log path inside dir, which is what
// ensureAuditHMACKey takes (it derives the key directory from it, exactly as
// security.NewAuditProtector does).
func auditLogIn(dir string) string { return filepath.Join(dir, "audit.log") }

func TestAuditKeyIsGeneratedOnceAndReusedForever(t *testing.T) {
	// A key already in the environment would short-circuit generation and make
	// this test assert nothing.
	t.Setenv(security.AuditHMACKeyEnvVar, "")
	t.Setenv(security.AuditHMACKeyFileEnvVar, "")

	dir := t.TempDir()
	keyPath := filepath.Join(dir, security.HMACKeyFileName)

	origin, err := ensureAuditHMACKey(auditLogIn(dir))
	if err != nil {
		t.Fatalf("first run could not provision a key: %v", err)
	}
	if origin != auditKeyFreshlyMinted {
		t.Fatalf("first run reported origin %q, want %q", origin, auditKeyFreshlyMinted)
	}

	first, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatalf("no key was written to %s: %v", keyPath, err)
	}
	if len(first) < security.MinHMACKeyLength {
		t.Fatalf("key is %d bytes, under the %d-byte AU-9 minimum", len(first), security.MinHMACKeyLength)
	}

	origin, err = ensureAuditHMACKey(auditLogIn(dir))
	if err != nil {
		t.Fatalf("second run failed: %v", err)
	}
	if origin != auditKeyFromDiskFile {
		t.Fatalf("second run reported origin %q, want %q", origin, auditKeyFromDiskFile)
	}

	second, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatalf("key disappeared between runs: %v", err)
	}
	if !bytes.Equal(first, second) {
		t.Fatal("the second session got a DIFFERENT key. Every record signed by the first " +
			"session now fails its integrity check and reports itself as forged — which is " +
			"exactly what the README's per-shell `openssl rand` guaranteed.")
	}
}

func TestAuditKeyGenerationIsNotRandomEachTime(t *testing.T) {
	// Two DIFFERENT installs must not share a key; one install must not change
	// its own. The first half is what stops a deterministic "fix" — filling the
	// file with a constant would pass the reuse test above and hand every
	// install the same forgeable secret.
	t.Setenv(security.AuditHMACKeyEnvVar, "")
	t.Setenv(security.AuditHMACKeyFileEnvVar, "")

	read := func() []byte {
		dir := t.TempDir()
		if _, err := ensureAuditHMACKey(auditLogIn(dir)); err != nil {
			t.Fatalf("provisioning failed: %v", err)
		}
		b, err := os.ReadFile(filepath.Join(dir, security.HMACKeyFileName))
		if err != nil {
			t.Fatalf("no key written: %v", err)
		}
		return b
	}

	if bytes.Equal(read(), read()) {
		t.Fatal("two fresh installs were given the SAME audit signing key")
	}
}

func TestConfiguredKeysWinAndNothingIsWritten(t *testing.T) {
	// Precedence, and the reason it matters: an install that already signs with
	// an operator-supplied key must not acquire a second one. A key file
	// appearing beside it would become the key on the day the variable is
	// forgotten, silently orphaning the history signed under the first.
	t.Setenv(security.AuditHMACKeyFileEnvVar, "")
	t.Setenv(security.AuditHMACKeyEnvVar,
		"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")

	dir := t.TempDir()
	origin, err := ensureAuditHMACKey(auditLogIn(dir))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if origin != auditKeyFromEnv {
		t.Fatalf("origin %q, want %q", origin, auditKeyFromEnv)
	}
	if _, err := os.Stat(filepath.Join(dir, security.HMACKeyFileName)); !os.IsNotExist(err) {
		t.Fatal("a key file was written even though the environment already supplied a key")
	}
}
