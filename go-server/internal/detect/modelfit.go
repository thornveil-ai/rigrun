// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package detect

import "strings"

// ---------------------------------------------------------------------------
// FINISH.md P0-226 — ONE answer to "will this run here".
//
// WHAT WAS WRONG: FIVE ANSWERS, NONE OF THEM MEASURED
// ---------------------------------------------------
// The product carried five independent fit rules, and no two agreed:
//
//  1. `selectModelForQuery` (internal/server) admitted a model if its ON-DISK
//     size was under 55% of VRAM.
//  2. The onboarding wizard compared a hand-typed `minVramGB` per catalogue
//     row, gated only to be >= download size + 2 GB.
//  3. `RecommendModel` below walked a hand-typed VRAM ladder with its own
//     `VRAMNeeded` figures (e4b 4000 MB, 26b 16000 MB).
//  4. `ListRecommendedModels` filtered those same figures with a 20% buffer.
//  5. `EstimateModelVRAM` multiplied a parsed parameter count by 0.5625 bytes.
//
// The user-visible consequence is the row: on a 48 GB card the wizard said
// Llama 3.3 70B fits (rule 2) and Auto mode then refused to route to it (rule
// 1: 55% of 48 GB = 26.4 GiB, weights 39.6 GiB). A stranger was told to
// download 40+ GB for a model the product declines to use.
//
// WHERE THE 55% CAME FROM
// -----------------------
// `git log -S"55 / 100"` resolves to exactly one commit, d4f9db25, 2026-03-07,
// a 334-file change whose message reads "VRAM-aware model selection (55% cap)
// prevents oversized models on 16GB GPUs". The comment it shipped with was:
//
//	// 55% of 16 GB = 8.8 GB -> selects qwen3:8b (4.9 GB), excludes 14b (8.6 GB).
//
// There is no measurement behind it, in that commit or anywhere since, and its
// own worked example does not hold. Checked against the published manifests:
//
//	55% of 16 GiB     = 9,448,928,051 bytes   (the cap)
//	qwen3:14b         = 9,276,198,077 bytes   (8.64 GiB -- the comment's "8.6")
//
// The model the rule cites as EXCLUDED clears the cap by 172,729,974 bytes. The
// sole justification ever offered for the 55 is an exclusion it does not
// perform. (qwen3:8b is 5,225,387,677 bytes = 4.87 GiB, which is where the
// comment's "4.9 GB" came from -- and where the stale 4.9 that P3-367 later
// found attached to `gemma4:e4b`, and that put a 10 GB VRAM floor on it in the
// desktop catalogue, actually originated. It was never a belief about e4b at
// all; it was qwen3:8b's size, carried across when the example was rewritten
// for gemma4 tags under P0-136.) The 55 was never re-derived. A threshold that
// cannot say why it is 55 is a guess with a decimal point.
//
// WHAT WAS MEASURED, AND ON WHAT
// ------------------------------
// Instrument: Ollama 0.34.0 `GET /api/ps`, read AFTER a real `/api/generate`
// round-trip, on an AMD Radeon RX 9070 XT (16 GiB), Windows 11, 2026-09-12.
// `/api/ps` reports `size` (total footprint the runtime allocated for the
// model) and `size_vram` (how much of it landed on the GPU); they differ only
// when the runtime had to spill.
//
//	tag           on disk          resident @2048   @8192            @24576
//	gemma4:e4b     9,608,350,718    3,224,245,369    3,367,921,253    3,401,475,685
//	gemma4:12b     7,556,508,396    8,060,948,970    8,372,921,302    8,406,475,734
//	gemma4:26b    18,604,148,513    -               18,417,167,889   18,803,096,286
//
// THE FINDING THAT KILLS EVERY RATIO. On-disk size does not predict resident
// size, in either direction, within ONE model family:
//
//	gemma4:e4b   resident / on-disk = 0.35   (9.61 GB download, 3.4 GB in VRAM,
//	                                          "100% GPU", answers correctly)
//	gemma4:12b   resident / on-disk = 1.11   (resident EXCEEDS the download)
//	gemma4:26b   resident / on-disk = 0.99
//
// A 3.2x spread. No single multiplier expresses it, so 55% is not merely
// unjustified, it is unjustifiABLE. And it is wrong in both directions on its
// own worked example: it EXCLUDES gemma4:e4b from a 16 GB card, the exact
// symptom P0-134 was opened for, while ADMITTING gemma4:12b, which needs more
// VRAM than e4b by a factor of 2.5.
//
// KV CACHE IS NOT THE MISSING TERM. Across a 12x sweep of the context lengths
// this product actually uses (2048 -> 24576; chat is DefaultChatNumCtx 8192,
// research reaches researchNumCtx 24576) the resident footprint moved by
// +177 MB (e4b), +346 MB (12b) and +386 MB (26b). Under 0.4 GB. It is inside
// the overhead constant below, not a term the rule needs.
//
// THE RULE
// --------
//
//	required = measured resident footprint + DeviceReserveBytes
//	required = download size + RuntimeOverheadBytes + DeviceReserveBytes   (unmeasured)
//	fits     = required <= VRAM
//
// Both constants are derived from the table above rather than chosen:
//
//   - RuntimeOverheadBytes is the largest observed excess of resident over
//     on-disk: gemma4:12b at num_ctx 24576, 8,406,475,734 - 7,556,508,396 =
//     849,967,338 bytes. Rounded UP to 1 GiB. It is only ever applied to a row
//     with no measurement, where it is an upper bound on what the runtime adds.
//
//   - DeviceReserveBytes is what the runtime itself declines to use. Asked to
//     load gemma4:26b onto this 16 GiB card, Ollama placed 14,445,518,518
//     bytes and left 2,734,350,666 (2.55 GiB) free, spilling the rest to the
//     CPU (`24%/76% CPU/GPU`). Rounded DOWN to 2.5 GiB, so the rule does not
//     claim more of the card than the runtime was willing to take. Under this
//     reserve the rule's own ceiling on a 16 GiB card is 14,495,514,624 bytes
//     — within 50 MB of what Ollama actually placed.
//
// WHY MEASURED FOOTPRINTS ARE A TABLE AND NOT A FORMULA: because the e4b/12b
// spread proves no formula exists. Three tags are measured. The other rows use
// the bound, which is conservative for a matformer (it would refuse gemma4:e4b
// on an 8 GB card that measurement says runs it in 5.67 GiB) and is stated as
// a bound, not as knowledge. That is the honest shape and it is also the
// reason the follow-on is worth doing: the backend can measure any model it
// has loaded, from this same endpoint, and replace a bound with a fact.
//
// WHY THIS IS DUPLICATED IN TYPESCRIPT AND GATED RATHER THAN IMPORTED: the
// desktop catalogue lives in two source roots that may not import from each
// other (apps/desktop/src/lib/__tests__/source-roots.test.ts), and neither can
// import from a Go module. There is no file all three can read. So the rule is
// transcribed and its agreement is PROVEN, by
// src/app/__tests__/p0-136-model-catalogue-provenance.test.ts, which reads this
// file as text alongside both catalogues and requires the constants, the
// measured table and the resulting 13-row x 6-card-size verdict grid to be
// identical. Two copies that are gated to agree is not the same as two rules.
// ---------------------------------------------------------------------------

