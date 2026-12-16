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
	"time"

	"github.com/thornveil-ai/rigrun/internal/router"
)

// FINISH.md P3-133 — the explain endpoint must give the reason that is actually
// why, and must not name a model the product will not use.
//
// Two defects, one cause: POST /api/v1/routing/explain answered from something
// other than the thing that decides. It called the package-level
// RouteQueryDetailed with nil options and a HARDCODED
// security.ClassificationUnclassified, so:
//
//  1. Given a prompt carrying an SSN and CUI markings it answered "Simple
//     complexity -> Local tier". True about the complexity; not why it stayed
//     local. Someone asking "why did this stay local?" was told something that
//     was not the reason, and the one factor the stream path DOES act on was
//     never mentioned because the endpoint could not see it.
//
//  2. It knew nothing about enabled_tiers, so with enabled_tiers ["Local"] in
//     force it still offered Haiku, Sonnet, Opus and GPT-4o as available
//     models -- naming models Auto will not use, including cloud ones.
//
// Both are asserted through the registered mux with the real request shape.

func explain(t *testing.T, mux *http.ServeMux, prompt, classification string) RoutingExplainResponse {
	t.Helper()
	body, err := json.Marshal(RoutingExplainRequest{Prompt: prompt})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	req := httptest.NewRequest("POST", "/api/v1/routing/explain", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if classification != "" {
		req.Header.Set("X-Classification", classification)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/routing/explain = %d, want 200\nbody: %s", rec.Code, rec.Body.String())
	}
	var resp RoutingExplainResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid JSON: %v\nbody: %s", err, rec.Body.String())
	}
	return resp
}

func TestExplainNamesClassificationAsTheReasonWhenItIsTheReason(t *testing.T) {
	mux, _ := newEngineRoutingMux(t, 500)

	// A prompt long and involved enough that complexity alone would not keep it
	// local -- so if the answer is "local", classification is why.
	prompt := "Draft a comprehensive migration plan comparing microservice and " +
		"monolith architectures for the payroll system, including a staged " +
		"rollout, rollback criteria, and a risk register. SSN 123-45-6789."

	resp := explain(t, mux, prompt, "CUI")

	low := strings.ToLower(resp.Reason)
	if !strings.Contains(low, "classification") && !strings.Contains(low, "cui") {
		t.Fatalf("explain reason does not mention the classification that decided it.\n"+
			"got: %q\n"+
			"this is the row verbatim: the user is told something that is not why", resp.Reason)
	}
}

// The unclassified control. Without it, a reason string that mentioned
// "classification" unconditionally would pass the test above and say nothing.
func TestExplainDoesNotBlameClassificationWhenItIsNotTheReason(t *testing.T) {
	mux, _ := newEngineRoutingMux(t, 500)

	resp := explain(t, mux, "hi", "")

	if strings.Contains(strings.ToLower(resp.Reason), "blocks cloud routing") {
		t.Fatalf("an unclassified prompt was explained as a classification block: %q", resp.Reason)
	}
}

// An unreadable marking must fail closed. Treating it as Unclassified would be
// an endpoint advising egress for content whose caveat it could not read.
func TestExplainFailsClosedOnAnUnparseableMarking(t *testing.T) {
	mux, _ := newEngineRoutingMux(t, 500)

	// Deliberately a prompt that DOES route to cloud when unclassified -- the
	// revert of this row proves it: with the classification hardcoded away, the
	// same text selected openrouter-auto on the Cloud tier. A shorter prompt
	// would stay local on complexity alone and this would pass without testing
	// anything.
	prompt := "Draft a comprehensive migration plan comparing microservice and " +
		"monolith architectures for the payroll system, including a staged " +
		"rollout, rollback criteria, and a risk register."

	resp := explain(t, mux, prompt, "BANANA//NOFORN")

	for _, cloud := range []string{"haiku", "sonnet", "opus", "gpt-4o", "openrouter"} {
		if strings.Contains(strings.ToLower(resp.SelectedModel), cloud) {
			t.Fatalf("an unparseable X-Classification produced a CLOUD recommendation (%q); "+
				"AC-4 requires failing closed", resp.SelectedModel)
		}
	}
}

func TestExplainOffersOnlyTiersTheUserEnabled(t *testing.T) {
	mux, engine := newEngineRoutingMux(t, 500)

	cfg := engine.Config()
	cfg.EnabledTiers = []router.Tier{router.TierLocal}
	engine.SetConfig(cfg)

	resp := explain(t, mux, "Explain the CAP theorem with worked examples and failure modes.", "")

	models := append([]string{}, resp.Factors.AvailableModels...)
	for _, alt := range resp.Alternatives {
		models = append(models, alt.Model)
	}
	for _, m := range models {
		low := strings.ToLower(m)
		for _, cloud := range []string{"haiku", "sonnet", "opus", "gpt-4o", "openrouter"} {
			if strings.Contains(low, cloud) {
				t.Fatalf("with enabled_tiers=[Local] the endpoint still offered %q.\n"+
					"available=%v alternatives=%v\n"+
					"promising a model the product will not use is the whole of this row",
					m, resp.Factors.AvailableModels, resp.Alternatives)
			}
		}
	}
	if len(models) == 0 {
		t.Fatal("the endpoint named no models at all; 'names nothing' is honest for a PILL, not for an endpoint whose job is to name one")
	}
}

// A model_preference for a tier the user has switched OFF is answered, and
// flagged. Echoing the name back without a word is the endpoint's version of
// the composer pill naming a model Auto would never fire.
func TestExplainFlagsAPreferenceForADisabledTier(t *testing.T) {
	mux, engine := newEngineRoutingMux(t, 500)

	cfg := engine.Config()
	cfg.EnabledTiers = []router.Tier{router.TierLocal}
	engine.SetConfig(cfg)

	body, err := json.Marshal(RoutingExplainRequest{Prompt: "Summarise this.", ModelPreference: "Opus"})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	req := httptest.NewRequest("POST", "/api/v1/routing/explain", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/routing/explain = %d, want 200\nbody: %s", rec.Code, rec.Body.String())
	}
	var resp RoutingExplainResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}

	if !strings.Contains(strings.ToLower(resp.Reason), "disabled") {
		t.Fatalf("a preference for a disabled tier was echoed back with no caveat.\nreason: %q\nselected: %q",
			resp.Reason, resp.SelectedModel)
	}
}

// Explain must not have Route's consequences. It is a dry run: recording it in
// analytics would let a preview inflate the decision counts a user reads as a
// history of what actually ran.
func TestExplainDoesNotRecordAnalytics(t *testing.T) {
	hm := router.NewHealthMonitor("", false, time.Hour)
	bt := router.NewBudgetTracker(500, "")
	engine, err := router.NewEngine(hm, bt, router.EngineConfig{SliderPosition: 0.5})
	if err != nil {
		t.Fatalf("building the routing engine: %v", err)
	}

	before := engine.Analytics().Count()
	if _, err := engine.Explain("Explain the CAP theorem in detail.", 0, false); err != nil {
		t.Fatalf("Explain returned an error: %v", err)
	}
	after := engine.Analytics().Count()
	if after != before {
		t.Fatalf("Explain recorded %d analytics decision(s); a dry run must record none", after-before)
	}
}
