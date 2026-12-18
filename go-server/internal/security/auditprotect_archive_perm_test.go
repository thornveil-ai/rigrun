// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestArchivedAuditLogsAreOwnerOnly is the regression for P0-22.
//
// ArchiveLogs copies a rotated audit log into ~/.rigrun/audit/archive and then
// DELETES the original. Whatever permissions the copy lands with are therefore
// permanent and are the only remaining state of those records. copyFile opened
// the destination with a 0600 argument and never hardened it, which is the same
// non-guarantee as everywhere else in this package: the mode is masked by the
// umask, it is ignored outright when the destination already exists, and on
// Windows it never touches the DACL -- the archived record simply inherits
// whatever the archive directory grants. Hardening the active log while its
// archive stays readable moves the exposure rather than closing it.
//
// The test drives ArchiveLogs, the real entry point, and covers both shapes:
//
//   - stale.log, whose destination ALREADY EXISTS at 0644 from an earlier
//     archive run. This is the case that carries on Linux, where a brand new
//     0600 destination would be 0600 anyway under any normal umask and a test
//     using only fresh files would pass against the broken code.
//   - fresh.log, with no pre-existing destination. This is the case that
//     carries on Windows, where the new file inherits the archive directory's
//     DACL and is not protected against it.
//
// The archive DIRECTORY is seeded at 0755 for the same reason: MkdirAll's mode
// applies only on creation, so an archive directory made by an older build
// stays exactly as loose as it was.
func TestArchivedAuditLogsAreOwnerOnly(t *testing.T) {
	// NOT parallel: setupTestHMACKey modifies environment variables.
	cleanup := setupTestHMACKey(t)
	defer cleanup()

	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")

	protector, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}

	// A rotated sibling old enough to be archived. ArchiveLogs matches any file
	// whose name starts with the active log's base name and is not the active
	// log itself.
	old := time.Now().AddDate(0, 0, -120)
	rotated := map[string]string{
		"audit_stale.log": "2025-01-01T00:00:00Z | stale rotation | records\n",
		"audit_fresh.log": "2025-02-01T00:00:00Z | fresh rotation | records\n",
	}
	for name, body := range rotated {
		path := filepath.Join(dir, name)
		seedOpenFile(t, path, body)
		if err := os.Chtimes(path, old, old); err != nil {
			t.Fatalf("ageing %s: %v", path, err)
		}
	}

	// An archive directory left behind by an older build, plus one destination
	// already sitting in it at 0644.
	archiveDir := filepath.Join(dir, "archive")
	if err := os.MkdirAll(archiveDir, 0755); err != nil {
		t.Fatalf("seeding archive dir: %v", err)
	}
	if err := os.Chmod(archiveDir, 0755); err != nil {
		t.Fatalf("loosening archive dir: %v", err)
	}
	seedOpenFile(t, filepath.Join(archiveDir, "audit_stale.log"), "stale placeholder\n")

	if err := protector.ArchiveLogs(30); err != nil {
		t.Fatalf("ArchiveLogs: %v", err)
	}

	assertOwnerOnlyDir(t, archiveDir, "the audit archive directory")

	for name := range rotated {
		dst := filepath.Join(archiveDir, name)
		if _, err := os.Stat(dst); err != nil {
			t.Fatalf("%s was not archived, so this test proves nothing: %v", name, err)
		}
		assertOwnerOnly(t, dst, "the archived audit log "+name)

		// ArchiveLogs deletes the source once the copy verifies. If it did not,
		// the archived copy is not the only remaining record and the exposure
		// above is not the whole story -- worth knowing either way.
		if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
			t.Errorf("%s was archived but the source was not removed", name)
		}
	}
}
