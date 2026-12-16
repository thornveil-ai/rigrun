// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// TestMasterKeyFollowsTheDataDir is P0-115.
//
// The master key resolved to os.UserHomeDir()/.rigrun/master.key while the chat
// store it seals resolves through envutil.DataDir(). A profile redirected with
// RIGRUN_DATA_DIR therefore sealed its conversations under one root and kept the
// only key that opens them under another. That is how cmd/serve's first
// end-to-end desktop-launch run failed, logging
//
//	CHAT_ADOPT | adopted=0 skipped=1 (unreadable, left untouched)
//
// and it is what docker-compose.production.yml (RIGRUN_DATA_DIR=/data) does on
// every container restart: key outside the volume, history inside it.
//
// The assertion is two-sided on purpose, exactly as
// TestUserStoreKeyStaysBesideItsStore is for the same defect in internal/auth:
// the key must appear in the data directory, and nothing may appear under the
// home directory. Only the second half fails when the home-directory resolver
// comes back.
func TestMasterKeyFollowsTheDataDir(t *testing.T) {
	home := scratchHome(t)
	data := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv(envutil.DataDirEnvVar, data)

	path, err := MasterKeyPath()
	if err != nil {
		t.Fatalf("MasterKeyPath: %v", err)
	}
	if want := filepath.Join(data, MasterKeyFileName); path != want {
		t.Errorf("MasterKeyPath() = %q, want %q — the key must sit beside the store it seals", path, want)
	}

	// DefaultKeyPath is the other name the same question had. It must agree.
	dkp, err := DefaultKeyPath()
	if err != nil {
		t.Fatalf("DefaultKeyPath: %v", err)
	}
	if dkp != path {
		t.Errorf("DefaultKeyPath() = %q but MasterKeyPath() = %q — two answers to one question is the defect", dkp, path)
	}

	// Now actually mint one and prove nothing landed in the home directory.
	em, err := NewEncryptionManager()
	if err != nil {
		t.Fatalf("NewEncryptionManager: %v", err)
	}
	if err := em.EnsureInitialized(); err != nil {
		t.Fatalf("EnsureInitialized: %v", err)
	}
	if _, err := os.Stat(filepath.Join(data, MasterKeyFileName)); err != nil {
		t.Errorf("no master key in the data directory %s: %v", data, err)
	}
	stray := filepath.Join(home, ".rigrun", MasterKeyFileName)
	if _, err := os.Stat(stray); err == nil {
		t.Errorf("a profile rooted at %s wrote its master key to %s — the key does not follow the store, so the conversations under the data directory cannot be opened by the process that wrote them", data, stray)
	}
}

// TestMasterKeyDefaultsToTheHomeProfile pins the unchanged case.
//
// With RIGRUN_DATA_DIR unset -- the normal desktop install -- the answer must be
// byte-identical to the old one, or the fix for a redirected profile becomes a
// migration for everyone else.
func TestMasterKeyDefaultsToTheHomeProfile(t *testing.T) {
	home := scratchHome(t)
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv(envutil.DataDirEnvVar, "")

	path, err := MasterKeyPath()
	if err != nil {
		t.Fatalf("MasterKeyPath: %v", err)
	}
	if want := filepath.Join(home, ".rigrun", MasterKeyFileName); path != want {
		t.Errorf("MasterKeyPath() = %q, want %q", path, want)
	}
}

// TestMasterKeyRefusesToStrandAnExistingProfile is the loud-refusal half.
//
// An install that already set RIGRUN_DATA_DIR before P0-115 has conversations
// under the data directory and its key back in ~/.rigrun. Moving the resolver
// without noticing that would mint a fresh key, seal everything from then on
// with it, and leave every existing conversation unreadable -- silently, on a
// one-way path. It must refuse and name both paths instead.
func TestMasterKeyRefusesToStrandAnExistingProfile(t *testing.T) {
	home := scratchHome(t)
	data := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv(envutil.DataDirEnvVar, data)

	// A key at the OLD location...
	legacy := filepath.Join(home, ".rigrun", MasterKeyFileName)
	if err := os.MkdirAll(filepath.Dir(legacy), 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(legacy, []byte("not-a-real-key-but-a-real-file"), 0o600); err != nil {
		t.Fatalf("seeding the legacy key: %v", err)
	}

	// ...and a fresh data directory with nothing sealed in it. That profile
	// gets its own key; there is nothing to strand.
	if _, err := MasterKeyPath(); err != nil {
		t.Fatalf("a data directory with no conversations must mint its own key, not refuse: %v", err)
	}

	// A PLAINTEXT legacy conversation is still not evidence of anything.
	//
	// This case is here because the first cut of the guard got it wrong and a
	// real end-to-end run caught it: counting any conversation file refused on
	// a profile holding only unencrypted legacy history, which is the ordinary
	// upgrade shape and exactly what the P0-16/P0-17 adoption pass exists to
	// handle. The server refused to start, adoption logged
	// "adopted=0 skipped=2 (unreadable, left untouched)", and the most
	// important path in the product was the one broken. Plaintext needs no key
	// and cannot be stranded by minting one.
	chatDir := filepath.Join(data, "chat")
	if err := os.MkdirAll(chatDir, 0o700); err != nil {
		t.Fatalf("mkdir chat: %v", err)
	}
	if err := os.WriteFile(filepath.Join(chatDir, "conv_legacy.json"), []byte(`{"conversation":{"id":"conv_legacy"}}`), 0o600); err != nil {
		t.Fatalf("seeding a plaintext conversation: %v", err)
	}
	if _, err := MasterKeyPath(); err != nil {
		t.Fatalf("a data directory holding only PLAINTEXT legacy conversations must mint its own key, not refuse — that is the upgrade path: %v", err)
	}

	// Now give the data directory a SEALED conversation.
	if err := os.WriteFile(filepath.Join(chatDir, "conv_1.json"), []byte(EncryptedPrefix+"whatever"), 0o600); err != nil {
		t.Fatalf("seeding a sealed conversation: %v", err)
	}

	_, err := MasterKeyPath()
	if err == nil {
		t.Fatal("MasterKeyPath minted a second master key for a profile whose conversations are sealed with the key still at the old location; every one of them would become permanently unreadable")
	}
	for _, want := range []string{legacy, data, envutil.DataDirEnvVar} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("the refusal does not mention %q, so an operator cannot act on it:\n%v", want, err)
		}
	}
}

// scratchHome is a temp home that is NOT t.TempDir.
//
// This package's global audit logger opens $HOME/.rigrun/audit.log on first use
// and holds the handle for the life of the process, and on Windows t.TempDir's
// cleanup FAILS THE TEST when it cannot delete an open file. Best-effort
// removal instead: a leaked temp directory is not a test result. Same reason
// internal/chat's newIsolatedEncryptionManager does it this way.
func scratchHome(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "rigrun-keypath-home-")
	if err != nil {
		t.Fatalf("temp home: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}
