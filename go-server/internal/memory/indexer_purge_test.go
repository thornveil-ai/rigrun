// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package memory

import (
	"context"
	"testing"
	"time"
)

// P1-13, the second trigger. Deleting a conversation purges its memories
// immediately, in the delete path. This is the catch-up: a conversation that
// stopped being live while the server was down, or whose purge failed, is
// picked up by the indexer's next pass.
//
// The two triggers make the same call, DeleteByConversation, which is the
// whole point. Two mechanisms that each decide for themselves what "delete the
// memories" means will eventually disagree, and the disagreement will be a
// deleted conversation whose facts are still being retrieved.

// storeMemoryFact writes a record in the shape WriteBackMemory writes.
func storeMemoryFact(t *testing.T, vs *VectorStore, convID, text string) {
	t.Helper()
	emb := make([]float64, 768)
	emb[0] = 1
	if err := vs.Insert(&VectorRecord{
		SourceType:     SourceTypeMemoryFact,
		SourceID:       convID,
		ConversationID: convID,
		Text:           text,
		Embedding:      emb,
		CreatedAt:      time.Now(),
	}); err != nil {
		t.Fatalf("inserting the fact: %v", err)
	}
}

func recordsFor(vs *VectorStore, convID string) []VectorRecord {
	all, _ := vs.List(0, 10000, "")
	var mine []VectorRecord
	for _, r := range all {
		if r.ConversationID == convID {
			mine = append(mine, r)
		}
	}
	return mine
}

// TestIndexerPurgeTakesMemoryFactsNotJustIndexVectors is the regression.
//
// Revert the purge loop to DeleteBySource(SourceTypeConversation, id) and this
// fails: the index vectors go and the fact stays.
func TestIndexerPurgeTakesMemoryFactsNotJustIndexVectors(t *testing.T) {
	src := &fakeSource{convs: []SourceConversation{
		conv("c1", time.Now(), "hello there"),
	}}
	idx, vs := newTestIndexer(t, src, &constEmbedder{})

	if _, err := idx.RunOnce(context.Background()); err != nil {
		t.Fatalf("first pass: %v", err)
	}
	storeMemoryFact(t, vs, "c1", "I prefer Visual Studio Code version 1.85.")

	if got := len(recordsFor(vs, "c1")); got < 2 {
		t.Fatalf("fixture holds %d record(s) for c1, want the index vector plus the fact", got)
	}

	// The conversation stops being live — deleted, or soft-deleted since the
	// last pass.
	src.convs = nil
	src.softDeleted = 1
	if _, err := idx.RunOnce(context.Background()); err != nil {
		t.Fatalf("purge pass: %v", err)
	}

	if got := recordsFor(vs, "c1"); len(got) != 0 {
		t.Errorf("%d record(s) survived the purge pass for a conversation that is no longer live; first survivor is a %s: %q",
			len(got), got[0].SourceType, got[0].Text)
	}
}

// TestReIndexingAConversationKeepsItsMemoryFacts is the guard on the other
// side, and the reason indexConversation still calls the narrower
// DeleteBySource.
//
// Re-indexing replaces a conversation's index vectors every time its last
// message changes. If that used DeleteByConversation it would delete the facts
// mined from the conversation on every single edit, and nothing would ever put
// them back — a data-loss bug that would look exactly like the memory system
// "not working".
func TestReIndexingAConversationKeepsItsMemoryFacts(t *testing.T) {
	src := &fakeSource{convs: []SourceConversation{
		conv("c1", time.Now(), "hello there"),
	}}
	idx, vs := newTestIndexer(t, src, &constEmbedder{})

	if _, err := idx.RunOnce(context.Background()); err != nil {
		t.Fatalf("first pass: %v", err)
	}
	storeMemoryFact(t, vs, "c1", "I prefer Visual Studio Code version 1.85.")

	// Same conversation, new message: the fingerprint changes and it is
	// re-indexed.
	src.convs = []SourceConversation{conv("c1", time.Now().Add(time.Minute), "hello there", "and one more")}
	if _, err := idx.RunOnce(context.Background()); err != nil {
		t.Fatalf("re-index pass: %v", err)
	}

	facts := 0
	for _, r := range recordsFor(vs, "c1") {
		if r.SourceType == SourceTypeMemoryFact {
			facts++
		}
	}
	if facts != 1 {
		t.Errorf("re-indexing left %d memory fact(s) for c1, want 1 — editing a conversation must not destroy what was learned from it", facts)
	}
}
