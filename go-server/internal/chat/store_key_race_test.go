// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// TestConcurrentChatStoresDoNotRotateTheMasterKey is P0-120.
//
// THE DEFECT. ChatStore.encryptor() guards with a PER-STORE mutex
// (ChatStore.encMu) but the manager it drives, security.GlobalEncryptionManager,
// is PROCESS-GLOBAL, and EncryptionManager.Initialize() used to mint a fresh
// master key and store it unconditionally. Two ChatStores resolving their
// encryptor at the same moment both observe !IsInitialized() and !ks.Exists(),
// both call Initialize(), and the second one ROTATES THE KEY OUT FROM UNDER THE
// FIRST. Whatever the first store already sealed is then unopenable, for good.
//
// WHY IT IS A PRODUCT HAZARD AND NOT A TEST HAZARD. P0-16/P0-17 adopt and
// encrypt the user's entire existing history on first authenticated launch --
// 1,547 conversations on this machine -- and P0-112 made that launch happen for
// every upgrading user. A key rotation racing that one-way migration is silent,
// permanent loss of the only data in this product the user cannot reconstruct.
// It surfaced as a 500 from LoadConversation in the share suite (P4-28), which
// is a flaky test only in the sense that a smoke alarm is a noisy appliance.
//
// WHAT THIS TEST DOES. Each round is a genuine first run: the key store is
// emptied and a fresh global manager installed, then several ChatStores are
// released at once and each saves a conversation. Afterwards every one of them
// must still be able to read what it wrote. A rotation makes an earlier writer's
// file undecryptable, which is precisely what the assertion catches.
//
// It is deliberately NOT parallel and it does mutate process-global encryption
// state, because the defect IS in process-global state; the previous manager is
// restored on cleanup.
func TestConcurrentChatStoresDoNotRotateTheMasterKey(t *testing.T) {
	// Not t.TempDir for HOME: security's global audit logger opens
	// $HOME/.rigrun/audit.log on first use and keeps the handle, and on Windows
	// t.TempDir's cleanup fails the test when it cannot delete an open file.
	home, err := os.MkdirTemp("", "rigrun-keyrace-home-")
	if err != nil {
		t.Fatalf("temp home: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(home) })
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	previous := security.GlobalEncryptionManager()
	t.Cleanup(func() { security.SetGlobalEncryptionManager(previous) })

	const (
		rounds = 12
		racers = 4
	)

	root := t.TempDir()
	var lost []string

	for r := 0; r < rounds; r++ {
		// A genuine first run: no key on disk, no cipher in memory.
		ks, ksErr := security.NewKeyStore()
		if ksErr != nil {
			t.Fatalf("round %d: new key store: %v", r, ksErr)
		}
		if delErr := ks.Delete(); delErr != nil {
			t.Fatalf("round %d: clearing the key store: %v", r, delErr)
		}
		fresh, freshErr := security.NewEncryptionManager()
		if freshErr != nil {
			t.Fatalf("round %d: new encryption manager: %v", r, freshErr)
		}
		security.SetGlobalEncryptionManager(fresh)

		stores := make([]*ChatStore, racers)
		for i := range stores {
			dir := filepath.Join(root, fmt.Sprintf("round%02d-store%d", r, i))
			s, storeErr := NewChatStoreWithDir(dir)
			if storeErr != nil {
				t.Fatalf("round %d store %d: %v", r, i, storeErr)
			}
			stores[i] = s
		}

		start := make(chan struct{})
		saveErrs := make([]error, racers)
		var wg sync.WaitGroup
		for i := range stores {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				convID := fmt.Sprintf("conv_r%02d_s%d", r, i)
				conv, msgs := fixtureConversation(convID, "the quarterly numbers are not public")
				<-start
				saveErrs[i] = stores[i].SaveConversation(conv, msgs)
			}(i)
		}
		close(start)
		wg.Wait()

		for i := range stores {
			convID := fmt.Sprintf("conv_r%02d_s%d", r, i)
			if saveErrs[i] != nil {
				lost = append(lost, fmt.Sprintf("round %d store %d: save refused: %v", r, i, saveErrs[i]))
				continue
			}
			_, msgs, loadErr := stores[i].LoadConversation(convID)
			if loadErr != nil {
				lost = append(lost, fmt.Sprintf("round %d store %d: %s no longer opens: %v", r, i, convID, loadErr))
				continue
			}
			if len(msgs) != 2 {
				lost = append(lost, fmt.Sprintf("round %d store %d: %s came back with %d messages, want 2", r, i, convID, len(msgs)))
			}
		}
	}

	if len(lost) > 0 {
		t.Fatalf("%d of %d concurrently-written conversations could not be read back by the store that wrote them:\n  %s\n\nThat is the master key being rotated mid-flight by a second ChatStore resolving its encryptor at the same moment. On the P0-16/P0-17 adoption path this is silent, permanent loss of a user's history. See EncryptionManager.Initialize.",
			len(lost), rounds*racers, joinLines(lost))
	}
}

// TestInitializeRefusesToOverwriteAnExistingKey is the deterministic half of
// P0-120: the race above needs two goroutines to land in the same microsecond,
// but the property it exploits is plain and needs none.
//
// Initialize() generated a key and stored it with no regard for what was
// already there, so ANY second call -- racing, or simply a caller that checked
// IsInitialized() on a different manager instance, which
// internal/server/orchestrator_stack_store.go does -- destroyed the only thing
// that could open the conversations already on disk. Deliberate rotation has
// its own door (RotateKey), which re-encrypts before it replaces; Initialize
// has no business being that door by accident.
func TestInitializeRefusesToOverwriteAnExistingKey(t *testing.T) {
	home, err := os.MkdirTemp("", "rigrun-keyinit-home-")
	if err != nil {
		t.Fatalf("temp home: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(home) })
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	first, err := security.NewEncryptionManager()
	if err != nil {
		t.Fatalf("new encryption manager: %v", err)
	}
	if err := first.Initialize(); err != nil {
		t.Fatalf("first Initialize: %v", err)
	}

	secret := []byte("the quarterly numbers are not public")
	sealed, err := first.Encrypt(secret)
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}

	// A second manager over the same key store. This is exactly the shape
	// orchestrator_stack_store.encryptSecret has.
	second, err := security.NewEncryptionManager()
	if err != nil {
		t.Fatalf("second encryption manager: %v", err)
	}
	if initErr := second.Initialize(); initErr == nil {
		t.Error("Initialize() overwrote an existing master key and reported success; a second call must refuse, because the key it replaces is the only thing that can open the history already sealed on disk")
	}

	// The original key must still be the one on disk and in the manager.
	back, err := first.Decrypt(sealed)
	if err != nil {
		t.Fatalf("the conversation sealed before the second Initialize can no longer be opened: %v", err)
	}
	if string(back) != string(secret) {
		t.Errorf("decrypted %q, want %q", back, secret)
	}

	third, err := security.NewEncryptionManager()
	if err != nil {
		t.Fatalf("third encryption manager: %v", err)
	}
	if !third.IsInitialized() {
		t.Fatal("a manager built after the refused Initialize cannot load the key at all")
	}
	back2, err := third.Decrypt(sealed)
	if err != nil {
		t.Fatalf("a freshly-loaded manager cannot open what the first one sealed: %v", err)
	}
	if string(back2) != string(secret) {
		t.Errorf("reloaded manager decrypted %q, want %q", back2, secret)
	}
}

func joinLines(s []string) string {
	out := ""
	for i, v := range s {
		if i > 0 {
			out += "\n  "
		}
		out += v
	}
	return out
}