const (
	// RuntimeOverheadBytes is the largest observed excess of resident
	// footprint over on-disk size (gemma4:12b at num_ctx 24576: 849,967,338),
	// rounded up to 1 GiB. Applied ONLY to models with no measured footprint,
	// as an upper bound on what the runtime adds to the weights.
	RuntimeOverheadBytes int64 = 1_073_741_824

	// DeviceReserveBytes is the VRAM the rule leaves to everything else on the
	// card. 2.5 GiB, rounded DOWN from the 2,734,350,666 bytes Ollama itself
	// declined to use when it spilled gemma4:26b on a 16 GiB card.
	DeviceReserveBytes int64 = 2_684_354_560
)

// MeasuredFootprintBytes maps a tag to the total footprint Ollama allocated
// for it, in bytes, at num_ctx 24576 — the largest context this product asks
// for (internal/research.researchNumCtx). Read from `GET /api/ps` after a real
// generation, on an AMD Radeon RX 9070 XT (16 GiB), Ollama 0.34.0, 2026-09-12.
//
// A tag is in this map ONLY if it was loaded and observed. There is no entry
// that was reasoned about, scaled, or copied from a model card.
var MeasuredFootprintBytes = map[string]int64{
	"gemma4:e4b": 3_401_475_685,
	"gemma4:12b": 8_406_475_734,
	"gemma4:26b": 18_803_096_286,
}

