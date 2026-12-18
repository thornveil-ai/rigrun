// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package routingapi

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// FINISH.md GATE-CONTRACT, and the last half of P3-158.
//
// Client/server contract drift is one of this project's two dominant defect
// classes, and every filed instance is one shape: a set of allowed strings,
// written down more than once, maintained in one copy. P3-126 was casing
// (an uppercase dialog against a lowercase server -- every value the control
// could send was refused). P0-99 was mis-mapping (FOUO stamped CONFIDENTIAL).
// P3-158 was MEMBERSHIP, and this file closes its remaining half.
//
// What was wrong here: ValidClassificationLevels -- the allow-list this
// package rejects requests with -- had five members and every other layer of
// the product had six. security.ValidClassificationValues accepts CONFIDENTIAL
// on X-Classification, security.ParseClassification maps it,
// chat.ValidClassifications persists it, Go's export dispositions give it CUI's
// handling, server.reclassifyDirection ranks it, and the shared TypeScript enum
// gained it this wave. Only these three routing endpoints answered it with a
// 400. On top of that the 400 named the accepted levels in a HARDCODED prose
// string, in three places -- so the message could go on advertising a set the
// server no longer accepted, and nothing in the tree compared the two.
//
// The tests below are the ones that go red if either half is reverted.

// If somebody deletes ClassConfidential from ValidClassificationLevels, or adds
// a level to one of the two declarations and not the other, this fails.
func TestValidationMessageEnumeratesExactlyTheAcceptedLevels(t *testing.T) {
	named := strings.Split(validClassifications, ", ")
	if len(named) != len(ValidClassificationLevels) {
		t.Fatalf("the 400 message names %d level(s) %q and ValidClassificationLevels accepts %d",
			len(named), named, len(ValidClassificationLevels))
	}
	for _, n := range named {
		if !ValidClassificationLevels[ClassificationLevel(n)] {
			t.Errorf("the 400 message advertises %q, which IsValidClassification rejects. "+
				"An error message that names a value the server refuses is worse than no message, "+
				"because the caller acts on it.", n)
		}
	}
	for level := range ValidClassificationLevels {
		found := false
		for _, n := range named {
			if n == string(level) {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("the server accepts %q and its own 400 message does not name it. "+
				"That is how a caller concludes a valid marking is invalid.", level)
		}
	}
}

// The endpoint-level assertion. A hardcoded message would still pass the test
// above if somebody hardcoded a CORRECT list; this one fails whenever
// CONFIDENTIAL stops being accepted, whatever the message says.
func TestRoutingEndpointsAcceptEveryStoredClassification(t *testing.T) {
	mux, _ := newEngineRoutingMux(t, 500)

	// The stored vocabulary is the one the conversation store persists. A
	// marking a user can HAVE on a conversation and cannot ASK ABOUT is the
	// P3-158 defect restated as a user-visible one: the routing panel refuses
	// to explain a conversation the product itself created.
	for stored := range chat.ValidClassifications {
		marking := strings.ToUpper(stored)
		t.Run(marking, func(t *testing.T) {
			if !IsValidClassification(marking) {
				t.Fatalf("chat.ValidClassifications persists %q and routingapi refuses %q. "+
					"These are one vocabulary in two spellings; a member on one side and not the "+
					"other is FINISH.md P3-158.", stored, marking)
			}

			raw, err := json.Marshal(RoutingDecideRequest{
				Query:          "summarise this paragraph",
				Classification: ClassificationLevel(marking),
			})
			if err != nil {
				t.Fatalf("marshal: %v", err)
			}
			req := httptest.NewRequest("POST", "/api/v1/routing/decide", bytes.NewReader(raw))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("POST /api/v1/routing/decide with classification=%q = %d, want 200: %s",
					marking, rec.Code, rec.Body.String())
			}
		})
	}
}

// The negative arm. Without it the test above passes for a service that
// accepts everything, which is the AC-4 failure the validation exists to
// prevent -- and it is the P0-88 shape: an assertion that cannot fail.
func TestRoutingEndpointsStillRefuseAnUnknownMarking(t *testing.T) {
	mux, _ := newEngineRoutingMux(t, 500)

	raw, err := json.Marshal(RoutingDecideRequest{
		Query:          "summarise this paragraph",
		Classification: ClassificationLevel("COSMIC_TOP_SECRET"),
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	req := httptest.NewRequest("POST", "/api/v1/routing/decide", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("POST /api/v1/routing/decide with an invented marking = %d, want 400", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "CONFIDENTIAL") {
		t.Errorf("the 400 body does not name CONFIDENTIAL among the valid levels: %s", rec.Body.String())
	}
}

// The header half of the same vocabulary, asserted from the OTHER package's
// declaration. security.ValidClassificationValues is the X-Classification
// allow-list; routingapi's is the request-body allow-list; they answer the same
// question about the same request.
//
// STATE OF THAT PATH, checked rather than assumed, and UPDATED IN WAVE 37 when
// the answer changed. 36H found the header allow-list unreachable:
// security.ValidClassificationValues was read only by
// security.ValidateClassificationHeaders, called only by
// security.ValidateAndEnforceClassification, which had ZERO references in the
// tree -- not one caller, not one test -- and whose error string advertised
// "UNCLASSIFIED, CUI, SECRET, TOP_SECRET" while the map also accepted
// CONFIDENTIAL. It reported that rather than deleting it.
//
// FINISH.md P0-143 resolved it: both functions are GONE. The header is not
// validated centrally at all, ten handlers read it with their own local parse,
// and security/classification.go now says so where the map is declared instead
// of implying otherwise with a function that never ran.
//
// The map survived the deletion, and THIS TEST is the reason it could: it is
// the only thing holding the two vocabularies together while one of them is
// unenforced. If the header path is ever built for real, it must not come back
// disagreeing with the live one. A dead declaration that drifts in silence is
// how it gets revived wrong.
//
// They still disagree, in one direction, and this test PINS the disagreement
// rather than papering over it: FOUO is a body marking this package accepts and
// the header allow-list does not. That is deliberate on the security side --
// security.ParseClassification canonicalises FOUO to CUI Basic per 32 CFR Part
// 2002 and the level does not exist there at all -- so the two sets are not
// required to be equal. What IS required is that neither side has a member the
// other rejects for no reason, which is what the CONFIDENTIAL half was.
func TestHeaderAndBodyAllowListsAgreeExceptOnFOUO(t *testing.T) {
	for value := range security.ValidClassificationValues {
		if !ValidClassificationLevels[ClassificationLevel(value)] {
			t.Errorf("X-Classification accepts %q and the request body does not. "+
				"One request, two allow-lists, two answers.", value)
		}
	}
	for level := range ValidClassificationLevels {
		if _, ok := security.ValidClassificationValues[string(level)]; ok {
			continue
		}
		if level == ClassFOUO {
			continue // documented above: canonicalised to CUI, not a level
		}
		t.Errorf("the request body accepts %q and X-Classification does not, and only FOUO "+
			"has a reason to be in that state.", level)
	}
}
