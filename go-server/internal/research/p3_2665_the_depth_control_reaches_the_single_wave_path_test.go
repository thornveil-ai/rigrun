// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"os"
	"regexp"
	"strings"
	"testing"
)

// FINISH.md P3-2665 -- THE DEPTH CONTROL CHANGES THE WORK DONE.
//
// "Quick" has a documented six-query budget and the run spent twenty-five.
// `WaveConfigForDepth("quick")` returns `Wave1Queries: 6` under the comment
// "One wave, one pass, no gap hunt. This is the twenty-second answer." The
// only consumer of that number was `WaveConfig.QueryBudget`, whose only
// non-test caller sat INSIDE `runMultiWave` -- and `SetDepth("quick")` sets
// `EnableMultiWave = false`, which routes to `runSingleWave`. So the one depth
// whose budget is smallest was the one depth structurally unable to read it,
// and it trimmed against `Search.MaxQueries` (80) instead. Driven live with
// `research_depth: "quick"` the server logged `wave1_queries=6` and then ran
// 25 queries over 225 sources in 222 s.
//
// This is the only user-facing control over how long research takes.

func TestSingleWaveQueryLimitFollowsTheDepthTheUserChose(t *testing.T) {
	t.Parallel()

	cap := DefaultSearchConfig().MaxQueries
	if cap <= 0 {
		t.Fatalf("the searcher's own cap is %d, so this test measures nothing", cap)
	}

	cases := []struct {
		depth string
		want  int
		why   string
	}{
		{"quick", 6, "quick is documented as the twenty-second answer; six is its whole budget"},
		{"standard", 20, "standard plans two waves of twenty and ten; the first wave is twenty"},
		{"deep", DefaultWaveConfig().Wave1Queries, "deep keeps what every request got before there was a choice"},
	}

	for _, tc := range cases {
		t.Run(tc.depth, func(t *testing.T) {
			p := DefaultPipeline(nil)
			p.SetDepth(tc.depth)

			got := p.singleWaveQueryLimit()
			if got != tc.want {
				t.Errorf("depth %q: single-wave query limit = %d, want %d (%s)", tc.depth, got, tc.want, tc.why)
			}
			if got > cap {
				t.Errorf("depth %q: limit %d exceeds the searcher's own cap of %d", tc.depth, got, cap)
			}
		})
	}
}

// The fix has to be load-bearing, or it is decoration gated by a vacuous pass
// (WAVES.md, per-agent checklist item 7). If every depth's wave budget were
// already at or above the searcher's cap, reading it would change nothing.
func TestTheDepthBudgetIsSmallerThanTheCapItReplaces(t *testing.T) {
	t.Parallel()

	cap := DefaultSearchConfig().MaxQueries
	for _, depth := range []string{"quick", "standard", "deep"} {
		b := WaveConfigForDepth(depth).QueryBudget(1)
		if b >= cap {
			t.Errorf("depth %q budgets %d against a cap of %d, so honouring the budget would change nothing for it", depth, b, cap)
		}
	}
}

// An unconfigured Pipeline must NOT trim to zero.
//
// A bare struct literal has `Wave1Queries == 0`, and a limit of zero deletes
// every sub-topic from the plan -- a research run that searches nothing and
// reports on nothing. That is a worse failure than the one being fixed, and it
// is the arm a fixture built only from SetDepth cannot reach.
func TestAnUnconfiguredPipelineFallsBackToTheCapNotToZero(t *testing.T) {
	t.Parallel()

	p := &Pipeline{Search: DefaultSearchConfig()}
	if got := p.singleWaveQueryLimit(); got != DefaultSearchConfig().MaxQueries {
		t.Errorf("an unconfigured pipeline limits to %d; it must fall back to the searcher's cap %d", got, DefaultSearchConfig().MaxQueries)
	}

	// And the same for a negative budget, which is a configuration error
	// rather than a request to search nothing.
	q := &Pipeline{Search: DefaultSearchConfig(), Wave: WaveConfig{Wave1Queries: -3}}
	if got := q.singleWaveQueryLimit(); got != DefaultSearchConfig().MaxQueries {
		t.Errorf("a negative budget limits to %d; it must fall back to the searcher's cap", got)
	}
}

// TestSingleWavePathTrimsThroughTheLimitFunction pins the WIRING, which is the
// half the value test above cannot see: a correct limit function nothing calls
// reproduces the row exactly.
//
// This is a source read, and per WAVES.md that proves a NAME and not a
// behaviour. It is the right instrument here because the subject genuinely IS
// a name -- which expression the trim is computed from -- and driving
// `runSingleWave` end to end needs a planner LLM and a live searcher.
//
// COMMENTS ARE STRIPPED FIRST, deliberately. The fix's own comment quotes the
// old expression to explain what changed, and a raw scan would find the
// documentation of the fix and report the fix as absent. WAVES.md has that
// trap recorded four times.
func TestSingleWavePathTrimsThroughTheLimitFunction(t *testing.T) {
	t.Parallel()

	src, err := os.ReadFile("pipeline.go")
	if err != nil {
		t.Fatalf("could not read pipeline.go, so nothing was checked: %v", err)
	}
	body := singleWaveBody(t, stripGoComments(string(src)))

	if !strings.Contains(body, "p.singleWaveQueryLimit()") {
		t.Error("runSingleWave does not compute its trim limit through singleWaveQueryLimit, so the depth the user chose reaches nothing")
	}
	if strings.Contains(body, "Search.MaxQueries") {
		t.Error("runSingleWave still names the searcher's cap directly; that is the expression that made the depth control inert")
	}
	if !strings.Contains(body, "trimPlanToLimit(plan, queryLimit)") {
		t.Error("runSingleWave does not trim against the computed limit")
	}
}

// singleWaveBody returns the text of runSingleWave, up to the next top-level
// func declaration.
func singleWaveBody(t *testing.T, src string) string {
	t.Helper()
	const marker = "func (p *Pipeline) runSingleWave("
	i := strings.Index(src, marker)
	if i < 0 {
		t.Fatal("runSingleWave was not found in pipeline.go, so nothing was checked")
	}
	rest := src[i+len(marker):]
	if j := strings.Index(rest, "\nfunc "); j >= 0 {
		rest = rest[:j]
	}
	if len(rest) < 200 {
		t.Fatalf("runSingleWave parsed to %d characters, which is not a function body", len(rest))
	}
	return rest
}

var (
	lineComment  = regexp.MustCompile(`(?m)//.*$`)
	blockComment = regexp.MustCompile(`(?s)/\*.*?\*/`)
)

// stripGoComments removes comments so an assertion about CODE cannot be
// satisfied, or defeated, by prose describing the code.
//
// Deliberately naive: it does not know about `//` inside a string literal.
// That is safe for this file's one use -- the expressions asserted on are
// identifiers, not strings -- and saying so is cheaper than a parser.
func stripGoComments(src string) string {
	return lineComment.ReplaceAllString(blockComment.ReplaceAllString(src, ""), "")
}
