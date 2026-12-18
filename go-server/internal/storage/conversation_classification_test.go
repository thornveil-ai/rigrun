// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// conversation_classification_test.go - FINISH.md P0-111, the migration half.
//
// StoredConversation grew a Classification field so the /v1 export renderer had
// something to mark files with. A schema change is a migration, and the
// question a migration has to answer out loud is what happens to the records
// already on disk.
//
// The answer asserted here: an existing file with no `classification` key loads
// with an EMPTY marking and is not rewritten. It does not become
// "unclassified". Backfilling a marking nobody chose is the same defect this
// row exists to remove from import_handler.go, and a migration is not a licence
// to commit it.

package storage

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// legacyConversationJSON is a conversation file in the shape written before
// StoredConversation had a Classification field. There is no `classification`
// key, because there was no field.
const legacyConversationJSON = `{
  "id": "conv_legacy0000000001",
  "summary": "Pier Sixteen Loading Plan",
  "model": "test-model",
  "created_at": "2026-01-02T03:04:05Z",
  "updated_at": "2026-01-02T03:04:05Z",
  "messages": [
    {
      "id": "msg_legacy0000000001",
      "role": "user",
      "content": "how many pallets fit on the pier",
      "timestamp": "2026-01-02T03:04:05Z"
    }
  ]
}`

func writeLegacyConversation(t *testing.T) (*ConversationStore, string) {
	t.Helper()
	dir := t.TempDir()
	store, err := NewConversationStoreWithDir(dir)
	if err != nil {
		t.Fatalf("NewConversationStoreWithDir: %v", err)
	}
	const id = "conv_legacy0000000001"
	if err := os.WriteFile(filepath.Join(dir, id+".json"), []byte(legacyConversationJSON), 0600); err != nil {
		t.Fatalf("write legacy conversation: %v", err)
	}
	return store, id
}

// The migration's central promise: silence stays silence.
func TestLegacyConversationLoadsUnmarkedNotUnclassified(t *testing.T) {
	t.Parallel()
	store, id := writeLegacyConversation(t)

	conv, err := store.Load(id)
	if err != nil {
		t.Fatalf("Load(%s): %v", id, err)
	}
	if conv.Classification != "" {
		t.Fatalf("a conversation stored before the field existed loaded with classification %q; "+
			"an absent marking must stay absent, not be backfilled", conv.Classification)
	}
}

// Loading must not rewrite the file either. A read that quietly migrates a
// record on disk turns "I looked at it" into "I marked it".
func TestLoadDoesNotBackfillTheFileOnDisk(t *testing.T) {
	t.Parallel()
	store, id := writeLegacyConversation(t)
	path := filepath.Join(store.BaseDir, id+".json")

	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read before: %v", err)
	}
	if _, err := store.Load(id); err != nil {
		t.Fatalf("Load: %v", err)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read after: %v", err)
	}
	if string(before) != string(after) {
		t.Fatalf("Load rewrote the stored conversation:\nbefore:\n%s\nafter:\n%s", before, after)
	}
}

// The list view has to be able to tell an unmarked conversation from an
// UNCLASSIFIED one, or a user only discovers the difference when an export is
// refused.
func TestListCarriesTheMarkingAndDistinguishesUnmarked(t *testing.T) {
	t.Parallel()
	store, _ := writeLegacyConversation(t)

	marked := &StoredConversation{
		Summary:        "Marked",
		Model:          "test-model",
		Classification: "cui",
		CreatedAt:      time.Now(),
		Messages:       []StoredMessage{{ID: "m1", Role: "user", Content: "hi", Timestamp: time.Now()}},
	}
	markedID, err := store.Save(marked)
	if err != nil {
		t.Fatalf("Save: %v", err)
	}

	metas, err := store.List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}

	got := map[string]string{}
	for _, m := range metas {
		got[m.ID] = m.Classification
	}
	if got[markedID] != "cui" {
		t.Fatalf("list dropped the marking: %q, want %q", got[markedID], "cui")
	}
	if v, ok := got["conv_legacy0000000001"]; !ok {
		t.Fatalf("legacy conversation missing from list")
	} else if v != "" {
		t.Fatalf("list invented a marking %q for an unmarked conversation", v)
	}
}

// A marking that is set must survive the round trip through disk, or the field
// is decorative.
func TestClassificationRoundTripsThroughDisk(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	store, err := NewConversationStoreWithDir(dir)
	if err != nil {
		t.Fatalf("NewConversationStoreWithDir: %v", err)
	}

	id, err := store.Save(&StoredConversation{
		Summary:        "Marked",
		Model:          "test-model",
		Classification: "secret",
		Messages:       []StoredMessage{{ID: "m1", Role: "user", Content: "hi", Timestamp: time.Now()}},
	})
	if err != nil {
		t.Fatalf("Save: %v", err)
	}

	// Read the bytes, not just the struct: the JSON key is what the /v1 JSON
	// export ships to the user, so its presence is the thing being asserted.
	raw, err := os.ReadFile(filepath.Join(dir, id+".json"))
	if err != nil {
		t.Fatalf("read file: %v", err)
	}
	var onDisk map[string]any
	if err := json.Unmarshal(raw, &onDisk); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if onDisk["classification"] != "secret" {
		t.Fatalf("on-disk classification = %v, want \"secret\"\n%s", onDisk["classification"], raw)
	}

	back, err := store.Load(id)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if back.Classification != "secret" {
		t.Fatalf("round-tripped classification = %q, want %q", back.Classification, "secret")
	}
}
