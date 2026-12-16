// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// Generation parameters from the request.
//
// max_tokens and temperature were accepted on the wire, validated against
// their ranges, and then discarded. req.MaxTokens appeared exactly once in the
// whole server — inside its own validator — and req.Temperature only there and
// in one best-of-N path. Neither ever reached the model.
//
// The effect was quiet and total: every generation ran at the backend's default
// sampling and default length no matter what the caller asked for. Setting
// temperature to 0 for deterministic code produced the same varied output as
// leaving it unset, and max_tokens neither bounded a runaway answer nor
// extended a truncated one. An OpenAI-compatible endpoint that silently ignores
// the two most commonly set parameters is worse than one that rejects them,
// because the caller has no way to notice.

// applyRequestGenerationOptions copies the caller's sampling and length
// parameters onto the options actually sent to the backend.
//
// Values already set on opts by a deliberate internal decision are respected:
// the native-thinking path computes its own NumPredict from a reasoning budget,
// and overwriting that with a user's max_tokens would truncate the thinking it
// sized for. Only an unset field is filled in.
func applyRequestGenerationOptions(opts *llm.Options, req *ChatCompletionRequest) {
	if opts == nil || req == nil {
		return
	}

	// Temperature is a pointer on the request precisely so that 0 — a
	// legitimate value meaning "deterministic" — can be told apart from
	// "unspecified". With a plain float64 the zero value is both, so a caller
	// asking for deterministic output was indistinguishable from one asking for
	// nothing, and got the model default either way.
	if req.Temperature != nil && opts.Temperature == 0 {
		opts.Temperature = *req.Temperature
	}

	// 0 means unspecified for max_tokens: a request to generate zero tokens is
	// not a thing anyone means.
	if req.MaxTokens > 0 && opts.NumPredict == 0 {
		opts.NumPredict = req.MaxTokens
	}
}

// requestTemperature returns the caller's temperature, or def when unset.
//
// For the paths that need a concrete value rather than options to fill in.
func requestTemperature(req *ChatCompletionRequest, def float64) float64 {
	if req == nil || req.Temperature == nil {
		return def
	}
	return *req.Temperature
}

// floatPtr is a convenience for building a *float64 temperature.
func floatPtr(v float64) *float64 { return &v }

// streamUsage builds the usage block for a final streaming chunk, or nil when
// the upstream reported nothing.
//
// Returning nil rather than a zeroed block is deliberate: zeros are
// indistinguishable from a genuinely empty generation, and a client that sees
// "0 tokens" will render 0 rather than "unknown". Absent means unknown.
func streamUsage(promptTokens, completionTokens int) *StreamUsage {
	if promptTokens == 0 && completionTokens == 0 {
		return nil
	}
	return &StreamUsage{
		PromptTokens:     promptTokens,
		CompletionTokens: completionTokens,
		TotalTokens:      promptTokens + completionTokens,
	}
}
