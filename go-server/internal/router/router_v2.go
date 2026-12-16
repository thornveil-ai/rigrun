// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package router

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// V2 ROUTER OPTIONS

// RouterOptionsV2 configures the V2 routing pipeline.
type RouterOptionsV2 struct {
	// Paranoid blocks all cloud requests when true.
	Paranoid bool
	// SliderPosition controls speed vs quality tradeoff.
	// 0.0=Speed, 0.5=Balanced, 1.0=Quality
	SliderPosition float64
	// MaxTier caps the maximum tier that can be selected.
	MaxTier *Tier
	// DisabledTiers lists tiers that should be excluded from selection.
	DisabledTiers []Tier
	// DailyBudgetCents is the daily spending limit in cents. 0 = unlimited.
	DailyBudgetCents float64
	// SpentTodayCents is the amount already spent today in cents.
	SpentTodayCents float64
	// SessionBudgetCents is the per-session spending limit in cents.
	SessionBudgetCents float64
	// SpentSessionCents is the amount already spent this session in cents.
	SpentSessionCents float64
	// LatencyBudgetMs is the maximum acceptable latency in milliseconds.
	// If set (> 0), tiers exceeding this budget are marked ineligible.
	LatencyBudgetMs int
	// OpenCircuitTiers lists tiers whose circuit breaker is open. They are
	// excluded from selection with a reason that says so, rather than being
	// folded into DisabledTiers and mislabelled as a user configuration
	// choice. Supplied by the HealthMonitor via Engine.Route.
	OpenCircuitTiers []Tier

	// CloudUnconfigured reports that NO cloud provider is configured, so no
	// paid tier can actually be served.
	//
	// FINISH.md P0-186. Nothing in scoring has ever known this. The eligibility
	// rules model what the user has FORBIDDEN (disabled tiers, max tier,
	// budget) and what is BROKEN (circuit breakers), but not what does not
	// exist -- so on a machine with three local models and no OpenRouter key,
	// a Complex query scored GPT-4o highest, GPT-4o was returned as the
	// decision, logged as the decision, recorded in analytics as the decision,
	// and explained by /routing/explain as the decision. The only place the
	// missing key was noticed was at the bottom of the streaming handler,
	// which emitted "Cloud routing is not configured" as the assistant's
	// answer with the router's chosen tier still stamped on it.
	//
	// A tier no provider can serve is not a cheaper or slower choice; it is
	// not a choice. This makes that a first-class eligibility fact so the
	// decision, the log line, the analytics record and the explanation all
	// agree with what the machine can do.
	//
	// The zero value is false -- "assume a provider exists" -- because only a
	// caller holding the cloud client knows the answer, and the package-level
	// entry points do not. Engine fills it in from the live client.
	CloudUnconfigured bool
}

// V2 ROUTING DECISION

