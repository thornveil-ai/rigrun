// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// These tests cover P0-4: conversation files were world-readable plaintext JSON
// while the product's SC-28 narrative claimed encryption at rest.
//
// The load-bearing assertion is the negative one — that the message text does
// not appear in the bytes on disk. Everything else in this file exists to keep
// that assertion honest: an isolated key so it is not measuring the developer's
// own master key, a plaintext fixture so the fix cannot be "encrypt everything
// and orphan the old files", and a stderr capture so the plaintext fallback
// cannot become the silent default that this whole ledger exists to remove.

// TEST HELPERS

// newIsolatedEncryptionManager returns an EncryptionManager whose master key
// lives in a temp directory rather than the developer's real ~/.rigrun.
//
// The manager resolves its key path through os.UserHomeDir at call time, so
// redirecting HOME/USERPROFILE is enough. Without this the test would either
// encrypt against whatever key happens to be on the machine or, on a machine
// with no key, mint one in the user's home as a side effect of running tests.
func newIsolatedEncryptionManager(t *testing.T) *security.EncryptionManager {
	t.Helper()

	// Not t.TempDir: security's global audit logger opens $HOME/.rigrun/audit.log
	// on first use and holds the handle for the life of the process, and on
	// Windows t.TempDir's cleanup fails the test when it cannot delete an open
	// file. Best-effort removal instead — a leaked temp dir is not a test result.
	home, err := os.MkdirTemp("", "rigrun-enc-home-")
	if err != nil {
		t.Fatalf("temp home: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(home) })

	t.Setenv("HOME", home)        // unix
	t.Setenv("USERPROFILE", home) // windows
	t.Setenv("XDG_CONFIG_HOME", home)

	em, err := security.NewEncryptionManager()
	if err != nil {
		t.Fatalf("new encryption manager: %v", err)
	}
	if err := em.Initialize(); err != nil {
		t.Fatalf("initialize encryption: %v", err)
	}
	if !em.IsInitialized() {
		t.Fatal("encryption manager reports uninitialized after Initialize")
	}
	return em
}

// newEncryptedTestStore returns a store wired to an isolated key.
func newEncryptedTestStore(t *testing.T) (*ChatStore, string) {
	t.Helper()

	em := newIsolatedEncryptionManager(t)

	dir := t.TempDir()
	store, err := NewChatStoreWithDir(dir)
	if err != nil {
		t.Fatalf("new chat store: %v", err)
	}
	store.SetEncryptionManager(em)
	return store, dir
}

// fixtureConversation builds a conversation whose message text is distinctive
// enough that finding it in a file cannot be a coincidence.
func fixtureConversation(id, secret string) (*Conversation, []*Message) {
	now := time.Date(2026, 8, 22, 12, 0, 0, 0, time.UTC)
	conv := &Conversation{
		ID:             id,
		UserID:         "user1",
		Title:          "Q3 compensation review",
		Model:          "sonnet",
		Classification: "unclassified",
		CreatedAt:      now,
		UpdatedAt:      now,
		MessageCount:   2,
		RootID:         "msg_root",
	}
	rootID := "msg_root"
	messages := []*Message{
		{
			ID:             rootID,
			ConversationID: id,
			Role:           RoleUser,
			Content:        MessageContent{Type: "text", Text: secret},
			CreatedAt:      now,
			Status:         StatusDelivered,
		},
		{
			ID:             "msg_reply",
			ConversationID: id,
			ParentID:       &rootID,
			Role:           RoleAssistant,
			Content:        MessageContent{Type: "text", Text: "Understood."},
			CreatedAt:      now,
			Status:         StatusDelivered,
		},
	}
	return conv, messages
}

// assertOwnerOnlyMode checks the 0600 file mode.
//
// Skipped on Windows because Go does not model NTFS ACLs: os.Stat reports 0666
// for any writable file and 0444 for a read-only one, so 0600 and 0644 are
// literally the same observation there. The mode argument still matters on
// Windows for anyone syncing ~/.rigrun to a POSIX filesystem, it just cannot
// be asserted from this side.
func assertOwnerOnlyMode(t *testing.T, path string) {
	t.Helper()

	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat %s: %v", path, err)
	}
	if runtime.GOOS == "windows" {
		t.Logf("mode assertion skipped on windows (os.Stat reports %v; NTFS ACLs are not modelled)", info.Mode().Perm())
		return
	}
	if got := info.Mode().Perm(); got != 0600 {
		t.Errorf("conversation file mode = %04o, want 0600 (group/other must not be able to read chat history)", got)
	}
}

// TESTS

// TestConversationIsEncryptedOnDisk is the P0-4 regression test: a conversation
// saved through the real store API must not be legible on disk.
func TestConversationIsEncryptedOnDisk(t *testing.T) {
	store, dir := newEncryptedTestStore(t)

	const secret = "my social security number is 531-88-4402 and the safe combo is 17-42-09"
	conv, messages := fixtureConversation("conv_enc_test", secret)

	if err := store.SaveConversation(conv, messages); err != nil {
		t.Fatalf("save conversation: %v", err)
	}

	path := filepath.Join(dir, conv.ID+".json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read raw file: %v", err)
	}

	// The message text must not be recoverable by reading the file.
	if bytes.Contains(raw, []byte(secret)) {
		t.Errorf("message text found verbatim in %s: conversation is stored in plaintext", path)
	}
	if bytes.Contains(raw, []byte("531-88-4402")) {
		t.Error("PII fragment found in the file on disk")
	}
	if bytes.Contains(raw, []byte(conv.Title)) {
		t.Error("conversation title found in the file on disk; titles are user content too")
	}

	// And it must not be parseable JSON, which is the shape the old format had.
	var leaked storedConversation
	if err := json.Unmarshal(raw, &leaked); err == nil && leaked.Conversation != nil {
		t.Errorf("file on disk still unmarshals as a plaintext storedConversation (title %q)", leaked.Conversation.Title)
	}

	assertOwnerOnlyMode(t, path)

	// A file nobody can read back is not encryption, it is deletion.
	gotConv, gotMsgs, err := store.LoadConversation(conv.ID)
	if err != nil {
		t.Fatalf("load back encrypted conversation: %v", err)
	}
	if gotConv == nil || gotConv.ID != conv.ID || gotConv.Title != conv.Title {
		t.Fatalf("round trip lost conversation metadata: %+v", gotConv)
	}
	if len(gotMsgs) != len(messages) {
		t.Fatalf("round trip returned %d messages, want %d", len(gotMsgs), len(messages))
	}
	if gotMsgs[0].Content.Text != secret {
		t.Errorf("round trip corrupted message text:\n got %q\nwant %q", gotMsgs[0].Content.Text, secret)
	}
	if gotMsgs[1].ParentID == nil || *gotMsgs[1].ParentID != messages[0].ID {
		t.Error("round trip lost the message tree structure")
	}

	// The list and search paths read the files themselves, so they are separate
	// opportunities to forget to decrypt.
	page, err := store.ListConversations("user1", PageCursor{Limit: 10}, false)
	if err != nil {
		t.Fatalf("list conversations: %v", err)
	}
	if len(page.Items) != 1 || page.Items[0].ID != conv.ID {
		t.Fatalf("list returned %d items, want the encrypted conversation", len(page.Items))
	}
	found, err := store.Search("user1", "safe combo", PageCursor{Limit: 10})
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if len(found.Items) != 1 {
		t.Errorf("search over encrypted files returned %d items, want 1", len(found.Items))
	}
}

