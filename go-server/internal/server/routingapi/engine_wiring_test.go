// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package routingapi

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/router"
)

// P1-2 / P1-3, at the HTTP surface.
//
// These drive the registered mux, not the handlers, and they assert against
// the SAME engine the chat path would hold.

// newEngineRoutingMux builds a Service with a live engine attached and returns
// the mux plus the engine.
func newEngineRoutingMux(t *testing.T, budgetCents float64) (*http.ServeMux, *router.Engine) {
	t.Helper()
	hm := router.NewHealthMonitor("", false, time.Hour)
	hm.SetCloudProbeGate(func() bool { return true })
	bt := router.NewBudgetTracker(budgetCents, "")
	engine, err := router.NewEngine(hm, bt, router.EngineConfig{SliderPosition: 0.5})
	if err != nil {
		t.Fatalf("building the routing engine: %v", err)
	}

	ps := &paranoidState{}
	svc := NewService(newMockStatsProvider(), ps.get, ps.set).WithEngine(engine)
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)
	return mux, engine
}

func getHealth(t *testing.T, mux *http.ServeMux) map[string]string {
	t.Helper()
	req := httptest.NewRequest("GET", "/api/v1/routing/health", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/routing/health = %d, want 200", rec.Code)
	}
	var resp RoutingHealthResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid JSON from the health endpoint: %v", err)
	}
	states := make(map[string]string, len(resp.Providers))
	for _, p := range resp.Providers {
		states[p.Tier] = p.State
	}
	return states
}

// P1-2
//
// TestHealthEndpointReportsATrippedBreaker is the item's verification, run as
// written: trip a breaker and see the endpoint report it.
//
// The handler used to build its provider list with the literal string
// "closed" on every tier on every call. It was not reading anything, so no
// amount of provider failure could change what it said. Three failed outcomes
// take Sonnet past the failure threshold; the endpoint must say "open".
//
// Revert handleRoutingHealth to the hardcoded list and this fails: Sonnet
// comes back "closed" while its breaker is open.
func TestHealthEndpointReportsATrippedBreaker(t *testing.T) {
	mux, engine := newEngineRoutingMux(t, 0)

	// OBSERVE the two tiers this test reasons about, before reasoning about
	// them.
	//
	// This used to assert Sonnet "started at closed" -- requiring a tier
	// nobody had contacted to report itself healthy, which is the assertion
	// the endpoint no longer makes: a seeded state is not an observation, and
	// an unprobed tier now reports "unknown". One successful outcome is what
	// a real request produces, so the setup below is the situation these
	// assertions describe rather than a default that happened to read the same.
	engine.RecordOutcome(router.TierSonnet, true, 0, 0)
	engine.RecordOutcome(router.TierLocal, true, 0, 0)

	before := getHealth(t, mux)
	if before["Sonnet"] != "closed" {
		t.Fatalf("Sonnet reports %q after a successful request, want closed", before["Sonnet"])
	}

	// Three consecutive failures is the monitor's default threshold.
	for i := 0; i < 3; i++ {
		engine.RecordOutcome(router.TierSonnet, false, 0, 0)
	}

	after := getHealth(t, mux)
	if after["Sonnet"] != "open" {
		t.Errorf("after 3 consecutive Sonnet failures the health endpoint reports %q, want \"open\".\n"+
			"A breaker that cannot report being tripped is not a breaker.", after["Sonnet"])
	}
	// A tripped Sonnet must not drag healthy tiers down with it. Local was
	// given its own successful outcome above, so "closed" here is a report of
	// that and not of a seed.
	if after["Local"] != "closed" {
		t.Errorf("Local reports %q after only Sonnet failed, want closed", after["Local"])
	}
}

// P1-2
//
// TestHealthEndpointDoesNotClaimClosedWithoutAMonitor. With no engine attached
// there is no measurement, and the honest answer is "unknown" -- not the
// confident "closed" the handler used to invent.
//
// Revert and this fails, because the no-engine path goes back to asserting
// every provider is healthy on no evidence at all.
func TestHealthEndpointDoesNotClaimClosedWithoutAMonitor(t *testing.T) {
	mux, _, _ := newTestRoutingMux(t) // no engine

	states := getHealth(t, mux)
	for tier, state := range states {
		if state == "closed" {
			t.Errorf("tier %s reports %q with no health monitor attached; "+
				"nothing measured that. Want \"unknown\".", tier, state)
		}
	}
}

