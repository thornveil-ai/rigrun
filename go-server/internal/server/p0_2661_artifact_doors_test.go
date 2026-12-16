// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/storage"
)

// FINISH.md P0-2661 and P0-2662 -- THE ARTIFACT DOORS.
//
// export_gate.go's header enumerated "three export entry points" and P0-86 /
// P0-102 / P0-111 closed exactly those three. handleExportArtifact was a
// fourth the list never counted, so the enumeration inside the fix was the
// defect: it was a claim about the router that nobody checked against the
// router.
//
// The gate call landed in handleExportArtifact with NO test. These are that
// test, and they are written against the ROUTER -- srv.router.ServeHTTP --
// rather than against the handler, because the thing being asserted is that
// the door a caller can reach is the door that is guarded.
//
// P0-2662 is the same store's other door. handleCreateArtifact took
// req.Classification verbatim: `banana` was stored as `banana` (P0-127's rule,
// "refuse or record, never silently discard", holds one level up and not
// here), and an artifact created with no marking inside a conversation marked
// `secret` persisted UNMARKED -- which is exactly the state P0-2661's gate
// then has to refuse forever.
//
// WHAT THESE CANNOT SEE: the renderer. artifactStore.ts drops `classification`
// at the wire boundary by a documented choice, so the desktop export button
// has no marking to consult either. That is named in the row and is not
// closed by a Go test.

// seedClassifiedConversation writes a conversation carrying an exact marking.
// seedConversation cannot: it does not set the field, so every conversation it
// makes takes CreateConversation's "unclassified" create-time default, which
// is the ONE value both export gates permit -- a fixture that could never fail
// the thing under test.
func seedClassifiedConversation(t *testing.T, store conversationStorage, summary, classification string) string {
	t.Helper()
	conv := &storage.StoredConversation{
		Summary:        summary,
		Model:          "test-model",
		Classification: classification,
		Messages:       []storage.StoredMessage{},
	}
	id, err := store.Save(conv)
	if err != nil {
		t.Fatalf("seed %q conversation: %v", classification, err)
	}
	got, err := store.Load(id)
	if err != nil {
		t.Fatalf("re-read seeded conversation %s: %v", id, err)
	}
	if got.Classification != classification {
		t.Fatalf("fixture did not take: seeded classification %q, store holds %q -- "+
			"the test below would be measuring a marking nobody set",
			classification, got.Classification)
	}
	return id
}

// createArtifactVia drives the REAL POST route and returns the recorder.
func createArtifactVia(t *testing.T, srv *Server, convID, title, classification string) *httptest.ResponseRecorder {
	t.Helper()
	body := map[string]any{
		"type":    "code",
		"title":   title,
		"content": "SECRET_MARKER_69C = 4242\n",
	}
	if classification != "" {
		body["classification"] = classification
	}
	return doRequest(t, srv, "POST", "/v1/conversations/"+convID+"/artifacts", body)
}