// TestPlaintextConversationStillLoadsAndMigrates covers the upgrade path: the
// 1,555 plaintext files already sitting in ~/.rigrun/chat cannot become
// unreadable because the user installed a new build.
func TestPlaintextConversationStillLoadsAndMigrates(t *testing.T) {
	store, dir := newEncryptedTestStore(t)

	const legacy = "written by the old build before anything was encrypted"
	conv, messages := fixtureConversation("conv_legacy_plaintext", legacy)

	// Write the pre-P0-4 format directly: bare JSON at 0644.
	blob, err := json.MarshalIndent(&storedConversation{Conversation: conv, Messages: messages}, "", "  ")
	if err != nil {
		t.Fatalf("marshal legacy fixture: %v", err)
	}
	path := filepath.Join(dir, conv.ID+".json")
	if err := os.WriteFile(path, blob, 0644); err != nil {
		t.Fatalf("write legacy fixture: %v", err)
	}

	gotConv, gotMsgs, err := store.LoadConversation(conv.ID)
	if err != nil {
		t.Fatalf("load pre-existing plaintext conversation: %v", err)
	}
	if gotConv == nil || gotConv.Title != conv.Title {
		t.Fatalf("plaintext conversation did not load intact: %+v", gotConv)
	}
	if len(gotMsgs) != 2 || gotMsgs[0].Content.Text != legacy {
		t.Fatalf("plaintext messages did not load intact: %+v", gotMsgs)
	}

	page, err := store.ListConversations("user1", PageCursor{Limit: 10}, false)
	if err != nil {
		t.Fatalf("list with a plaintext file present: %v", err)
	}
	if len(page.Items) != 1 {
		t.Fatalf("list returned %d items, want the plaintext conversation", len(page.Items))
	}

	// Touching it seals it: migration is a side effect of the next save, so an
	// active conversation encrypts itself on its next turn.
	if err := store.SaveConversation(gotConv, gotMsgs); err != nil {
		t.Fatalf("resave: %v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read migrated file: %v", err)
	}
	if bytes.Contains(raw, []byte(legacy)) {
		t.Error("conversation was still plaintext after a save; migration on write did not happen")
	}
	assertOwnerOnlyMode(t, path)

	if _, gotMsgs, err = store.LoadConversation(conv.ID); err != nil {
		t.Fatalf("load after migration: %v", err)
	}
	if len(gotMsgs) != 2 || gotMsgs[0].Content.Text != legacy {
		t.Error("migration lost message content")
	}
}

