// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"context"
	"errors"
	"strings"
)

// CONSTANTS

// DefaultMaxTokens is the fallback context window size when the model is unknown.
const DefaultMaxTokens = 8192

// ERRORS

var (
	// ErrUnknownModel is returned when a model is not in the context window map.
	ErrUnknownModel = errors.New("unknown model: using default context window")

	// ErrContextExceeded is returned when messages exceed the context budget.
	ErrContextExceeded = errors.New("messages exceed context window budget")
)

// MODEL CONTEXT WINDOWS

// ModelContextWindow maps model names to their maximum context window sizes in tokens.
var ModelContextWindow = map[string]int{
	// Cloud models
	"gpt-4":           128000,
	"gpt-4o":          128000,
	"gpt-3.5-turbo":   16384,
	"claude-3-opus":   200000,
	"claude-3-sonnet": 200000,
	"claude-3-haiku":  200000,

	// Local models — Gemma 4 family (recommended)
	"gemma4:e2b":          131072,
	"gemma4:e4b":          131072,
	"gemma4:26b":          131072,
	"gemma4:31b":          131072,
	"gemma4:latest":       131072,
	"phi4-mini-reasoning": 16384,

	// Local models — Qwen 3.8 27B (PERSONAL non-DoD branch only).
	//
	// Present here so context budgeting is correct when the personal branch
	// points at it. An unlisted model falls through to DefaultMaxTokens
	// (8192), which would make the transcript budget truncate a 256K-context
	// model after a handful of turns — the same defect Nemotron had before it
	// was added below.
	//
	// Qwen is PRC-origin and excluded from the DoD line by the standing
	// US-origin-models-only rule. Listing its context window here does not
	// route anything to it; the served model name has to be asked for.
	"qwen3.8-27b":     262144,
	"qwen3.8-27b-fp8": 262144,

	// Local models — Nemotron 3 Super (primary coding model on the rig).
	// Absent from this table a model falls through to DefaultMaxTokens (8192),
	// so context management would think a 256K-context model was nearly full
	// after a few turns and truncate a conversation that fit comfortably.
	"nemotron-3-super":      262144,
	"nemotron-3-super-120b": 262144,
	"nemotron":              262144,

	// Local models — legacy
	"llama-3-8b":      8192,
	"llama-3-70b":     8192,
	"llama3.1:8b":     32768,
	"llama3.2:1b":     131072,
	"llama3.2:3b":     131072,
	"mistral-7b":      32768,
	"mixtral-8x7b":    32768,
	"deepseek-r1:7b":  32768,
	"deepseek-r1:14b": 32768,
}

// CONTEXT CONFIG

// ContextConfig controls how context window management behaves.
type ContextConfig struct {
	// MaxTokens overrides the model's default context window (0 = use model default).
	MaxTokens int `json:"max_tokens"`

	// ThresholdPercent is the fraction of context window to use before truncation (0.0-1.0).
	ThresholdPercent float64 `json:"threshold_percent"`

	// KeepSystemPrompt ensures system messages are always retained.
	KeepSystemPrompt bool `json:"keep_system_prompt"`

	// KeepRecentPairs is the number of recent user/assistant message pairs to always keep.
	KeepRecentPairs int `json:"keep_recent_pairs"`

	// Strategy is the truncation strategy: "drop_oldest" or "smart".
	Strategy string `json:"strategy"`
}

// DefaultContextConfig returns a sensible default configuration.
func DefaultContextConfig() ContextConfig {
	return ContextConfig{
		MaxTokens:        0,
		ThresholdPercent: 0.80,
		KeepSystemPrompt: true,
		KeepRecentPairs:  5,
		Strategy:         "drop_oldest",
	}
}

// CONTEXT BUDGET

// ContextBudget represents the token budget analysis for a conversation.
type ContextBudget struct {
	TotalTokens     int  `json:"total_tokens"`
	UsedTokens      int  `json:"used_tokens"`
	RemainingTokens int  `json:"remaining_tokens"`
	ThresholdTokens int  `json:"threshold_tokens"`
	NeedsTruncation bool `json:"needs_truncation"`
}

// SUMMARIZER INTERFACE

// Summarizer produces a summary of a set of messages for context window management.
type Summarizer interface {
	Summarize(ctx context.Context, messages []Message) (string, error)
}

