// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// FINISH.md P0-1692 -- RETENTION IS A STATED DECISION.
//
// Nothing in the product ever deleted a conversation by age, and nothing said
// so. Audit records, API keys and the cache all have retention; user content
// did not, so the behaviour had already been chosen by default for the whole
// life of the product while `internal/chat/store.go` said only, at one line,
// that the question existed.
//
// OWNER DECISION, 2026-09-21: retention stays ABSENT and becomes STATED. No
// age-based purge is added.
//
// A decision recorded only in a ledger row is a decision the next author will
// not read, so this file is what keeps it. Three assertions, and each one fails
// for a different, specific reason:
//
//  1. the behaviour: a store with two conversations of very different ages
//     returns both, so "no age-based purge" is measured and not read;
//  2. the source statement in store.go;
//  3. the PUBLISHED statement in README.md, because a policy the product never
//     tells a user about is not stated in any sense a user can use.
//
// WHAT IT CANNOT SEE: it does not prove that no OTHER component purges by age.
// It reads this store and this repository's own README, which is where the
// decision was taken and published. A retention sweep added in, say, a
// background job in internal/server would not fail here.

// TestP0_1692_NothingPurgesAConversationByAge is the behavioural arm. The
// fixture deliberately backdates one conversation by four years -- longer than
// any retention value anybody would pick -- so a purge with ANY plausible TTL
// would take it.
func TestP0_1692_NothingPurgesAConversationByAge(t *testing.T) {
	dir := t.TempDir()
	store, err := NewChatStoreWithDir(dir)
	if err != nil {
		t.Fatalf("chat store: %v", err)
	}

	old := time.Now().AddDate(-4, 0, 0)
	ancient := &Conversation{
		ID: "conv_p01692ancient", UserID: "u1", Title: "four years old",
		Model: "test-model", Classification: "unclassified",
		CreatedAt: old, UpdatedAt: old,
	}
	fresh := &Conversation{
		ID: "conv_p01692fresh", UserID: "u1", Title: "today",
		Model: "test-model", Classification: "unclassified",
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}
	for _, c := range []*Conversation{ancient, fresh} {
		if err := store.SaveConversation(c, nil); err != nil {
			t.Fatalf("save %s: %v", c.ID, err)
		}
	}

	// Re-open, because a purge would most plausibly run at load time.
	reopened, err := NewChatStoreWithDir(dir)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	for _, c := range []*Conversation{ancient, fresh} {
		if _, _, err := reopened.LoadConversation(c.ID); err != nil {
			t.Fatalf("LoadConversation(%s) after reopen: %v -- a conversation was removed "+
				"by age. P0-1692's decision is that NO age-based purge exists; if one is "+
				"now wanted it is an owner decision, not a patch.", c.ID, err)
		}
	}
}

// repoRoot walks up from this package to the repository root.
func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := filepath.Abs(".")
	if err != nil {
		t.Fatalf("abs: %v", err)
	}
	// Anchored on go.mod's PARENT, not on README.md: go-server/README.md exists
	// too, so a bare README walk stops one directory short and then reports the
	// repository README as missing -- a COULD-NOT-CHECK wearing a FAIL's
	// clothes. WAVES.md exists only on the maintainer's disk (gitignored), so it
	// cannot be the anchor either.
	for i := 0; i < 8; i++ {
		if _, err := os.Stat(filepath.Join(dir, "go-server", "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	t.Fatalf("COULD NOT CHECK: no directory containing go-server/go.mod found walking up " +
		"from the package directory, so the published-statement assertion measured nothing")
	return ""
}

func TestP0_1692_TheDecisionIsWrittenDownWhereItIsMade(t *testing.T) {
	src, err := os.ReadFile("store.go")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: internal/chat/store.go is unreadable (%v)", err)
	}
	text := strings.ReplaceAll(string(src), "\r\n", "\n")

	if !strings.Contains(text, "USER CONTENT IS KEPT UNTIL THE USER DELETES IT") {
		t.Error("store.go no longer states the retention decision. P0-1692's whole " +
			"deliverable is that the absence stops being silent: the next author to " +
			"open this file must be told that there is no TTL ON PURPOSE, or they " +
			"will read the absence as a gap and fill it.")
	}

	// The absence itself, asserted on the source rather than trusted. A purge
	// keyed on age needs a comparison against a cutoff time, and the three
	// shapes below are how one is spelled in Go.
	purge := regexp.MustCompile(`(?i)(retentiondays|retentionperiod|maxage|olderthan|time\.Now\(\)\.Add\(-)`)
	for i, line := range strings.Split(text, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		if purge.MatchString(line) {
			t.Errorf("store.go:%d looks like an age-based purge: %s\n"+
				"P0-1692's decision is that user content has NO retention timer. If one "+
				"is now wanted, it is an owner decision and this test is where it gets "+
				"revisited.", i+1, strings.TrimSpace(line))
		}
	}
}

func TestP0_1692_TheDecisionIsPublishedToUsers(t *testing.T) {
	readme := filepath.Join(repoRoot(t), "docs", "README-REFERENCE.md")
	raw, err := os.ReadFile(readme)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: docs/README-REFERENCE.md is unreadable (%v)", err)
	}
	text := string(raw)

	for _, want := range []string{
		"How long your conversations are kept",
		"There is no age-based purge",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("README.md no longer publishes %q.\n"+
				"A retention policy the product never tells a user about is not a stated "+
				"policy; it is the silent default P0-1692 was filed against, with a "+
				"comment beside it.", want)
		}
	}

	// The published statement must describe what Delete actually does on disk.
	if !strings.Contains(text, "permanently deletes") {
		t.Error("README.md states the retention policy without stating that Delete " +
			"permanently deletes the conversation and its derived records (B34).")
	}
}
