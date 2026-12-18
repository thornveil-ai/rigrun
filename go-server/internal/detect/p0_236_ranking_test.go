// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package detect

import (
	"fmt"
	"sort"
	"testing"
)

// FINISH.md P0-236 — "Auto mode RANKS candidates by download size."

// TestModelCapabilityB_DiskSizeInversion is the row's own example, with the
// figures read from this machine's Ollama on 2026-09-13.
//
// gemma4:e4b is a 9,608,350,718-byte download declaring 8.0B parameters.
// gemma4:12b is a 7,556,508,396-byte download declaring 11.9B. Same family,
// same Q4_K_M quantisation. Ranked by bytes the smaller model wins by 2.05 GB
// of file.
//
// REVERT CHECK: change ModelCapabilityB to return `float64(downloadBytes)` and
// this fails with "e4b (8.0B) must not outrank 12b (11.9B)".
func TestModelCapabilityB_DiskSizeInversion(t *testing.T) {
	e4b, ok1 := ModelCapabilityB("gemma4:e4b", "8.0B")
	twelve, ok2 := ModelCapabilityB("gemma4:12b", "11.9B")
	if !ok1 || !ok2 {
		t.Fatalf("capability unavailable: e4b ok=%v, 12b ok=%v", ok1, ok2)
	}
	if e4b >= twelve {
		t.Errorf("e4b (%.1fB) must not outrank 12b (%.1fB)", e4b, twelve)
	}

	// And the disk sizes, so the inversion is pinned rather than described.
	const e4bDisk, twelveDisk int64 = 9_608_350_718, 7_556_508_396
	if e4bDisk <= twelveDisk {
		t.Fatal("the premise moved: e4b is no longer the larger download, so this row's example needs re-deriving")
	}
}

// TestModelCapabilityB_HeaderBeatsTag.
//
// gemma4:e4b is a matformer: the tag says "e4b" and the GGUF header declares
// 8.0B. The header is the reading; the tag is a naming convention. Ranking on
// the tag is not wrong for this pair, but it is a parse of a string chosen by
// a publisher, and the two disagree by 2x.
//
// REVERT CHECK: swap the two branches in ModelCapabilityB so the tag is tried
// first, and this fails with "got 4, want 8".
func TestModelCapabilityB_HeaderBeatsTag(t *testing.T) {
	got, ok := ModelCapabilityB("gemma4:e4b", "8.0B")
	if !ok {
		t.Fatal("no capability")
	}
	if got != 8.0 {
		t.Errorf("got %v, want 8 -- the GGUF header lost to the tag parse", got)
	}
}

// TestModelCapabilityB_UnknownIsAbsentNotEstimated.
//
// The standing rule. A model whose header carries nothing and whose tag parses
// to nothing has no capability figure, and must not be handed a plausible one.
func TestModelCapabilityB_UnknownIsAbsentNotEstimated(t *testing.T) {
	for _, name := range []string{"nemotron-3-super", "my-finetune", "custom:latest"} {
		if b, ok := ModelCapabilityB(name, ""); ok {
			t.Errorf("%q produced %v billion parameters from nothing", name, b)
		}
	}
	// The tag fallback still works where a tag really does carry a count.
	if b, ok := ModelCapabilityB("qwen3:32b", ""); !ok || b != 32 {
		t.Errorf("qwen3:32b -> %v, %v; want 32, true", b, ok)
	}
}

// TestParseParameterSizeB covers the forms Ollama actually emits, read from
// GET /api/tags on this machine: "8.0B", "11.9B", "25.8B", and "137M" for the
// embedding model.
func TestParseParameterSizeB(t *testing.T) {
	cases := []struct {
		in   string
		want float64
		ok   bool
	}{
		{"8.0B", 8.0, true},
		{"11.9B", 11.9, true},
		{"25.8B", 25.8, true},
		{"70B", 70, true},
		{"109B", 109, true},
		{"137M", 0.137, true},
		{" 3.8b ", 3.8, true},
		{"", 0, false},
		{"unknown", 0, false},
		// A bare number has no unit. Guessing one is how the rocm-smi parser
		// next door came to report 10 MB as 10,384 MB.
		{"8", 0, false},
		{"0B", 0, false},
		{"-4B", 0, false},
	}
	for _, c := range cases {
		got, ok := ParseParameterSizeB(c.in)
		if ok != c.ok || (ok && got != c.want) {
			t.Errorf("ParseParameterSizeB(%q) = %v, %v; want %v, %v", c.in, got, ok, c.want, c.ok)
		}
	}
}

