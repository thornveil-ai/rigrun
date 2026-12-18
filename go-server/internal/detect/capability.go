// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package detect

import (
	"strconv"
	"strings"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-236 — AUTO MODE RANKS BY DOWNLOAD SIZE.
//
// WHAT WAS WRONG
// --------------
// `selectModelForQuery` scored every candidate with `s.score = m.Size` — the
// on-disk byte count — and picked the maximum. Disk size was standing in for
// capability.
//
// P3-387's measurements killed that the same way they killed the 55% cap.
// On-disk size is parameters times bytes-per-weight, and bytes-per-weight
// varies with quantisation AND with layout. For a matformer it inverts
// outright. Read from this machine's own Ollama (GET /api/tags, 2026-09-13):
//
//	tag           on disk         parameter_size   ranked by disk   by params
//	gemma4:e4b    9,608,350,718   8.0B             1st  (WRONG)     2nd
//	gemma4:12b    7,556,508,396   11.9B            2nd              1st
//
// Auto mode preferred gemma4:e4b over gemma4:12b because e4b is a BIGGER
// FILE — 2.05 GB bigger — while being the smaller model. Same family, same
// quantisation level (Q4_K_M), opposite answers.
//
// WHY PARAMETER COUNT, AND WHAT WAS REJECTED
// ------------------------------------------
// The row offered three bases. Taking them in turn:
//
//   - MEASURED FOOTPRINT (P0-237's readings). Rejected: a footprint is a
//     COST, not a capability. Ranking by it would pick the model that uses
//     the most VRAM, which is the disk-size error with a better instrument —
//     and it is already the input to the FIT question, which is a different
//     question asked at a different place in this same function.
//
//   - AN EXPLICIT CAPABILITY ORDER. `LocalModelCatalogue` already is one,
//     documented "ASCENDING BY CAPABILITY", and every other recommendation in
//     the product reads it. Rejected as the PRIMARY key for one reason:
//     it holds 13 tags and Auto mode's candidate set is whatever the user
//     pulled. A stranger's `qwen3:32b` is not in it and must still rank.
//     (Where both bases apply they agree on the case this row is about.)
//
//   - PARAMETER COUNT. Chosen. It is a property of the MODEL rather than of a
//     download, a quantisation or a machine; Ollama reads it out of the GGUF
//     and reports it per model in `details.parameter_size`, so it is a
//     reading available for every candidate with no table to maintain and no
//     provenance to drift. It is the same unit the product's own tier
//     vocabulary is already written in (`GenerateModelGuide`: "Tiny <3B,
//     Small 3-7B, Medium 7-14B ...").
//
// WHAT PARAMETER COUNT DOES NOT CAPTURE, STATED PLAINLY
// -----------------------------------------------------
// For a Mixture-of-Experts model, total parameters overstate compute per
// token: gemma4:26b is 25.8B total and 3.8B active. The old code carried an
// adjustment for this — `effectiveSize = activeB * 3 * 1 GiB`, compared
// against a byte count — and it is NOT carried forward. Two reasons, and the
// second is the real one:
//
//  1. It was a units error. A parameter count multiplied by 3 and by 1 GiB is
//     not a number of bytes; it only ever worked because it was compared with
//     `max()` against a file size, so it usually did nothing.
//  2. RE-DERIVING IT NEEDS BENCHMARKS THIS LANE DOES NOT HAVE. "MoE quality
//     scales ~3x active params" had no measurement behind it, exactly like the
//     55%. Inventing a replacement multiplier would repeat P3-388's mistake in
//     a new place. So MoE models rank by total parameters — which is what
//     their own metadata reports, and what `LocalModelCatalogue`'s hand-curated
//     order already does (gemma4:26b, 3.8B active, sits ABOVE phi4:14b there).
//     If an MoE adjustment is wanted it needs its own measurement, and it
//     should arrive as a row, not as a constant someone typed.
// ---------------------------------------------------------------------------

// ModelCapabilityB returns a model's parameter count in billions, and whether
// anything actually produced it.
//
// Sources, in order of authority:
//
//  1. parameterSize — Ollama's `details.parameter_size`, read out of the GGUF
//     header. A reading about this exact file on this machine.
//  2. The tag, parsed. Weaker: it is a naming convention, and for a matformer
//     it can disagree with the header (`gemma4:e4b` parses as 4 and declares
//     8.0B). Used only when the header did not answer.
//
// The second return is false when neither answered. There is no default. A
// model that cannot be ranked is ranked last among candidates that can be,
// never assigned a plausible middle.
func ModelCapabilityB(name, parameterSize string) (float64, bool) {
	if b, ok := ParseParameterSizeB(parameterSize); ok {
		return b, true
	}
	if b := extractParamCount(strings.ToLower(name)); b > 0 {
		return b, true
	}
	return 0, false
}

// ParseParameterSizeB parses Ollama's `details.parameter_size` field into
// billions of parameters.
//
// Observed forms on this machine: "8.0B", "11.9B", "25.8B", "137M". The unit
// suffix is required — a bare number could be either, and guessing which is
// how the rocm-smi parser next door came to report 10 MB as 10,384 MB.
func ParseParameterSizeB(s string) (float64, bool) {
	t := strings.TrimSpace(s)
	if t == "" {
		return 0, false
	}
	upper := strings.ToUpper(t)

	var mult float64
	switch {
	case strings.HasSuffix(upper, "B"):
		mult = 1
	case strings.HasSuffix(upper, "M"):
		mult = 0.001
	case strings.HasSuffix(upper, "K"):
		mult = 0.000001
	default:
		return 0, false
	}

	num := strings.TrimSpace(upper[:len(upper)-1])
	v, err := strconv.ParseFloat(num, 64)
	if err != nil || v <= 0 {
		return 0, false
	}
	return v * mult, true
}

// CatalogueRank returns a tag's position in LocalModelCatalogue's deliberate
// capability order, and whether the catalogue carries it.
//
// This is the product's one curated ordering and it is what every other
// recommendation surface reads. Auto mode uses it only to break ties between
// two models the catalogue knows — see the header above for why it is not the
// primary key.
func CatalogueRank(tag string) (int, bool) {
	n := normalizeTag(tag)
	for i, e := range LocalModelCatalogue {
		if e.Tag == n {
			return i, true
		}
	}
	return 0, false
}

// ---------------------------------------------------------------------------
// P0-236, SECOND HALF — gemma4:26b HAS NO RUNG.
//
// The row said it "has no rung at any real card size". Checked against the
// shipped rule (ModelFitsVRAM over LocalModelCatalogue, "the last entry in
// this order that fits"), which is what every recommendation surface runs:
//
//	card     last fitting entry
//	 8 GiB   gemma4:e4b
//	12 GiB   gemma4:12b
//	16 GiB   gemma4:12b
//	20 GiB   gemma3:27b
//	24 GiB   gemma4:31b
//	32 GiB   gemma4:31b
//	48 GiB   nemotron:70b
//	80 GiB   llama4:scout
//
// Confirmed, and the mechanism is worse than the row stated — it is excluded
// TWICE over, by two unrelated facts:
//
//   - At 24 GiB and above, gemma4:31b fits (22.00 GiB required) and outranks
//     it. This is the reason the row gave.
//   - At 20 GiB, gemma4:26b needs 20.01 GiB and does not fit — but gemma3:27b,
//     which sits BELOW it in the capability order, needs 19.70 GiB and does.
//     So even at the one card size where a 26b-shaped rung could have existed,
//     a lower-ranked entry takes it.
//
// And the 20 GiB verdict is a KNIFE EDGE: a 20 GiB card is 21,474,836,480
// bytes and gemma4:26b requires 21,487,450,846. It misses by 12,614,366
// bytes — 0.06% — on a footprint measured to the byte on ONE machine. That is
// well inside the drift P0-237 is about, and it means this verdict is not
// robust, merely currently true.
//
// WHAT IS DONE ABOUT IT HERE: nothing to the catalogue. A user who explicitly
// asks for gemma4:26b must still get a correct fit answer, so the row stays
// and stays measured. What is wrong is that the desktop's RECOMMENDED_STACK
// pre-selects it for download, so the "recommended" CTA pulls 18.6 GB of a
// model the product will never choose. That constant lives in
// `rigrun-desktop/src/app/onboarding.tsx` and the decision is recorded by
// NeverRecommendedTags below, which the Go tests gate — see
// p0_236_ranking_test.go.
// ---------------------------------------------------------------------------

// NeverRecommendedTags lists catalogue tags that the fit rule never selects at
// any card size this product targets, and that therefore must not appear in a
// "download the recommended set" action.
//
// It is DERIVED, not typed: TestNeverRecommendedTags_IsDerivedNotAsserted
// recomputes it from LocalModelCatalogue and ModelFitsVRAM and fails if this
// list and the rule disagree. When a measured footprint changes — which is
// exactly what P0-237 makes happen — the test tells you this list is stale
// rather than letting it quietly become wrong. It has already earned that:
// the first hand-typed version of this list was wrong, and the test said so.
//
// Two entries here are matformer inversions rather than ordinary crowding-out,
// and they are the same defect P0-236 is about showing up in the FIT rule:
//
//   - gemma4:e2b is a 7,162,405,413-byte download with no measured footprint,
//     so the bound puts it at 10.17 GiB — MORE than gemma4:e4b, which sits two
//     rungs above it and measures 5.67 GiB. The lower-capability model asks
//     for nearly twice the VRAM.
//   - gemma4:12b measures 8,406,475,734 resident against gemma3:12b's
//     unmeasured 11.90 GiB bound, and still loses its rung, because the two
//     are adjacent in the order and the bound favours the later one.
//
// And llama3.2:3b, the catalogue's SMALLEST entry, is unreachable for the same
// reason from the other end: it needs 5.38 GiB under the bound, gemma4:e4b
// needs 5.67 GiB MEASURED, and the smallest real card that clears 5.38 also
// clears 5.67 — so the 2 GB model is never offered and the 9.6 GB download
// takes its place. A measured row outcompeting a bounded one is the rule
// working; it is named here because it means the catalogue's floor is
// effectively gemma4:e4b, not llama3.2:3b.
//
// Both would likely move once P0-237 replaces the bound with a reading on the
// user's own machine. That is the argument for P0-237 in one line: three of
// these six entries are unreachable because of a BOUND, not a measurement.
var NeverRecommendedTags = []string{
	"llama3.2:3b",
	"gemma4:e2b",
	"gemma3:4b",
	"phi4:14b",
	"gemma3:12b",
	"gemma4:26b",
	"llama3.3:70b",
}

// CardSizesGiB are the VRAM capacities the recommendation ladder is checked
// against. Consumer and workstation parts in circulation, not a continuum:
// a rung that exists only between two of these is a rung no user stands on.
//
// 4 is included deliberately even though NOTHING in the catalogue fits it.
// The smallest entry, llama3.2:3b, requires 5,777,489,012 bytes (5.38 GiB)
// under the rule, so a 4 GiB card — a GTX 1650, an RTX 3050 laptop part —
// gets no local recommendation at all. That is the honest answer and it
// should be visible in this list rather than hidden by starting at 8.
var CardSizesGiB = []int{4, 6, 8, 12, 16, 20, 24, 32, 48, 80}