// RoutingDecisionV2 is the structured result of a V2 routing decision.
type RoutingDecisionV2 struct {
	Tier               Tier               `json:"tier"`
	TierName           string             `json:"tier_name"`
	ModelName          string             `json:"model_name"`
	Explanation        RoutingExplanation `json:"explanation"`
	EstimatedCostCents float64            `json:"estimated_cost_cents"`
	EstimatedLatencyMs int                `json:"estimated_latency_ms"`
	WasFailover        bool               `json:"was_failover"`
	OriginalTier       *Tier              `json:"original_tier,omitempty"`
	Timestamp          time.Time          `json:"timestamp"`
	QueryMeta          QueryMetadata      `json:"query_meta"`

	// NoProviderAvailable narrows Refused to the one case that is not about the
	// caller's own constraints: no cloud provider is configured AND the local
	// tier cannot serve for a reason the user did not choose.
	//
	// FINISH.md P0-186. The two refusals lead to opposite advice. "Widen the
	// enabled tiers, raise the budget" is right for a user who ruled every tier
	// out themselves and is nonsense to someone whose model server is down and
	// who has no API key -- and the second is the state a stranger who just
	// installed this product is actually in, where the correct answer is that
	// RigRun offers to set a local model up.
	//
	// Deliberately NOT simply "CloudUnconfigured && Refused": a user who
	// switched Local off in Settings -> Routing has not lost a capability, they
	// exercised a choice, and telling them the app will install a model for
	// them would be answering a question they did not ask.
	NoProviderAvailable bool `json:"no_provider_available,omitempty"`

	// Refused is true when the router could not make a decision: every tier,
	// including Local, was ruled out by the caller's own constraints. The
	// Tier field is NOT meaningful in that case.
	//
	// This exists because the previous behaviour was to return TierLocal with
	// the words "falling back to local" even when the caller had explicitly
	// disabled Local -- a silent default reported as a success. Callers must
	// check Refused before acting on Tier; Engine.Route turns it into an
	// error so it cannot be ignored by omission.
	Refused bool `json:"refused,omitempty"`
	// RefusalReason explains a Refused decision in user-facing terms.
	RefusalReason string `json:"refusal_reason,omitempty"`

	// PolicyOverride names the policy that forced this decision against what
	// scoring would otherwise have chosen. Empty when scoring was free to
	// decide.
	//
	// P0-90: the two security short-circuits below -- classification and
	// paranoid mode -- forced TierLocal and recorded WHY only in
	// Explanation.PrimaryReason, a prose string built for a log line. The
	// server's auto branch had nothing stable to read, so it reported no
	// override at all, and a user whose CUI query was downgraded off Opus onto
	// a local model was told nothing on the default routing mode. This is that
	// same fact as a stable token the wire can carry.
	PolicyOverride string `json:"policy_override,omitempty"`
}

// RoutingExplanation provides structured reasoning for the routing decision.
type RoutingExplanation struct {
	PrimaryReason string             `json:"primary_reason"`
	FactorScores  map[string]float64 `json:"factor_scores"`
	Alternatives  []AlternativeTier  `json:"alternatives"`
	Constraints   []string           `json:"constraints"`
}

// AlternativeTier represents a tier that was considered but not chosen.
type AlternativeTier struct {
	Tier         Tier    `json:"tier"`
	TierName     string  `json:"tier_name"`
	Score        float64 `json:"score"`
	WhyNotChosen string  `json:"why_not_chosen"`
}

// QueryMetadata contains metadata about the analyzed query.
type QueryMetadata struct {
	Complexity      string `json:"complexity"`
	QueryType       string `json:"query_type"`
	EstimatedTokens int    `json:"estimated_tokens"`
	Classification  string `json:"classification"`
}

// INTERNAL SCORING TYPES

// scoredTier holds a tier and its computed score for selection.
type scoredTier struct {
	Tier     Tier
	Score    float64
	Eligible bool
	Reason   string
}

// TIER MODEL NAMES

// tierModelName returns the human-readable model name for a tier.
func tierModelName(t Tier) string {
	switch t {
	case TierCache:
		return "Semantic Cache"
	case TierLocal:
		return "Ollama Local"
	case TierAuto:
		return "OpenRouter Auto"
	case TierCloud:
		return "OpenRouter Cloud"
	case TierHaiku:
		return "Claude 3.5 Haiku"
	case TierSonnet:
		return "Claude 3.5 Sonnet"
	case TierOpus:
		return "Claude Opus 4.5"
	case TierGpt4o:
		return "GPT-4o"
	default:
		return "Unknown"
	}
}

// ALL TIERS (ordered for scoring)

// allTiers returns every routable tier in order.
// This is used by both V2 router and the scorer for tier enumeration.
func allTiers() []Tier {
	return []Tier{
		TierCache,
		TierLocal,
		TierAuto,
		TierCloud,
		TierHaiku,
		TierSonnet,
		TierOpus,
		TierGpt4o,
	}
}

