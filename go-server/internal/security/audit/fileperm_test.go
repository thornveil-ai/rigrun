// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package audit

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// TestSecureRotatedLogsScopesItselfToRotationOutput pins the blast radius of
// the startup sweep.
//
// The sweep exists so that archives left at 0644 by earlier runs are tightened
// rather than grandfathered, but it runs over a shared directory: ~/.rigrun
// holds the HMAC chain, the witness file, and whatever else lands there. A glob
// that widened to "audit*" would silently re-permission all of it. The names
// below are the ones actually present in that directory on the development
// machine.
func TestSecureRotatedLogsScopesItselfToRotationOutput(t *testing.T) {
	dir := t.TempDir()

	rotated := []string{
		"audit_20260204_022728.log",
		"audit_20260226_005115.log",
		"audit_20260703_184157.log",
		"audit_20260816_231309.log",
	}
	// Share the prefix and the extension but are not rotation output.
	untouched := []string{
		"audit_chain.json",
		"audit_witness.txt",
		"audit_notes.log",
		"audit_backup.log",
	}

	for _, name := range append(append([]string{"audit.log"}, rotated...), untouched...) {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte("seed\n"), 0644); err != nil {
			t.Fatalf("seeding %s: %v", name, err)
		}
		if err := os.Chmod(path, 0644); err != nil {
			t.Fatalf("loosening %s: %v", name, err)
		}
	}

	if err := SecureRotatedLogs(filepath.Join(dir, "audit.log")); err != nil {
		t.Fatalf("SecureRotatedLogs: %v", err)
	}

	for _, name := range rotated {
		if err := VerifyFileSecurity(filepath.Join(dir, name)); err != nil {
			t.Errorf("rotated archive %s was left readable: %v", name, err)
		}
	}
	for _, name := range untouched {
		if err := VerifyFileSecurity(filepath.Join(dir, name)); err == nil {
			t.Errorf("%s is not rotation output but the sweep re-permissioned it anyway", name)
		}
	}
}

// TestSecureFileVerifiesWhatItWrote pins that SecureFile does not report
// success on the strength of the call it made. The enforcement and the proof
// are separate reads on purpose: a chmod can succeed on a filesystem that
// ignores mode bits, and a DACL write can be undone by inheritance.
func TestSecureFileVerifiesWhatItWrote(t *testing.T) {
	path := filepath.Join(t.TempDir(), "audit.log")
	if err := os.WriteFile(path, []byte("seed\n"), 0644); err != nil {
		t.Fatalf("seeding: %v", err)
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatalf("loosening: %v", err)
	}

	if err := VerifyFileSecurity(path); err == nil {
		t.Fatal("a 0644 file was reported owner-only before anything secured it")
	}
	if err := SecureFile(path); err != nil {
		t.Fatalf("SecureFile: %v", err)
	}
	if err := VerifyFileSecurity(path); err != nil {
		t.Errorf("SecureFile returned success but the file is still not owner-only: %v", err)
	}

	if runtime.GOOS != "windows" {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatalf("stat: %v", err)
		}
		if perm := info.Mode().Perm(); perm != 0600 {
			t.Errorf("mode on disk is %04o, want 0600", perm)
		}
	}
}

// TestSecureFileFailsClosedOnAMissingFile pins the direction that matters most:
// an artifact that cannot be protected must produce an error, never a silent
// success that lets the caller carry on believing AU-9 holds.
func TestSecureFileFailsClosedOnAMissingFile(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "does-not-exist.log")
	if err := SecureFile(missing); err == nil {
		t.Error("SecureFile reported success for a file it could not touch")
	}
	if err := VerifyFileSecurity(missing); err == nil {
		t.Error("VerifyFileSecurity certified a file it could not read")
	}
}
