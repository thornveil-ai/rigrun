// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat_test

// FINISH.md P3-3220 / P3-3204 / P3-1892 -- THE CLOUD HALF OF THE PRICING
// TABLE WAS UNREACHABLE AND NOTHING COULD SEE IT.
//
// internal/cloud's allowlist names every model a cloud request may use, and
// every entry in it is `provider/model`. internal/chat's pricing map held
// bare names. The two lists had no mechanical relationship, so the mismatch
// was invisible: CalculateCost simply missed the map and answered 0, which a
// footer renders as free.
//
// This test is the relationship. It fails when a model joins the cloud
// allowlist without either a price or a written reason for having none.
//
// WHAT IT CANNOT SEE, stated rather than left to be discovered: it checks
// COVERAGE, not correctness. A price that is present and wrong passes here.
// Nothing in this repository knows a vendor's real rate card, so the numbers
// are a maintained estimate and this gate is about the ones that are MISSING
// -- which is the class that produced a silent zero.

import (
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/cloud"
)

// deliberatelyUnpriced lists cloud models with no entry in the pricing table,
// each with the reason. An id here is a DECISION; an id in neither list is a
// failure.
var deliberatelyUnpriced = map[string]string{
	"openrouter/auto": "a router pseudo-model: the price depends on whichever " +
		"model OpenRouter picks, which is reported back on the stream as the " +
		"resolved id. Pricing the alias would state a number for a model that " +
		"did not serve the request.",
	"google/gemini-ultra": "not generally available; no published per-token " +
		"rate to copy. Unpriced reads as unknown, which is true.",
}

func TestEveryCloudModelIsPricedOrDeclared(t *testing.T) {
	t.Parallel()

	priced := make(map[string]bool)
	for _, m := range chat.PricedModels() {
		priced[m] = true
	}

	for _, model := range cloud.ValidModels() {
		if priced[model] {
			continue
		}
		if _, declared := deliberatelyUnpriced[model]; declared {
			continue
		}
		t.Errorf(
			"cloud model %q has no price in internal/chat's table.\n"+
				"A turn served by it reports NO cost, which the footer renders as "+
				"nothing. Add a price in cost.go, or add it to "+
				"deliberatelyUnpriced above with the reason.",
			model,
		)
	}
}

// An entry in deliberatelyUnpriced that is no longer a cloud model, or that
// HAS acquired a price, is stale. The list is an audit and it only means
// something while it is exact.
func TestNoStaleUnpricedDeclarations(t *testing.T) {
	t.Parallel()

	valid := make(map[string]bool)
	for _, m := range cloud.ValidModels() {
		valid[m] = true
	}
	priced := make(map[string]bool)
	for _, m := range chat.PricedModels() {
		priced[m] = true
	}

	for model := range deliberatelyUnpriced {
		if !valid[model] {
			t.Errorf("%q is declared unpriced but is not a cloud model any more -- delete the entry", model)
		}
		if priced[model] {
			t.Errorf("%q is declared unpriced AND has a price -- delete the entry", model)
		}
	}
}

// The free tiers are PRICED, at zero. That is the distinction the second
// return value of CalculateCost exists to carry, and it is the one a test
// asserting only `cost == 0` cannot make.
func TestFreeIsNotTheSameAsUnpriced(t *testing.T) {
	t.Parallel()

	for _, m := range []string{"local", "cache", "ollama"} {
		cents, ok := chat.CalculateCost(m, 1000, 1000)
		if !ok {
			t.Errorf("%q should be PRICED (at zero), not unpriced", m)
		}
		if cents != 0 {
			t.Errorf("%q should cost 0, got %f", m, cents)
		}
	}

	if _, ok := chat.CalculateCost("a-model-nobody-has-priced", 1000, 1000); ok {
		t.Error("an unknown model reported itself as priced")
	}
}
