// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package storage

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	auditfile "github.com/thornveil-ai/rigrun/internal/security/audit"
)

// TestTemplateDirectoryIsOwnerOnly is the permissions half of P0-36.
//
// The directory is seeded at 0755 BEFORE the constructor runs, and that is the
// entire point of the test. NewTemplateStoreWithDir always passed 0700, and
// ~/.rigrun/templates was 0755 on disk anyway, because os.MkdirAll applies its
// mode only when it CREATES the directory: in a default install cmd/serve built
// chat.NewFileTemplateStore first (main.go:180) with MkdirAll(dir, 0755), so by
// the time this constructor ran the directory already existed and MkdirAll
// returned nil having changed nothing.
//
// A test that let this constructor create a fresh directory would therefore
// pass against the broken code on Linux and prove nothing. Seeding it loose is
// the state a real install is actually in.
func TestTemplateDirectoryIsOwnerOnly(t *testing.T) {
	t.Parallel()

	dir := filepath.Join(t.TempDir(), "templates")
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatalf("seeding a pre-existing template directory: %v", err)
	}
	// MkdirAll's mode is masked by the umask; force it so the tightening is
	// observable regardless of the runner's umask.
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatalf("loosening %s: %v", dir, err)
	}

	if _, err := NewTemplateStoreWithDir(dir); err != nil {
		t.Fatalf("NewTemplateStoreWithDir against a pre-existing 0755 directory: %v", err)
	}

	assertOwnerOnlyTemplateDir(t, dir, "the template directory")
}

// TestDefaultTemplateDirectoryIsOwnerOnly drives the no-argument constructor,
// which is what cmd/serve calls (main.go:327).
func TestDefaultTemplateDirectoryIsOwnerOnly(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	dir := filepath.Join(home, ".rigrun", "templates")
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatalf("seeding: %v", err)
	}
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatalf("loosening: %v", err)
	}

	if _, err := NewTemplateStore(); err != nil {
		t.Fatalf("NewTemplateStore: %v", err)
	}

	assertOwnerOnlyTemplateDir(t, dir, "the default ~/.rigrun/templates directory")
}

// assertOwnerOnlyTemplateDir states the requirement twice because the two
// halves hold on different platforms: the literal 0700 mode is what matters on
// Unix and is INERT on Windows (os.Stat synthesises 0777 for any directory
// there), so it is skipped rather than passing vacuously; VerifyDirSecurity
// re-reads the mode on Unix and the DACL on Windows.
func assertOwnerOnlyTemplateDir(t *testing.T, path, what string) {
	t.Helper()

	if runtime.GOOS != "windows" {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatalf("stat %s: %v", what, err)
		}
		if perm := info.Mode().Perm(); perm != 0700 {
			t.Errorf("%s is mode %04o on disk, want 0700", what, perm)
		}
	}

	if err := auditfile.VerifyDirSecurity(path); err != nil {
		t.Errorf("%s is not owner-only: %v", what, err)
	}
}
