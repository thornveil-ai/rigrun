// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// FINISH.md P3-192: "Audit for other silent defaults that convert absence into
// a permitted value before a gate sees it."
//
// This is the instance that audit found, and it is the row's own lesson landing
// on the row's own fix. `chat.NewArtifact` used to open with
//
//	if classification == "" { classification = "unclassified" }
//
// and was cleaned of it. `processArtifactBlocks` -- the ONLY caller that
// derives a marking rather than being handed one -- opened with the identical
// default written as `conversationClassification := "unclassified"`, one layer
// upstream where the constructor could not see it. The constructor's fix was
// therefore inert for the path that mattered.
//
// These drive the REAL streaming entry point (`processArtifactBlocks`) against
// a REAL chat service and assert on what was PERSISTED, not on a return value.

// setupArtifactClassificationServer builds a server with a real chat service and
// one conversation carrying the given marking, written straight to the store so
// an EMPTY marking can be represented (chat.CreateConversation deliberately
// refuses to produce one -- see ResolveCreateClassification).
func setupArtifactClassificationServer(t *testing.T, convID, classification string) *Server {
	t.Helper()

	chatDir := filepath.Join(t.TempDir(), "chat")
	chatStore, err := chat.NewChatStoreWithDir(chatDir)
	if err != nil {
		t.Fatalf("chat store: %v", err)
	}

	s := NewServer(0)
	s.chatService = chat.NewService(chatStore)

	now := time.Now()
	conv := &chat.Conversation{
		ID:     convID,
		UserID: testArtifactUser,
		Title:  "Pier Sixteen Loading Plan",
		Model:  "test-model",
		// Written verbatim, including empty.
		Classification: classification,
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	if err := chatStore.SaveConversation(conv, nil); err != nil {
		t.Fatalf("save conversation: %v", err)
	}
	return s
}

// streamOneArtifact emits a single well-formed artifact through the real
// pipeline and returns it as persisted.
func streamOneArtifact(t *testing.T, s *Server, convID, artID string) *chat.Artifact {
	t.Helper()

	const nonce = "n_class"
	content := artifactBlock(artID, nonce, "go", "cmd/main.go", "entrypoint", "package main")

	w := httptest.NewRecorder()
	r := httptest.NewRequest("POST", "/v1/chat/completions", nil)
	s.processArtifactBlocks(w, w, content, r, convID, nonce)

	got, err := s.chatService.GetArtifact(testArtifactUser, convID, artID)
	if err != nil {
		t.Fatalf("GetArtifact(%s): %v -- the artifact was not persisted at all, so this test cannot say anything about its marking", artID, err)
	}
	return got
}

// TestArtifactInheritsParentMarking is the property the 2026-06-12 hardening
// added and which must not regress: an artifact born inside a marked
// conversation carries that conversation's marking, not a constant.
func TestArtifactInheritsParentMarking(t *testing.T) {
	const convID = "conv_artclass_secret"
	s := setupArtifactClassificationServer(t, convID, "secret")

	got := streamOneArtifact(t, s, convID, "art_bbb22222")

	if got.Classification != "secret" {
		t.Errorf("artifact Classification = %q, want %q -- an artifact extracted from a %q conversation that reports a lower marking has downgraded the content on the way to disk",
			got.Classification, "secret", "secret")
	}
}

// TestArtifactFromUnmarkedConversationStaysUnmarked is the P3-192 assertion.
//
// A conversation the server never marked produces an artifact the server never
// marked. It must NOT produce an `unclassified` one, because `unclassified` is
// not a synonym for "unmarked" -- it is the single value BOTH egress gates
// explicitly permit (`chat.CheckExportAllowed` allows it,
// `isClassificationBlocked` returns false for it). Converting absence into it
// here is precisely the conversion that made P0-127 a leak rather than a
// nuisance.
//
// Reverting `conversationClassification` to `:= "unclassified"` fails this.
func TestArtifactFromUnmarkedConversationStaysUnmarked(t *testing.T) {
	const convID = "conv_artclass_unmarked"
	s := setupArtifactClassificationServer(t, convID, "")

	got := streamOneArtifact(t, s, convID, "art_ccc33333")

	if got.Classification != "" {
		t.Errorf("artifact Classification = %q, want %q (unmarked).\n"+
			"P3-192: the parent conversation carries no marking, so nobody has decided this content is releasable. "+
			"Stamping it %q converts an absence a gate would REFUSE into the one value every gate PERMITS, and does it "+
			"upstream of every gate that reasons correctly about %q.",
			got.Classification, "", "unclassified", "")
	}
}

// TestArtifactMarkingIsNotFabricatedWhenTheParentCannotBeRead covers the other
// absence: the lookup itself failing.
//
// The old code's comment called `unclassified` "the conservative default" for
// this case. It is the opposite: a failed lookup means the marking is UNKNOWN,
// and answering an unknown with the most permissive value in the vocabulary is
// how an artifact from a SECRET conversation becomes shareable because a read
// errored.
//
// Driven through the real path by streaming against a conversation this user
// does not own -- GetConversation returns ErrAccessDenied, which is the same
// branch a transient store failure takes.
func TestArtifactMarkingIsNotFabricatedWhenTheParentCannotBeRead(t *testing.T) {
	const convID = "conv_artclass_otheruser"

	chatDir := filepath.Join(t.TempDir(), "chat")
	chatStore, err := chat.NewChatStoreWithDir(chatDir)
	if err != nil {
		t.Fatalf("chat store: %v", err)
	}
	s := NewServer(0)
	s.chatService = chat.NewService(chatStore)

	now := time.Now()
	// Owned by SOMEONE ELSE. The streaming request runs as testArtifactUser.
	conv := &chat.Conversation{
		ID:             convID,
		UserID:         "a-different-user",
		Title:          "Not yours",
		Model:          "test-model",
		Classification: "secret",
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	if err := chatStore.SaveConversation(conv, nil); err != nil {
		t.Fatalf("save conversation: %v", err)
	}

	// Sanity: the lookup this handler performs really does fail here. Without
	// this the test could pass for the wrong reason.
	if _, _, err := s.chatService.GetConversation(testArtifactUser, convID); err == nil {
		t.Fatalf("GetConversation(%q, %q) succeeded; this test needs the lookup to fail to exercise the branch", testArtifactUser, convID)
	}

	const nonce = "n_class"
	content := artifactBlock("art_ddd44444", nonce, "go", "cmd/main.go", "entrypoint", "package main")
	w := httptest.NewRecorder()
	r := httptest.NewRequest("POST", "/v1/chat/completions", nil)
	s.processArtifactBlocks(w, w, content, r, convID, nonce)

	// The save is refused for the same ownership reason, so nothing lands on
	// disk -- which is correct and is not what this test is about. What it
	// pins is the SOURCE line: the marking handed to chat.NewArtifact must not
	// be a fabricated "unclassified". Assert that directly, at the one seam
	// that can observe it without a persisted record.
	got := classificationForArtifacts(s.chatService, testArtifactUser, convID)
	if got != "" {
		t.Errorf("classificationForArtifacts after a failed parent lookup = %q, want %q.\n"+
			"P3-192: a lookup that FAILED means the marking is unknown. Answering an unknown with %q -- the one value both "+
			"egress gates permit -- is not conservative; it is the most permissive answer available, chosen because a read errored.",
			got, "", "unclassified")
	}
}
