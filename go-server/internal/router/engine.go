// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package router

import (
	"errors"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// ROUTING ENGINE
//
// P1-1/P1-2/P1-3. Before this file, the V2 router, the health monitor, the
// circuit breaker, the scorer and the routing analytics ring buffer were all
// complete, all tested, and all called by nothing outside their own _test.go
// files. The chat path used RouteQuery -- complexity.MinTier() and nothing
// else: no scoring, no tier eligibility, no budget, no health.
//
// Engine is the single live object that ties them together and that both the
// chat path (internal/server) and the routing HTTP surface
// (internal/server/routingapi) hold, so the tier a request actually gets and
// the state the /routing/* endpoints report are the same state.

// ErrNoEngine is returned by helpers that require a configured Engine.
var ErrNoEngine = errors.New("routing engine not configured")

// ErrCircuitOpen is returned when the requested tier's circuit breaker is
// open. The caller must surface this; substituting a different provider and
// reporting success would hide a live outage.
var ErrCircuitOpen = errors.New("provider circuit breaker open")

// ErrNoEligibleTier is returned when routing constraints rule out every tier.
var ErrNoEligibleTier = errors.New("no eligible routing tier")

// ErrNoProviderAvailable is the specific case of ErrNoEligibleTier where the
// machine has neither half of the product: no cloud provider is configured AND
// the local tier cannot serve.
//
// FINISH.md P0-186. It wraps ErrNoEligibleTier, so a caller testing for that
// still matches. It exists because the two refusals lead somewhere completely
// different: "widen the enabled tiers / raise the budget" is the right advice
// when the user's own constraints ruled everything out, and it is useless
// advice to someone whose local model is not running and who has no API key.
var ErrNoProviderAvailable = errors.New("no model provider is available")

// EngineConfig is the live routing configuration. It is what the Settings ->
// Routing page edits through PUT /api/v1/routing/config, and what the chat
// path reads on every auto-routed request.
type EngineConfig struct {
	// SliderPosition is the speed/quality tradeoff, 0.0..1.0.
	SliderPosition float64
	// EnabledTiers is the set of tiers the user permits. Empty means "all".
	EnabledTiers []Tier
	// MaxTier caps the highest tier that may be selected. Nil means no cap.
	MaxTier *Tier
	// LatencyBudgetMs excludes tiers slower than this. 0 means no budget.
	LatencyBudgetMs int
}

// Engine owns the live routing state: configuration, provider health with
// circuit breakers, the daily budget, and the decision ring buffer.
//
// Safe for concurrent use.
type Engine struct {
	mu  sync.RWMutex
	cfg EngineConfig

	health    *HealthMonitor
	budget    *BudgetTracker
	analytics *RoutingAnalytics

	// cloudConfigured answers "is any cloud provider configured right now?".
	//
	// FINISH.md P0-186. A function and not a bool because the answer changes
	// while the process runs: Settings -> Cloud installs an OpenRouter key and
	// rebuilds s.cloud, and a snapshot taken at startup would keep routing as
	// though the key the user just added did not exist (or, worse, as though a
	// key they just removed still did).
	//
	// nil means "nobody told this engine", and the engine then assumes a
	// provider exists -- the behaviour every caller had before this field. It
	// is not a claim that cloud IS configured; it is the absence of a claim,
	// and the gate below only fires on a definite no.
	cloudConfigured func() bool
}

// NewEngine builds an Engine. health and budget must be non-nil -- an engine
// with a nil health monitor would report health it does not have, and an
// engine with a nil budget tracker would report a budget it does not enforce,
// which is the exact defect P1-2 and P1-3 exist to remove.
func NewEngine(health *HealthMonitor, budget *BudgetTracker, cfg EngineConfig) (*Engine, error) {
	if health == nil {
		return nil, fmt.Errorf("%w: health monitor is required", ErrNoEngine)
	}
	if budget == nil {
		return nil, fmt.Errorf("%w: budget tracker is required", ErrNoEngine)
	}
	if cfg.SliderPosition < 0 {
		cfg.SliderPosition = 0
	}
	if cfg.SliderPosition > 1 {
		cfg.SliderPosition = 1
	}
	return &Engine{
		cfg:       cfg,
		health:    health,
		budget:    budget,
		analytics: NewRoutingAnalytics(1000),
	}, nil
}

// SetCloudAvailability gives the engine a live probe for whether any cloud
// provider is configured. Pass nil to clear it.
//
// P0-186: without this the router scored, chose, logged, recorded and
// explained paid tiers on a machine that had no way to reach one.
func (e *Engine) SetCloudAvailability(probe func() bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.cloudConfigured = probe
}

// cloudUnconfigured reports a DEFINITE no: a probe is installed and it says no
// provider is configured. An absent probe is not an answer and returns false.
func (e *Engine) cloudUnconfigured() bool {
	e.mu.RLock()
	probe := e.cloudConfigured
	e.mu.RUnlock()
	if probe == nil {
		return false
	}
	return !probe()
}

// Health returns the live health monitor.
func (e *Engine) Health() *HealthMonitor { return e.health }

// Budget returns the live daily budget tracker.
func (e *Engine) Budget() *BudgetTracker { return e.budget }

// Analytics returns the decision ring buffer.
func (e *Engine) Analytics() *RoutingAnalytics { return e.analytics }

// Config returns a copy of the current routing configuration.
func (e *Engine) Config() EngineConfig {
	e.mu.RLock()
	defer e.mu.RUnlock()
	c := e.cfg
	c.EnabledTiers = append([]Tier(nil), e.cfg.EnabledTiers...)
	return c
}

// SetConfig replaces the live routing configuration.
func (e *Engine) SetConfig(cfg EngineConfig) {
	if cfg.SliderPosition < 0 {
		cfg.SliderPosition = 0
	}
	if cfg.SliderPosition > 1 {
		cfg.SliderPosition = 1
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	e.cfg = cfg
}

// disabledFromEnabled converts the user's allow-list into the deny-list
// RouteQueryV2 consumes. An empty allow-list means every tier is permitted.
func disabledFromEnabled(enabled []Tier) []Tier {
	if len(enabled) == 0 {
		return nil
	}
	allow := make(map[Tier]bool, len(enabled))
	for _, t := range enabled {
		allow[t] = true
	}
	var disabled []Tier
	for _, t := range allTiers() {
		if !allow[t] {
			disabled = append(disabled, t)
		}
	}
	return disabled
}

// openCircuitTiers returns the tiers whose breaker is currently open.
//
// P0-186: Cache is reported open whenever Local is, because the two are the
// same executor. HealthMonitor constructs Cache as permanently healthy and
// nothing ever records a failure against it -- which is true of a cache HIT and
// false of the tier. Both chat handlers dispatch `TierLocal || TierCache` to
// the local backend, and the streaming path has no cache lookup at all, so a
// request routed to Cache on a machine whose local backend is down reaches
// exactly the same dead executor as Local would.
//
// Without this, "the local tier is unavailable" could never be the router's
// answer: Cache is free, always eligible, and outscores nothing else only
// because it loses on complexity -- so it was the tier that got picked the
// moment Local was ruled out, and the user was routed into a backend that was
// not there instead of being told it was not there.
func (e *Engine) openCircuitTiers() []Tier {
	var open []Tier
	localOpen := e.health.GetHealth(TierLocal).State == ProviderCircuitOpen
	for _, t := range allTiers() {
		if e.health.GetHealth(t).State == ProviderCircuitOpen {
			open = append(open, t)
			continue
		}
		if t == TierCache && localOpen {
			open = append(open, t)
		}
	}
	return open
}

// Route makes a live V2 routing decision for a real request.
//
// It is the production entry point for RouteQueryV2: multi-factor scoring,
// tier eligibility, the daily budget gate, the latency gate, and the circuit
// breaker, all against the live configuration.
//
// It returns an error rather than a tier when no decision can be made. It
// never substitutes a default and reports success.
func (e *Engine) Route(query string, classification security.ClassificationLevel, paranoid bool) (*RoutingDecisionV2, error) {
	decision, spent, limit, err := e.decide(query, classification, paranoid)
	if err != nil {
		return decision, err
	}

	e.analytics.RecordDecision(&AnalyticsDecision{
		Tier:               decision.Tier,
		Query:              query,
		Classification:     classification.String(),
		Complexity:         decision.QueryMeta.Complexity,
		EstimatedCostCents: decision.EstimatedCostCents,
		Timestamp:          decision.Timestamp,
	})

	// The decision is observable: this line names the router version, the
	// chosen tier, the winning score, the constraints that were active, and
	// the runner-up. ROUTE_DECISION in server.go logs only model+tier.
	alt := "none"
	if len(decision.Explanation.Alternatives) > 0 {
		a := decision.Explanation.Alternatives[0]
		alt = fmt.Sprintf("%s(%.3f)", a.TierName, a.Score)
	}
	log.Printf("ROUTE_V2 | tier=%s model=%s complexity=%s type=%s est_cost_cents=%.4f est_latency_ms=%d reason=%q runner_up=%s constraints=%v budget_spent=%.2f/%.2f",
		decision.TierName, decision.ModelName,
		decision.QueryMeta.Complexity, decision.QueryMeta.QueryType,
		decision.EstimatedCostCents, decision.EstimatedLatencyMs,
		decision.Explanation.PrimaryReason, alt,
		decision.Explanation.Constraints, spent, limit)

	return decision, nil
}

// Explain makes the SAME decision Route makes, with none of its consequences:
// no analytics record, no ROUTE_V2 log line, no budget debit.
//
// FINISH.md P3-133. The /routing/explain endpoint did not use the engine at
// all. It called the package-level RouteQueryDetailed with a nil options
// struct and a HARDCODED ClassificationUnclassified, which meant it answered
// with no knowledge of the user's enabled tiers, budget, circuit breakers,
// paranoid mode, or the classification of the thing being asked about. So it
// named cloud tiers to a user who had disabled every one of them, and it
// explained a CUI prompt staying local as "Simple complexity -> Local tier" --
// telling someone who asked "why did this stay local?" a reason that was not
// why.
//
// An explanation produced by a different function than the decision is a
// guess about your own program. This shares decide() with Route so the two
// cannot answer differently.
func (e *Engine) Explain(query string, classification security.ClassificationLevel, paranoid bool) (*RoutingDecisionV2, error) {
	decision, _, _, err := e.decide(query, classification, paranoid)
	return decision, err
}

// decide is Route's decision, factored out so Explain can reuse it. Returns the
// decision plus the budget figures the caller may want to log.
func (e *Engine) decide(query string, classification security.ClassificationLevel, paranoid bool) (*RoutingDecisionV2, float64, float64, error) {
	cfg := e.Config()

	spent := e.budget.SpentTodayCents()
	limit := e.budget.LimitCents()

	opts := &RouterOptionsV2{
		Paranoid:       paranoid,
		SliderPosition: cfg.SliderPosition,
		MaxTier:        cfg.MaxTier,
		DisabledTiers:  disabledFromEnabled(cfg.EnabledTiers),

		DailyBudgetCents: limit,
		SpentTodayCents:  spent,
		// P1-33: the session pair. budgetAllows has always read these two
		// fields; Engine.Route is the first thing that ever filled them in, so
		// until now the Session Budget input in Settings -> Routing changed
		// nothing at any layer.
		SessionBudgetCents: e.budget.SessionLimitCents(),
		SpentSessionCents:  e.budget.SpentSessionCents(),

		LatencyBudgetMs:  cfg.LatencyBudgetMs,
		OpenCircuitTiers: e.openCircuitTiers(),

		// P0-186: the fact that made "local-first" false by default.
		CloudUnconfigured: e.cloudUnconfigured(),
	}

	decision := RouteQueryV2(query, classification, opts)
	if decision == nil {
		return nil, spent, limit, fmt.Errorf("%w: router returned no decision", ErrNoEligibleTier)
	}

	// A refused decision is an error, not a tier. Returning it as a tier is
	// how "falling back to local" got reported as a successful route.
	if decision.Refused {
		if decision.NoProviderAvailable {
			return decision, spent, limit, fmt.Errorf("%w: %w: %s",
				ErrNoProviderAvailable, ErrNoEligibleTier, decision.RefusalReason)
		}
		return decision, spent, limit, fmt.Errorf("%w: %s", ErrNoEligibleTier, decision.RefusalReason)
	}

	// Post-check for the paths RouteQueryV2 short-circuits before scoring:
	// classification and paranoid mode force TierLocal without consulting
	// eligibility at all, and correctly so -- neither may ever be talked into
	// cloud. But if Local's breaker is open, forcing Local is routing into a
	// provider we know is down. Refusing is the only answer that is both safe
	// (no egress) and true.
	if e.health.GetHealth(decision.Tier).State == ProviderCircuitOpen {
		decision.Refused = true
		decision.RefusalReason = fmt.Sprintf(
			"%s was required by policy (%s) but its circuit breaker is open",
			decision.TierName, decision.Explanation.PrimaryReason)
		return decision, spent, limit, fmt.Errorf("%w: %s", ErrCircuitOpen, decision.RefusalReason)
	}

	return decision, spent, limit, nil
}

// AuthorizeTier gates a tier the user picked explicitly (an explicit cloud
// model choice) rather than one the router chose. The router's own budget and
// breaker gates only apply to tiers it selects; an explicit choice has to be
// checked separately or the budget is enforceable only in auto mode.
//
// Returns nil when the request may proceed. Returns ErrCircuitOpen or a
// *BudgetExceededError otherwise. Free tiers are always authorized.
func (e *Engine) AuthorizeTier(tier Tier, estimatedTokens int) error {
	if e.health.GetHealth(tier).State == ProviderCircuitOpen {
		return fmt.Errorf("%w: %s", ErrCircuitOpen, tier.String())
	}
	if !tier.IsPaid() {
		return nil
	}
	return e.budget.Check(EstimateCost(estimatedTokens, tier))
}

// RecordOutcome feeds a completed request back into the engine: the circuit
// breaker learns whether the provider worked, and the daily budget is debited
// by what the request actually cost.
func (e *Engine) RecordOutcome(tier Tier, success bool, latency time.Duration, costCents float64) {
	e.health.RecordResult(tier, success, latency)
	if success && costCents > 0 {
		e.budget.Record(costCents)
	}
}