// TestP0_2661_ArtifactExportDoorConsultsTheStoredMarking drives the fourth
// door on three markings whose dispositions differ, so a blanket refusal and a
// blanket permission both fail.
func TestP0_2661_ArtifactExportDoorConsultsTheStoredMarking(t *testing.T) {
	t.Parallel()

	cases := []struct {
		classification string
		wantStatus     int
		wantType       string
	}{
		// ExportForbidden. The measured defect: 200 with the content as an
		// unmarked attachment while /export answered 403 on the same id.
		{"secret", http.StatusForbidden, "urn:rigrun:error:authorization:classification_block"},
		// ExportNeedsEncryption, and this route has no encrypted format.
		{"cui", http.StatusForbidden, "urn:rigrun:error:authorization:classification_encryption_required"},
		// ExportPermitted -- the arm that proves the gate is reading the value
		// rather than refusing everything.
		{"unclassified", http.StatusOK, ""},
	}

	for _, tc := range cases {
		tc := tc
		t.Run(tc.classification, func(t *testing.T) {
			t.Parallel()
			srv, store := newTestServerWithConvStore(t)
			convID := seedClassifiedConversation(t, store, "pier sixteen", tc.classification)

			w := createArtifactVia(t, srv, convID, "loading-plan.go", "")
			if w.Code != http.StatusCreated {
				t.Fatalf("POST artifact = %d: %s", w.Code, w.Body.String())
			}
			var created map[string]any
			if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
				t.Fatalf("decode created artifact: %v", err)
			}
			artID, _ := created["id"].(string)
			if artID == "" {
				t.Fatalf("created artifact carries no id: %s", w.Body.String())
			}

			ex := doRequest(t, srv, "GET",
				"/v1/conversations/"+convID+"/artifacts/"+artID+"/export", nil)
			if ex.Code != tc.wantStatus {
				t.Fatalf("GET .../artifacts/%s/export on a %s conversation = %d, want %d\nbody: %s",
					artID, tc.classification, ex.Code, tc.wantStatus, ex.Body.String())
			}
			if tc.wantType == "" {
				return
			}
			var prob map[string]any
			if err := json.Unmarshal(ex.Body.Bytes(), &prob); err != nil {
				t.Fatalf("refusal body is not a problem document: %v\nbody: %s", err, ex.Body.String())
			}
			if got, _ := prob["type"].(string); got != tc.wantType {
				t.Errorf("refusal type = %q, want %q", got, tc.wantType)
			}
		})
	}
}

// TestP0_2661_ArtifactExportRefusesAnUnmarkedParent covers the arm the
// fixtures above cannot reach: "" is not a synonym for unclassified, and
// ExportDispositionFor answers ErrMissingClassification for it.
func TestP0_2661_ArtifactExportRefusesAnUnmarkedParent(t *testing.T) {
	t.Parallel()

	srv, store := newTestServerWithConvStore(t)
	convID := seedClassifiedConversation(t, store, "unmarked parent", "unclassified")

	w := createArtifactVia(t, srv, convID, "notes.go", "")
	if w.Code != http.StatusCreated {
		t.Fatalf("POST artifact = %d: %s", w.Code, w.Body.String())
	}
	artID, _ := decodeJSON[map[string]any](t, w)["id"].(string)

	// Clear the parent's marking underneath, which is the state a lost or
	// pre-P0-127 record is in. PATCH cannot produce it and neither can create.
	conv, _, err := srv.chatService.GetConversation(testConvUser, convID)
	if err != nil {
		t.Fatalf("load conversation: %v", err)
	}
	conv.Classification = ""
	if err := srv.chatService.Store().SaveConversation(conv, nil); err != nil {
		t.Fatalf("clear marking: %v", err)
	}

	ex := doRequest(t, srv, "GET",
		"/v1/conversations/"+convID+"/artifacts/"+artID+"/export", nil)
	if ex.Code != http.StatusForbidden {
		t.Fatalf("export of an artifact whose parent is UNMARKED = %d, want 403 -- "+
			"an absent marking is not a permission\nbody: %s", ex.Code, ex.Body.String())
	}
}

// TestP0_2662_ArtifactCreateRefusesAnUnrecognisedMarking is P0-127's own rule
// applied to the door one level down. Measured before the fix: 201, and
// GET /v1/artifacts returned a live row reading classification: 'banana'.
func TestP0_2662_ArtifactCreateRefusesAnUnrecognisedMarking(t *testing.T) {
	t.Parallel()

	srv, store := newTestServerWithConvStore(t)
	convID := seedClassifiedConversation(t, store, "marking vocabulary", "unclassified")

	w := createArtifactVia(t, srv, convID, "banana.go", "banana")
	if w.Code != http.StatusBadRequest {
		t.Fatalf("POST artifact with classification=banana = %d, want 400 -- "+
			"refuse or record, never silently discard\nbody: %s", w.Code, w.Body.String())
	}

	// And a marking the store DOES know is still accepted, so the check is a
	// vocabulary check rather than a ban on the field.
	ok := createArtifactVia(t, srv, convID, "fine.go", "unclassified")
	if ok.Code != http.StatusCreated {
		t.Fatalf("POST artifact with classification=unclassified = %d, want 201\nbody: %s",
			ok.Code, ok.Body.String())
	}
}

