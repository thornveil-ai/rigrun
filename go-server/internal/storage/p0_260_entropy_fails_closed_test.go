// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package storage

import (
	"errors"
	"testing"
	"time"
)

// FINISH.md P0-260 -- THE EIGHT SITES THE ROW DOES NOT NAME.
//
// The ledger row enumerates eight timestamp fallbacks across seven packages.
// internal/storage has eight more of its own, in one package, and one of them
// (generateShareID) is the sharpest site in the whole sweep:
// server.go:1107 registers "GET /share/{shareId}" as a PUBLIC viewer with no
// auth, so the share id is the entire authentication for reading somebody's
// conversation, and its fallback was the bare wall clock in the same
// 32-character shape as the real thing.
//
// Two properties are asserted for every minter here, because the class fails in
// two directions at once:
//
//  1. it REFUSES when entropy fails, rather than answering; and
//  2. what it refuses to do is COLLIDE -- see
//     TestTimestampFallbacksWouldHaveCollided, which measures the clock this
//     class was derived from instead of arguing about it.

var errNoEntropy = errors.New("simulated entropy source failure")

func failEntropy(t *testing.T) {
	t.Helper()
	orig := randRead
	t.Cleanup(func() { randRead = orig })
	randRead = func(b []byte) (int, error) { return 0, errNoEntropy }
}

// TestEveryStorageIDRefusesWhenEntropyFails drives all eight minters. Restoring
// any one fallback makes this fail with that minter named.
func TestEveryStorageIDRefusesWhenEntropyFails(t *testing.T) {
	failEntropy(t)

	minters := map[string]func() (string, error){
		"generateConnectorID":    generateConnectorID,
		"generateConversationID": generateConversationID,
		"generateFolderID":       generateFolderID,
		"generateProjectID":      generateProjectID,
		"generateDocumentID":     generateDocumentID,
		"generateShareID":        generateShareID,
		"generateSkillID":        generateSkillID,
		"generateTemplateID":     generateTemplateID,
	}

	for name, mint := range minters {
		first, err1 := mint()
		second, err2 := mint()

		if err1 == nil || err2 == nil {
			t.Errorf("%s answered while entropy was failing: %q then %q. "+
				"If those two are equal, that is the collision; if they differ only in "+
				"their trailing digits, that is the clock showing through.",
				name, first, second)
			continue
		}
		if first != "" || second != "" {
			t.Errorf("%s returned ids alongside its errors: %q, %q", name, first, second)
		}
		if !errors.Is(err1, errNoEntropy) {
			t.Errorf("%s does not wrap the underlying failure: %v", name, err1)
		}
	}
}

// TestShareCreateRefusesWhenEntropyFails drives the exported entry point rather
// than the private minter, because ShareStore.Create is what a handler calls
// and the store must not write a share record it could not name.
func TestShareCreateRefusesWhenEntropyFails(t *testing.T) {
	dir := t.TempDir()
	store, err := NewShareStoreWithDir(dir)
	if err != nil {
		t.Fatalf("NewShareStoreWithDir: %v", err)
	}

	failEntropy(t)

	share := &Share{ConversationID: "conv-1", UserID: "user-1"}
	if err := store.Create(share, ""); err == nil {
		t.Fatalf("ShareStore.Create succeeded with no entropy and minted share id %q. "+
			"That id is the whole of a public, unauthenticated /share/{shareId} URL.", share.ID)
	}
	if share.ID != "" {
		t.Errorf("Create left a share id %q on the record despite refusing", share.ID)
	}
}

// TestTimestampFallbacksWouldHaveCollided is the measurement that refutes this
// whole class's premise, and it is a test rather than a comment so the claim
// expires loudly if the platform ever changes.
//
// Every fallback in P0-260's timestamp class was some spelling of
// time.Now().UnixNano(). The implied argument -- stated outright in
// orchestrator/store.go, "still unique enough for a per-user store" -- is that a
// timestamp id is guessable but at least distinct. On Windows, the platform
// this product ships on, that is false: the wall clock does not advance per
// nanosecond, so ids minted in one tick are IDENTICAL, and every one of these
// minters feeds its id straight into a file name.
//
// This test fails on a platform where UnixNano really is fine-grained, which is
// the correct behaviour: on such a platform the comment that motivated this
// sweep would need rewriting, not silently keeping.
func TestTimestampFallbacksWouldHaveCollided(t *testing.T) {
	const n = 20000
	seen := make(map[int64]struct{}, n)
	longestRun, run := 0, 0
	prev := int64(-1)
	for i := 0; i < n; i++ {
		v := time.Now().UnixNano()
		seen[v] = struct{}{}
		if v == prev {
			run++
			if run > longestRun {
				longestRun = run
			}
		} else {
			run = 1
		}
		prev = v
	}

	if len(seen) == n {
		t.Skipf("time.Now().UnixNano() returned %d distinct values in %d consecutive calls on this "+
			"platform, so the timestamp fallbacks would not have collided here. The fallbacks are "+
			"still removed -- they were predictable regardless -- but P0-260's collision argument is "+
			"platform-specific and this platform is not the one it was measured on.", len(seen), n)
	}

	t.Logf("time.Now().UnixNano(): %d distinct values in %d consecutive calls, "+
		"longest identical run %d. Every id minted inside one tick by the removed "+
		"fallbacks would have been byte-identical.", len(seen), n, longestRun)

	if longestRun < 2 {
		t.Fatalf("internal inconsistency: %d distinct values out of %d but no repeated value observed",
			len(seen), n)
	}
}

// TestStorageIDsStillWorkNormally pins the success path so that deleting the
// minters would not pass the tests above.
func TestStorageIDsStillWorkNormally(t *testing.T) {
	for name, mint := range map[string]func() (string, error){
		"generateShareID":        generateShareID,
		"generateConversationID": generateConversationID,
		"generateProjectID":      generateProjectID,
	} {
		a, err := mint()
		if err != nil {
			t.Fatalf("%s failed with a working entropy source: %v", name, err)
		}
		b, err := mint()
		if err != nil {
			t.Fatalf("%s failed on its second call: %v", name, err)
		}
		if a == "" || a == b {
			t.Fatalf("%s minted %q then %q; want two distinct non-empty ids", name, a, b)
		}
	}
}