// SCORING
//
// P1-34: there are no scoring functions in this file any more.
//
// It used to carry complexityFitV2, costScoreV2, latencyScoreV2 and
// qualityScoreV2 plus an inline weighted sum, while scorer.go carried
// complexityFit, costEfficiency, latencyScore, capabilityMatch and
// preferenceScore behind ScoreAllTiers. Two scoring implementations, free to
// drift -- and only this one was reachable, because ScoreAllTiers had no caller
// outside its own test file.
//
// ScoreAllTiers is the one that survived. It is capability-aware (vision,
// tools, context window), it decays cost exponentially rather than 1/(1+cost),
// and its slider handling goes through WeightsFromSlider, an explicit and
// tested interpolation, instead of two multipliers written into a loop. The
// deleted qualityScoreV2 also divided Tier.Order() by float64(TierGpt4o) -- an
// enum value, not an order -- which is exactly the sort of quiet wrongness that
// a second implementation nobody runs will keep forever.
//
// RouteQueryV2 now owns only the two gates ScoreAllTiers does not know about:
// MaxTier, and the daily/session budget pair that budgetAllows owns.

// BUDGET CHECK

// budgetAllows checks whether the estimated cost of routing to a tier is
// within daily and session budget constraints.
func budgetAllows(tier Tier, estimatedTokens int, opts *RouterOptionsV2) bool {
	if opts == nil {
		return true
	}

	// Estimate cost: assume input tokens given, output ~3x input
	estimatedCost := EstimateCost(estimatedTokens, tier)

	// Check daily budget
	if opts.DailyBudgetCents > 0 {
		if opts.SpentTodayCents+estimatedCost > opts.DailyBudgetCents {
			return false
		}
	}

	// Check session budget
	if opts.SessionBudgetCents > 0 {
		if opts.SpentSessionCents+estimatedCost > opts.SessionBudgetCents {
			return false
		}
	}

	return true
}

// EXPLANATION BUILDER

// buildExplanation constructs a structured RoutingExplanation from scored tiers.
// chosenIdx is the index of the selected tier in scores.
func buildExplanation(scores []scoredTier, chosenIdx int, constraints []string) RoutingExplanation {
	chosen := scores[chosenIdx]

	// Build factor scores for the chosen tier
	factorScores := map[string]float64{
		"total": chosen.Score,
	}

	// Collect up to 3 alternatives (eligible tiers that were not chosen)
	var alternatives []AlternativeTier
	for i, st := range scores {
		if i == chosenIdx {
			continue
		}
		reason := st.Reason
		if !st.Eligible {
			reason = "ineligible: " + st.Reason
		} else if st.Score < chosen.Score {
			reason = fmt.Sprintf("lower score (%.3f vs %.3f)", st.Score, chosen.Score)
		}

		alternatives = append(alternatives, AlternativeTier{
			Tier:         st.Tier,
			TierName:     st.Tier.String(),
			Score:        st.Score,
			WhyNotChosen: reason,
		})
	}

	// Sort alternatives by score descending, then limit to 3
	sort.Slice(alternatives, func(i, j int) bool {
		return alternatives[i].Score > alternatives[j].Score
	})
	if len(alternatives) > 3 {
		alternatives = alternatives[:3]
	}

	primaryReason := fmt.Sprintf("%s selected with score %.3f", chosen.Tier.String(), chosen.Score)
	if chosen.Reason != "" && chosen.Reason != "eligible" {
		primaryReason = chosen.Reason
	}

	return RoutingExplanation{
		PrimaryReason: primaryReason,
		FactorScores:  factorScores,
		Alternatives:  alternatives,
		Constraints:   constraints,
	}
}

// POLICY OVERRIDES
//
// Stable tokens naming a policy that overrides scoring. They are the router's
// half of the contract the chat handlers advertise on X-Routing-Reason and in
// the routing_info SSE event; internal/server aliases these rather than
// re-declaring the strings, so the two cannot drift.
const (
	// PolicyOverrideClassification: AC-4 kept the request local because the
	// content is CUI or higher.
	PolicyOverrideClassification = "classification_override"
	// PolicyOverrideParanoid: SC-7 offline posture blocks all egress.
	PolicyOverrideParanoid = "paranoid_mode"
)

