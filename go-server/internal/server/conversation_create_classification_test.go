// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"
	"testing"
)

// P0-127: POST /v1/conversations accepted a `classification` the request struct
// did not declare, so encoding/json dropped it and the record took
// CreateConversation's create-time "unclassified" default.
//
// FINISH.md reasons the blast radius is contained because "both egress gates
// refuse an unmarked conversation". That containment never applied: the
// conversation was not UNMARKED, it was MISMARKED as `unclassified`, which is
// the one value share's allowlist and the export gate both permit. A caller
// that asked for `secret` therefore got a record that was publicly shareable.
// TestCreateConversation_MismarkedRecordIsShareable pins that consequence.

func TestCreateConversation_RecordsCallerClassification(t *testing.T) {
	srv, store := newTestServerWithConvStore(t)

	w := doRequest(t, srv, http.MethodPost, "/v1/conversations", map[string]any{
		"summary":        "Target package",
		"model":          "local",
		"classification": "secret",
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("create: status = %d, want 201\nBody: %s", w.Code, w.Body.String())
	}

	got := decodeJSON[ConversationResponse](t, w)
	if got.Classification != "secret" {
		t.Errorf("create response classification = %q, want %q (the response must report what was recorded)",
			got.Classification, "secret")
	}

	stored, err := store.Load(got.ID)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if stored.Classification != "secret" {
		t.Errorf("stored classification = %q, want %q — the caller's marking was discarded and the record was downgraded",
			stored.Classification, "secret")
	}
}

// A create with no marking still reports the marking that was actually
// recorded, rather than an empty string the very next GET would contradict.
func TestCreateConversation_ReportsEffectiveDefaultClassification(t *testing.T) {
	srv, store := newTestServerWithConvStore(t)

	w := doRequest(t, srv, http.MethodPost, "/v1/conversations", map[string]any{
		"summary": "No marking supplied",
		"model":   "local",
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("create: status = %d, want 201\nBody: %s", w.Code, w.Body.String())
	}

	got := decodeJSON[ConversationResponse](t, w)
	stored, err := store.Load(got.ID)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if got.Classification != stored.Classification {
		t.Errorf("create response classification = %q but stored = %q — the create response and the next read disagree",
			got.Classification, stored.Classification)
	}
	if stored.Classification == "" {
		t.Errorf("stored classification = %q, want the documented create-time default", stored.Classification)
	}
}

// An unrecognised level is refused rather than flattened into "unclassified".
func TestCreateConversation_RefusesUnknownClassification(t *testing.T) {
	srv, _ := newTestServerWithConvStore(t)

	w := doRequest(t, srv, http.MethodPost, "/v1/conversations", map[string]any{
		"summary":        "Bogus marking",
		"model":          "local",
		"classification": "ultra_secret",
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 — an unknown marking was accepted and silently downgraded\nBody: %s",
			w.Code, w.Body.String())
	}
}

// P0-127 second half: a caller's malformed body is a 400, not a 500. `title is
// required` answered "Internal Server Error", so a client could not distinguish
// its own bad request from a broken store.
func TestCreateConversation_MissingTitleIs400(t *testing.T) {
	srv, _ := newTestServerWithConvStore(t)

	w := doRequest(t, srv, http.MethodPost, "/v1/conversations", map[string]any{
		"model": "local",
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 for a missing title\nBody: %s", w.Code, w.Body.String())
	}
}

// The consequence FINISH.md believed was contained. A `secret` conversation
// created through /v1 must not be publishable as a share link. Before the fix
// the record was stored as `unclassified`, which isClassificationBlocked
// explicitly permits, so this share succeeded.
func TestCreateConversation_MismarkedRecordIsShareable(t *testing.T) {
	srv, store := newTestServerWithConvStore(t)

	w := doRequest(t, srv, http.MethodPost, "/v1/conversations", map[string]any{
		"summary":        "Target package",
		"model":          "local",
		"classification": "secret",
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("create: status = %d, want 201\nBody: %s", w.Code, w.Body.String())
	}
	id := decodeJSON[ConversationResponse](t, w).ID

	stored, err := store.Load(id)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if !isClassificationBlocked(stored.Classification) {
		t.Fatalf("a conversation created as `secret` stored classification %q, which the share allowlist PERMITS — "+
			"the caller's marking was dropped and the record is publicly shareable", stored.Classification)
	}
}
