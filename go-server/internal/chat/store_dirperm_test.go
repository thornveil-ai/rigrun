// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	auditfile "github.com/thornveil-ai/rigrun/internal/security/audit"
)

// assertOwnerOnlyDir is the P0-13 assertion, stated twice for the same reason
// assertOwnerOnlyMode is: the two halves hold on different platforms.
//
// The mode assertion is the literal requirement ("0700 on disk") and is the one
// that carries weight on Linux. It is INERT on Windows -- os.Stat synthesises
// 0777 for a directory there regardless of the NTFS ACL -- so it is skipped
// rather than allowed to pass vacuously and be mistaken for evidence. The
// VerifyDirSecurity assertion is what holds on both: on Unix it re-reads the
// mode, on Windows it reads the DACL and checks it is protected against
// inheritance and grants nobody but the owner, SYSTEM, and Administrators.
func assertOwnerOnlyDir(t *testing.T, path, what string) {
	t.Helper()

	if runtime.GOOS != "windows" {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatalf("stat %s: %v", what, err)
		}
		if perm := info.Mode().Perm(); perm != 0700 {
			t.Errorf("%s is mode %04o on disk, want 0700: a listable chat directory discloses one entry per conversation", what, perm)
		}
	}

	if err := auditfile.VerifyDirSecurity(path); err != nil {
		t.Errorf("%s is not owner-only: %v", what, err)
	}
}

// TestChatDirectoryIsOwnerOnly is the regression for P0-13.
//
// P0-4 encrypted the conversation FILES, which closed what the conversations
// say. It did nothing about the LISTING. A 0755 ~/.rigrun/chat publishes one
// directory entry per conversation to every account on the machine: how many
// there are, their identifiers, and an mtime each, which is a log of when this
// person talks to the assistant and how often. On this machine that is 1,555
// entries. On Unix the same bit also grants traversal, so an owner-only
// encrypted file inside is still reachable to be opened, renamed, or deleted.
//
// The directory is seeded at 0755 first, on purpose. os.MkdirAll's mode applies
// only when the directory is CREATED, so a test that lets the constructor make
// a fresh directory would be testing the easy path and would keep passing
// against the broken code on Linux, where a brand new MkdirAll(0700) is 0700
// anyway. Seeding it loose is the state a real install upgraded from an older
// build is actually in.
func TestChatDirectoryIsOwnerOnly(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "chat")
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatalf("seeding a pre-existing chat directory: %v", err)
	}
	// MkdirAll's mode is masked by the umask; force the loose mode so the
	// tightening below is observable no matter what umask the runner has.
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatalf("loosening %s: %v", dir, err)
	}

	if _, err := NewChatStoreWithDir(dir); err != nil {
		t.Fatalf("NewChatStoreWithDir against a pre-existing 0755 directory: %v", err)
	}

	assertOwnerOnlyDir(t, dir, "the chat directory")
}

// TestDefaultChatStoreDirectoryIsOwnerOnly drives the entry point the server
// actually calls -- NewChatStore(), with no directory argument -- rather than
// the WithDir helper. The default path is resolved from the home directory at
// call time, which is what makes redirecting HOME sufficient to keep this off
// the developer's real ~/.rigrun.
func TestDefaultChatStoreDirectoryIsOwnerOnly(t *testing.T) {
	home, err := os.MkdirTemp("", "rigrun-chatdir-home-")
	if err != nil {
		t.Fatalf("temp home: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(home) })

	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	chatDir := filepath.Join(home, ".rigrun", "chat")
	if err := os.MkdirAll(chatDir, 0755); err != nil {
		t.Fatalf("seeding: %v", err)
	}
	if err := os.Chmod(chatDir, 0755); err != nil {
		t.Fatalf("loosening: %v", err)
	}

	if _, err := NewChatStore(); err != nil {
		t.Fatalf("NewChatStore: %v", err)
	}

	assertOwnerOnlyDir(t, chatDir, "the default ~/.rigrun/chat directory")
}

// TestChatDirectoryStaysOwnerOnlyWithConversationsInIt is the part that states
// what the exposure actually was. Encrypted files, a readable container: the
// filenames alone answer "how many conversations does this user have" and
// "when were they last touched".
func TestChatDirectoryStaysOwnerOnlyWithConversationsInIt(t *testing.T) {
	store, dir := newEncryptedTestStore(t)

	for i := 0; i < 3; i++ {
		id := fmt.Sprintf("conv_listing_%d", i)
		conv, messages := fixtureConversation(id, "listing leak probe")
		conv.UpdatedAt = time.Now()
		if err := store.SaveConversation(conv, messages); err != nil {
			t.Fatalf("save %s: %v", id, err)
		}
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read chat dir: %v", err)
	}
	if len(entries) < 3 {
		t.Fatalf("expected 3 conversation files to leak from a listing, found %d", len(entries))
	}

	assertOwnerOnlyDir(t, dir, "the chat directory holding saved conversations")
}