// P1-2
//
// TestHealthOverrideReachesTheLiveMonitor. An admin override that only the GET
// handler honours changes the number on a page and nothing about routing. The
// override has to land on the monitor the router consults.
//
// Revert the OverrideHealth call and the engine still reports Closed while the
// endpoint claims open.
func TestHealthOverrideReachesTheLiveMonitor(t *testing.T) {
	mux, engine := newEngineRoutingMux(t, 0)

	body, _ := json.Marshal(RoutingHealthOverrideRequest{Tier: "Opus", State: "open"})
	req := httptest.NewRequest("PUT", "/api/v1/routing/health/override", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT health override = %d, want 200: %s", rec.Code, rec.Body.String())
	}

	if got := engine.Health().GetHealth(router.TierOpus).State; got != router.ProviderCircuitOpen {
		t.Errorf("engine reports Opus circuit %v after an admin override to open, want Open.\n"+
			"The override reached the settings page but not the router.", got)
	}
}

// P1-3
//
// TestBudgetSetThroughSettingsIsEnforced follows the exact path a user takes:
// Settings -> Routing -> Budget Limits -> Daily Budget writes
// PUT /api/v1/routing/config {"daily_budget_cents": N}. That value used to
// land in an in-memory map that only the GET handler read.
//
// Revert the engine push in handleRoutingConfigUpdate and the engine's limit
// stays 0 (unlimited) no matter what the user types.
func TestBudgetSetThroughSettingsIsEnforced(t *testing.T) {
	mux, engine := newEngineRoutingMux(t, 0)

	if lim := engine.Budget().LimitCents(); lim != 0 {
		t.Fatalf("engine started with a %.2f cent limit, want 0", lim)
	}

	budget := 250.0
	body, _ := json.Marshal(RoutingConfigUpdateRequest{DailyBudgetCents: &budget})
	req := httptest.NewRequest("PUT", "/api/v1/routing/config", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /api/v1/routing/config = %d, want 200: %s", rec.Code, rec.Body.String())
	}

	if lim := engine.Budget().LimitCents(); lim != 250.0 {
		t.Fatalf("after Settings set the daily budget to 250 cents the engine enforces %.2f.\n"+
			"The number was stored; nothing consults it before spending.", lim)
	}

	// And it actually gates: 300 cents against a 250 cent limit is refused.
	if err := engine.Budget().Check(300.0); err == nil {
		t.Error("a 300 cent request passed a 250 cent daily limit")
	}
	if err := engine.Budget().Check(10.0); err != nil {
		t.Errorf("a 10 cent request was refused under a 250 cent limit: %v", err)
	}
}

// P1-3
//
// TestConfigEndpointReportsLiveBudgetAndSpend. The user has to be able to see
// where they stand, or the limit is something they hit without warning.
//
// Revert the engine read in handleRoutingConfig and daily_spent_cents is
// always 0 and budget_enforced is always false.
func TestConfigEndpointReportsLiveBudgetAndSpend(t *testing.T) {
	mux, engine := newEngineRoutingMux(t, 400.0)

	engine.Budget().Record(37.5)

	req := httptest.NewRequest("GET", "/api/v1/routing/config", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/routing/config = %d, want 200", rec.Code)
	}

	var resp RoutingConfigResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	if resp.DailyBudgetCents != 400.0 {
		t.Errorf("daily_budget_cents = %.2f, want 400 (the engine's live limit)", resp.DailyBudgetCents)
	}
	if resp.DailySpentCents != 37.5 {
		t.Errorf("daily_spent_cents = %.2f, want 37.5", resp.DailySpentCents)
	}
	if !resp.BudgetEnforced {
		t.Error("budget_enforced = false with an engine attached; the UI would imply a limit nothing applies")
	}
}

// P1-1
//
// TestDecideEndpointUsesV2WhenAnEngineIsAttached. /routing/decide is the
// endpoint whose entire job is to say what the router will do. With the live
// engine it must answer with the V2 decision -- the same one chat gets --
// rather than the older RouteQueryDetailed path.
//
// Revert and router_version comes back "v1" with no constraints or
// alternatives.
func TestDecideEndpointUsesV2WhenAnEngineIsAttached(t *testing.T) {
	mux, engine := newEngineRoutingMux(t, 0)
	engine.SetConfig(router.EngineConfig{
		SliderPosition: 0.0,
		EnabledTiers:   []router.Tier{router.TierLocal, router.TierHaiku},
	})

	body, _ := json.Marshal(RoutingDecideRequest{Query: "summarise this paragraph"})
	req := httptest.NewRequest("POST", "/api/v1/routing/decide", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/routing/decide = %d, want 200: %s", rec.Code, rec.Body.String())
	}

	var resp RoutingDecideResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	if resp.RouterVersion != "v2" {
		t.Fatalf("router_version = %q with a live engine attached, want \"v2\"", resp.RouterVersion)
	}
	if len(resp.Explanation.Alternatives) == 0 {
		t.Error("V2 decision carried no alternatives; the multi-factor scoring is not being surfaced")
	}
	if len(resp.Explanation.Constraints) == 0 {
		t.Error("V2 decision carried no constraints despite 6 tiers being disabled")
	}
	if resp.Tier != router.TierLocal.String() && resp.Tier != router.TierHaiku.String() {
		t.Errorf("decided tier %q is not one of the two enabled tiers", resp.Tier)
	}
}

