// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	auditfile "github.com/thornveil-ai/rigrun/internal/security/audit"
)

// assertOwnerOnly is the AU-9 assertion, stated twice on purpose.
//
// The mode assertion is the literal thing the requirement says ("0600 on
// disk"), and it is the one that carries weight on Linux. It is inert on
// Windows, where Go synthesises 0666 for every writable file regardless of the
// NTFS ACL, so it is skipped there rather than allowed to pass vacuously and
// look like evidence. The VerifyFileSecurity assertion is what actually holds
// on both platforms: on Unix it re-reads the mode, on Windows it reads the
// DACL.
func assertOwnerOnly(t *testing.T, path, what string) {
	t.Helper()

	if runtime.GOOS != "windows" {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatalf("stat %s: %v", what, err)
		}
		if perm := info.Mode().Perm(); perm != 0600 {
			t.Errorf("%s is mode %04o on disk, want 0600: AU-9 requires audit records be owner-only", what, perm)
		}
	}

	if err := auditfile.VerifyFileSecurity(path); err != nil {
		t.Errorf("%s is not owner-only: %v", what, err)
	}
}

// writeOpenLog creates a file the way a umask-022 process would: readable by
// group and other. This is the state the audit directory on the development
// machine was actually found in.
func writeOpenLog(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0644); err != nil {
		t.Fatalf("seeding %s: %v", path, err)
	}
	// WriteFile's mode is masked by the umask, and a stricter umask would
	// hand the test a file that was already 0600 — which would make the
	// tightening below unobservable. Force the loose mode explicitly.
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatalf("loosening %s: %v", path, err)
	}
}

// TestAuditLoggerTightensAnExistingOpenLog is the regression for P0-12.
//
// os.OpenFile's mode argument applies only when the file is created and is
// masked by the umask, so passing 0600 does nothing to a log that already
// exists at 0644 — and every audit log on the dev machine was 0644. The
// consequence was not just an exposed file: VerifyIntegrity refuses to certify
// a log with open permissions, so AU-2 could never report enforced.
//
// This drives the real entry points (NewAuditLogger, then Log) rather than
// calling the permission helper directly.
func TestAuditLoggerTightensAnExistingOpenLog(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "audit.log")

	// A pre-existing active log and a pre-existing rotated archive, both
	// group/other-readable, both holding real records.
	writeOpenLog(t, path, "2026-01-01T00:00:00Z | seeded | active\n")
	archive := filepath.Join(dir, "audit_20260101_000000.log")
	writeOpenLog(t, archive, "2026-01-01T00:00:00Z | seeded | archived\n")

	logger, err := NewAuditLogger(path)
	if err != nil {
		t.Fatalf("NewAuditLogger on a pre-existing 0644 log: %v", err)
	}
	defer logger.Close()

	if err := logger.LogEvent("session-p0-12", "permission_check", map[string]string{"control": "AU-9"}); err != nil {
		t.Fatalf("Log: %v", err)
	}

	assertOwnerOnly(t, path, "the active audit log")

	// A directory of world-readable archives is the same AU-9 exposure with
	// an older mtime; grandfathering them in would leave the control
	// permanently unenforceable for anyone who has run the server before.
	assertOwnerOnly(t, archive, "the pre-existing rotated audit log")

	// The half that unblocks AU-2: the honest compliance check calls this and
	// refuses to certify the chain while permissions are open.
	if err := logger.VerifyIntegrity(); err != nil {
		t.Errorf("VerifyIntegrity after a write: %v\n"+
			"AU-2 asks this question through the compliance endpoint, so a non-nil answer here means audit-logging can never report enforced", err)
	}
}

// TestAuditLoggerRotationProducesOwnerOnlyFiles pins the other way a log
// becomes readable: os.Rename carries the source file's permissions onto the
// archive, and the replacement log is created through the umask again.
func TestAuditLoggerRotationProducesOwnerOnlyFiles(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "audit.log")

	logger, err := NewAuditLogger(path)
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	defer logger.Close()

	if err := logger.LogEvent("session-p0-12", "pre_rotation", nil); err != nil {
		t.Fatalf("Log before rotation: %v", err)
	}

	// Loosen the live log the way anything outside this process might: a
	// restore from tar, an operator's chmod, a backup tool. Without it, a log
	// this process created is already 0600 under a normal umask and the
	// rename would carry 0600 forward whether or not rotation tightens
	// anything — the assertion below would hold against the unfixed code and
	// prove nothing. On Windows the mode is not the access control, so the
	// equivalent exposure there is caught by VerifyIntegrity instead.
	if runtime.GOOS != "windows" {
		if err := os.Chmod(path, 0644); err != nil {
			t.Fatalf("loosening the live log before rotation: %v", err)
		}
	}

	if err := logger.Rotate(); err != nil {
		t.Fatalf("Rotate: %v", err)
	}
	if err := logger.LogEvent("session-p0-12", "post_rotation", nil); err != nil {
		t.Fatalf("Log after rotation: %v", err)
	}

	assertOwnerOnly(t, path, "the audit log created by rotation")

	matches, err := filepath.Glob(filepath.Join(dir, "audit_*.log"))
	if err != nil {
		t.Fatalf("globbing rotated logs: %v", err)
	}
	if len(matches) != 1 {
		t.Fatalf("expected exactly one rotated archive, found %d: %v", len(matches), matches)
	}
	assertOwnerOnly(t, matches[0], "the archive produced by rotation")

	if err := logger.VerifyIntegrity(); err != nil {
		t.Errorf("VerifyIntegrity after rotation: %v", err)
	}
}

// TestVerifyIntegrityRejectsAnOpenLog is the fail-closed half. Tightening
// permissions is only half a control; the verifier must still refuse a log it
// finds open, or a later regression would go unreported.
func TestVerifyIntegrityRejectsAnOpenLog(t *testing.T) {
	if runtime.GOOS == "windows" {
		// Loosening a file here means writing a DACL that grants Everyone
		// access to a real file on the developer's disk. The Unix run covers
		// the negative direction.
		t.Skip("cannot loosen permissions on Windows without granting Everyone access to a real file")
	}

	dir := t.TempDir()
	path := filepath.Join(dir, "audit.log")

	logger, err := NewAuditLogger(path)
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	defer logger.Close()

	if err := logger.LogEvent("session-p0-12", "before_tamper", nil); err != nil {
		t.Fatalf("Log: %v", err)
	}
	if err := logger.VerifyIntegrity(); err != nil {
		t.Fatalf("baseline VerifyIntegrity should pass before the file is loosened: %v", err)
	}

	if err := os.Chmod(path, 0644); err != nil {
		t.Fatalf("loosening the log: %v", err)
	}
	if err := logger.VerifyIntegrity(); err == nil {
		t.Error("VerifyIntegrity certified a group/other-readable audit log; AU-9 must fail closed here")
	}
}
