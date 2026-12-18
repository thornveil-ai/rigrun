// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package memory

import (
	"context"
	"testing"
	"time"
)

// FINISH.md P3-105, the DELETION half -- "deletions are undone by continuing
// to talk".
//
// The mechanism the row named is real and is still here: indexConversation
// calls DeleteBySource(SourceTypeConversation, id) and re-inserts every chunk
// on each pass, so anything with `source_type: conversation` is rebuilt
// whenever a conversation's fingerprint changes. What the row could not know
// is that [[P0-1040]] changed WHO CAN SEE those rows. The Extracted Facts
// panel now sends `source_type=memory_fact`, so the rows a user can list --
// and therefore the only rows `DELETE /v1/memory/{id}` is ever asked for from
// that screen -- are facts, and the indexer does not write facts.
//
// So the two source types have opposite durability, and until this file
// nothing said so or held it:
//
//   memory_fact   USER DATA. Written once by WriteBackMemory from one
//                 exchange. Deleting it is permanent, which is what the
//                 panel's two-step confirm and "permanently delete" tooltip
//                 promise.
//   conversation  INDEX STATE. Derived from the transcript and rebuilt from
//                 it. Deleting one row is not a deletion, it is a cache
//                 eviction, which is why it is no longer offered.
//
// WHAT THIS DOES NOT CLOSE, said rather than implied: the row's FIRST half --
// three Settings switches that are interactive, default on and wired to
// nothing -- is untouched here. Turning memory off is still
// RIGRUN_MEMORY_DISABLE, an operator's environment variable, on a product
// whose pitch is privacy.

// TestADeletedFactIsNotRebuiltByAnIndexPass is the durability claim, driven.
func TestADeletedFactIsNotRebuiltByAnIndexPass(t *testing.T) {
	src := &fakeSource{convs: []SourceConversation{
		conv("c1", time.Now(), "the lighthouse was built in 1847"),
	}}
	idx, vs := newTestIndexer(t, src, &constEmbedder{})

	// An index pass first, so the conversation's own chunks exist.
	if _, err := idx.RunOnce(context.Background()); err != nil {
		t.Fatalf("first index pass: %v", err)
	}

	// A fact, in the shape WriteBackMemory writes it.
	storeMemoryFact(t, vs, "c1", "Jesse's lighthouse was built in 1847")

	facts := factsFor(vs, "c1")
	if len(facts) != 1 {
		t.Fatalf("precondition: %d fact(s) before the delete, want 1", len(facts))
	}
	if err := vs.Delete(facts[0].ID); err != nil {
		t.Fatalf("deleting the fact: %v", err)
	}

	// "Continuing to talk": the conversation changes and is re-indexed. This
	// is the exact event the row says brings a deleted memory back.
	src.convs[0] = conv("c1", time.Now().Add(time.Minute), "the lighthouse was built in 1847 and rebuilt in 1902")
	if _, err := idx.RunOnce(context.Background()); err != nil {
		t.Fatalf("second index pass: %v", err)
	}

	if got := factsFor(vs, "c1"); len(got) != 0 {
		t.Fatalf("a deleted fact came back after an index pass: %d fact(s): %q",
			len(got), got[0].Text)
	}

	// The control arm. If the index pass stopped writing anything at all, the
	// assertion above would pass for a reason that has nothing to do with
	// durability -- which is the vacuous form of this test.
	if chunks := chunksFor(vs, "c1"); len(chunks) == 0 {
		t.Fatal("the index pass wrote no conversation vectors, so this test proved nothing " +
			"about whether a FACT survived it")
	}
}

// TestConversationChunksAreRebuiltDeliberately states the other half.
//
// This is not a defect and must not be "fixed": an index that cannot rebuild
// itself from the source is an index that decays. It is recorded so that the
// next reader of indexConversation's DeleteBySource does not read it as the
// deletion bug P3-105 describes -- the bug was that a user could reach these
// rows through a screen that promised permanence.
func TestConversationChunksAreRebuiltDeliberately(t *testing.T) {
	src := &fakeSource{convs: []SourceConversation{
		conv("c1", time.Now(), "hello there"),
	}}
	idx, vs := newTestIndexer(t, src, &constEmbedder{})

	if _, err := idx.RunOnce(context.Background()); err != nil {
		t.Fatalf("first index pass: %v", err)
	}
	before := chunksFor(vs, "c1")
	if len(before) == 0 {
		t.Fatal("no conversation vectors were written at all")
	}

	for _, r := range before {
		if err := vs.Delete(r.ID); err != nil {
			t.Fatalf("deleting a chunk: %v", err)
		}
	}
	if len(chunksFor(vs, "c1")) != 0 {
		t.Fatal("precondition: the chunks were not removed")
	}

	src.convs[0] = conv("c1", time.Now().Add(time.Minute), "hello there, and again")
	if _, err := idx.RunOnce(context.Background()); err != nil {
		t.Fatalf("second index pass: %v", err)
	}

	if len(chunksFor(vs, "c1")) == 0 {
		t.Error("the index did not rebuild itself from the transcript, which is what it is for")
	}
}

func factsFor(vs *VectorStore, convID string) []VectorRecord {
	var out []VectorRecord
	for _, r := range recordsFor(vs, convID) {
		if r.SourceType == SourceTypeMemoryFact {
			out = append(out, r)
		}
	}
	return out
}

func chunksFor(vs *VectorStore, convID string) []VectorRecord {
	var out []VectorRecord
	for _, r := range recordsFor(vs, convID) {
		if r.SourceType == SourceTypeConversation {
			out = append(out, r)
		}
	}
	return out
}