// P1-2. The endpoint must not keep its own copy of the truth.
//
// The stored override string used to be re-applied on top of the monitor's
// state, so the page could say "open" while the monitor had already aged the
// breaker into half-open and was routing to it. Found on a running server.
//
// Revert the engine==nil guard in handleRoutingHealth and this fails: the
// endpoint reports "open" for a tier the router considers usable.
// FINISH.md P3-298. THE CLOCK IS INJECTED, NOT WAITED ON.
//
// This test used to set the half-open timeout to one nanosecond and then read
// the breaker twice, relying on the real clock having advanced between the two
// reads. `GetHealth` transitions Open -> HalfOpen when
// `now.Sub(h.LastCheck) >= halfOpenTimeout`, so with a one-nanosecond timeout
// the answer is decided by whether the process clock ticked between the
// override and each read. On Windows it does not always: two successive
// `time.Now()` calls can return the SAME instant, in which case the endpoint
// read still saw Open while the monitor read a tick later saw HalfOpen -- and
// the test reported "two sources of truth" when all that had actually happened
// was that time passed between two lines of a test. It flaked exactly that way
// once, then passed seven runs in a row, which is the worst possible signal.
//
// The monitor already carries the seam (`SetNowFunc`). The clock is frozen, the
// override is taken at t0, and the clock is then MOVED past the real 30s
// half-open timeout -- the shipped default, not a nanosecond -- so the ageing
// this test is about is something it causes rather than something it hopes for.
// Both reads below observe the identical instant.
//
// WHAT THIS TEST DOES NOT CHECK: nothing here exercises the monitor's own
// probe loop, which still calls `time.Now()` through `nowFunc` on a real
// ticker. This test never starts it (`Start` is not called), so the only clock
// in play is the injected one.
func TestHealthEndpointDoesNotShadowTheMonitorWithAStoredOverride(t *testing.T) {
	mux, engine := newEngineRoutingMux(t, 0)

	// A frozen clock the test advances by hand. Atomic rather than a plain
	// variable because `nowFunc` is called from inside the monitor's lock and
	// a future test in this file may start the probe loop; a test clock that
	// is only safe by accident is the same class of defect as the one above.
	t0 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	var nowNanos atomic.Int64
	nowNanos.Store(t0.UnixNano())
	engine.Health().SetNowFunc(func() time.Time { return time.Unix(0, nowNanos.Load()).UTC() })

	body, _ := json.Marshal(RoutingHealthOverrideRequest{Tier: "Haiku", State: "open"})
	req := httptest.NewRequest("PUT", "/api/v1/routing/health/override", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT health override = %d, want 200", rec.Code)
	}

	// The override must have landed AND the clock seam must actually be the one
	// the monitor reads, or everything below is vacuous: a breaker that never
	// reached Open, or a LastCheck stamped from the real clock, would leave both
	// sides agreeing on "open" and this test would pass having proved nothing.
	if got := engine.Health().GetHealth(router.TierHaiku).State; got != router.ProviderCircuitOpen {
		t.Fatalf("Haiku is %v at t0 after an override to open, want Open", got)
	}
	if got := engine.Health().GetHealth(router.TierHaiku).LastCheck; !got.Equal(t0) {
		t.Fatalf("the override stamped LastCheck %v, want the injected t0 %v -- "+
			"SetNowFunc is not the clock OverrideHealth read", got, t0)
	}

	// Age the breaker past the half-open timeout, as a real deployment does
	// within 30 seconds of the override. 31s against the shipped 30s default.
	nowNanos.Store(t0.Add(31 * time.Second).UnixNano())

	endpointState := getHealth(t, mux)["Haiku"]
	monitorState := circuitStateWire(engine.Health().GetHealth(router.TierHaiku).State)

	// The transition is the subject. If it did not fire, both sides read "open"
	// and the comparison below is satisfied by two agreeing wrong answers.
	if monitorState != "half-open" {
		t.Fatalf("the monitor reports Haiku %q 31s past a 30s half-open timeout, want \"half-open\".\n"+
			"The ageing this test is about did not happen, so the comparison below proves nothing.",
			monitorState)
	}

	if endpointState != monitorState {
		t.Errorf("health endpoint reports Haiku %q while the monitor the router consults reports %q.\n"+
			"Two sources of truth, and the one on screen is the one that is wrong.",
			endpointState, monitorState)
	}
}

