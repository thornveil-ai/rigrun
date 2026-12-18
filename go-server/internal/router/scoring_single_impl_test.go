// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package router

import (
	"fmt"
	"sort"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// P1-34: one scoring implementation.
//
// scorer.go's ScoreAllTiers and its five factor functions (complexityFit,
// costEfficiency, latencyScore, capabilityMatch, preferenceScore) were
// complete, tested, and called by nothing outside scorer_test.go. RouteQueryV2
// -- the live path -- carried its own parallel set (complexityFitV2,
// costScoreV2, latencyScoreV2, qualityScoreV2) and its own ad-hoc weighted sum.
// Two scoring implementations, free to drift, with only one of them reachable.
//
// The collapse keeps ScoreAllTiers, which is the better of the two: it is
// capability-aware (vision, tools, context window), it uses exponential cost
// decay rather than 1/(1+cost), and its slider->weights mapping
// (WeightsFromSlider) is an explicit, tested interpolation instead of two
// magic multipliers inlined in the loop.
//
// Collapsing them CHANGES ROUTING. The table below is the measurement: it is
// the tier chosen for a spread of queries at three slider positions, recorded
// so the change is a stated fact. TestScoringMatrixIsStable locks it.

// scoringProbe is one row of the behaviour matrix.
type scoringProbe struct {
	name  string
	query string
}

// scoringProbes spans the complexity classifier's range, since complexity is
// the highest-weighted factor in both implementations.
var scoringProbes = []scoringProbe{
	{"trivial-greeting", "hi"},
	{"trivial-thanks", "thanks"},
	{"simple-fact", "what is the capital of France"},
	{"simple-define", "define idempotent"},
	{"moderate-explain", "explain how TCP congestion control works and why it matters"},
	{"moderate-code", "write a Go function that merges two sorted slices without allocating"},
	{"complex-design", "design a fault-tolerant job queue with exactly-once delivery, describe the failure modes, and justify the storage engine"},
	{"complex-debug", "our service deadlocks under load only when the cache is cold; walk through how you would isolate the cause and prove the fix"},
	{"expert-proof", "prove that the distributed consensus protocol below is safe under arbitrary message reordering and derive its liveness bound"},
	{"expert-architecture", "architect a multi-region, strongly consistent ledger with sub-100ms p99 writes and explain every tradeoff you rejected"},
}

var scoringSliders = []float64{0.0, 0.5, 1.0}

// scoringMatrix returns "probe@slider=tier" lines, sorted, for the given
// options template. The template's SliderPosition is overwritten per row.
func scoringMatrix(t *testing.T, base RouterOptionsV2) []string {
	t.Helper()
	var lines []string
	for _, p := range scoringProbes {
		for _, s := range scoringSliders {
			opts := base
			opts.SliderPosition = s
			d := RouteQueryV2(p.query, security.ClassificationUnclassified, &opts)
			lines = append(lines, fmt.Sprintf("%-22s slider=%.1f -> %s", p.name, s, d.Tier.String()))
		}
	}
	sort.Strings(lines)
	return lines
}

// TestPrintScoringMatrix is a measurement, not an assertion. Run it with -v to
// print the tier every probe routes to; that output is what the before/after
// comparison in the P1-34 write-up is made of.
func TestPrintScoringMatrix(t *testing.T) {
	lines := scoringMatrix(t, RouterOptionsV2{})
	t.Logf("SCORING MATRIX (all tiers enabled, unlimited budget)\n%s", strings.Join(lines, "\n"))
}

// TestScoringMatrixIsStable pins the post-collapse routing table.
//
// This is the guard against silent drift, which is the whole reason two
// implementations were a problem. If a scoring change moves a tier, this test
// says which one and by how far, and the change has to be argued for rather
// than noticed later in a bill.
func TestScoringMatrixIsStable(t *testing.T) {
	// Measured. Cells marked CHANGED moved when the two scorers were collapsed;
	// the pre-collapse value is given so the move is on the record.
	want := map[string]string{
		"trivial-greeting@0.0":    "Cache",
		"trivial-greeting@0.5":    "Cache",
		"trivial-greeting@1.0":    "Cache",
		"trivial-thanks@0.0":      "Cache",
		"trivial-thanks@0.5":      "Cache",
		"trivial-thanks@1.0":      "Cache",
		"simple-define@0.0":       "Cache",
		"simple-define@0.5":       "Cache",
		"simple-define@1.0":       "Cache",
		"simple-fact@0.0":         "Local", // CHANGED (was Cache)
		"simple-fact@0.5":         "Local",
		"simple-fact@1.0":         "Local",
		"moderate-explain@0.0":    "Local",  // CHANGED (was Cache)
		"moderate-explain@0.5":    "GPT-4o", // CHANGED (was Sonnet)
		"moderate-explain@1.0":    "GPT-4o",
		"moderate-code@0.0":       "Local", // CHANGED (was Cache)
		"moderate-code@0.5":       "Local",
		"moderate-code@1.0":       "Local",
		"complex-design@0.0":      "Local", // CHANGED (was Cache)
		"complex-design@0.5":      "Local",
		"complex-design@1.0":      "Local",
		"complex-debug@0.0":       "Local", // CHANGED (was Haiku)
		"complex-debug@0.5":       "Haiku",
		"complex-debug@1.0":       "Haiku",
		"expert-proof@0.0":        "Local", // CHANGED (was Cache)
		"expert-proof@0.5":        "Local",
		"expert-proof@1.0":        "Local",
		"expert-architecture@0.0": "Cache",
		"expert-architecture@0.5": "GPT-4o",
		"expert-architecture@1.0": "Opus", // CHANGED (was GPT-4o)
	}

	for _, p := range scoringProbes {
		for _, s := range scoringSliders {
			key := fmt.Sprintf("%s@%.1f", p.name, s)
			expected, ok := want[key]
			if !ok {
				t.Fatalf("no expectation recorded for %s; the probe list and the table disagree", key)
			}
			opts := RouterOptionsV2{SliderPosition: s}
			got := RouteQueryV2(p.query, security.ClassificationUnclassified, &opts).Tier.String()
			if got != expected {
				t.Errorf("%s routed to %s, want %s", key, got, expected)
			}
		}
	}
}

// P1-34
//
// Auto and Cloud score identically on every factor, and the surviving scorer
// sorts with sort.Slice, which is not stable. Once RouteQueryV2 selects from
// that slice, an unbroken tie means the same request can route differently on
// two runs of the same binary.
//
// Revert the tier-order tiebreak in ScoreAllTiers and this goes flaky: with
// only the two tied tiers eligible, the winner is whichever way the unstable
// sort fell.
func TestTiedTiersResolveDeterministically(t *testing.T) {
	onlyTied := []Tier{}
	for _, tr := range allTiers() {
		if tr != TierAuto && tr != TierCloud {
			onlyTied = append(onlyTied, tr)
		}
	}

	first := RouteQueryV2("explain how TCP congestion control works",
		security.ClassificationUnclassified,
		&RouterOptionsV2{SliderPosition: 0.5, DisabledTiers: onlyTied}).Tier

	for i := 0; i < 200; i++ {
		got := RouteQueryV2("explain how TCP congestion control works",
			security.ClassificationUnclassified,
			&RouterOptionsV2{SliderPosition: 0.5, DisabledTiers: onlyTied}).Tier
		if got != first {
			t.Fatalf("run %d routed to %s, run 0 routed to %s: two identical requests, two answers",
				i, got.String(), first.String())
		}
	}
	if first != TierAuto {
		t.Errorf("the tie resolved to %s; the lower tier order (Auto) must win", first.String())
	}
}

// P1-34
//
// The point of the collapse, asserted directly: RouteQueryV2 must be scoring
// through ScoreAllTiers. If it grows a private scorer again, the winning
// tier's score will stop matching the one ScoreAllTiers computes for the same
// inputs.
//
// Revert the collapse and the two disagree: the old inline sum is
// cFit*0.35 + cost*(0.15+0.15*speed) + latency*(0.10+0.15*speed) +
// quality*(0.20+0.20*qual), which is not WeightsFromSlider at any position.
func TestRouteQueryV2ScoresThroughScoreAllTiers(t *testing.T) {
	const query = "explain how TCP congestion control works and why it matters"
	for _, slider := range scoringSliders {
		d := RouteQueryV2(query, security.ClassificationUnclassified, &RouterOptionsV2{
			SliderPosition: slider,
		})

		scores := ScoreAllTiers(
			query,
			security.ClassificationUnclassified,
			ClassifyComplexity(query),
			ClassifyType(query),
			WeightsFromSlider(slider),
			QueryRequirements{},
			nil,
			nil,
			nil,
		)

		var want TierScore
		for _, s := range scores {
			if s.Tier == d.Tier {
				want = s
				break
			}
		}
		got := d.Explanation.FactorScores["total"]
		if diff := got - want.TotalScore; diff > 1e-9 || diff < -1e-9 {
			t.Errorf("slider=%.1f: RouteQueryV2 scored %s at %.6f but ScoreAllTiers scores it %.6f.\n"+
				"There are two scoring implementations again.",
				slider, d.Tier.String(), got, want.TotalScore)
		}
	}
}

// NOTE on what is deliberately NOT tested here.
//
// "complexityFitV2, costScoreV2, latencyScoreV2 and qualityScoreV2 no longer
// exist" is a compile-time fact, not a runtime one, and a test that only
// exercised ScoreAllTiers directly would pass just as happily with the
// duplicates restored -- it would certify nothing. The three tests above are
// the real guards: they all fail if RouteQueryV2 grows a private scorer again.
