// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

// MODEL PRICING

// ModelPricing holds per-token pricing in cents per million tokens.
type ModelPricing struct {
	InputCentsPerMillion  float64
	OutputCentsPerMillion float64
}

// modelPricing is a lookup table for model pricing (cents per million tokens).
var modelPricing = map[string]ModelPricing{
	// Anthropic
	"claude-opus-4-5-20251101": {InputCentsPerMillion: 1500, OutputCentsPerMillion: 7500},
	"claude-sonnet-4-20250514": {InputCentsPerMillion: 300, OutputCentsPerMillion: 1500},
	"claude-3-5-sonnet":        {InputCentsPerMillion: 300, OutputCentsPerMillion: 1500},
	"claude-3-haiku":           {InputCentsPerMillion: 25, OutputCentsPerMillion: 125},
	"claude-3-opus":            {InputCentsPerMillion: 1500, OutputCentsPerMillion: 7500},

	// OpenAI
	"gpt-4o":      {InputCentsPerMillion: 250, OutputCentsPerMillion: 1000},
	"gpt-4o-mini": {InputCentsPerMillion: 15, OutputCentsPerMillion: 60},
	"gpt-4":       {InputCentsPerMillion: 3000, OutputCentsPerMillion: 6000},
	"gpt-4-turbo": {InputCentsPerMillion: 1000, OutputCentsPerMillion: 3000},
	"o1":          {InputCentsPerMillion: 1500, OutputCentsPerMillion: 6000},
	"o1-mini":     {InputCentsPerMillion: 300, OutputCentsPerMillion: 1200},

	// Meta (via cloud providers)
	"llama-3.1-70b": {InputCentsPerMillion: 59, OutputCentsPerMillion: 79},
	"llama-3.1-8b":  {InputCentsPerMillion: 6, OutputCentsPerMillion: 6},

	// RigRun shortcuts
	"opus":   {InputCentsPerMillion: 1500, OutputCentsPerMillion: 7500},
	"sonnet": {InputCentsPerMillion: 300, OutputCentsPerMillion: 1500},
	"haiku":  {InputCentsPerMillion: 25, OutputCentsPerMillion: 125},

	// Free tiers
	"cache":  {InputCentsPerMillion: 0, OutputCentsPerMillion: 0},
	"local":  {InputCentsPerMillion: 0, OutputCentsPerMillion: 0},
	"ollama": {InputCentsPerMillion: 0, OutputCentsPerMillion: 0},

	// PROVIDER-QUALIFIED IDS -- FINISH.md P3-3220, P3-1892.
	//
	// These are the ids the product ACTUALLY SENDS. internal/cloud's
	// validModels is the set a cloud request may name, and every entry in it
	// carries a `provider/` prefix; the bare names above are the shortcut
	// spellings. So the whole cloud half of this table was unreachable: a
	// real OpenRouter turn arrives as "openai/gpt-4o", missed the map, and
	// priced at ZERO -- which the footer then rendered as free.
	//
	// Written out rather than derived by stripping the prefix, because the
	// two spellings are not a prefix apart: cloud says
	// "anthropic/claude-3.5-sonnet" with a DOT and this table said
	// "claude-3-5-sonnet" with a dash. A normalising rule that papered over
	// that would have to invent a punctuation equivalence, which is the kind
	// of guess that silently prices the next model wrong.
	//
	// cost_coverage_test.go reads cloud.ValidModels() and fails when one of
	// them is neither priced here nor named in that test's explicit
	// unpriced list, so adding a model to the cloud allowlist without a
	// price is a failure rather than a silent zero.
	"anthropic/claude-3-haiku":        {InputCentsPerMillion: 25, OutputCentsPerMillion: 125},
	"anthropic/claude-3-sonnet":       {InputCentsPerMillion: 300, OutputCentsPerMillion: 1500},
	"anthropic/claude-3-opus":         {InputCentsPerMillion: 1500, OutputCentsPerMillion: 7500},
	"anthropic/claude-3.5-sonnet":     {InputCentsPerMillion: 300, OutputCentsPerMillion: 1500},
	"anthropic/claude-3.5-haiku":      {InputCentsPerMillion: 80, OutputCentsPerMillion: 400},
	"claude-3-sonnet":                 {InputCentsPerMillion: 300, OutputCentsPerMillion: 1500},
	"openai/gpt-4":                    {InputCentsPerMillion: 3000, OutputCentsPerMillion: 6000},
	"openai/gpt-4-turbo":              {InputCentsPerMillion: 1000, OutputCentsPerMillion: 3000},
	"openai/gpt-4o":                   {InputCentsPerMillion: 250, OutputCentsPerMillion: 1000},
	"openai/gpt-4o-mini":              {InputCentsPerMillion: 15, OutputCentsPerMillion: 60},
	"google/gemini-pro":               {InputCentsPerMillion: 50, OutputCentsPerMillion: 150},
	"google/gemini-pro-1.5":           {InputCentsPerMillion: 125, OutputCentsPerMillion: 500},
	"meta-llama/llama-3-70b-instruct": {InputCentsPerMillion: 59, OutputCentsPerMillion: 79},
	"meta-llama/llama-3-8b-instruct":  {InputCentsPerMillion: 6, OutputCentsPerMillion: 6},
}

