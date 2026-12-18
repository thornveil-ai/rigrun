// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package router

import (
	"errors"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// FINISH.md P0-186.
//
// The product is local-first and its default composer model is "auto". Measured
// in the packaged app with three local models serving and no OpenRouter key,
// a chat turn answered "Cloud routing is not configured. Set an OpenRouter API
// key to enable cloud models." attributed to GPT-4o.
//
// The router was doing exactly what it was built to do. Nothing in scoring has
// ever known whether a cloud provider exists: eligibility modelled what the
// user forbade (disabled tiers, max tier, budget) and what was broken (circuit
// breakers), never what was absent. So a Complex query scored GPT-4o highest
// and GPT-4o was the decision -- logged as the decision, recorded in analytics
// as the decision, and returned by /routing/explain as the decision -- on a
// machine with no way to reach it.
//
// This is the exact query from that measurement.
const p0186ComplexQuery = "Explain how the TLS 1.3 handshake differs from 1.2 and why the change matters for forward secrecy."

// newProbeEngine builds an engine with no health probing and no budget.
func newProbeEngine(t *testing.T) (*Engine, *HealthMonitor) {
	t.Helper()
	// ollamaURL "" and ollamaEnabled false: no probe goroutine is started and
	// no HTTP request is issued by this test.
	h := NewHealthMonitor("", false, 0)
	e, err := NewEngine(h, NewBudgetTracker(0, ""), EngineConfig{SliderPosition: 0.5})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	return e, h
}

// TestAutoChoosesCloudWhenCloudIsConfigured pins the BASELINE this fix must not
// invent: with a provider available, a Complex query is still allowed to pick a
// paid tier. Without this, "always route local" would pass every other test in
// this file while quietly deleting the router.
func TestAutoChoosesCloudWhenCloudIsConfigured(t *testing.T) {
	e, _ := newProbeEngine(t)
	e.SetCloudAvailability(func() bool { return true })

	d, err := e.Route(p0186ComplexQuery, security.ClassificationUnclassified, false)
	if err != nil {
		t.Fatalf("Route: %v", err)
	}
	if !d.Tier.IsPaid() {
		t.Fatalf("with cloud configured, a Complex query routed to %s; the paid tiers are supposed to be reachable", d.TierName)
	}
}

// TestAutoStaysLocalWhenCloudIsUnconfigured is P0-186 itself.
func TestAutoStaysLocalWhenCloudIsUnconfigured(t *testing.T) {
	e, _ := newProbeEngine(t)
	e.SetCloudAvailability(func() bool { return false })

	d, err := e.Route(p0186ComplexQuery, security.ClassificationUnclassified, false)
	if err != nil {
		t.Fatalf("Route returned an error on a machine with a healthy local tier: %v", err)
	}
	if d.Tier != TierLocal {
		t.Fatalf("auto routed to %s (model %q) with no cloud provider configured; want Local",
			d.TierName, d.ModelName)
	}
	// The decision must also SAY why, or /routing/explain keeps telling the
	// user the paid tiers were merely outscored.
	found := false
	for _, alt := range d.Explanation.Alternatives {
		if alt.Tier.IsPaid() && strings.Contains(alt.WhyNotChosen, "no cloud provider is configured") {
			found = true
			break
		}
	}
	if !found {
		t.Errorf("no paid tier was explained as unconfigured; alternatives = %+v", d.Explanation.Alternatives)
	}
}

// TestAutoRefusesWhenNeitherHalfIsAvailable covers the other end of the
// requirement: no local model and no credential must produce a refusal that
// names BOTH facts, not a silent fallback and not "no eligible tier".
func TestAutoRefusesWhenNeitherHalfIsAvailable(t *testing.T) {
	e, h := newProbeEngine(t)
	e.SetCloudAvailability(func() bool { return false })
	// Trip Local's breaker the way a dead Ollama would: failureThreshold is 3.
	for i := 0; i < 5; i++ {
		h.RecordResult(TierLocal, false, 0)
	}
	if got := h.GetHealth(TierLocal).State; got != ProviderCircuitOpen {
		t.Fatalf("precondition: local breaker state = %v, want open", got)
	}

	d, err := e.Route(p0186ComplexQuery, security.ClassificationUnclassified, false)
	if err == nil {
		t.Fatalf("Route succeeded with no cloud provider and a dead local tier, returning %v", d.Tier)
	}
	if !errors.Is(err, ErrNoEligibleTier) {
		t.Fatalf("refusal error = %v, want it to wrap ErrNoEligibleTier", err)
	}
	// And it is distinguishable from the other way every tier gets ruled out,
	// because the advice differs: "widen your enabled tiers" is useless to
	// someone with no local model and no API key.
	if !errors.Is(err, ErrNoProviderAvailable) {
		t.Fatalf("refusal error = %v, want it to wrap ErrNoProviderAvailable", err)
	}
	msg := err.Error()
	if !strings.Contains(msg, "no cloud provider is configured") {
		t.Errorf("refusal does not name the missing credential: %q", msg)
	}
	if !strings.Contains(strings.ToLower(msg), "local") {
		t.Errorf("refusal does not name the local tier: %q", msg)
	}
}

// TestAbsentProbeIsNotAClaim: an engine nobody told keeps the behaviour every
// caller had before this field existed. The gate fires on a definite no, not on
// the absence of an answer -- the same three-state discipline P0-173 needed for
// recommendation_known.
func TestAbsentProbeIsNotAClaim(t *testing.T) {
	e, _ := newProbeEngine(t)

	d, err := e.Route(p0186ComplexQuery, security.ClassificationUnclassified, false)
	if err != nil {
		t.Fatalf("Route: %v", err)
	}
	if !d.Tier.IsPaid() {
		t.Fatalf("with no probe installed the engine routed to %s; absence of an answer must not be read as 'cloud is missing'", d.TierName)
	}
}

// TestCloudProbeIsReadLive: the answer changes when the user adds or removes a
// key at runtime, so the engine must ask every time rather than snapshot.
func TestCloudProbeIsReadLive(t *testing.T) {
	e, _ := newProbeEngine(t)
	configured := false
	e.SetCloudAvailability(func() bool { return configured })

	d1, err := e.Route(p0186ComplexQuery, security.ClassificationUnclassified, false)
	if err != nil {
		t.Fatalf("Route (unconfigured): %v", err)
	}
	if d1.Tier != TierLocal {
		t.Fatalf("unconfigured route = %s, want Local", d1.TierName)
	}

	configured = true
	d2, err := e.Route(p0186ComplexQuery, security.ClassificationUnclassified, false)
	if err != nil {
		t.Fatalf("Route (configured): %v", err)
	}
	if !d2.Tier.IsPaid() {
		t.Fatalf("after a key was added the route stayed %s; the probe was snapshotted, not read", d2.TierName)
	}
}

// TestExplainAgreesWithRoute: Explain and Route share decide(), so the panel
// that answers "why did this go where it went" must not name a tier the machine
// cannot serve.
func TestExplainAgreesWithRouteOnCloudAvailability(t *testing.T) {
	e, _ := newProbeEngine(t)
	e.SetCloudAvailability(func() bool { return false })

	d, err := e.Explain(p0186ComplexQuery, security.ClassificationUnclassified, false)
	if err != nil {
		t.Fatalf("Explain: %v", err)
	}
	if d.Tier != TierLocal {
		t.Fatalf("Explain named %s on a machine with no cloud provider", d.TierName)
	}
}

// TestCacheIsNotEligibleWhenLocalIsDown.
//
// P0-186. HealthMonitor builds Cache as permanently healthy, and nothing in the
// product ever records a failure against it. That is a claim about a cache HIT,
// but the tier is not a cache hit: both chat handlers send TierLocal and
// TierCache to the same local backend, and the streaming handler performs no
// cache lookup whatsoever. So on a machine with no reachable local model, Cache
// was still free, still eligible, and still the best-scoring survivor -- and
// the router happily selected a tier whose executor was the dead one.
func TestCacheIsNotEligibleWhenLocalIsDown(t *testing.T) {
	e, h := newProbeEngine(t)
	e.SetCloudAvailability(func() bool { return true })
	for i := 0; i < 5; i++ {
		h.RecordResult(TierLocal, false, 0)
	}

	// A trivial query is where Cache outscores everything, so this is the case
	// that actually exposed it.
	d, err := e.Route("hi", security.ClassificationUnclassified, false)
	if err != nil {
		t.Fatalf("Route: %v", err)
	}
	if d.Tier == TierCache || d.Tier == TierLocal {
		t.Fatalf("routed to %s with the local backend's breaker open", d.TierName)
	}
}

// TestUserDisabledLocalIsNotAMissingProvider.
//
// P0-186. The two refusals get opposite copy, so the predicate that chooses
// between them has to be right.
//
// A user who switched Local off in Settings -> Routing has not lost a
// capability, they exercised a choice. Telling them "RigRun will install and
// start a local model for you" answers a question they did not ask and hides
// the setting that is actually stopping them. That case stays the generic
// no-eligible-tier refusal, whose advice is to widen the tiers.
func TestUserDisabledLocalIsNotAMissingProvider(t *testing.T) {
	e, _ := newProbeEngine(t)
	e.SetCloudAvailability(func() bool { return false })
	// Only Opus permitted: cloud is unconfigured, and Local is out by the
	// user's own allow-list.
	e.SetConfig(EngineConfig{SliderPosition: 0.5, EnabledTiers: []Tier{TierOpus}})

	_, err := e.Route(p0186ComplexQuery, security.ClassificationUnclassified, false)
	if err == nil {
		t.Fatal("Route succeeded with every tier ruled out")
	}
	if !errors.Is(err, ErrNoEligibleTier) {
		t.Fatalf("err = %v, want ErrNoEligibleTier", err)
	}
	if errors.Is(err, ErrNoProviderAvailable) {
		t.Fatalf("a tier the user switched off was reported as a missing provider: %v", err)
	}
}