// CatalogueEntry is one row of the local-model catalogue: a tag, a MEASURED
// download size with a named source, and the position it occupies in the
// capability order of the slice below.
type CatalogueEntry struct {
	Tag           string
	DownloadBytes int64
	SizeSource    string
	Quality       string
	Description   string
}

// LocalModelCatalogue is the one ordered list of local models this product
// offers, ASCENDING BY CAPABILITY. Every recommendation — the onboarding
// wizard's, `RecommendModel`'s, `ListRecommendedModels`' — is "the last entry
// in this order that fits", so the order is load-bearing and the fit test is
// the single rule above.
//
// SIZES ARE MEASURED, WITH PROVENANCE, and the eleven tags the desktop
// catalogue also carries are identical to it byte for byte — gated by
// src/app/__tests__/p0-136-model-catalogue-provenance.test.ts, which reads this
// file and both TypeScript copies as text. `ollama-local` is GET /api/tags on
// a machine holding the tag; `ollama-registry` is the sum of the layer sizes in
// the published manifest at registry.ollama.ai. The two agreed to the byte on
// every tag present in both (P3-367).
//
// P0-226 REPLACED THE ORDER THIS USED TO ENCODE. `RecommendModel` was a switch
// on VRAM with hand-typed rungs — "16-24 GB class: gemma4:26b, VRAMNeeded
// 16000" — and on a 16 GB card that rung was the Settings → Models tab
// recommending a model that `selectModelForQuery` refused to route to and that
// measurement says needs 20.01 GiB, spilling 24% to the CPU. The rungs are
// gone; there is nothing left to type wrong.
// P0-237 RELABEL, 2026-09-13. `gemma4:26b` carried SizeSource "ollama-local",
// which claims a reading from a machine holding the tag. Asked the machine:
// GET /api/tags reports 17,987,581,215 bytes, not 18,604,148,513 — 616,567,298
// less, 3.31%, with modified_at 2026-04-21 so the blob predates the reading and
// cannot have changed since. The 18,604,148,513 was then reproduced EXACTLY from
// registry.ollama.ai/v2/library/gemma4/manifests/26b: the six layer sizes
// (16,947,541,728 + 1,194,828,256 + 461,766,816 + 13 + 11,358 + 64 =
// 18,604,148,235) plus the 278-byte config. It is a registry sum that was
// labelled as a local reading, so the LABEL is corrected and the byte count is
// untouched — the verdict grid does not move. The two disagree because this
// machine's copy predates the registry's current layer set (the 461,766,816-byte
// MTP draft layer among them), which is the whole argument for keying footprints
// by DIGEST rather than by tag. See footprint_store.go.
//
// The same relabel was applied, line-targeted, to the two TypeScript copies
// (rigrun-desktop/src/app/onboarding.tsx and
// rigrun-desktop/apps/desktop/src/features/sidebar/settings-models-tab.tsx),
// because p0-136-model-catalogue-provenance.test.ts compares sizeSource across
// all three.
var LocalModelCatalogue = []CatalogueEntry{
	{Tag: "llama3.2:3b", DownloadBytes: 2_019_392_628, SizeSource: "ollama-registry", Quality: "fast", Description: "Meta — fast general-purpose, good for simple tasks. Text only — cannot read images"},
	{Tag: "gemma4:e2b", DownloadBytes: 7_162_405_413, SizeSource: "ollama-registry", Quality: "fast", Description: "Google — edge model, 2.3B effective. Router/classifier/digest. Text only — cannot read images"},
	{Tag: "gemma3:4b", DownloadBytes: 3_338_801_804, SizeSource: "ollama-registry", Quality: "fast", Description: "Google — multimodal (sees images), great on modest GPUs"},
	// FINISH.md P0-2765, owner decision 2026-09-21. "(recommended)" USED TO BE
	// ON gemma4:e4b, which is the one installed model that cannot read an image
	// -- measured blind four times while consuming the image's tokens, so
	// nothing downstream could tell. It is NOT relocated to another row: this
	// column is prose, RecommendModel() already computes the recommendation from
	// measured VRAM, and a hand-typed "(recommended)" in one description is a
	// SECOND recommendation that can only ever disagree with it. Deleting it
	// removes the disagreement rather than moving it.
	//
	// What replaces it is the fact a user attaching a picture needs: which of
	// these can see. Sourced from llm.VisionSupport, the one vision table.
	{Tag: "gemma4:e4b", DownloadBytes: 9_608_350_718, SizeSource: "ollama-local", Quality: "balanced", Description: "Google — 4.5B effective, native thinking (embedding tables stay in system RAM, ~3.4 GB on GPU). Text only — cannot read images"},
	{Tag: "phi4:14b", DownloadBytes: 9_053_116_391, SizeSource: "ollama-registry", Quality: "balanced", Description: "Microsoft — exceptional math & reasoning"},
	{Tag: "gemma3:12b", DownloadBytes: 8_149_190_253, SizeSource: "ollama-registry", Quality: "best", Description: "Google — multimodal, strong instruction following"},
	{Tag: "gemma4:12b", DownloadBytes: 7_556_508_396, SizeSource: "ollama-local", Quality: "balanced", Description: "Google — dense 12B, 256K context, multimodal (sees images)"},
	{Tag: "gemma3:27b", DownloadBytes: 17_396_936_941, SizeSource: "ollama-registry", Quality: "best", Description: "Google — multimodal flagship of Gemma 3"},
	{Tag: "gemma4:26b", DownloadBytes: 18_604_148_513, SizeSource: "ollama-registry", Quality: "best", Description: "Google — MoE, 3.8B active of 25B, multimodal (sees images)"},
	{Tag: "gemma4:31b", DownloadBytes: 19_868_981_791, SizeSource: "ollama-registry", Quality: "best", Description: "Google — dense 30.7B with thinking, multimodal (sees images)"},
	{Tag: "llama3.3:70b", DownloadBytes: 42_520_413_916, SizeSource: "ollama-registry", Quality: "best", Description: "Meta — flagship dense, excellent general intelligence"},
	{Tag: "nemotron:70b", DownloadBytes: 42_520_412_573, SizeSource: "ollama-registry", Quality: "best", Description: "NVIDIA — top-tier instruction following"},
	{Tag: "llama4:scout", DownloadBytes: 67_436_862_523, SizeSource: "ollama-registry", Quality: "best", Description: "Meta — MoE, 17B active of 109B, 10M context"},
}