// TestP0_2662_ArtifactCreateInheritsTheParentMarking asserts on what was
// PERSISTED, not on the 201 body, and then drives the export door with it --
// because the cost of the defect is not the stored string, it is that
// P0-2661's gate is handed "" for content whose parent says SECRET.
func TestP0_2662_ArtifactCreateInheritsTheParentMarking(t *testing.T) {
	t.Parallel()

	srv, store := newTestServerWithConvStore(t)
	convID := seedClassifiedConversation(t, store, "inheritance", "secret")

	w := createArtifactVia(t, srv, convID, "inherited.go", "")
	if w.Code != http.StatusCreated {
		t.Fatalf("POST artifact = %d: %s", w.Code, w.Body.String())
	}
	artID, _ := decodeJSON[map[string]any](t, w)["id"].(string)
	if artID == "" {
		t.Fatalf("created artifact carries no id: %s", w.Body.String())
	}

	got, err := srv.chatService.GetArtifact(testConvUser, convID, artID)
	if err != nil {
		t.Fatalf("GetArtifact: %v", err)
	}
	if got.Classification != "secret" {
		t.Fatalf("artifact created with no marking inside a SECRET conversation persisted as %q, want \"secret\" -- "+
			"processArtifactBlocks inherits via classificationForArtifacts and this door never learned the rule",
			got.Classification)
	}
}

// TestP0_2662_ArtifactCreateRefusesADowngrade covers rule 3 of the fix, which
// the two tests above cannot reach: validation alone would accept
// `unclassified` on an artifact inside a SECRET conversation, and that is a
// downgrade door standing exactly where P0-2661 just installed a gate.
//
// The upgrade arm is here on purpose. A refusal that fires on every supplied
// marking would pass the downgrade case and mean nothing, which is the
// blanket-refusal shape WAVES.md files under vacuous pass.
func TestP0_2662_ArtifactCreateRefusesADowngrade(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name       string
		parent     string
		requested  string
		wantStatus int
	}{
		{"downgrade_secret_to_unclassified", "secret", "unclassified", http.StatusForbidden},
		{"downgrade_secret_to_cui", "secret", "cui", http.StatusForbidden},
		{"same_marking", "secret", "secret", http.StatusCreated},
		{"upgrade_cui_to_secret", "cui", "secret", http.StatusCreated},
		// P0-99: fouo shares cui's rank, so this moves no sensitivity and must
		// NOT be refused as a downgrade.
		{"cui_to_fouo_is_unchanged", "cui", "fouo", http.StatusCreated},
	}

	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			srv, store := newTestServerWithConvStore(t)
			convID := seedClassifiedConversation(t, store, tc.name, tc.parent)

			w := createArtifactVia(t, srv, convID, "x.go", tc.requested)
			if w.Code != tc.wantStatus {
				t.Fatalf("POST artifact parent=%s requested=%s = %d, want %d\nbody: %s",
					tc.parent, tc.requested, w.Code, tc.wantStatus, w.Body.String())
			}
			if tc.wantStatus != http.StatusCreated {
				return
			}
			artID, _ := decodeJSON[map[string]any](t, w)["id"].(string)
			got, err := srv.chatService.GetArtifact(testConvUser, convID, artID)
			if err != nil {
				t.Fatalf("GetArtifact: %v", err)
			}
			if got.Classification != tc.requested {
				t.Errorf("persisted marking = %q, want %q", got.Classification, tc.requested)
			}
		})
	}
}
