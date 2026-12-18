// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// P0-231: THE SPILLAGE RESPONSE LEFT A PLAINTEXT COPY NEXT DOOR AND SAID [OK].
//
// createBackup writes the spilled classified content into .spillage-backup/ at
// 0600 before the original is securely erased, and nothing reaped it. The net
// effect of a response was therefore to MOVE the classified bytes, while the
// CLI printed "Spillage response completed successfully".
//
// Whether the copy should exist is the OWNER's policy call -- forensics against
// residue. These tests do not decide it. They pin the two things that are not
// policy: the response must SAY what it retained, and the product must be able
// to ACT on the other policy.

// spilledFile writes a file carrying a classification marker the sanitizer
// actually redacts, and returns its path.
func spilledFile(t *testing.T, dir, name string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	body := "notes\nThis paragraph is marked SECRET and must not be here.\nend\n"
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// TestSpillageResponseStatesTheResidueItLeaves is the falsification for the
// reporting half. Remove the BackupsRetained plumbing from SpillageResponse and
// it fails: the response reports success while a plaintext copy of the spilled
// content sits beside the file it just erased.
func TestSpillageResponseStatesTheResidueItLeaves(t *testing.T) {
	dir := t.TempDir()
	path := spilledFile(t, dir, "spilled.txt")

	m := NewSpillageManager()
	report := &SpillageReport{
		ScanTime: time.Now(),
		Location: dir,
		Events: []SpillageEvent{{
			Timestamp:      time.Now(),
			Location:       path,
			PatternName:    "SECRET",
			Classification: "SECRET",
			Action:         SpillageActionSanitize,
		}},
		EventsFound: 1,
	}

	if err := m.SpillageResponse(report); err != nil {
		t.Fatalf("SpillageResponse failed: %v", err)
	}

	// The residue is real: prove it before asserting the product mentions it.
	backupDir := filepath.Join(dir, SpillageBackupDir)
	entries, err := os.ReadDir(backupDir)
	if err != nil || len(entries) == 0 {
		t.Fatalf("expected a retained plaintext backup in %s (err=%v)", backupDir, err)
	}
	residue, err := os.ReadFile(filepath.Join(backupDir, entries[0].Name()))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(residue), "SECRET") {
		t.Fatalf("backup does not hold the spilled content: %q", residue)
	}

	// 1. The report must name the retained copy.
	if len(report.BackupsRetained) != 1 {
		t.Fatalf("report.BackupsRetained = %v, want exactly the one retained copy",
			report.BackupsRetained)
	}
	if _, err := os.Stat(report.BackupsRetained[0]); err != nil {
		t.Errorf("report names a retained backup that does not exist: %v", err)
	}

	// 2. The human-readable action list must say so too -- that is the surface
	//    a responder reads, and it is where "[OK] completed successfully" was.
	var said bool
	for _, a := range report.ActionsTaken {
		if strings.HasPrefix(a, "RESIDUE:") && strings.Contains(a, SpillageBackupDir) {
			said = true
		}
	}
	if !said {
		t.Errorf("no RESIDUE line in ActionsTaken; the response reported success "+
			"without mentioning the plaintext copy it left in %s/. Actions were:\n  %s",
			SpillageBackupDir, strings.Join(report.ActionsTaken, "\n  "))
	}
}

// TestPurgeRetainedBackupsErasesTheResidue is the falsification for the action
// half. Before P0-231 no code path in this product could remove the backup, so
// "keep the forensic copy" was not a decision -- it was the only behaviour that
// existed.
func TestPurgeRetainedBackupsErasesTheResidue(t *testing.T) {
	dir := t.TempDir()
	sub := filepath.Join(dir, "nested")
	if err := os.MkdirAll(sub, 0o700); err != nil {
		t.Fatal(err)
	}
	top := spilledFile(t, dir, "a.txt")
	nested := spilledFile(t, sub, "b.txt")

	m := NewSpillageManager()
	for _, p := range []string{top, nested} {
		if _, err := m.SanitizeFile(p); err != nil {
			t.Fatalf("SanitizeFile(%s): %v", p, err)
		}
	}

	// Both backup directories exist and hold the spilled bytes.
	for _, d := range []string{dir, sub} {
		entries, err := os.ReadDir(filepath.Join(d, SpillageBackupDir))
		if err != nil || len(entries) != 1 {
			t.Fatalf("expected one retained backup under %s (err=%v)", d, err)
		}
	}

	erased, err := m.PurgeRetainedBackups(dir)
	if err != nil {
		t.Fatalf("PurgeRetainedBackups: %v", err)
	}
	if erased != 2 {
		t.Errorf("PurgeRetainedBackups erased %d, want 2 (it must recurse)", erased)
	}

	for _, d := range []string{dir, sub} {
		bd := filepath.Join(d, SpillageBackupDir)
		if _, err := os.Stat(bd); !os.IsNotExist(err) {
			left, _ := os.ReadDir(bd)
			t.Errorf("%s survived the purge with %d entries", bd, len(left))
		}
	}

	// The redacted originals must survive: the purge removes the residue, not
	// the product of the sanitize.
	for _, p := range []string{top, nested} {
		body, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("purge destroyed the sanitized file %s: %v", p, err)
		}
		if !strings.Contains(string(body), "[REDACTED-") {
			t.Errorf("%s is not the sanitized file: %q", p, body)
		}
	}
}

// TestPurgeRetainedBackupsRefusesWithoutASanitizer pins the no-fallback rule.
// A manager that cannot securely erase must REFUSE, not quietly os.Remove the
// plaintext copy -- unlinking leaves the classified bytes on the device, which
// is the exact defect SanitizeFile's secure erase exists to avoid.
func TestPurgeRetainedBackupsRefusesWithoutASanitizer(t *testing.T) {
	dir := t.TempDir()
	backupDir := filepath.Join(dir, SpillageBackupDir)
	if err := os.MkdirAll(backupDir, 0o700); err != nil {
		t.Fatal(err)
	}
	copyPath := filepath.Join(backupDir, "x.txt.20260101-000000.backup")
	if err := os.WriteFile(copyPath, []byte("SECRET\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	m := &SpillageManager{} // no sanitizer
	erased, err := m.PurgeRetainedBackups(dir)
	if err == nil {
		t.Fatal("PurgeRetainedBackups succeeded with no sanitizer; it must refuse")
	}
	if erased != 0 {
		t.Errorf("erased = %d, want 0", erased)
	}
	if _, statErr := os.Stat(copyPath); statErr != nil {
		t.Errorf("the refusal removed the file anyway: %v", statErr)
	}
}