// ineligibleCloudUnconfigured is the scoring reason recorded against every
// paid tier when RouterOptionsV2.CloudUnconfigured is set. It reaches the user
// through the alternatives list in /routing/explain, so it is a sentence about
// this machine rather than a token.
const ineligibleCloudUnconfigured = "no cloud provider is configured"

// isUserChosenExclusion reports whether a tier's ineligibility reason is one the
// USER selected rather than a fact about the machine.
//
// P0-186. It decides which of two opposite sentences a refusal gets, so it is
// written against the reasons ScoreAllTiers and RouteQueryV2 actually produce
// and it fails SAFE: an unrecognised reason is treated as a machine fact, which
// is the branch that offers help rather than the one that blames the user's
// settings.
func isUserChosenExclusion(reason string) bool {
	switch {
	case reason == "tier disabled by user":
		return true
	case strings.HasPrefix(reason, "exceeds max tier"):
		return true
	case strings.HasPrefix(reason, "latency "):
		return true
	case reason == "budget exceeded":
		return true
	default:
		return false
	}
}

// PolicyOverrideFor names the policy that forces a request local regardless of
// what scoring would have chosen, or "" when none applies.
//
// This is the single source of that predicate. It exists as an exported
// function because the caller that most needs the answer -- the server's auto
// routing branch -- previously had to either re-implement the rule or report
// nothing, and re-implementing a security predicate in a second place is how
// the two stop agreeing.
func PolicyOverrideFor(classification security.ClassificationLevel, paranoid bool) string {
	switch {
	case classificationBlocksCloud(classification):
		return PolicyOverrideClassification
	case paranoid:
		return PolicyOverrideParanoid
	default:
		return ""
	}
}

// V2 ENTRY POINT

