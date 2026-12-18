// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// A provider nobody has contacted is not "Healthy".
//
// OBSERVED in the packaged build, on a machine in air-gapped mode with no
// cloud API key configured. Settings -> Routing, under a heading reading
// "Real-time status of routing backends. Refreshes every 30s":
//
//	Local   ~500ms  (est.)  Healthy
//	Haiku   ~800ms  (est.)  Healthy
//	Sonnet  ~1500ms (est.)  Healthy
//	Opus    ~3000ms (est.)  Healthy
//
// The wire said state "closed" for every tier, latency_estimated true, and
// carried no last_check at all -- "this provider is healthy" and "I have never
// checked" in the same response.
//
// It could not correct itself, either. In offline posture cmd/serve
// deliberately never starts the probe loop, because reaching OpenRouter to ask
// whether it is up would be the egress SC-7 forbids; the monitor is then fed
// by real request outcomes alone, and a disabled cloud tier produces none.
// Those three badges were green for the life of the process.
//
// WHERE THE FIX IS NOT. NewHealthMonitor seeds every cloud tier Closed, and
// its own comment says changing that "would alter routing, not just
// reporting" -- correctly: engine.go gates on
// GetHealth(t).State == ProviderCircuitOpen. This endpoint's only consumer is
// Settings -> Routing (routing-settings.tsx is the sole caller of
// /routing/health), so it is fixed here, where it is a reporting defect.
//
// P1-2 and P3-166 fixed the neighbouring halves of this: the hardcoded
// "closed" string, and the map-miss that manufactured a health assertion. This
// is the third -- a seeded entry means the map never misses, so P3-166's guard
// was unreachable for exactly the tiers it was written for.
package routingapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/router"
)

// providers returns the full health record per tier, not just its state --
// this row is about the relationship BETWEEN state and last_check.
func providers(t *testing.T, mux *http.ServeMux) map[string]ProviderHealth {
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
	out := make(map[string]ProviderHealth, len(resp.Providers))
	for _, p := range resp.Providers {
		out[p.Tier] = p
	}
	return out
}

// Revert the LastCheck guard in handleRoutingHealth and this fails: every
// cloud tier comes back "closed", which the panel draws as a green Healthy
// badge, on a monitor that has never contacted any of them.
func TestUnobservedTiersAreNotReportedHealthy(t *testing.T) {
	mux, engine := newEngineRoutingMux(t, 0)
	_ = engine // nothing is recorded: that is the point of this test

	got := providers(t, mux)

	// A positive control first. If the endpoint returned nothing, a loop
	// asserting "none of them says closed" would pass over an empty response.
	if len(got) == 0 {
		t.Fatal("the health endpoint reported no providers at all, so nothing was checked")
	}

	for tier, p := range got {
		if p.LastCheck != nil {
			t.Errorf("tier %s carries a last_check (%v) although nothing has probed it", tier, *p.LastCheck)
		}
		if p.State != "unknown" {
			t.Errorf("tier %s reports state %q with no observation behind it.\n"+
				"Nothing has probed it and no request outcome has been recorded, so the only\n"+
				"honest answer is \"unknown\". %q renders as a green Healthy badge under a\n"+
				"heading that promises real-time status.", tier, p.State, p.State)
		}
	}
}

// The other half, and the one that stops the fix from being "report unknown
// forever". A tier that HAS been observed must report what was observed --
// otherwise the panel is useless in the deployment where it matters.
func TestAnObservedTierReportsWhatWasObserved(t *testing.T) {
	mux, engine := newEngineRoutingMux(t, 0)

	engine.RecordOutcome(router.TierLocal, true, 0, 0)

	got := providers(t, mux)
	local, ok := got["Local"]
	if !ok {
		t.Fatal("the health endpoint did not report the Local tier at all")
	}
	if local.State != "closed" {
		t.Errorf("Local reports %q after a successful request, want closed.\n"+
			"A tier that HAS been measured has to report the measurement, or the fix for\n"+
			"unobserved tiers has simply made the panel say nothing in every case.", local.State)
	}
	if local.LastCheck == nil {
		t.Error("Local reports no last_check after a recorded outcome; the observation that " +
			"justifies its state is exactly what the panel needs to show")
	}

	// And the tiers beside it are untouched -- one observation does not
	// vouch for a provider nobody contacted.
	for _, tier := range []string{"Haiku", "Sonnet", "Opus"} {
		if p, ok := got[tier]; ok && p.State != "unknown" {
			t.Errorf("%s reports %q after only Local was measured, want unknown", tier, p.State)
		}
	}
}
