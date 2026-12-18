// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package detect provides GPU detection and model recommendation functionality.
// It retrieves GPU specifications and recommends appropriate AI models based on available VRAM.
package detect

import (
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// PERFORMANCE: Pre-compiled regex (compiled once at startup)

var (
	// Model parameter extraction patterns
	modelParamRegex = regexp.MustCompile(`(\d+(?:\.\d+)?)(b)`)
	numericBRegex   = regexp.MustCompile(`(\d+(?:\.\d+)?)b`)

	// Suffix patterns for model parameter extraction
	suffixRegexes = map[string]*regexp.Regexp{
		":0.6b": regexp.MustCompile(`:0\.6b`),
		":1.1b": regexp.MustCompile(`:1\.1b`),
		":1.5b": regexp.MustCompile(`:1\.5b`),
		":1.7b": regexp.MustCompile(`:1\.7b`),
		":1b":   regexp.MustCompile(`:1b`),
		":3b":   regexp.MustCompile(`:3b`),
		":4b":   regexp.MustCompile(`:4b`),
		":7b":   regexp.MustCompile(`:7b`),
		":8b":   regexp.MustCompile(`:8b`),
		":13b":  regexp.MustCompile(`:13b`),
		":14b":  regexp.MustCompile(`:14b`),
		":16b":  regexp.MustCompile(`:16b`),
		":22b":  regexp.MustCompile(`:22b`),
		":24b":  regexp.MustCompile(`:24b`),
		":26b":  regexp.MustCompile(`:26b`),
		":27b":  regexp.MustCompile(`:27b`),
		":30b":  regexp.MustCompile(`:30b`),
		":31b":  regexp.MustCompile(`:31b`),
		":32b":  regexp.MustCompile(`:32b`),
		":35b":  regexp.MustCompile(`:35b`),
		":33b":  regexp.MustCompile(`:33b`),
		":34b":  regexp.MustCompile(`:34b`),
		":70b":  regexp.MustCompile(`:70b`),
		":72b":  regexp.MustCompile(`:72b`),
	}

	// General patterns for model parameter extraction
	generalRegexes = map[string]*regexp.Regexp{
		"0.6b": regexp.MustCompile(`0\.6b`),
		"1.1b": regexp.MustCompile(`1\.1b`),
		"1.5b": regexp.MustCompile(`1\.5b`),
		"1.7b": regexp.MustCompile(`1\.7b`),
	}

	// Suffix values for parameter count extraction
	suffixValues = map[string]float64{
		":0.6b": 0.6,
		":1.1b": 1.1,
		":1.5b": 1.5,
		":1.7b": 1.7,
		":1b":   1.0,
		":3b":   3.0,
		":4b":   4.0,
		":7b":   7.0,
		":8b":   8.0,
		":13b":  13.0,
		":14b":  14.0,
		":16b":  16.0,
		":22b":  22.0,
		":24b":  24.0,
		":26b":  26.0,
		":27b":  27.0,
		":30b":  30.0,
		":31b":  31.0,
		":32b":  32.0,
		":35b":  35.0,
		":33b":  33.0,
		":34b":  34.0,
		":70b":  70.0,
		":72b":  72.0,
	}

	generalValues = map[string]float64{
		"0.6b": 0.6,
		"1.1b": 1.1,
		"1.5b": 1.5,
		"1.7b": 1.7,
	}
)

// ModelRecommendation represents a model recommendation with metadata.
type ModelRecommendation struct {
	ModelName   string `json:"model_name"`
	Description string `json:"description"`
	VRAMNeeded  int    `json:"vram_needed_mb"`
	Quality     string `json:"quality"` // "fast", "balanced", "best"
}

// ModelTiers maps model names to their quality tier.
// Quality tiers indicate the trade-off between speed and capability:
// - "fast": Optimized for speed, suitable for limited VRAM
// - "balanced": Good balance of speed and capability
// - "best": Highest capability, requires more VRAM
var ModelTiers = map[string]string{
	// --- Gemma 4 family (primary recommendation, Apache-2.0, US-origin) ---
	"gemma4:e2b": "fast",
	"gemma4:e4b": "balanced",
	"gemma4:26b": "best", // MoE: 4B active, 27B-class quality (default)
	"gemma4:31b": "best", // dense flagship

	// --- Other recommended models ---
	"gemma3:27b":       "best",
	"phi4:14b":         "best",
	"devstral-small-2": "best",
	"deepseek-r1:70b":  "best",
	"llama3.3:70b":     "best",
	"llama4:scout":     "best",

	// --- High-end / Elite (24-96GB VRAM) ---
	"devstral-small:24b": "best",
	"nemotron:70b":       "best",

	// --- Legacy / lightweight models ---
	"tinyllama:1.1b":     "fast",
	"llama3.2:1b":        "fast",
	"llama3.2:3b":        "fast",
	"mistral:7b":         "balanced",
	"deepseek-coder:33b": "best",
	"codestral:22b":      "balanced",
}

// qualityRank returns a numeric rank for sorting (higher = better quality)
func qualityRank(quality string) int {
	switch quality {
	case "best":
		return 3
	case "balanced":
		return 2
	case "fast":
		return 1
	default:
		return 0
	}
}

// RecommendModel recommends the most capable model that fits the given VRAM.
//
// P0-226. This was a switch on whole gigabytes with four hand-typed rungs and
// its own `VRAMNeeded` figures — "16-24GB class: gemma4:26b, VRAMNeeded 16000".
// It was the THIRD of five disagreeing answers to "will this run here", and on
// the machine this was measured on (16 GiB) that rung made the Settings ->
// Models tab recommend gemma4:26b while `selectModelForQuery` refused to route
// to it. Measurement settles it: gemma4:26b needs 20.01 GiB and spills 24% to
// the CPU on that card. See modelfit.go for the rule and its derivation.
//
// There are no rungs now. The answer is the last entry of LocalModelCatalogue,
// which is ordered by capability, that `ModelFitsVRAM` admits.
//
// Returns false when the budget admits nothing, and when vramMB is not a real
// measurement. P3-240: a recommendation whose input is unknown is not a weaker
// recommendation, it is not a recommendation. The boolean is the whole API; a
// variant that returned a "safe" small model for a machine nothing fits would
// be the fabricated answer with better manners.
func RecommendModel(vramMB int) (ModelRecommendation, bool) {
	vramBytes := int64(vramMB) * 1024 * 1024
	if vramBytes <= 0 {
		return ModelRecommendation{}, false
	}

	var best CatalogueEntry
	var found bool
	for _, e := range LocalModelCatalogue {
		if fits, known := ModelFitsVRAM(e.Tag, e.DownloadBytes, vramBytes); known && fits {
			best, found = e, true
		}
	}
	if !found {
		return ModelRecommendation{}, false
	}
	return recommendationFor(best), true
}

// recommendationFor renders a catalogue row as the wire shape, with the VRAM
// figure DERIVED from the one rule rather than typed alongside it.
func recommendationFor(e CatalogueEntry) ModelRecommendation {
	return ModelRecommendation{
		ModelName:   e.Tag,
		Description: e.Description,
		VRAMNeeded:  int(RequiredVRAMBytes(e.Tag, e.DownloadBytes) / (1024 * 1024)),
		Quality:     e.Quality,
	}
}

// RecommendModelForVRAM recommends a model ONLY when the VRAM figure is real.
//
// P3-240: the onboarding Model step rendered, on one screen, the header
//
//	"No GPU detected on this machine - model fit is unknown"
//
// above a button reading
//
//	"Download recommended for your GPU (~31 GB) — 3 recommended models -
//	 GPU memory unknown, so fit was not checked"
//
// Each sentence is true. Together they invite a stranger on a metered
// connection to pull 31 GB on the strength of a recommendation the same screen
// has just disclaimed. A recommendation whose input is unknown is not a
// weaker recommendation — it is not a recommendation, and the honest UI offers
// something else (measure again, or choose deliberately) instead.
//
// The boolean is the whole API. A variant that returned a "safe" small model
// for an unknown machine would be the fabricated 4 with better manners.
func RecommendModelForVRAM(vramMB int) (ModelRecommendation, bool) {
	return RecommendModel(vramMB)
}

// EstimateModelVRAM estimates the VRAM required for a model based on its parameter count.
//
// This is a rough estimate using the following heuristics:
// - Q4_K_M quantization uses approximately 0.5-0.6 bytes per parameter
// - Add ~1-2GB overhead for KV cache and CUDA context
//
// VRAM estimates are based on Q4_K_M quantization (most common in Ollama):
// - Q4_K_M uses roughly 4.5 bits per parameter = 0.5625 bytes per parameter
//
// Parameters:
//   - modelName: The model name (e.g., "gemma4:26b")
//
// Returns:
//   - Estimated VRAM in MB
func EstimateModelVRAM(modelName string) int {
	nameLower := strings.ToLower(modelName)

	// Extract parameter count from model name using regex
	paramBillions := extractParamCount(nameLower)

	if paramBillions == 0 {
		// Default estimate for unknown models
		return 6000 // ~6GB default
	}

	// Estimate VRAM based on Q4_K_M quantization
	// Q4_K_M uses roughly 4.5 bits per parameter = 0.5625 bytes per parameter
	// Add ~1.5GB overhead for KV cache and CUDA context
	bytesPerParam := 0.56
	overheadGB := 1.5

	vramGB := (paramBillions * bytesPerParam) + overheadGB
	vramMB := int(vramGB * 1024)

	return vramMB
}

// extractParamCount extracts the parameter count in billions from a model name.
// Uses pre-compiled suffixRegexes, generalRegexes, and numericBRegex.
// HasParsableParamCount reports whether a parameter count can actually be
// derived from a model name.
//
// EstimateModelVRAM returns a hardcoded ~6 GB default when it cannot parse
// one, which is indistinguishable from a real 6 GB estimate at the call site.
// Callers that surface the number to a user (or gate a "will it fit" decision
// on it) need to tell a measurement from a fallback: a name like
// "nemotron-3-super" yields nothing parseable, and reporting 6 GB for a 120B
// model is worse than reporting nothing.
func HasParsableParamCount(modelName string) bool {
	return extractParamCount(modelName) > 0
}

func extractParamCount(modelName string) float64 {
	// Check for specific suffixes first using pre-compiled regexes
	// Order matters - check more specific patterns first
	suffixOrder := []string{":0.6b", ":1.1b", ":1.5b", ":1.7b", ":1b", ":3b", ":4b", ":7b", ":8b", ":13b", ":14b", ":16b", ":22b", ":24b", ":26b", ":30b", ":31b", ":32b", ":33b", ":34b", ":70b", ":72b"}
	for _, suffix := range suffixOrder {
		if re, ok := suffixRegexes[suffix]; ok {
			if re.MatchString(modelName) {
				return suffixValues[suffix]
			}
		}
	}

	// Also check without colon prefix for names like "tinyllama1.1b"
	for key, re := range generalRegexes {
		if re.MatchString(modelName) {
			return generalValues[key]
		}
	}

	// Try to extract numeric pattern using pre-compiled regex, parsing the
	// captured number directly instead of an enumerated switch that returned
	// 0 for any unlisted size (PR#46 sweep #12 — e.g. "12b" was unhandled).
	matches := numericBRegex.FindStringSubmatch(modelName)
	if len(matches) >= 2 {
		if n, _ := strings.CutSuffix(matches[0], "b"); n != "" {
			if val, err := strconv.ParseFloat(n, 64); err == nil && val > 0 {
				return val
			}
		}
	}

	return 0
}

// WillModelFit checks if a model will likely fit in the available VRAM.
//
// Parameters:
//   - modelName: The model name (e.g., "gemma4:26b")
//   - availableVRAM: Available VRAM in MB
//
// Returns:
//   - true if the model should fit (with 20% safety buffer), false otherwise
func WillModelFit(modelName string, availableVRAM int) bool {
	// P0-226. This was `EstimateModelVRAM(name) * 1.2` — a parameter count
	// parsed out of the tag, multiplied by 0.5625 bytes, then padded 20%. It
	// was the FIFTH disagreeing answer to "will this run here", and it is the
	// one that decides the `fits_vram` flag and the "oversized" tier badge the
	// model picker renders. It never saw a byte of the model.
	//
	// It now asks the one rule, over the catalogue's MEASURED download size.
	// A tag the catalogue does not carry has no measured size, so
	// ModelFitsVRAM reports not-known and this returns true rather than
	// claiming a model does not fit on the strength of its name. Callers that
	// need the distinction call ModelFitsVRAM directly and read both returns.
	fits, known := ModelFitsVRAM(modelName, CatalogueDownloadBytes(modelName), int64(availableVRAM)*1024*1024)
	if !known {
		return true
	}
	return fits
}

// GetModelSizeFromName parses a model name to extract the parameter count.
// Uses pre-compiled modelParamRegex.
//
// Parameters:
//   - modelName: The model name (e.g., "gemma4:e4b")
//
// Returns:
//   - billions: The parameter count in billions (e.g., 4.0)
//   - suffix: The size suffix (e.g., "b")
func GetModelSizeFromName(modelName string) (float64, string) {
	nameLower := strings.ToLower(modelName)

	// Use pre-compiled regex to find parameter count pattern
	matches := modelParamRegex.FindStringSubmatch(nameLower)

	if len(matches) >= 3 {
		// Parse the captured number directly. This was a closed allowlist that
		// returned 0 for any unlisted size (9, 11, 12, 15, 17, 20, 40, 65, …),
		// under-tiering and under-estimating VRAM for whole model families —
		// e.g. "gemma4:12b" (12 not in the list) parsed as 0 (PR#46 sweep #12).
		if val, err := strconv.ParseFloat(matches[1], 64); err == nil && val > 0 {
			return val, matches[2]
		}
	}

	return 0, ""
}

// ListRecommendedModels returns every catalogue model that fits the available
// VRAM, sorted by quality (best first).
//
// P0-226. This carried a SECOND hand-typed copy of the VRAM figures — its own
// six-row `allModels` with `VRAMNeeded` values that did not match the ladder
// three functions above it — and filtered them with a 20% buffer, the FOURTH
// of five disagreeing fit rules. Both are gone: the rows come from
// LocalModelCatalogue and the filter is `ModelFitsVRAM`, whose headroom is
// derived in modelfit.go from what the runtime itself declined to use.
func ListRecommendedModels(vramMB int) []ModelRecommendation {
	vramBytes := int64(vramMB) * 1024 * 1024

	var fittingModels []ModelRecommendation
	for _, e := range LocalModelCatalogue {
		if fits, known := ModelFitsVRAM(e.Tag, e.DownloadBytes, vramBytes); known && fits {
			fittingModels = append(fittingModels, recommendationFor(e))
		}
	}

	// Sort by quality (best first), then by VRAM needed (larger models first within same tier)
	sort.Slice(fittingModels, func(i, j int) bool {
		rankI := qualityRank(fittingModels[i].Quality)
		rankJ := qualityRank(fittingModels[j].Quality)
		if rankI != rankJ {
			return rankI > rankJ // Higher rank (better quality) first
		}
		// Within same quality tier, prefer larger models (more capable)
		return fittingModels[i].VRAMNeeded > fittingModels[j].VRAMNeeded
	})

	return fittingModels
}

// GetModelTier returns the quality tier for a given model name.
//
// Parameters:
//   - modelName: The model name (e.g., "gemma4:26b")
//
// Returns:
//   - The quality tier ("fast", "balanced", or "best"), or "unknown" if not found
func GetModelTier(modelName string) string {
	// THE CURATED CATALOGUE FIRST. It is per-model, hand-written, and is
	// already what /models/local/recommended and both TypeScript copies of
	// the catalogue read -- so anything that disagrees with it puts two
	// answers for one model on one screen, which is exactly what happened:
	//
	//   Local Models      gemma3:4b  balanced
	//   Available Models  gemma3:4b  fast
	//
	// ModelTiers below has never heard of gemma3:4b, so the size heuristic
	// at the bottom answered instead -- 4.3B falls in `billions <= 8` ->
	// "balanced" -- overruling a hand-written "fast" three files away. The
	// two tables also disagree outright where they overlap: phi4:14b is
	// "best" in ModelTiers and "balanced" in the catalogue.
	if q := catalogueQuality(modelName); q != "" {
		return q
	}

	// Then ModelTiers, which still carries models the catalogue does not
	// (tinyllama, llama3.2:1b, mistral:7b, codestral).
	if tier, ok := ModelTiers[modelName]; ok {
		return tier
	}

	// Check with lowercase
	nameLower := strings.ToLower(modelName)
	if tier, ok := ModelTiers[nameLower]; ok {
		return tier
	}

	// Last resort, and only for a tag neither table has heard of, which is
	// what it was always for. Infer from model size
	billions, _ := GetModelSizeFromName(modelName)
	if billions == 0 {
		return "unknown"
	}
	switch {
	case billions <= 3:
		return "fast"
	case billions <= 8:
		return "balanced"
	case billions > 8:
		return "best"
	default:
		return "unknown"
	}
}

// GetModelTierForVRAM is the VRAM-aware tier: it starts from the name-based
// tier but caps it at "oversized" when the model won't fit the available GPU.
// A model that spills to system RAM is not "best" on this hardware — it's the
// slow choice — so the catalog and the Auto pill must not advertise it as the
// top recommendation. When availableVRAMMB <= 0 (unknown GPU) it falls back to
// the name-based tier unchanged.
func GetModelTierForVRAM(modelName string, availableVRAMMB int) string {
	base := GetModelTier(modelName)
	if availableVRAMMB <= 0 {
		return base
	}
	if !WillModelFit(modelName, availableVRAMMB) {
		return "oversized"
	}
	return base
}

// GetAlternativeModels returns alternative model recommendations for the given VRAM.
// Provides options optimized for different use cases beyond the primary recommendation.
//
// Parameters:
//   - vramMB: Available VRAM in megabytes
//
// Returns:
//   - A slice of alternative ModelRecommendation (excluding the primary recommendation)
func GetAlternativeModels(vramMB int) []ModelRecommendation {
	allModels := ListRecommendedModels(vramMB)
	primary, hasPrimary := RecommendModel(vramMB)

	var alternatives []ModelRecommendation
	for _, model := range allModels {
		if !hasPrimary || model.ModelName != primary.ModelName {
			alternatives = append(alternatives, model)
		}
	}

	return alternatives
}
