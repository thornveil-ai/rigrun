// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/detect"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// FINISH.md P0-236 — Auto mode ranks by download size.
//
// These drive the real entry point, `selectModelForQuery`, through the backend
// interface it actually consumes.

// requireVRAMFor skips when this machine's own VRAM would filter a candidate
// out before ranking ever happens, so a small-GPU or headless runner reports
// "could not check" instead of a green it did not earn.
func requireVRAMFor(t *testing.T, tags ...string) {
	t.Helper()
	gpu, err := detect.DetectGPU()
	if err != nil || !gpu.VramKnown() {
		// Unknown VRAM means nothing is filtered — the ranking runs over every
		// candidate, which is exactly what these tests want.
		t.Logf("VRAM unknown on this runner; no fit filtering will occur")
		return
	}
	vram := detect.VRAMBytesFromGB(int(gpu.VramGB))
	t.Logf("runner GPU: %s, %d GiB (%s)", gpu.Name, gpu.VramGB, gpu.VramSource)
	for _, tag := range tags {
		fits, known := detect.ModelFitsVRAM(tag, detect.CatalogueDownloadBytes(tag), vram)
		if known && !fits {
			t.Skipf("%s does not fit this runner's %d GiB card, so it never reaches the ranking; cannot check",
				tag, gpu.VramGB)
		}
	}
}

func modelsForRankingTest() []llm.ModelInfo {
	// Verbatim from GET /api/tags on the owner's machine, 2026-09-13.
	return []llm.ModelInfo{
		{
			Name: "gemma4:e4b", Size: 9_608_350_718, ModifiedAt: time.Now(),
			Digest:  "c6eb396dbd5992bbe3f5cdb947e8bbc0ee413d7c17e2beaae69f5d569cf982eb",
			Details: llm.ModelDetails{ParameterSize: "8.0B", QuantizationLevel: "Q4_K_M", Family: "gemma4"},
		},
		{
			Name: "gemma4:12b", Size: 7_556_508_396, ModifiedAt: time.Now(),
			Digest:  "4eb23ef187e2c5462566d6a1d3bbbc2f1346d0b4327cbb66d58fffbcc9b2b05c",
			Details: llm.ModelDetails{ParameterSize: "11.9B", QuantizationLevel: "Q4_K_M", Family: "gemma4"},
		},
	}
}

// TestSelectModelForQuery_DoesNotRankByDownloadSize is the row, exactly.
//
// gemma4:e4b is 9,608,350,718 bytes on disk and declares 8.0B parameters.
// gemma4:12b is 7,556,508,396 bytes and declares 11.9B. The old scorer read
// `s.score = m.Size` and picked the maximum, so Auto mode chose the SMALLER
// model because it was the LARGER FILE — by 2.05 GB.
//
// REVERT CHECK: restore `s.score = m.Size` with `if c.score > best.score` and
// this fails with `selected "gemma4:e4b", want "gemma4:12b"`. Verified by
// mutation, both directions.
func TestSelectModelForQuery_DoesNotRankByDownloadSize(t *testing.T) {
	requireVRAMFor(t, "gemma4:e4b", "gemma4:12b")

	mock := &backend.MockBackend{
		ListModelsFunc: func(context.Context) ([]llm.ModelInfo, error) {
			return modelsForRankingTest(), nil
		},
	}

	got := selectModelForQuery(context.Background(), mock, false)
	if got != "gemma4:12b" {
		t.Errorf("selected %q, want \"gemma4:12b\" -- 8.0B outranked 11.9B, which can only "+
			"happen if the score is still the file size", got)
	}
}

// TestSelectModelForQuery_OrderIndependent. The old comparison was a single
// `>` over one integer, so the winner could not depend on input order. The new
// one has four keys; this pins that it is still a total order.
func TestSelectModelForQuery_OrderIndependent(t *testing.T) {
	requireVRAMFor(t, "gemma4:e4b", "gemma4:12b")

	forward := modelsForRankingTest()
	reversed := []llm.ModelInfo{forward[1], forward[0]}

	for _, set := range [][]llm.ModelInfo{forward, reversed} {
		s := set
		mock := &backend.MockBackend{
			ListModelsFunc: func(context.Context) ([]llm.ModelInfo, error) { return s, nil },
		}
		if got := selectModelForQuery(context.Background(), mock, false); got != "gemma4:12b" {
			t.Errorf("input order changed the answer: got %q for %v", got, []string{s[0].Name, s[1].Name})
		}
	}
}

