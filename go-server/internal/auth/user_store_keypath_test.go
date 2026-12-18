// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package auth

import (
	"os"
	"path/filepath"
	"testing"
)

// TestUserStoreKeyStaysBesideItsStore is the P5-26 regression test for the
// second instance of a bug apikeys.go had already fixed once.
//
// PersistableUserStore resolved its integrity key through
// security.RigrunHomeDir, which is pinned to ~/.rigrun and does not follow
// RIGRUN_DATA_DIR. So a server started with the data directory redirected wrote
// users.json into the new directory and user_store.key into the old one:
//
//	<data dir>/auth/users.json          moved
//	~/.rigrun/auth/user_store.key       did not
//
// Two consequences, and the second is the one that bites. Point two data
// directories at one machine and the second store fails its integrity check
// against the first store's key. And a test that hands this type a temp path
// still writes a key into the developer's real profile.
//
// The assertion is deliberately two-sided: the key must appear beside the
// store, and nothing may appear under the home directory. Only the second half
// fails when the RigrunHomeDir call comes back.
func TestUserStoreKeyStaysBesideItsStore(t *testing.T) {
	storeDir := t.TempDir()
	storePath := filepath.Join(storeDir, "users.json")

	store, err := NewPersistableUserStore(storePath)
	if err != nil {
		t.Fatalf("NewPersistableUserStore: %v", err)
	}
	if _, err := store.CreateUser("someone@example.test", "Corr3ct-Horse-Batt3ry!", "user"); err != nil {
		t.Fatalf("CreateUser: %v", err)
	}

	beside := filepath.Join(storeDir, "user_store.key")
	if _, err := os.Stat(beside); err != nil {
		t.Errorf("the integrity key is not beside its store at %s: %v", beside, err)
	}

	home, err := os.UserHomeDir()
	if err != nil {
		t.Skipf("cannot find home dir: %v", err)
	}
	stray := filepath.Join(home, ".rigrun", "auth", "user_store.key")
	if _, err := os.Stat(stray); err == nil {
		t.Errorf("a store rooted at %s wrote its integrity key to %s — the key does not follow the store, so a redirected data directory leaves the store unverifiable and a test writes into a real profile", storeDir, stray)
	}
}
