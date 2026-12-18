// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/discovery"
)

// TestP3510NeverProbedCarriesAStableCode.
//
// P0-303 took a raw HTTP verb off the onboarding Ready step, and the renderer
// could only recognise the never-probed state by matching the English
// sentence — a cross-module text match, pinned by a test that reads
// discovery_handlers.go off disk. That works, and it is a compromise: reword
// the sentence, or translate it, and a renderer in another tree silently
// changes behaviour.
//
// GET /v1/discovery now sends `not_swept_code` beside the sentence, so the
// renderer can branch on an identifier. The sentence stays as the fallback and
// is deliberately unchanged, so 50G's existing gate stays green until the
// ledger switches over and both can be deleted.
func TestP3510NeverProbedCarriesAStableCode(t *testing.T) {
	// discoveryHistory is a package-wide global (deliberately — a discovery
	// result is a fact about the machine and worthless after a restart), so a
	// peer test that ran a probe leaves a cached report behind and this is no
	// longer the never-probed state. The first version of this test found that
	// the honest way: it reported INSTRUMENT BROKEN rather than failing on the
	// wrong thing.
	resetDiscoveryHistoryForTest()
	t.Cleanup(resetDiscoveryHistoryForTest)

	srv := NewServer(0)

	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/discovery", nil))

	if rec.Code != http.StatusOK {
		t.Fatalf("COULD NOT CHECK: GET /v1/discovery = %d, want 200 (the never-probed state is a described body, not a status): %s",
			rec.Code, rec.Body.String())
	}

	var body struct {
		Swept          bool   `json:"swept"`
		NotSweptReason string `json:"not_swept_reason"`
		NotSweptCode   string `json:"not_swept_code"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("COULD NOT CHECK: %v (body: %s)", err, rec.Body.String())
	}

	if body.Swept {
		t.Fatalf("INSTRUMENT BROKEN: a fresh server reports swept=true, so this is not the never-probed state")
	}
	if body.NotSweptCode != discovery.NotSweptNeverProbed {
		t.Errorf("not_swept_code = %q, want %q.\n\n"+
			"Without it the desktop ledger can only recognise this state by matching the English "+
			"sentence in discovery_handlers.go — so rewording or translating that sentence silently "+
			"changes a renderer's behaviour in another tree.",
			body.NotSweptCode, discovery.NotSweptNeverProbed)
	}

	// The sentence is the FALLBACK and must still be there for a consumer that
	// does not know the code — including 50G's current renderer match.
	const mark = "discovery has not run on this server since it started"
	if !strings.Contains(body.NotSweptReason, mark) {
		t.Errorf("not_swept_reason = %q; it no longer contains %q.\n\n"+
			"The desktop matches that literal (discovery-ledger.tsx NEVER_PROBED_MARK) and a test there "+
			"reads this file off disk. Either restore it, or land the renderer switch to not_swept_code "+
			"and delete both the match and its gate in the same change.",
			body.NotSweptReason, mark)
	}
}

// TestP3510AnUncodedNotSweptStateStaysUncoded pins the deliberate absence. The
// four CLI not-swept reasons are printed to a terminal and nothing branches on
// them; inventing codes for them would be a table of identifiers no consumer
// reads, and a default code would make "no code" indistinguishable from a real
// one.
func TestP3510AnUncodedNotSweptStateStaysUncoded(t *testing.T) {
	r := discovery.NotRunReport("--no-probe was passed")
	if r.NotSweptCode != "" {
		t.Errorf("NotRunReport invented a code %q; an uncoded state must stay uncoded", r.NotSweptCode)
	}
	if r.Swept {
		t.Error("NotRunReport reports swept=true")
	}

	coded := discovery.NotRunCoded(discovery.NotSweptNeverProbed, "because")
	if coded.NotSweptCode != discovery.NotSweptNeverProbed || coded.NotSweptReason != "because" {
		t.Errorf("NotRunCoded = (%q, %q), want (%q, %q)",
			coded.NotSweptCode, coded.NotSweptReason, discovery.NotSweptNeverProbed, "because")
	}
}