// RouteQueryV2 is the main V2 routing entry point. It performs multi-factor
// scoring across all tiers and returns a structured decision with full
// explanation, cost estimate, and query metadata.
//
// SECURITY CRITICAL: Classification enforcement is the FIRST check.
// CUI and higher classifications ALWAYS force TierLocal.
// Paranoid mode ALWAYS forces TierLocal.
//
// Steps:
//  1. Classification check — CUI+ forces TierLocal immediately
//  2. Paranoid mode — forces TierLocal
//  3. Query validation — reject >100KB
//  4. Classify complexity and type
//  5. Estimate tokens
//  6. Score all tiers with multi-factor scoring
//  7. Apply constraints (disabled tiers, max tier, budget)
//  8. Select highest-scoring eligible tier
//  9. Build explanation with top alternatives
//  10. Return RoutingDecisionV2
func RouteQueryV2(query string, classification security.ClassificationLevel, opts *RouterOptionsV2) *RoutingDecisionV2 {
	now := time.Now()

	if opts == nil {
		opts = &RouterOptionsV2{
			SliderPosition: 0.5, // balanced default
		}
	}

	// Clamp slider to [0, 1]
	if opts.SliderPosition < 0 {
		opts.SliderPosition = 0
	}
	if opts.SliderPosition > 1.0 {
		opts.SliderPosition = 1.0
	}

	// Pre-compute query analysis for all code paths
	complexity := ClassifyComplexity(query)
	queryType := ClassifyType(query)
	estimatedTokens := EstimateTokens(query)

	meta := QueryMetadata{
		Complexity:      complexity.String(),
		QueryType:       queryType.String(),
		EstimatedTokens: estimatedTokens,
		Classification:  classification.String(),
	}

	// Helper to build a forced-local decision. policyOverride is the stable
	// token for the decisions POLICY made over scoring, and "" for the ones
	// that are merely a property of the query (too long, empty).
	forcedLocal := func(reason string, constraints []string, policyOverride string) *RoutingDecisionV2 {
		return &RoutingDecisionV2{
			PolicyOverride:     policyOverride,
			Tier:               TierLocal,
			TierName:           TierLocal.String(),
			ModelName:          tierModelName(TierLocal),
			EstimatedCostCents: 0.0,
			EstimatedLatencyMs: int(TierLocal.TypicalLatencyMs()),
			WasFailover:        false,
			Timestamp:          now,
			QueryMeta:          meta,
			Explanation: RoutingExplanation{
				PrimaryReason: reason,
				FactorScores:  map[string]float64{"total": 1.0},
				Alternatives:  nil,
				Constraints:   constraints,
			},
		}
	}

	// ========================================================================
	// SECURITY CHECK #1: Classification enforcement (MUST BE FIRST)
	// ========================================================================
	if classificationBlocksCloud(classification) {
		return forcedLocal(
			fmt.Sprintf("Classification %s blocks cloud routing", classification.String()),
			[]string{fmt.Sprintf("%s classification blocks cloud tiers", classification.String())},
			PolicyOverrideClassification,
		)
	}

	// ========================================================================
	// SECURITY CHECK #2: Paranoid mode
	// ========================================================================
	if opts.Paranoid {
		return forcedLocal(
			"Paranoid mode blocks all cloud routing",
			[]string{"paranoid mode enabled"},
			PolicyOverrideParanoid,
		)
	}

	// ========================================================================
	// CHECK #3: Query validation
	// ========================================================================
	if err := validateQuery(query); err != nil {
		return forcedLocal(
			fmt.Sprintf("Query rejected: %s", err.Error()),
			[]string{"query validation failed"},
			"",
		)
	}

	// ========================================================================
	// CHECK #4: Empty query
	// ========================================================================
	if len(query) == 0 {
		return forcedLocal(
			"Empty query defaults to local",
			[]string{"empty query"},
			"",
		)
	}

	// ========================================================================
	// STEP 5-6: Score all tiers
	// ========================================================================
	var constraints []string

	// P1-34: scoring, and every eligibility rule that scoring already knows
	// about, comes from ScoreAllTiers. The circuit-breaker list is handed over
	// as health states rather than folded into DisabledTiers, so the reason a
	// tier was dropped stays truthful.
	healthStates := make(map[Tier]HealthState, len(opts.OpenCircuitTiers))
	for _, t := range opts.OpenCircuitTiers {
		healthStates[t] = HealthState{State: CircuitOpen}
	}

	// budgetRemaining is deliberately nil: ScoreAllTiers models one budget, and
	// budgetAllows below models the daily AND session pair the engine actually
	// enforces. One budget implementation, and it is the one that matches the
	// tracker.
	tierScores := ScoreAllTiers(
		query,
		classification,
		complexity,
		queryType,
		WeightsFromSlider(opts.SliderPosition),
		QueryRequirements{LatencyBudgetMs: opts.LatencyBudgetMs},
		healthStates,
		opts.DisabledTiers,
		nil,
	)

	scores := make([]scoredTier, 0, len(tierScores))
	for _, ts := range tierScores {
		st := scoredTier{
			Tier:     ts.Tier,
			Score:    ts.TotalScore,
			Eligible: ts.Eligible,
			Reason:   "eligible",
		}
		if !ts.Eligible {
			st.Reason = ts.IneligibleReason
		}

		// ================================================================
		// STEP 7: the two gates ScoreAllTiers does not model
		// ================================================================

		// Max tier cap.
		if st.Eligible && opts.MaxTier != nil && ts.Tier.Order() > opts.MaxTier.Order() {
			st.Eligible = false
			st.Reason = fmt.Sprintf("exceeds max tier %s", opts.MaxTier.String())
		}

		// Budget gate: daily and session, via the single budgetAllows.
		if st.Eligible && ts.Tier.IsPaid() && !budgetAllows(ts.Tier, estimatedTokens, opts) {
			st.Eligible = false
			st.Reason = "budget exceeded"
		}

		// Cloud-configured gate (P0-186). Checked last of the three so its
		// reason does not displace a more specific one the user set
		// themselves.
		if st.Eligible && ts.Tier.IsPaid() && opts.CloudUnconfigured {
			st.Eligible = false
			st.Reason = ineligibleCloudUnconfigured
		}

		scores = append(scores, st)
	}

	// Record constraint descriptions for the explanation
	if opts.MaxTier != nil {
		constraints = append(constraints, fmt.Sprintf("max tier capped at %s", opts.MaxTier.String()))
	}
	if len(opts.DisabledTiers) > 0 {
		constraints = append(constraints, fmt.Sprintf("%d tier(s) disabled", len(opts.DisabledTiers)))
	}
	if opts.DailyBudgetCents > 0 {
		constraints = append(constraints, fmt.Sprintf("daily budget %.2f cents (%.2f spent)", opts.DailyBudgetCents, opts.SpentTodayCents))
	}
	if opts.SessionBudgetCents > 0 {
		constraints = append(constraints, fmt.Sprintf("session budget %.2f cents (%.2f spent)", opts.SessionBudgetCents, opts.SpentSessionCents))
	}
	if opts.LatencyBudgetMs > 0 {
		constraints = append(constraints, fmt.Sprintf("latency budget %dms", opts.LatencyBudgetMs))
	}
	if opts.CloudUnconfigured {
		constraints = append(constraints, "no cloud provider configured")
	}
	if len(opts.OpenCircuitTiers) > 0 {
		names := make([]string, 0, len(opts.OpenCircuitTiers))
		for _, t := range opts.OpenCircuitTiers {
			names = append(names, t.String())
		}
		constraints = append(constraints, fmt.Sprintf("circuit breaker open: %s", strings.Join(names, ", ")))
	}

	// ========================================================================
	// STEP 8: Select best eligible tier
	// ========================================================================
	bestIdx := -1
	bestScore := -1.0
	for i, st := range scores {
		if st.Eligible && st.Score > bestScore {
			bestScore = st.Score
			bestIdx = i
		}
	}

	// No tier is eligible. Do NOT quietly hand back Local: the caller may have
	// disabled Local, opened its breaker, or set a latency budget it cannot
	// meet, and answering "Local, success" to any of those is a lie about
	// what the router decided.
	//
	// Local is still reported in Tier when Local itself was eligible-shaped
	// (kept for callers that only read Tier), but Refused is set either way
	// and Engine.Route converts it to an error.
	if bestIdx < 0 {
		var whyLocal string
		for _, st := range scores {
			if st.Tier == TierLocal {
				whyLocal = st.Reason
				break
			}
		}
		reason := "no eligible tier: every tier was ruled out by the active routing constraints"
		if whyLocal != "" {
			reason = fmt.Sprintf("no eligible tier: every tier was ruled out (local: %s)", whyLocal)
		}
		// P0-186: when the two halves of the product are both out, name both.
		// "no eligible tier" alone leaves the user guessing which of the two
		// things they can actually fix is the one that is wrong, and the two
		// fixes -- get a local model, or add a cloud key -- are nothing alike.
		noProvider := opts.CloudUnconfigured && !isUserChosenExclusion(whyLocal)
		if noProvider {
			local := whyLocal
			if local == "" {
				local = "unavailable"
			}
			reason = fmt.Sprintf(
				"no model is available to answer: no cloud provider is configured, and the local tier is %s",
				local)
		}
		d := forcedLocal(reason, append(constraints, "all tiers ineligible"), "")
		d.Refused = true
		d.RefusalReason = reason
		d.NoProviderAvailable = noProvider
		return d
	}

	chosen := scores[bestIdx]

	// ========================================================================
	// STEP 9: Build explanation
	// ========================================================================
	explanation := buildExplanation(scores, bestIdx, constraints)

	// Estimate cost and latency for chosen tier
	estimatedCost := EstimateCost(estimatedTokens, chosen.Tier)
	estimatedLatency := int(chosen.Tier.TypicalLatencyMs())

	return &RoutingDecisionV2{
		Tier:               chosen.Tier,
		TierName:           chosen.Tier.String(),
		ModelName:          tierModelName(chosen.Tier),
		Explanation:        explanation,
		EstimatedCostCents: estimatedCost,
		EstimatedLatencyMs: estimatedLatency,
		WasFailover:        false,
		OriginalTier:       nil,
		Timestamp:          now,
		QueryMeta:          meta,
	}
}