// catalogueQuality returns the curated quality tier for a tag, or "" when the
// catalogue does not carry it. Empty is "this table has no opinion", never a
// tier -- the caller falls through to its other sources.
//
// Exists because GetModelTier was inferring a tier from the parameter count
// for models this table names explicitly, and the two answers reached the
// same screen: gemma3:4b read "balanced" under Local Models and "fast" under
// Available Models.
func catalogueQuality(tag string) string {
	n := normalizeTag(tag)
	for _, e := range LocalModelCatalogue {
		if e.Tag == n {
			return e.Quality
		}
	}
	return ""
}

// CatalogueDownloadBytes returns the measured download size for a tag, or 0
// when the catalogue does not carry it. Zero is "unknown", not "free".
func CatalogueDownloadBytes(tag string) int64 {
	n := normalizeTag(tag)
	for _, e := range LocalModelCatalogue {
		if e.Tag == n {
			return e.DownloadBytes
		}
	}
	return 0
}

// normalizeTag reduces an Ollama model name to the form the tables use.
// Ollama reports an implicit tag as ":latest"; the catalogue never writes it.
func normalizeTag(name string) string {
	t := strings.ToLower(strings.TrimSpace(name))
	return strings.TrimSuffix(t, ":latest")
}

// RequiredVRAMBytes returns how much VRAM a model needs, or 0 for "unknown".
//
// downloadBytes is the on-disk size — what `ollama list` and `GET /api/tags`
// report, and what the catalogue stores as `sizeBytes`. It is used only when
// the tag has no measured footprint, and then only as the bound described
// above. Zero in, zero out: an unknown download size produces an unknown
// requirement, never an invented one.
func RequiredVRAMBytes(tag string, downloadBytes int64) int64 {
	n, _ := RequiredVRAMBytesForBlob(tag, "", downloadBytes)
	return n
}

