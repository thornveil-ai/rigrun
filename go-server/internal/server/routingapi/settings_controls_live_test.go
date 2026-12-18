// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package routingapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/router"
)

// P1-33: every control in the Routing panel must change something.
//
// The panel PUT a body containing disabled_tiers and session_budget_cents.
// The decoder here accepted enabled_tiers and had no session budget field at
// all, so encoding/json dropped both keys on the floor and answered 200. Two
// controls in that panel were inert and the response gave no hint of it.
//
// These tests go through the registered mux with the real PUT body.

// putRoutingConfig sends a raw JSON body to PUT /api/v1/routing/config.
func putRoutingConfig(t *testing.T, mux *http.ServeMux, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest("PUT", "/api/v1/routing/config", bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

// getRoutingConfig reads back GET /api/v1/routing/config.
func getRoutingConfig(t *testing.T, mux *http.ServeMux) RoutingConfigResponse {
	t.Helper()
	req := httptest.NewRequest("GET", "/api/v1/routing/config", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/routing/config = %d, want 200", rec.Code)
	}
	var out RoutingConfigResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("invalid JSON from the config endpoint: %v", err)
	}
	return out
}

// P1-33
//
// The Session Budget input, end to end: PUT the value the panel sends, and the
// live engine's budget tracker must be holding it.
//
// Revert the fix and session_budget_cents is an unknown field, the limit stays
// 0, and the PUT still returns 200.
func TestSessionBudgetFromTheSettingsPutReachesTheLiveEngine(t *testing.T) {
	mux, engine := newEngineRoutingMux(t, 0)

	if got := engine.Budget().SessionLimitCents(); got != 0 {
		t.Fatalf("session limit started at %.2f, want 0", got)
	}

	rec := putRoutingConfig(t, mux, `{"session_budget_cents": 250}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /api/v1/routing/config = %d, want 200; body: %s", rec.Code, rec.Body.String())
	}

	if got := engine.Budget().SessionLimitCents(); got != 250 {
		t.Fatalf("the live engine's session limit is %.2f after the settings PUT set it to 250.\n"+
			"The control saved nothing: nothing between the panel and the budget tracker carried the value.",
			got)
	}

	// And it must come back out, or the input resets itself on every reload.
	if got := getRoutingConfig(t, mux).SessionBudgetCents; got != 250 {
		t.Errorf("GET returns session_budget_cents=%.2f after saving 250; the panel cannot round-trip its own value", got)
	}
}

// P1-33
//
// A session limit that is stored but not enforced is the same defect one layer
// up. Spend past it and the engine must refuse a paid tier rather than route to
// it.
//
// Revert the fix (either the tracker's session check or Engine.Route filling in
// SessionBudgetCents) and Sonnet is still authorized.
func TestSessionBudgetIsEnforcedNotJustStored(t *testing.T) {
	mux, engine := newEngineRoutingMux(t, 0)

	rec := putRoutingConfig(t, mux, `{"session_budget_cents": 5}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT = %d, want 200; body: %s", rec.Code, rec.Body.String())
	}

	// Well under the limit: allowed.
	if err := engine.AuthorizeTier(router.TierSonnet, 100); err != nil {
		t.Fatalf("a small request was refused under a 5 cent session budget: %v", err)
	}

	// Burn the session budget with real recorded spend.
	engine.RecordOutcome(router.TierSonnet, true, 0, 6.0)

	err := engine.AuthorizeTier(router.TierSonnet, 100)
	if err == nil {
		t.Fatal("a paid tier was authorized after the session budget was spent; the session limit is not enforced")
	}
	var be *router.BudgetExceededError
	if !errors.As(err, &be) {
		t.Fatalf("refusal is not a *BudgetExceededError: %v", err)
	}
	if !errors.Is(err, router.ErrSessionBudgetExceeded) {
		t.Errorf("refusal does not unwrap to ErrSessionBudgetExceeded: %v", err)
	}
	if be.Scope != router.BudgetScopeSession {
		t.Errorf("refusal scope = %q, want %q: the user must be told which limit stopped them",
			be.Scope, router.BudgetScopeSession)
	}

	// The daily budget is untouched and must not be blamed for this.
	if got := getRoutingConfig(t, mux).DailyBudgetCents; got != 0 {
		t.Errorf("daily_budget_cents = %.2f, want 0: the session limit must not write the daily one", got)
	}
}

// P1-33
//
// The session budget must be scoped to the session, not silently doubled up
// with the daily one. Spend recorded against a session limit of 0 (unlimited)
// still accumulates, so turning the limit on later measures from the right
// place -- and today's spend must track separately.
func TestSessionSpendIsReportedSeparatelyFromDailySpend(t *testing.T) {
	mux, engine := newEngineRoutingMux(t, 0)

	engine.RecordOutcome(router.TierSonnet, true, 0, 4.0)

	cfg := getRoutingConfig(t, mux)
	if cfg.SessionSpentCents != 4.0 {
		t.Errorf("session_spent_cents = %.2f, want 4.00", cfg.SessionSpentCents)
	}
	if cfg.DailySpentCents != 4.0 {
		t.Errorf("daily_spent_cents = %.2f, want 4.00", cfg.DailySpentCents)
	}
	if !cfg.BudgetEnforced {
		t.Error("budget_enforced = false with an engine attached")
	}
}

// P1-33
//
// The key the panel was actually sending. disabled_tiers is not a field on this
// endpoint, and the old decoder discarded it silently -- which is exactly why
// the Tier Toggles card could be dead for so long. An unimplemented key is now
// a 400 that names it.
//
// Revert DisallowUnknownFields and this returns 200.
func TestUnknownRoutingConfigKeyIsRefusedNotDropped(t *testing.T) {
	mux, _ := newEngineRoutingMux(t, 0)

	rec := putRoutingConfig(t, mux, `{"disabled_tiers": ["Haiku"]}`)
	if rec.Code == http.StatusOK {
		t.Fatalf("PUT with an unimplemented key returned 200. A settings save that changes nothing "+
			"and reports success is indistinguishable from one that works. Body: %s", rec.Body.String())
	}
	if rec.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", rec.Code)
	}
	if body := rec.Body.String(); !bytes.Contains([]byte(body), []byte("disabled_tiers")) {
		t.Errorf("the 400 does not name the offending key; body: %s", body)
	}
}

