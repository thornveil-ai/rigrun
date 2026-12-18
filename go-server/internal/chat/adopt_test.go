// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const adoptOwner = "11111111-2222-3333-4444-555555555555"

// seedConversationOwnedBy writes a conversation straight to disk under a given
// owner, which is how the pre-authentication files actually look.
func seedConversationOwnedBy(t *testing.T, store *ChatStore, id, owner, title string) {
	t.Helper()
	conv, messages := fixtureConversation(id, "content of "+id)
	conv.UserID = owner
	conv.Title = title
	if err := store.SaveConversation(conv, messages); err != nil {
		t.Fatalf("seed %s: %v", id, err)
	}
}

// TestAdoptClaimsPreAuthConversations is the migration that stops the security
// fix from presenting as data loss. Conversations written while nobody was
// authenticated carry placeholder owners; once a real account exists they would
// be invisible, because listing is by UserID.
func TestAdoptClaimsPreAuthConversations(t *testing.T) {
	store, err := NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("new store: %v", err)
	}

	seedConversationOwnedBy(t, store, "conv_anon_a", "anonymous", "anon A")
	seedConversationOwnedBy(t, store, "conv_anon_b", "anonymous", "anon B")
	seedConversationOwnedBy(t, store, "conv_dev", "dev", "dev one")
	seedConversationOwnedBy(t, store, "conv_empty", "", "no owner at all")

	n, err := store.AdoptLegacyConversations(adoptOwner)
	if err != nil {
		t.Fatalf("adopt: %v", err)
	}
	if n != 4 {
		t.Errorf("adopted %d, want 4", n)
	}

	for _, id := range []string{"conv_anon_a", "conv_anon_b", "conv_dev", "conv_empty"} {
		conv, msgs, err := store.LoadConversation(id)
		if err != nil {
			t.Fatalf("load %s after adoption: %v", id, err)
		}
		if conv.UserID != adoptOwner {
			t.Errorf("%s is owned by %q, want the new owner", id, conv.UserID)
		}
		// Ownership is the only thing that may change.
		if len(msgs) == 0 {
			t.Errorf("%s lost its messages during adoption", id)
		}
	}
}

// TestAdoptLeavesRealAccountsAlone is the half that matters more. Sweeping up
// conversations owned by an actual account would be taking one user's data and
// handing it to another.
func TestAdoptLeavesRealAccountsAlone(t *testing.T) {
	store, err := NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("new store: %v", err)
	}

	const somebodyElse = "99999999-8888-7777-6666-555555555555"
	seedConversationOwnedBy(t, store, "conv_anon", "anonymous", "up for adoption")
	seedConversationOwnedBy(t, store, "conv_real", somebodyElse, "belongs to a person")

	n, err := store.AdoptLegacyConversations(adoptOwner)
	if err != nil {
		t.Fatalf("adopt: %v", err)
	}
	if n != 1 {
		t.Errorf("adopted %d, want 1 -- only the placeholder-owned one", n)
	}

	conv, _, err := store.LoadConversation("conv_real")
	if err != nil {
		t.Fatalf("load the other account's conversation: %v", err)
	}
	if conv.UserID != somebodyElse {
		t.Fatalf("adoption took a real account's conversation: owner is now %q", conv.UserID)
	}
}

// TestAdoptIsIdempotent: this runs on every startup, so a second pass must be a
// no-op rather than rewriting the entire history each boot.
func TestAdoptIsIdempotent(t *testing.T) {
	store, err := NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("new store: %v", err)
	}
	seedConversationOwnedBy(t, store, "conv_anon", "anonymous", "once")

	if n, err := store.AdoptLegacyConversations(adoptOwner); err != nil || n != 1 {
		t.Fatalf("first pass: n=%d err=%v", n, err)
	}
	n, err := store.AdoptLegacyConversations(adoptOwner)
	if err != nil {
		t.Fatalf("second pass: %v", err)
	}
	if n != 0 {
		t.Errorf("second pass adopted %d; adoption is not idempotent", n)
	}
}

// TestAdoptRefusesAnEmptyOwner: assigning history to "" would recreate exactly
// the placeholder ownership this migration exists to clear.
func TestAdoptRefusesAnEmptyOwner(t *testing.T) {
	store, err := NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("new store: %v", err)
	}
	if _, err := store.AdoptLegacyConversations("   "); err == nil {
		t.Fatal("adoption to an empty owner was allowed")
	}
}

// TestAdoptSkipsUnreadableFilesWithoutLosingThem runs across a user's whole
// history at startup. A migration that deletes or truncates what it cannot
// parse is worse than one that leaves it alone.
func TestAdoptSkipsUnreadableFilesWithoutLosingThem(t *testing.T) {
	dir := t.TempDir()
	store, err := NewChatStoreWithDir(dir)
	if err != nil {
		t.Fatalf("new store: %v", err)
	}
	seedConversationOwnedBy(t, store, "conv_anon", "anonymous", "fine")

	junk := filepath.Join(dir, "conv_broken.json")
	const junkBody = "{ this is not json"
	if err := os.WriteFile(junk, []byte(junkBody), 0600); err != nil {
		t.Fatalf("write junk: %v", err)
	}

	n, err := store.AdoptLegacyConversations(adoptOwner)
	if err != nil {
		t.Fatalf("adopt: %v", err)
	}
	if n != 1 {
		t.Errorf("adopted %d, want 1", n)
	}

	got, err := os.ReadFile(junk)
	if err != nil {
		t.Fatalf("the unreadable file was removed: %v", err)
	}
	if strings.TrimSpace(string(got)) != junkBody {
		t.Errorf("the unreadable file was rewritten; adoption must leave it exactly as found:\n%s", got)
	}
}
