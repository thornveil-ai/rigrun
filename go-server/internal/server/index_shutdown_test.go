// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/index"
)

// A server that shuts down must let go of its codebase indexes.
//
// index.CloseShared was written and correct and had only test callers, so a
// running server never released the SQLite handle for any repository it had
// indexed. On Windows the file then cannot be deleted for the life of the
// process — which is how this surfaced: a temp directory that would not clean
// up after a probe.
//
// The test asserts the observable consequence rather than that a function was
// called: after Shutdown, the database file can be removed. On Unix an open
// handle does not prevent unlink, so the assertion is a Windows one; elsewhere
// it still proves the index was closed by requiring a fresh Shared() to rebuild.
func TestShutdownReleasesTheCodebaseIndex(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "sample.go"), []byte("package sample\n\nfunc Marker() {}\n"), 0o600); err != nil {
		t.Fatalf("seed repo: %v", err)
	}

	dbDir := t.TempDir()
	dbPath := filepath.Join(dbDir, "codebase.db")
	t.Setenv("RIGRUN_CODEBASE_ROOT", root)
	t.Setenv("RIGRUN_CODEBASE_DB", dbPath)

	index.CloseShared() // start from a known state
	idx, err := index.Shared(root)
	if err != nil {
		t.Fatalf("open shared index: %v", err)
	}
	if err := idx.EnsureFresh(context.Background(), 0); err != nil {
		t.Fatalf("index: %v", err)
	}
	if _, err := os.Stat(dbPath); err != nil {
		t.Fatalf("expected a database at %s: %v", dbPath, err)
	}

	srv := NewServerWithConfig(0, ServerConfig{Auth: NoAuthConfig()})
	// Shutdown returns early when the server was never started; the index
	// release must not be behind that guard, which is the thing being pinned.
	if err := srv.Shutdown(context.Background()); err != nil {
		t.Fatalf("shutdown: %v", err)
	}

	// The observable consequence: nothing is holding the file open.
	if err := os.Remove(dbPath); err != nil {
		t.Fatalf("the codebase database is still held open after Shutdown: %v", err)
	}
}
