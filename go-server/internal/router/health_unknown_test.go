// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package router

import "testing"

// FINISH.md P3-166 — a tier that has never been measured must not report
// Healthy.
//
// GetHealth returned {State: ProviderCircuitClosed, IsAvailable: true} on a map
// miss, which became wire "closed" and rendered as a green Healthy badge. That
// is why Settings -> Routing showed Haiku, Sonnet and Opus "Healthy at 45ms" on
// a machine with no cloud key configured -- three confident assertions produced
// by a failed map lookup and a hardcoded typical latency.
//
// The correct reasoning was already written down ONE LAYER UP, in routingapi's
// handleRoutingHealth, which says "unknown" when no monitor is attached with a
// comment reading "saying closed here would be an assertion nothing backs". The
// monitor it consulted then made exactly that assertion. This test is that
// sentence applied to the code that violated it.
func TestNeverMeasuredTierReportsUnknown(t *testing.T) {
	hm := &HealthMonitor{health: map[Tier]*ProviderHealth{}}

	got := hm.GetHealth(TierOpus)

	if got.State != ProviderCircuitUnknown {
		t.Errorf("GetHealth(Opus) on a never-measured tier = %v, want Unknown\n"+
			"a map miss is not a health check", got.State)
	}
	if got.IsAvailable {
		t.Errorf("GetHealth(Opus).IsAvailable = true for a tier nothing has probed; want false")
	}
	if got.State == ProviderCircuitClosed {
		t.Errorf("never-measured tier reports Closed — the P3-166 assertion is back")
	}
}

// The zero value is the point. ProviderCircuitClosed used to sit on the iota,
// so ANY ProviderHealth nobody filled in claimed to be healthy -- the map-miss
// return was one instance of a defaulting rule, not a one-off typo.
func TestZeroValueCircuitStateIsUnknown(t *testing.T) {
	var zero ProviderCircuitState
	if zero != ProviderCircuitUnknown {
		t.Fatalf("zero ProviderCircuitState = %v, want Unknown", zero)
	}
	var health ProviderHealth
	if health.State != ProviderCircuitUnknown {
		t.Fatalf("zero ProviderHealth.State = %v, want Unknown", health.State)
	}
	if health.IsAvailable {
		t.Fatal("zero ProviderHealth claims IsAvailable")
	}
	if got := ProviderCircuitUnknown.String(); got != "Unknown" {
		t.Fatalf("ProviderCircuitUnknown.String() = %q, want \"Unknown\"", got)
	}
}

// Unknown is not Open. Routing skips a tier whose breaker is TRIPPED; an
// unmeasured tier stays eligible, because "nothing has measured this" is not
// evidence of failure any more than it was evidence of health. This asserts the
// fix changed what the product SAYS and not where it sends anything.
func TestUnknownDoesNotTripTheBreaker(t *testing.T) {
	hm := &HealthMonitor{health: map[Tier]*ProviderHealth{}}
	if hm.GetHealth(TierHaiku).State == ProviderCircuitOpen {
		t.Fatal("a never-measured tier reports Open; routing would refuse a provider nothing has tested")
	}
}

// A tier that HAS been measured is unaffected.
func TestMeasuredTierStillReportsItsRealState(t *testing.T) {
	hm := &HealthMonitor{health: map[Tier]*ProviderHealth{
		TierLocal: {Tier: TierLocal, State: ProviderCircuitClosed, IsAvailable: true},
	}}
	got := hm.GetHealth(TierLocal)
	if got.State != ProviderCircuitClosed || !got.IsAvailable {
		t.Fatalf("GetHealth(Local) = %v/%v, want Closed/true", got.State, got.IsAvailable)
	}
}