// COST CALCULATION

// CalculateCost returns the cost in cents for a given model and token counts,
// and whether the model is PRICED at all.
//
// FINISH.md P3-3220 / P3-1892. THE SECOND RETURN IS THE POINT.
//
// This used to return a bare float64 that was 0 for a free tier and 0 for a
// model nobody had priced, so the two were indistinguishable at every call
// site -- and the client's copy of this table had the identical rule, which
// is how a cloud turn came to render as free. "We do not charge for this"
// and "we do not know what this costs" are different facts and the caller
// has to be able to tell them apart: Message.Cost is a *float64 precisely so
// that absent means unknown, and only a `priced` of true may fill it.
//
// This is the ONE table that answers "what did this cost" (owner decision,
// 2026-09-21). router.Tier.CalculateCostCents is a different question with a
// different subject -- a per-TIER budget estimate used by the router before a
// model is chosen -- and is not a bill.
func CalculateCost(model string, inputTokens, outputTokens int) (cents float64, priced bool) {
	pricing, ok := modelPricing[model]
	if !ok {
		return 0, false
	}
	inputCost := float64(inputTokens) * pricing.InputCentsPerMillion / 1_000_000
	outputCost := float64(outputTokens) * pricing.OutputCentsPerMillion / 1_000_000
	return inputCost + outputCost, true
}

// PricedModels returns every model id this table can price.
//
// Exported for cost_coverage_test.go, which compares it against the cloud
// allowlist. A DELIBERATE accessor rather than exporting the map: a caller
// that wants a price calls CalculateCost, and handing out the map would
// invite a second reader of it, which is the shape this row exists to end.
func PricedModels() []string {
	out := make([]string, 0, len(modelPricing))
	for m := range modelPricing {
		out = append(out, m)
	}
	return out
}

// GetModelPricing and IsFreeTier below have no production caller and that is
// DELIBERATE rather than an oversight (FINISH.md P3-3204). They are the
// table's two read-only questions and they are exercised by the tests beside
// it; deleting them would leave CalculateCost as the only way to ask anything
// of this map, which makes "is this model free" reachable only by pricing a
// hypothetical turn. Neither is a second cost implementation: both read the
// same map.

// GetModelPricing returns the pricing for a model, or nil if unknown.
func GetModelPricing(model string) *ModelPricing {
	p, ok := modelPricing[model]
	if !ok {
		return nil
	}
	return &p
}

// IsFreeTier returns true if the model has zero cost (local, cache, ollama).
func IsFreeTier(model string) bool {
	p, ok := modelPricing[model]
	if !ok {
		return false
	}
	return p.InputCentsPerMillion == 0 && p.OutputCentsPerMillion == 0
}