// TestSelectModelForQuery_UnrankableLosesToRankableButStillWinsAlone.
//
// A model whose GGUF declares no parameter count and whose tag parses to
// nothing cannot be ranked. It must not be handed a plausible middling figure
// so it can compete — and it must still be selected when it is the only thing
// available, because refusing to answer there would leave a working machine
// with no model.
//
// REVERT CHECK: delete the `if a.rankable != b.rankable` clause from
// betterThan and the first assertion fails, because a 70B and an unrankable
// model then tie through to the name comparison and "custom-finetune" sorts
// before "llama3.3:70b".
func TestSelectModelForQuery_UnrankableLosesToRankableButStillWinsAlone(t *testing.T) {
	// Small on disk so the FIT filter cannot remove it before ranking — the
	// first version of this test used 90 GB and was silently testing the fit
	// rule instead of the ranking. Size and capability are different
	// quantities and this fixture keeps them apart on purpose.
	unrankable := llm.ModelInfo{Name: "custom-finetune", Size: 1_000_000, ModifiedAt: time.Now()}
	ranked := llm.ModelInfo{
		Name: "gemma4:12b", Size: 7_556_508_396, ModifiedAt: time.Now(),
		Details: llm.ModelDetails{ParameterSize: "11.9B"},
	}

	requireVRAMFor(t, "gemma4:12b")

	both := &backend.MockBackend{ListModelsFunc: func(context.Context) ([]llm.ModelInfo, error) {
		return []llm.ModelInfo{unrankable, ranked}, nil
	}}
	if got := selectModelForQuery(context.Background(), both, false); got != "gemma4:12b" {
		t.Errorf("selected %q over a ranked candidate; an unrankable model must not displace one "+
			"that could be ranked", got)
	}

	alone := &backend.MockBackend{ListModelsFunc: func(context.Context) ([]llm.ModelInfo, error) {
		return []llm.ModelInfo{unrankable}, nil
	}}
	if got := selectModelForQuery(context.Background(), alone, false); got != "custom-finetune" {
		t.Errorf("selected %q with only an unrankable candidate, want it -- refusing here leaves "+
			"a working machine with no model", got)
	}
}

// TestSelectModelForQuery_ThinkingIsAKeyNotABonus.
//
// The old code added `100 * 1024 * 1024 * 1024` to a byte score "to ensure
// thinking models rank first". That is a preference expressed as an arithmetic
// constant, and it stops working the moment a candidate exceeds the constant —
// llama4:scout is a 67 GB download, so two of those and the bonus is noise.
// Thinking is now a separate, higher-priority key.
//
// REVERT CHECK: move `thinking` below `paramsB` in betterThan and this fails,
// because the 70B non-thinking model then wins.
func TestSelectModelForQuery_ThinkingIsAKeyNotABonus(t *testing.T) {
	small := llm.ModelInfo{
		Name: "gemma4:e4b", Size: 9_608_350_718, ModifiedAt: time.Now(),
		Details: llm.ModelDetails{ParameterSize: "8.0B"},
	}
	// 70B of parameters, deliberately TINY on disk. Two reasons:
	//
	//  - it must survive the fit filter on any runner, so the test exercises
	//    the RANKING rather than the fit rule (the first version used a
	//    142 GB size and skipped on every real card);
	//  - a 70B model in a 1 MB file is the clearest possible statement that
	//    file size and capability are unrelated, which is the row.
	huge := llm.ModelInfo{
		Name: "llama3.3:70b", Size: 1_000_000, ModifiedAt: time.Now(),
		Details: llm.ModelDetails{ParameterSize: "70B"},
	}

	requireVRAMFor(t, "gemma4:e4b")
	if !tools.IsThinkingCapable(small.Name) || tools.IsThinkingCapable(huge.Name) {
		t.Skipf("premise moved: IsThinkingCapable(%s)=%v IsThinkingCapable(%s)=%v",
			small.Name, tools.IsThinkingCapable(small.Name),
			huge.Name, tools.IsThinkingCapable(huge.Name))
	}

	mock := &backend.MockBackend{ListModelsFunc: func(context.Context) ([]llm.ModelInfo, error) {
		return []llm.ModelInfo{small, huge}, nil
	}}
	got := selectModelForQuery(context.Background(), mock, true)
	if got != "gemma4:e4b" {
		t.Errorf("with preferThinking, selected %q; want the thinking-capable gemma4:e4b "+
			"even though llama3.3:70b declares 70B against e4b's 8.0B", got)
	}

	// And WITHOUT the preference the 70B wins, so the thinking key is a key
	// and not a permanent thumb on the scale.
	if got := selectModelForQuery(context.Background(), mock, false); got != "llama3.3:70b" {
		t.Errorf("without preferThinking, selected %q; want llama3.3:70b (70B vs 8.0B)", got)
	}
}
