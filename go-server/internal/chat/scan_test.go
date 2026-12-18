// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// P1-12 support: ScanLive is what lets a background indexer read the whole
// store without walking the directory itself — which would hand it ciphertext,
// and would hand it the 1,428 soft-deleted conversations that sit alongside
// the live ones in this machine's ~/.rigrun/chat.

func scanTestStore(t *testing.T) *ChatStore {
	t.Helper()
	store, err := NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("store: %v", err)
	}
	return store
}

func scanSeed(t *testing.T, s *ChatStore, id string, deleted bool) {
	t.Helper()
	conv := &Conversation{
		ID: id, UserID: "u", Title: id,
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}
	if deleted {
		d := time.Now()
		conv.DeletedAt = &d
	}
	msgs := []*Message{{
		ID: id + "-m0", ConversationID: id, Role: RoleUser,
		Content: MessageContent{Type: "text", Text: "hello from " + id},
	}}
	if err := s.SaveConversation(conv, msgs); err != nil {
		t.Fatalf("save %s: %v", id, err)
	}
}

func TestScanLiveSkipsSoftDeletedAndCountsThem(t *testing.T) {
	s := scanTestStore(t)
	scanSeed(t, s, "live-1", false)
	scanSeed(t, s, "live-2", false)
	scanSeed(t, s, "gone-1", true)
	scanSeed(t, s, "gone-2", true)
	scanSeed(t, s, "gone-3", true)

	var seen []string
	stats, err := s.ScanLive(func(lc LiveConversation) error {
		seen = append(seen, lc.Conversation.ID)
		return nil
	})
	if err != nil {
		t.Fatalf("ScanLive: %v", err)
	}

	if len(seen) != 2 {
		t.Fatalf("ScanLive yielded %v, want the two live conversations", seen)
	}
	for _, id := range seen {
		if id == "gone-1" || id == "gone-2" || id == "gone-3" {
			t.Fatalf("ScanLive yielded a soft-deleted conversation: %s", id)
		}
	}
	if stats.Files != 5 || stats.Live != 2 || stats.SoftDeleted != 3 {
		t.Fatalf("stats = %+v, want Files 5 / Live 2 / SoftDeleted 3", stats)
	}
}

func TestScanLiveCrossesUsers(t *testing.T) {
	s := scanTestStore(t)
	for _, u := range []string{"anonymous", "dev", "owner"} {
		conv := &Conversation{ID: "c-" + u, UserID: u, Title: u, UpdatedAt: time.Now()}
		if err := s.SaveConversation(conv, []*Message{{
			ID: "m", ConversationID: conv.ID, Role: RoleUser,
			Content: MessageContent{Type: "text", Text: "hi"},
		}}); err != nil {
			t.Fatalf("save: %v", err)
		}
	}

	// The real store here holds conversations under "anonymous", "dev" and
	// eight UUIDs. A user-scoped scan would index one of those groups and
	// silently drop the rest.
	count := 0
	if _, err := s.ScanLive(func(LiveConversation) error { count++; return nil }); err != nil {
		t.Fatalf("ScanLive: %v", err)
	}
	if count != 3 {
		t.Fatalf("ScanLive saw %d conversations across 3 user ids, want 3", count)
	}
}

func TestScanLiveReadsEncryptedConversations(t *testing.T) {
	s := scanTestStore(t)

	s.SetEncryptionManager(newIsolatedEncryptionManager(t))

	scanSeed(t, s, "sealed", false)

	// Prove the file on disk really is ciphertext, or this test is vacuous.
	raw, err := os.ReadFile(filepath.Join(s.baseDir, "sealed.json"))
	if err != nil {
		t.Fatalf("reading the file: %v", err)
	}
	if len(raw) < len(security.EncryptedPrefix) || string(raw[:len(security.EncryptedPrefix)]) != security.EncryptedPrefix {
		t.Fatalf("the conversation on disk is not sealed; this test cannot prove decryption")
	}

	var text string
	if _, err := s.ScanLive(func(lc LiveConversation) error {
		if len(lc.Messages) > 0 {
			text = lc.Messages[0].Content.Text
		}
		return nil
	}); err != nil {
		t.Fatalf("ScanLive: %v", err)
	}
	if text != "hello from sealed" {
		t.Fatalf("ScanLive read %q; an indexer that opened the file directly would get ciphertext", text)
	}
}

// TestScanLiveRefusesWhenNothingCanBeDecoded is the no-silent-failure rule.
//
// A master key that will not load makes every file opaque. A scan that
// tolerated per-file errors would report a serene, successful pass over zero
// conversations, and an indexer built on it would look like an indexer with
// nothing to do.
func TestScanLiveRefusesWhenNothingCanBeDecoded(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"a.json", "b.json"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("not json at all"), 0o600); err != nil {
			t.Fatalf("seeding %s: %v", name, err)
		}
	}
	s, err := NewChatStoreWithDir(dir)
	if err != nil {
		t.Fatalf("store: %v", err)
	}

	stats, err := s.ScanLive(func(LiveConversation) error { return nil })
	if err == nil {
		t.Fatalf("ScanLive reported success over %d unreadable files", stats.Files)
	}
	if !errors.Is(err, ErrStoreUnreadable) {
		t.Fatalf("error = %v, want ErrStoreUnreadable", err)
	}
}

// TestScanLiveToleratesOneBadFile: one corrupt file must not stop the rest.
func TestScanLiveToleratesOneBadFile(t *testing.T) {
	s := scanTestStore(t)
	scanSeed(t, s, "good", false)
	if err := os.WriteFile(filepath.Join(s.baseDir, "bad.json"), []byte("{{{"), 0o600); err != nil {
		t.Fatalf("seeding: %v", err)
	}

	count := 0
	stats, err := s.ScanLive(func(LiveConversation) error { count++; return nil })
	if err != nil {
		t.Fatalf("ScanLive: %v", err)
	}
	if count != 1 || stats.Unreadable != 1 {
		t.Fatalf("count=%d stats=%+v, want 1 live and 1 unreadable", count, stats)
	}
}
