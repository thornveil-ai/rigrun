// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// p0_223_measured_token_split_test.go — FINISH.md P0-223.
//
// THE DEFECT THIS PINS IS NOT IN GO. IT IS IN WHAT GO REFUSED TO MEASURE.
//
// The Settings -> Usage tab wanted an input/output token breakdown. This
// package exposed only a summed TotalTokens, so the renderer made the split up:
//
//	inputTokens:  Math.round(sessionTokens * 0.64)
//	outputTokens: Math.round(sessionTokens * 0.36)
//
// labelled "(estimated)", and fed it into a dollar figure. A fixed 64/36 ratio
// is not a measurement of anything.
//
// The measurement was always available — every caller of TokensDelivered had
// both halves in scope and summed them one line before the call — so the fix is
// to stop throwing one of them away. These tests fail if it is thrown away
// again, in either of the two ways it could be:
//
//  1. the halves stop being counted separately, or
//  2. they are counted but do not reach the wire under the keys the renderer
//     reads.
//
// The ratio in TestP0223_SplitIsMeasuredNotARatio is chosen so that a 64/36
// invention and the truth cannot be confused: a 1:4 prompt:completion turn.
package streaming

import (
	"encoding/json"
	"testing"
)

func TestP0223_SplitIsMeasuredNotARatio(t *testing.T) {
	t.Parallel()

	m := NewStreamMetrics()
	// One turn: 200 prompt tokens, 800 completion tokens. 1,000 total.
	// The retired heuristic would have claimed 640 / 360.
	m.TokensDelivered(200, 800)

	snap := m.Snapshot()

	if snap.TotalTokens != 1000 {
		t.Fatalf("TotalTokens = %d, want 1000 — the sum must not change meaning", snap.TotalTokens)
	}
	if snap.TotalPromptTokens != 200 {
		t.Errorf("TotalPromptTokens = %d, want 200", snap.TotalPromptTokens)
	}
	if snap.TotalCompletionTokens != 800 {
		t.Errorf("TotalCompletionTokens = %d, want 800", snap.TotalCompletionTokens)
	}

	// The heuristic the renderer used to apply, run against this turn. If the
	// halves were ever re-derived from the total by ratio, these would match
	// and the real numbers would not.
	if snap.TotalPromptTokens == int64(float64(snap.TotalTokens)*0.64) {
		t.Error("prompt half equals total*0.64 — the fabricated ratio is back")
	}
	if snap.TotalCompletionTokens == int64(float64(snap.TotalTokens)*0.36) {
		t.Error("completion half equals total*0.36 — the fabricated ratio is back")
	}
}

func TestP0223_HalvesAccumulateAcrossTurns(t *testing.T) {
	t.Parallel()

	m := NewStreamMetrics()
	m.TokensDelivered(10, 90)
	m.TokensDelivered(30, 70)
	m.TokensDelivered(0, 5) // a turn with no prompt half measured says so with a zero

	snap := m.Snapshot()
	if snap.TotalPromptTokens != 40 {
		t.Errorf("TotalPromptTokens = %d, want 40", snap.TotalPromptTokens)
	}
	if snap.TotalCompletionTokens != 165 {
		t.Errorf("TotalCompletionTokens = %d, want 165", snap.TotalCompletionTokens)
	}
	if snap.TotalTokens != snap.TotalPromptTokens+snap.TotalCompletionTokens {
		t.Errorf(
			"TotalTokens = %d but the halves sum to %d — the total and its parts disagree",
			snap.TotalTokens, snap.TotalPromptTokens+snap.TotalCompletionTokens,
		)
	}
}

// The renderer reads these exact JSON keys off GET /api/v1/streaming/metrics.
// Counting the halves and not shipping them is the same hole with an extra step.
func TestP0223_WireCarriesBothHalves(t *testing.T) {
	t.Parallel()

	em := NewExtendedMetrics()
	em.TokensDelivered(200, 800)

	raw, err := json.Marshal(em.ExtendedSnapshot())
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var got map[string]any
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}

	for key, want := range map[string]float64{
		"total_tokens":            1000,
		"total_prompt_tokens":     200,
		"total_completion_tokens": 800,
	} {
		v, ok := got[key]
		if !ok {
			t.Fatalf("%s missing from /streaming/metrics JSON — the renderer reads this key", key)
		}
		n, ok := v.(float64)
		if !ok || n != want {
			t.Errorf("%s = %v, want %v", key, v, want)
		}
	}
}

// The Prometheus exposition is the other published reader of these counters.
func TestP0223_PrometheusCarriesBothHalves(t *testing.T) {
	t.Parallel()

	em := NewExtendedMetrics()
	em.TokensDelivered(200, 800)
	text := em.ExtendedSnapshot().FormatPrometheus()

	for _, want := range []string{
		"rigrun_total_tokens_total 1000",
		"rigrun_total_prompt_tokens_total 200",
		"rigrun_total_completion_tokens_total 800",
	} {
		if !contains(text, want) {
			t.Errorf("Prometheus output missing %q\n---\n%s", want, text)
		}
	}

	basic := FormatBasicPrometheus(em.StreamMetrics.Snapshot())
	for _, want := range []string{
		"rigrun_total_prompt_tokens_total 200",
		"rigrun_total_completion_tokens_total 800",
	} {
		if !contains(basic, want) {
			t.Errorf("basic Prometheus output missing %q\n---\n%s", want, basic)
		}
	}
}

func contains(haystack, needle string) bool {
	return len(needle) > 0 && len(haystack) >= len(needle) && indexOf(haystack, needle) >= 0
}

func indexOf(h, n string) int {
	for i := 0; i+len(n) <= len(h); i++ {
		if h[i:i+len(n)] == n {
			return i
		}
	}
	return -1
}