// RequiredVRAMBytesForBlob is RequiredVRAMBytes with the blob's digest, and it
// also returns WHERE the footprint came from.
//
// P0-237. The precedence is the whole point:
//
//  1. A reading THIS machine took of THIS blob (LookupFootprint, keyed by
//     digest, valid only for the device it was taken on).
//  2. The shipped MeasuredFootprintBytes table — a real reading, on somebody
//     else's card. Honest, but not about the user's machine, and the returned
//     provenance says so.
//  3. The stated upper bound.
//
// Passing an empty digest skips step 1, which is what RequiredVRAMBytes does
// for callers that have a tag and nothing else. That keeps the 13-row x
// card-size verdict grid that
// src/app/__tests__/p0-136-model-catalogue-provenance.test.ts transcribes
// EXACTLY as it was — the local store can only ever be consulted by a caller
// that has a digest, i.e. a caller holding a real blob.
func RequiredVRAMBytesForBlob(tag, digest string, downloadBytes int64) (int64, FootprintProvenance) {
	if digest != "" {
		if r, ok := LookupFootprint(digest); ok {
			return r.TotalBytes + DeviceReserveBytes, FootprintMeasuredHere
		}
	}
	if measured, ok := MeasuredFootprintBytes[normalizeTag(tag)]; ok {
		return measured + DeviceReserveBytes, FootprintMeasuredElsewhere
	}
	if downloadBytes <= 0 {
		return 0, FootprintUnknown
	}
	return downloadBytes + RuntimeOverheadBytes + DeviceReserveBytes, FootprintBounded
}

// ModelFitsVRAMForBlob is ModelFitsVRAM with the digest, and reports the
// footprint's provenance so a caller can say "measured on your GPU" instead of
// "estimated".
func ModelFitsVRAMForBlob(tag, digest string, downloadBytes, vramBytes int64) (fits, known bool, prov FootprintProvenance) {
	if vramBytes <= 0 {
		return false, false, FootprintUnknown
	}
	required, prov := RequiredVRAMBytesForBlob(tag, digest, downloadBytes)
	if required <= 0 {
		return false, false, FootprintUnknown
	}
	return required <= vramBytes, true, prov
}

// ModelFitsVRAM answers the product's one question.
//
// The second return is whether the question could be answered at all. It is
// false when the VRAM is unmeasured (P0-163: an invented cap excluded every
// model a machine could run) or when the model's size is unknown. A caller
// that collapses (false, false) into "does not fit" re-introduces exactly the
// defect this file exists to remove.
func ModelFitsVRAM(tag string, downloadBytes, vramBytes int64) (fits, known bool) {
	if vramBytes <= 0 {
		return false, false
	}
	required := RequiredVRAMBytes(tag, downloadBytes)
	if required <= 0 {
		return false, false
	}
	return required <= vramBytes, true
}

// VRAMBytesFromGB converts the whole-GB figure GpuInfo carries into the binary
// gigabytes the rule compares against. One conversion, in one place, because
// the 55% rule's own worked example got GB and GiB mixed up.
func VRAMBytesFromGB(vramGB int) int64 {
	if vramGB <= 0 {
		return 0
	}
	return int64(vramGB) * 1024 * 1024 * 1024
}
