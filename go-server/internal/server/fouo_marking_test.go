// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// FINISH.md P0-99 — selecting FOUO must not stamp the conversation CONFIDENTIAL.
//
// A user picks a DISSEMINATION CONTROL from the Privacy tab and the app used to
// mark the conversation with a NATIONAL-SECURITY CLASSIFICATION LEVEL. That is
// not a label bug, it is a classification-integrity defect: the marking that
// travels with the bytes, goes on the export banner, and is read by every gate
// in the product was not the marking the human chose, and it was a higher one.
//
// The mis-mapping lived in the renderer (conversationStore's FOUO ->
// 'confidential'), but it lived there because it had nowhere else to go:
// chat.ValidClassifications had no "fouo" member, so the client had a level the
// store could not hold and substituted the nearest thing the store WOULD take.
// The fix is here, in the store's own enum, and this test drives the REAL HTTP
// routes to prove the value survives a round trip unchanged.
//
// The direction of the fix (add to Go, do not remove from TypeScript) is argued
// at the ValidClassifications declaration. In one line: this map was the
// outlier. security.ParseClassification, tools.FilterToolsByClassification,
// storage/projects.go, sandbox/hostpolicy.go and routingapi all already
// implement FOUO.
func TestFOUOConversationKeepsItsOwnMarking(t *testing.T) {
	srv, _ := newTestServerWithConvStore(t)

	// /api/v1 is the prefix the desktop's apiFetch uses (lib/api.ts getApiBase),
	// so this is the route a user's click actually reaches. The legacy
	// /v1/conversations POST is a different handler that ignores classification
	// entirely -- reported separately, not this row.
	w := doRequest(t, srv, http.MethodPost, "/api/v1/conversations", map[string]string{
		"title":          "quarterly rollup",
		"model":          "gemma4:e4b",
		"classification": "fouo",
	})
	if w.Code != http.StatusCreated && w.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/conversations with classification=fouo returned %d, want 200/201\nbody: %s",
			w.Code, w.Body.String())
	}
	created := decodeJSON[chat.Conversation](t, w)
	if created.Classification != "fouo" {
		t.Fatalf("created conversation is marked %q, want \"fouo\"\n"+
			"the user picked a dissemination control; storing anything else is a marking nobody chose",
			created.Classification)
	}

	// Read it back through the real GET route: the defect was only visible
	// after the value had been through the store.
	g := doRequest(t, srv, http.MethodGet, "/api/v1/conversations/"+created.ID, nil)
	if g.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/conversations/%s returned %d, want 200\nbody: %s", created.ID, g.Code, g.Body.String())
	}
	loaded := decodeJSON[chat.Conversation](t, g)
	if loaded.Classification != "fouo" {
		t.Fatalf("reloaded conversation is marked %q, want \"fouo\"", loaded.Classification)
	}

	// CONFIDENTIAL is the specific wrong answer this row is about, so name it.
	if loaded.Classification == "confidential" {
		t.Fatalf("FOUO was stored as CONFIDENTIAL — the P0-99 upgrade is back")
	}
}

// The banner is where a wrong marking does the most damage: it is the text that
// travels with the exported bytes, outside the product, onto someone else's
// disk.
func TestFOUOExportsUnderItsOwnBanner(t *testing.T) {
	banner, err := chat.ClassificationBanner("fouo")
	if err != nil {
		t.Fatalf("ClassificationBanner(\"fouo\") returned error %v; a marking the store accepts must have a banner", err)
	}
	if banner != "FOUO" {
		t.Fatalf("ClassificationBanner(\"fouo\") = %q, want \"FOUO\"", banner)
	}

	// FOUO is CUI Basic under a legacy name, so it gets CUI's handling: export
	// only as an encrypted archive.
	if err := chat.CheckExportAllowed("fouo", false); err == nil {
		t.Fatal("CheckExportAllowed(\"fouo\", encrypted=false) allowed a plaintext export; FOUO carries CUI's handling caveat")
	}
	if err := chat.CheckExportAllowed("fouo", true); err != nil {
		t.Fatalf("CheckExportAllowed(\"fouo\", encrypted=true) refused: %v; an encrypted FOUO export is permitted", err)
	}
}

// The three classification tables in the chat package are keyed by the same set
// and are hand-maintained. Adding a level to one and forgetting the others is
// exactly how a valid marking becomes an un-exportable conversation, so the
// lockstep is asserted rather than remembered.
func TestClassificationTablesCoverValidClassifications(t *testing.T) {
	for level := range chat.ValidClassifications {
		if _, err := chat.ClassificationBanner(level); err != nil {
			t.Errorf("%q is in ValidClassifications but has no banner: %v\n"+
				"a conversation the server accepts would refuse to export", level, err)
		}
		if _, err := chat.ExportDispositionFor(level); err != nil {
			t.Errorf("%q is in ValidClassifications but has no export disposition: %v", level, err)
		}
		if reclassifyDirection("unclassified", level) == "unknown" {
			t.Errorf("%q is in ValidClassifications but reclassifyDirection cannot rank it;\n"+
				"the audit record for a correction to this level would say direction=unknown", level)
		}
	}
}