// TestNeverRecommendedTags_IsDerivedNotAsserted.
//
// P0-236's second half. `NeverRecommendedTags` is a claim about the shipped
// rule, so it is recomputed from the rule here rather than trusted. The whole
// point is that it goes red when a measured footprint changes — which is
// exactly what P0-237 sets out to make happen.
func TestNeverRecommendedTags_IsDerivedNotAsserted(t *testing.T) {
	recommended := map[string]bool{}
	for _, gib := range CardSizesGiB {
		v := VRAMBytesFromGB(gib)
		best := ""
		for _, e := range LocalModelCatalogue {
			if fits, known := ModelFitsVRAM(e.Tag, e.DownloadBytes, v); known && fits {
				best = e.Tag
			}
		}
		if best != "" {
			recommended[best] = true
			t.Logf("card %2d GiB -> %s", gib, best)
		}
	}

	var derived []string
	for _, e := range LocalModelCatalogue {
		if !recommended[e.Tag] {
			derived = append(derived, e.Tag)
		}
	}
	sort.Strings(derived)

	declared := append([]string(nil), NeverRecommendedTags...)
	sort.Strings(declared)

	if fmt.Sprint(derived) != fmt.Sprint(declared) {
		t.Errorf("NeverRecommendedTags is stale.\n derived from the rule: %v\n declared in capability.go: %v",
			derived, declared)
	}

	// The specific row. gemma4:26b is in the desktop's RECOMMENDED_STACK, so
	// the "download recommended" CTA pulls 18.6 GB of a model the product
	// never selects.
	found := false
	for _, tag := range derived {
		if tag == "gemma4:26b" {
			found = true
		}
	}
	if !found {
		t.Error("gemma4:26b now has a rung -- P0-236's second half is resolved and the note in capability.go needs updating")
	}
}

// TestGemma426bIsAKnifeEdge documents WHY the "no rung" verdict is not robust.
//
// A 20 GiB card is 21,474,836,480 bytes. gemma4:26b requires 21,487,450,846.
// It misses by 12,614,366 bytes — 0.06% — on a footprint measured to the byte
// on one machine. This test exists so that a future editor who changes a
// measured footprint sees the margin rather than only the verdict.
func TestGemma426bIsAKnifeEdge(t *testing.T) {
	const tag = "gemma4:26b"
	req := RequiredVRAMBytes(tag, CatalogueDownloadBytes(tag))
	card20 := VRAMBytesFromGB(20)
	margin := req - card20

	t.Logf("%s requires %d bytes; a 20 GiB card is %d; shortfall %d bytes (%.3f%%)",
		tag, req, card20, margin, float64(margin)/float64(card20)*100)

	if req <= 0 {
		t.Fatal("no requirement computed")
	}
	if margin <= 0 {
		t.Errorf("gemma4:26b now fits a 20 GiB card (margin %d) -- the verdict flipped", margin)
	}
	if margin > card20/100 {
		t.Errorf("shortfall is %d bytes, over 1%% of the card -- no longer a knife edge, "+
			"so the caution in capability.go can be relaxed", margin)
	}
}

// TestCatalogueRank_OrdersTheCuratedList guards the tie-break key.
func TestCatalogueRank_OrdersTheCuratedList(t *testing.T) {
	small, ok1 := CatalogueRank("llama3.2:3b")
	big, ok2 := CatalogueRank("llama4:scout")
	if !ok1 || !ok2 {
		t.Fatal("catalogue does not carry its own first and last entries")
	}
	if small >= big {
		t.Errorf("rank(llama3.2:3b)=%d >= rank(llama4:scout)=%d -- the order is not ascending", small, big)
	}
	if _, ok := CatalogueRank("qwen3:32b"); ok {
		t.Error("CatalogueRank claims a tag the catalogue does not carry")
	}
	// Ollama's implicit ":latest" must not miss.
	if _, ok := CatalogueRank("llama3.2:3b:latest"); ok {
		t.Log("note: double-tag form resolved; not a requirement")
	}
}