// TestUnavailableEncryptionRefusesToWrite pins the fail-closed choice: when no
// key is available the save is refused, loudly, and nothing lands on disk.
//
// The tempting alternative is to write plaintext and shout about it, on the
// theory that losing the user's turn is worse than a 0600 file in their own
// home. It is not, because the only way encryption becomes unavailable is a
// missing or unloadable master key -- the same condition that makes every
// already-sealed conversation unreadable. Falling back would not keep history
// working; it would produce a store where everything old is unreadable and
// everything new is in the clear.
func TestUnavailableEncryptionRefusesToWrite(t *testing.T) {
	dir := t.TempDir()
	store, err := NewChatStoreWithDir(dir)
	if err != nil {
		t.Fatalf("new chat store: %v", err)
	}
	// A zero-value manager has no cipher: Encrypt returns ErrNotInitialized,
	// which is what a broken key store looks like from here.
	store.SetEncryptionManager(&security.EncryptionManager{})

	const text = "this must never reach the disk in the clear"
	conv, messages := fixtureConversation("conv_no_key", text)

	var saveErr error
	stderr := captureStderr(t, func() {
		saveErr = store.SaveConversation(conv, messages)
	})

	if saveErr == nil {
		t.Fatal("save succeeded with no encryption key; it must fail closed")
	}

	// The refusal has to be legible to whoever reads the error, not just a
	// generic write failure.
	if !strings.Contains(saveErr.Error(), "unencrypted") {
		t.Errorf("error does not say why the save was refused: %v", saveErr)
	}
	if !strings.Contains(stderr, "SECURITY CRITICAL") || !strings.Contains(stderr, "SC-28") {
		t.Errorf("refusal was quiet, or did not name the control; stderr was:\n%s", stderr)
	}
	if degraded := store.EncryptionUnavailable(); degraded == nil {
		t.Error("EncryptionUnavailable() returned nil after refusing to write")
	}

	// The point of failing closed: no file, and above all no plaintext.
	path := filepath.Join(dir, conv.ID+".json")
	if data, err := os.ReadFile(path); err == nil {
		if strings.Contains(string(data), text) {
			t.Fatalf("refused save still wrote the message in the clear to %s", path)
		}
		t.Errorf("refused save left a file behind at %s", path)
	}
	// Nor a temp file, which rename would otherwise promote later.
	if _, err := os.Stat(path + ".tmp"); err == nil {
		t.Errorf("refused save left a .tmp file behind at %s.tmp", path)
	}
	if _, _, err := store.LoadConversation(conv.ID); err == nil {
		t.Error("a conversation that was refused is loadable; the refusal was not real")
	}
}

// captureStderr runs fn with os.Stderr redirected and returns what was written.
func captureStderr(t *testing.T, fn func()) string {
	t.Helper()

	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe: %v", err)
	}
	orig := os.Stderr
	os.Stderr = w

	// Drain concurrently: a blocked pipe would hang the test rather than fail it.
	done := make(chan string, 1)
	go func() {
		var buf bytes.Buffer
		_, _ = io.Copy(&buf, r)
		done <- buf.String()
	}()

	fn()

	os.Stderr = orig
	_ = w.Close()
	out := <-done
	_ = r.Close()
	return out
}
