// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package llm

import "strings"

// ThinkingSupport reports whether a model can be driven with Ollama's
// `think: true`, and whether this build knows the answer at all.
//
// FINISH.md P3-2688 / P3-2689. This is VisionSupport's shape applied to the
// second of the three capabilities GET /v1/models/{name}/capabilities
// publishes. The reason is the one P0-2682 already paid for once: a two-state
// predicate answers `false` for "this model cannot think" and for "nobody has
// catalogued this model" with exactly the same confidence, so a consumer
// cannot tell a refusal from an absence of knowledge. `never-heard-of-it`
// answered `thinking:false` live, and so does every model anybody adds
// tomorrow.
//
// The THIRD state is genuinely new here. thinkingModelPrefixes is a list of
// positives with one negative rule in front of it, so "known" has two sources
// and they are not the same source:
//
//   - an embedding-only model is a DETERMINATE no. It is not a gap in the
//     table; it is a fact about the model, and the rule that says so was
//     written on purpose.
//   - a prefix hit is a determinate yes.
//   - everything else is a gap, and saying so is the entire point.
//
// IsThinkingCapableModel keeps its two-state signature and delegates here,
// because its five callers in client.go are gating whether to SEND `think`
// to Ollama, and for that question unknown and no are correctly the same
// answer: Ollama rejects `think` for a model that does not support it, so an
// uncatalogued model must not be guessed into it. What was wrong was never
// the gate; it was publishing the gate's answer as a capability claim.
func ThinkingSupport(model string) (supported bool, known bool) {
	lower := strings.ToLower(model)
	// Embedding-only models never have thinking capability. A determinate no.
	if strings.Contains(lower, "embedding") {
		return false, true
	}
	for _, prefix := range thinkingModelPrefixes {
		if strings.HasPrefix(lower, prefix) {
			return true, true
		}
	}
	return false, false
}