// P1-33
//
// The four keys the panel sends after the fix must all be accepted together in
// one body, because that is what the debounced save actually PUTs.
func TestTheSettingsPanelBodyIsAcceptedWhole(t *testing.T) {
	mux, engine := newEngineRoutingMux(t, 0)

	rec := putRoutingConfig(t, mux, `{
		"slider_position": 0.75,
		"enabled_tiers": ["Cache","Local","Auto","Cloud","Haiku","Sonnet"],
		"daily_budget_cents": 500,
		"session_budget_cents": 120
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT of the real panel body = %d, want 200; body: %s", rec.Code, rec.Body.String())
	}

	out := getRoutingConfig(t, mux)
	if out.SliderPosition != 0.75 {
		t.Errorf("slider_position = %v, want 0.75", out.SliderPosition)
	}
	if out.DailyBudgetCents != 500 {
		t.Errorf("daily_budget_cents = %v, want 500", out.DailyBudgetCents)
	}
	if out.SessionBudgetCents != 120 {
		t.Errorf("session_budget_cents = %v, want 120", out.SessionBudgetCents)
	}
	if len(out.EnabledTiers) != 6 {
		t.Errorf("enabled_tiers = %v, want the 6 that were sent", out.EnabledTiers)
	}

	// Opus and GPT-4o were left out of the allow-list, so the engine must be
	// holding them as disabled.
	ecfg := engine.Config()
	if len(ecfg.EnabledTiers) != 6 {
		t.Errorf("engine EnabledTiers = %v, want the 6 tiers the panel enabled", ecfg.EnabledTiers)
	}
}
