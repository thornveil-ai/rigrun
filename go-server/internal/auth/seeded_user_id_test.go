// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package auth

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// P3-187. The account seeded from RIGRUN_DEMO_USER is the ONLY account a
// container deployment logs in as, and conversations are keyed to their owner
// by UserID. UserStore is in memory and is rebuilt on every boot, so seeding
// with a freshly minted uuid handed that account a new identity every start
// and orphaned the entire history on every container recreate.
//
// Verified on a real recreate against docker-compose.production.yml's
// settings before the fix: the token `sub` changed from
// 35a69498-7891-4f11-b983-87f91b0169a3 to 327ba810-4e15-44db-8622-ad38c94fa0d8,
// GET /api/v1/conversations returned {"items":[],"total":0}, and the
// conversation created minutes earlier 404ed -- with its file still on the
// volume and still decrypting.

// TestSeededUserID_IsStableAcrossCalls is the property the whole fix rests on.
// If this can ever return two values for one username, a restart renames the
// operator and their history disappears.
func TestSeededUserID_IsStableAcrossCalls(t *testing.T) {
	t.Parallel()

	first := SeededUserID("admin")
	for i := 0; i < 100; i++ {
		if got := SeededUserID("admin"); got != first {
			t.Fatalf("SeededUserID(%q) is not stable: call %d gave %q, first gave %q", "admin", i, got, first)
		}
	}
	if first == "" {
		t.Fatal("SeededUserID returned an empty id")
	}
}

// TestSeededUserID_DiffersPerUsername: a different RIGRUN_DEMO_USER is a
// different account, and must not inherit the previous one's conversations.
func TestSeededUserID_DiffersPerUsername(t *testing.T) {
	t.Parallel()

	if SeededUserID("admin") == SeededUserID("operator") {
		t.Error("two usernames produced the same seeded id")
	}
}

// TestSeededUserID_IsPinned freezes the derivation.
//
// The value below is not decorative. Changing the namespace, the hash, or the
// input renames every seeded account in every existing deployment and orphans
// its conversations -- exactly the defect this function was written to fix,
// re-introduced by a refactor that looked harmless. A change here has to be
// typed out on purpose.
func TestSeededUserID_IsPinned(t *testing.T) {
	t.Parallel()

	const want = "b1a6b97a-e838-529f-8e0d-cac0e47977ed" // SeededUserID("admin"), observed live in a container token's `sub`
	if got := SeededUserID("admin"); got != want {
		t.Errorf("SeededUserID(\"admin\") = %q, want %q\n"+
			"If this change is deliberate, every existing deployment seeded with this username loses access to its conversations.", got, want)
	}
}

// TestSeededUserID_IsAValidUUID keeps the id shape identical to a minted one,
// so nothing downstream that parses a user id has to learn a second format.
func TestSeededUserID_IsAValidUUID(t *testing.T) {
	t.Parallel()

	uuidRe := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	if got := SeededUserID("admin"); !uuidRe.MatchString(got) {
		t.Errorf("SeededUserID(\"admin\") = %q, which is not a UUID", got)
	}
}

// TestDemoUserSeedUsesTheStableID is the half that matters.
//
// The three tests above prove SeededUserID is stable. They cannot prove
// cmd/serve CALLS it -- and "the caller never asked" was the entire bug: this
// exact stability argument is already written out in CreateUserWithID's doc
// comment, and the demo-user seed still called CreateUser right underneath it.
// So the check is on the SOURCE of the one caller that matters.
func TestDemoUserSeedUsesTheStableID(t *testing.T) {
	t.Parallel()

	// internal/auth -> go-server
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolving module root: %v", err)
	}
	src, err := os.ReadFile(filepath.Join(root, "cmd", "serve", "main.go"))
	if err != nil {
		t.Fatalf("reading cmd/serve/main.go: %v", err)
	}
	text := string(src)

	idx := strings.Index(text, `demoUser := os.Getenv("RIGRUN_DEMO_USER")`)
	if idx < 0 {
		t.Fatal("cannot find the RIGRUN_DEMO_USER seed in cmd/serve/main.go; this test needs updating")
	}
	// Look at the seeding block, not the whole file.
	window := text[idx:min(idx+2000, len(text))]

	if !strings.Contains(window, "auth.SeededUserID(demoUser)") {
		t.Error("the RIGRUN_DEMO_USER seed does not use auth.SeededUserID; a restart will rename the account and orphan its conversations (P3-187)")
	}
	if strings.Contains(window, "userStore.CreateUser(demoUser") {
		t.Error("the RIGRUN_DEMO_USER seed calls CreateUser, which mints a fresh uuid on every boot (P3-187)")
	}
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