// P1-2. An override to "open" must actually hold, not decay on the next read.
//
// OverrideHealth did not touch LastCheck, so GetHealth's Open -> HalfOpen
// transition fired immediately against a stale timestamp and the tier stayed
// routable. Revert the LastCheck line in OverrideHealth and this fails.
func TestOverrideToOpenSurvivesTheNextRead(t *testing.T) {
	_, engine := newEngineRoutingMux(t, 0)
	hm := engine.Health()
	hm.SetHalfOpenTimeout(time.Hour)

	// Let the tier's LastCheck go stale, exactly as it does on a server that
	// has been up a while with no traffic to that provider.
	hm.OverrideHealth(router.TierSonnet, router.ProviderCircuitOpen)

	if got := hm.GetHealth(router.TierSonnet).State; got != router.ProviderCircuitOpen {
		t.Errorf("Sonnet is %v on the first read after being overridden open, want Open", got)
	}
	if got := hm.GetHealth(router.TierSonnet).State; got != router.ProviderCircuitOpen {
		t.Errorf("Sonnet is %v on the second read, want Open", got)
	}
}

func TestHealthEndpointReportsNotConfiguredAndAirGappedWithoutCloudProbe(t *testing.T) {
	hm := router.NewHealthMonitor("", false, time.Hour)
	bt := router.NewBudgetTracker(0, "")
	engine, err := router.NewEngine(hm, bt, router.EngineConfig{SliderPosition: 0.5})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}

	ps := &paranoidState{}
	svc := NewService(newMockStatsProvider(), ps.get, ps.set).WithEngine(engine)
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	got := providers(t, mux)
	for _, tier := range []string{"Haiku", "Sonnet", "Opus"} {
		p := got[tier]
		if p.State != "not_configured" {
			t.Errorf("%s state = %q without active cloud probe, want not_configured", tier, p.State)
		}
		if p.LastCheck != nil {
			t.Errorf("%s carries last_check %v when not_configured", tier, *p.LastCheck)
		}
		if p.AvgLatencyMs != 0 || p.LatencyEstimated {
			t.Errorf("%s carries latency (avg=%v est=%v) when not_configured", tier, p.AvgLatencyMs, p.LatencyEstimated)
		}
	}

	_ = ps.set(true)
	gotAirgap := providers(t, mux)
	for _, tier := range []string{"Haiku", "Sonnet", "Opus"} {
		p := gotAirgap[tier]
		if p.State != "air_gapped" {
			t.Errorf("%s state = %q in air-gapped mode, want air_gapped", tier, p.State)
		}
		if p.LastCheck != nil {
			t.Errorf("%s carries last_check %v in air-gapped mode", tier, *p.LastCheck)
		}
	}
}

func TestRoutingHealth_UnconfiguredCloudStaysNotConfiguredWhenAirGapped(t *testing.T) {
	hm := router.NewHealthMonitor("", false, time.Hour)
	bt := router.NewBudgetTracker(0, "")
	engine, err := router.NewEngine(hm, bt, router.EngineConfig{SliderPosition: 0.5})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}

	ps := &paranoidState{}
	_ = ps.set(true)
	cloudConfigured := false
	svc := NewService(newMockStatsProvider(), ps.get, ps.set).
		WithEngine(engine).
		WithCloudConfigured(func() bool { return cloudConfigured })
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	gotNoKey := providers(t, mux)
	for _, tier := range []string{"Haiku", "Sonnet", "Opus"} {
		if gotNoKey[tier].State != "not_configured" {
			t.Errorf("with no cloud key and air-gapped on, %s state = %q, want not_configured", tier, gotNoKey[tier].State)
		}
	}

	cloudConfigured = true
	gotWithKey := providers(t, mux)
	for _, tier := range []string{"Haiku", "Sonnet", "Opus"} {
		if gotWithKey[tier].State != "air_gapped" {
			t.Errorf("with cloud key configured and air-gapped on, %s state = %q, want air_gapped", tier, gotWithKey[tier].State)
		}
	}
}