// CONTEXT BUDGET CALCULATION

// CalculateContextBudget computes the token budget for a conversation given
// a model and configuration. It estimates token usage from message text lengths.
func CalculateContextBudget(messages []*Message, model string, config ContextConfig) ContextBudget {
	totalTokens := resolveMaxTokens(model, config)
	thresholdTokens := int(float64(totalTokens) * config.ThresholdPercent)

	usedTokens := estimateTokens(messages)
	remainingTokens := totalTokens - usedTokens
	if remainingTokens < 0 {
		remainingTokens = 0
	}

	return ContextBudget{
		TotalTokens:     totalTokens,
		UsedTokens:      usedTokens,
		RemainingTokens: remainingTokens,
		ThresholdTokens: thresholdTokens,
		NeedsTruncation: usedTokens > thresholdTokens,
	}
}

// P1-17: TruncateForContext, truncateDropOldest and truncateSmart were
// deleted here. There were three conversation truncators in the tree and only
// one of them ran: budgetTranscript in internal/server/transcript_budget.go,
// which the OpenAI-compatible chat path calls on every request. These three had
// no caller outside their own unit tests -- transcript_budget.go says so in its
// own header comment ("chat.TruncateForContext already implemented that
// decision and had zero production callers") and then went and wrote a fourth
// implementation rather than using them. The third, internal/context.
// ConversationTruncator, went the same way in the same pass.
//
// What this deletion ORPHANED, deliberately left standing and named here so it
// is not invisible: the Summarizer interface above, CalculateContextBudget,
// ContextBudget, ContextConfig, DefaultContextConfig and the whole of
// summarize.go (MessageSummarizer, DefaultSummarizer, buildSummaryPrompt) now
// have no caller either. Removing a summarization subsystem is a larger
// decision than "pick one truncator" and belongs to whoever decides whether
// summary-based context management is coming back.

// HELPERS

// resolveMaxTokens returns the effective max token count for a model/config.
// Falls back to prefix matching for quantized variants (e.g., "gemma4:e4b_0" matches "gemma4:e4b").
func resolveMaxTokens(model string, config ContextConfig) int {
	if config.MaxTokens > 0 {
		return config.MaxTokens
	}
	// Exact match first
	if maxTokens, ok := ModelContextWindow[model]; ok {
		return maxTokens
	}
	// Prefix-based fallback for quantized variants (e.g., "gemma4:e4b_0" -> "gemma4:e4b")
	lower := strings.ToLower(model)
	bestMatch := ""
	bestTokens := 0
	for k, v := range ModelContextWindow {
		if strings.HasPrefix(lower, strings.ToLower(k)) && len(k) > len(bestMatch) {
			bestMatch = k
			bestTokens = v
		}
	}
	if bestTokens > 0 {
		return bestTokens
	}
	return DefaultMaxTokens
}

// ContextWindowFor reports the context window, in tokens, that this model is
// assumed to have. Exported so transport-layer code can size a request against
// the same table the conversation store uses — two different answers to "how
// big is this model's context" is how a request gets truncated for one reason
// and rejected for another.
func ContextWindowFor(model string) int {
	return resolveMaxTokens(model, ContextConfig{})
}

// EstimateTextTokens is the shared rough token estimate (~4 chars/token) used
// for budget decisions. Exported for the same reason as ContextWindowFor.
func EstimateTextTokens(text string) int {
	return estimateSingleMessageTokens(text)
}

// estimateTokens provides a rough token estimate for a slice of message pointers.
// Uses the approximation of ~4 characters per token.
func estimateTokens(messages []*Message) int {
	total := 0
	for _, m := range messages {
		total += estimateSingleMessageTokens(m.Content.Text)
	}
	return total
}

// estimateTokensFromValues provides a rough token estimate for a slice of message values.
func estimateTokensFromValues(messages []Message) int {
	total := 0
	for _, m := range messages {
		total += estimateSingleMessageTokens(m.Content.Text)
	}
	return total
}

// estimateSingleMessageTokens estimates tokens for a single text string.
// Approximation: 1 token per ~4 characters, plus overhead for message framing.
func estimateSingleMessageTokens(text string) int {
	if text == "" {
		return 4 // message overhead
	}
	return len(text)/4 + 4
}
