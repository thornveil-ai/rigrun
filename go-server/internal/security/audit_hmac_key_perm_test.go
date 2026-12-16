// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"crypto/rand"
	"io"
	"os"
	"path/filepath"
	"testing"

	auditfile "github.com/thornveil-ai/rigrun/internal/security/audit"
)

// writeOpenKeyFile drops a valid-length HMAC key at path and leaves it
// group/other-readable, the way a umask-022 process would.
func writeOpenKeyFile(t *testing.T, path string) []byte {
	t.Helper()
	key := make([]byte, MinHMACKeyLength)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("generating key: %v", err)
	}
	if err := os.WriteFile(path, key, 0644); err != nil {
		t.Fatalf("writing key file: %v", err)
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatalf("loosening key file: %v", err)
	}
	return key
}

// clearHMACKeyEnv makes sure the key FILE is the source the manager actually
// consults. LoadKey prefers RIGRUN_AUDIT_HMAC_KEY and then
// RIGRUN_AUDIT_HMAC_KEY_FILE, so a value left over from another test in this
// package would route around the permission check entirely and the test would
// prove nothing.
func clearHMACKeyEnv(t *testing.T) {
	t.Helper()
	t.Setenv(AuditHMACKeyEnvVar, "")
	t.Setenv(AuditHMACKeyFileEnvVar, "")
	os.Unsetenv(AuditHMACKeyEnvVar)
	os.Unsetenv(AuditHMACKeyFileEnvVar)
}

// TestLoadKeyHardensAnOpenKeyFile is the platform-independent half of P0-15.
//
// The Windows branch of checkFilePermissions used to consult isACLSecure, a
// blocklist of Everyone / Users / Authenticated Users; the Unix branch tested
// mode&0077 and refused outright without ever repairing it. The first admits
// any principal nobody enumerated. The second bricks any install whose key file
// was created through a 022 umask -- which is exactly how ~/.rigrun/.audit_hmac_key
// was found on the development machine.
//
// Both are now auditfile.SecureFile: enforce owner-only, then re-read to prove
// it. This drives LoadKey, the entry point NewAuditProtector calls at startup.
func TestLoadKeyHardensAnOpenKeyFile(t *testing.T) {
	clearHMACKeyEnv(t)

	dir := t.TempDir()
	keyPath := filepath.Join(dir, HMACKeyFileName)
	want := writeOpenKeyFile(t, keyPath)

	if err := auditfile.VerifyFileSecurity(keyPath); err == nil {
		t.Fatal("the seeded key file was reported owner-only before anything touched it; the test cannot observe a change")
	}

	mgr := NewAuditHMACKeyManager(dir)
	got, source, err := mgr.LoadKey()
	if err != nil {
		t.Fatalf("LoadKey against a group/other-readable key file: %v", err)
	}
	if source != KeySourceFile {
		t.Fatalf("LoadKey used source %q, so the key-file permission path was never reached", source)
	}
	if string(got) != string(want) {
		t.Fatal("LoadKey returned a different key than the file holds")
	}

	assertOwnerOnly(t, keyPath, "the audit HMAC key file")
}

// TestLoadKeyRefusesAKeyItCannotProve is the fail-closed direction. A key file
// whose permissions cannot be established must not yield a key: signing the
// audit chain with a key another principal holds produces signatures that look
// valid and prove nothing.
//
// The unprovable case is modelled with a path that exists and can be read as a
// key source but can never be owner-only: a directory. secureFile succeeds on
// it (chmod and SetNamedSecurityInfo both accept directories) while the read
// back cannot certify it, so this exercises the SecureFile-verifies-what-it-
// wrote contract through the real LoadKey entry point.
func TestLoadKeyRefusesAKeyItCannotProve(t *testing.T) {
	clearHMACKeyEnv(t)

	dir := t.TempDir()
	decoy := filepath.Join(dir, "not-a-key-file")
	if err := os.MkdirAll(decoy, 0777); err != nil {
		t.Fatalf("making the decoy: %v", err)
	}
	if err := os.Chmod(decoy, 0777); err != nil {
		t.Fatalf("loosening the decoy: %v", err)
	}
	t.Setenv(AuditHMACKeyFileEnvVar, decoy)

	mgr := NewAuditHMACKeyManager(dir)
	if _, _, err := mgr.LoadKey(); err == nil {
		t.Error("LoadKey accepted a key path it cannot prove is owner-only")
	}
}

// TestLoadKeyStartsAgainstARealInstallKeyFile guards the direction that breaks
// a machine rather than a control: a startup check that refuses the key file a
// real install already has. Point RIGRUN_P0SEC_REAL_ARTIFACTS at a directory
// holding a COPY of ~/.rigrun/.audit_hmac_key.
func TestLoadKeyStartsAgainstARealInstallKeyFile(t *testing.T) {
	src := os.Getenv(RealArtifactsEnvVar)
	if src == "" {
		t.Skipf("set %s to a directory holding a copy of ~/.rigrun/%s", RealArtifactsEnvVar, HMACKeyFileName)
	}
	data, err := os.ReadFile(filepath.Join(src, HMACKeyFileName))
	if err != nil {
		t.Skipf("no %s in %s: %v", HMACKeyFileName, src, err)
	}
	clearHMACKeyEnv(t)

	dir := t.TempDir()
	keyPath := filepath.Join(dir, HMACKeyFileName)
	if err := os.WriteFile(keyPath, data, 0644); err != nil {
		t.Fatalf("copying the key file: %v", err)
	}
	if err := os.Chmod(keyPath, 0644); err != nil {
		t.Fatalf("loosening the copy: %v", err)
	}

	mgr := NewAuditHMACKeyManager(dir)
	if _, _, err := mgr.LoadKey(); err != nil {
		t.Fatalf("LoadKey refused a copy of a real install's key file: %v", err)
	}
	assertOwnerOnly(t, keyPath, "the copied real key file")
}
