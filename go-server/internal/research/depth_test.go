// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// P3-171(1). There was no research depth control anywhere in the product: the
// strategy call passed the string literal "deep" and the wave budget was always
// DefaultWaveConfig, so a single-fact lookup ran three waves and fifty-plus
// queries. That is the difference between a twenty-second answer and a
// multi-minute one nobody asked for.

// TestSetDepth_MovesBothHalves is the property the whole control depends on.
//
// The prompt's depth and the searcher's budget are two separate values, and a
// change to one alone produces a plan written for ten queries executed against
// a budget of ninety. SetDepth is the only supported way to set either.
func TestSetDepth_MovesBothHalves(t *testing.T) {
	t.Parallel()

	cases := []struct {
		depth         string
		wantDepth     string
		wantMaxWaves  int
		wantMultiPass bool
	}{
		{"quick", DepthQuick, 1, false},
		{"standard", DepthStandard, 2, true},
		{"deep", DepthDeep, DefaultWaveConfig().MaxWaves, true},
		// Unrecognised or empty defaults to standard (R3), not an error: depth
		// changes how long a search takes, never what may leave the machine.
		{"exhaustive", DefaultDepth, 2, true},
		{"", DefaultDepth, 2, true},
		{"  QUICK  ", DepthQuick, 1, false},
	}

	for _, tc := range cases {
		t.Run(tc.depth, func(t *testing.T) {
			p := DefaultPipeline(nil)
			p.SetDepth(tc.depth)

			if p.Depth != tc.wantDepth {
				t.Errorf("Depth = %q, want %q", p.Depth, tc.wantDepth)
			}
			if p.Wave.MaxWaves != tc.wantMaxWaves {
				t.Errorf("Wave.MaxWaves = %d, want %d — the strategy prompt and the query budget must agree",
					p.Wave.MaxWaves, tc.wantMaxWaves)
			}
			if p.EnableMultiPass != tc.wantMultiPass {
				t.Errorf("EnableMultiPass = %v, want %v", p.EnableMultiPass, tc.wantMultiPass)
			}
		})
	}
}

// A quick lookup must be genuinely cheaper, not merely labelled cheaper.
func TestSetDepth_QuickIsActuallyCheaper(t *testing.T) {
	t.Parallel()

	quick := DefaultPipeline(nil)
	quick.SetDepth(DepthQuick)
	deep := DefaultPipeline(nil)
	deep.SetDepth(DepthDeep)

	quickBudget := quick.Wave.Wave1Queries + quick.Wave.Wave2Queries + quick.Wave.Wave3Queries
	deepBudget := deep.Wave.Wave1Queries + deep.Wave.Wave2Queries + deep.Wave.Wave3Queries

	if quickBudget >= deepBudget {
		t.Errorf("quick budget %d is not below deep budget %d — the control does nothing", quickBudget, deepBudget)
	}
	if quick.EnableMultiWave {
		t.Error("quick still runs the multi-wave gap hunt, which is most of what makes deep research slow")
	}
}

// TestDefaultDepthIsStandard (R3).
//
// Deep is marked Preview and runs a 3-wave 90-query budget that frequently
// triggers rate limits on keyless search providers. Standard (2 waves, 30
// queries) is the default for new runs unless the user explicitly selects
// Quick or Deep.
func TestDefaultDepthIsStandard(t *testing.T) {
	t.Parallel()

	if DefaultDepth != DepthStandard {
		t.Errorf("DefaultDepth = %q, want %q", DefaultDepth, DepthStandard)
	}
	if got := WaveConfigForDepth(DefaultDepth); got.MaxWaves != 2 || got.Wave1Queries != 20 {
		t.Errorf("the default depth's wave config %+v does not match Standard (2 waves, 20 wave-1 queries)", got)
	}
	if got := WaveConfigForDepth(DepthDeep); got != DefaultWaveConfig() {
		t.Errorf("deep depth wave config %+v differs from DefaultWaveConfig %+v", got, DefaultWaveConfig())
	}
	p := DefaultPipeline(nil)
	if got := p.depthOrDefault(); got != DefaultDepth {
		t.Errorf("a pipeline with no depth set reports %q, want %q", got, DefaultDepth)
	}
	if p.Wave != WaveConfigForDepth(DepthStandard) {
		t.Errorf("DefaultPipeline.Wave = %+v, want Standard wave config %+v", p.Wave, WaveConfigForDepth(DepthStandard))
	}
}

// TestStrategyCallUsesTheConfiguredDepth is the half that matters.
//
// The tests above prove SetDepth stores a depth. They cannot prove the pipeline
// USES it — and a hardcoded "deep" at the one call site was the entire bug. So
// the check is on the source: PlanResearch must not be handed a literal.
func TestStrategyCallUsesTheConfiguredDepth(t *testing.T) {
	t.Parallel()

	src, err := os.ReadFile(filepath.Join(".", "pipeline.go"))
	if err != nil {
		t.Fatalf("reading pipeline.go: %v", err)
	}
	text := string(src)

	if strings.Contains(text, `PlanResearch(ctx, userQuery, "deep"`) {
		t.Error(`the strategy call still passes the literal "deep"; the user's depth is ignored (P3-171)`)
	}
	if !strings.Contains(text, "PlanResearch(ctx, userQuery, p.depthOrDefault()") {
		t.Error("the strategy call does not read the pipeline's configured depth (P3-171)")
	}
}

// TestSynthesisPromptIsGone is P3-171(4).
//
// SynthesisPrompt was a zero-caller duplicate of SectionPrompt carrying its own
// citation quota. Wave 32 stripped the number; the constant itself is the way
// the number comes back, because the next person wiring section synthesis
// reaches for the constant named after synthesis.
func TestSynthesisPromptIsGone(t *testing.T) {
	t.Parallel()

	src, err := os.ReadFile(filepath.Join(".", "prompts.go"))
	if err != nil {
		t.Fatalf("reading prompts.go: %v", err)
	}
	if strings.Contains(string(src), "const SynthesisPrompt") {
		t.Error("SynthesisPrompt is back: a second, unreachable copy of SectionPrompt is how a citation quota returns to a live prompt (P3-171)")
	}
}
