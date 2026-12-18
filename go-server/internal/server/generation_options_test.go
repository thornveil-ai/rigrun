// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"testing"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// max_tokens and temperature were accepted, validated, and then discarded:
// req.MaxTokens appeared exactly once in the whole server, inside its own
// validator. Every generation ran at the backend's defaults regardless of what
// the caller asked for.
func TestRequestGenerationOptionsReachTheBackend(t *testing.T) {
	t.Parallel()

	opts := &llm.Options{NumCtx: DefaultChatNumCtx}
	temp := 0.2
	applyRequestGenerationOptions(opts, &ChatCompletionRequest{
		Temperature: &temp,
		MaxTokens:   1234,
	})

	if opts.Temperature != 0.2 {
		t.Errorf("Temperature = %v, want 0.2 — the caller's value never reached the model", opts.Temperature)
	}
	if opts.NumPredict != 1234 {
		t.Errorf("NumPredict = %d, want 1234 — max_tokens never reached the model", opts.NumPredict)
	}
	if opts.NumCtx != DefaultChatNumCtx {
		t.Errorf("NumCtx was clobbered: %d", opts.NumCtx)
	}
}

// temperature 0 means deterministic. It is the single most likely value for
// code generation, and as a plain float64 it was indistinguishable from
// "unspecified" — so asking for it did nothing.
func TestTemperatureZeroIsHonoredNotTreatedAsUnset(t *testing.T) {
	t.Parallel()

	opts := &llm.Options{NumCtx: DefaultChatNumCtx, Temperature: 0}
	zero := 0.0
	applyRequestGenerationOptions(opts, &ChatCompletionRequest{Temperature: &zero})

	if opts.Temperature != 0 {
		t.Errorf("Temperature = %v, want 0", opts.Temperature)
	}
	// The meaningful assertion is that requestTemperature does not substitute a
	// default for an explicit zero.
	if got := requestTemperature(&ChatCompletionRequest{Temperature: &zero}, 0.7); got != 0 {
		t.Errorf("requestTemperature returned %v for an explicit 0; the default was substituted", got)
	}
}

// An unspecified temperature must leave the backend default alone rather than
// pinning it to Go's zero value, which would silently make every request
// deterministic.
func TestUnspecifiedTemperatureLeavesTheDefaultAlone(t *testing.T) {
	t.Parallel()

	opts := &llm.Options{NumCtx: DefaultChatNumCtx}
	applyRequestGenerationOptions(opts, &ChatCompletionRequest{})

	if opts.Temperature != 0 {
		t.Errorf("Temperature = %v; nothing should have been set", opts.Temperature)
	}
	if got := requestTemperature(&ChatCompletionRequest{}, 0.7); got != 0.7 {
		t.Errorf("requestTemperature = %v, want the supplied default 0.7", got)
	}
}

// A deliberate internal NumPredict must not be overwritten. The native-thinking
// path sizes its own budget from a reasoning allowance; replacing it with the
// user's max_tokens would truncate the thinking it just sized for.
func TestDeliberateInternalBudgetIsNotOverwritten(t *testing.T) {
	t.Parallel()

	opts := &llm.Options{NumPredict: 9000, NumCtx: DefaultChatNumCtx}
	applyRequestGenerationOptions(opts, &ChatCompletionRequest{MaxTokens: 10})

	if opts.NumPredict != 9000 {
		t.Errorf("NumPredict = %d; an internally computed budget was overwritten", opts.NumPredict)
	}
}

// max_tokens of 0 means unspecified — nobody asks for zero tokens.
func TestZeroMaxTokensIsTreatedAsUnspecified(t *testing.T) {
	t.Parallel()

	opts := &llm.Options{NumCtx: DefaultChatNumCtx}
	applyRequestGenerationOptions(opts, &ChatCompletionRequest{MaxTokens: 0})

	if opts.NumPredict != 0 {
		t.Errorf("NumPredict = %d; zero max_tokens should set nothing", opts.NumPredict)
	}
}

// Nil inputs must not panic — this runs on the hot path of every request.
func TestApplyRequestGenerationOptionsHandlesNil(t *testing.T) {
	t.Parallel()
	applyRequestGenerationOptions(nil, &ChatCompletionRequest{})
	applyRequestGenerationOptions(&llm.Options{}, nil)
	if got := requestTemperature(nil, 0.5); got != 0.5 {
		t.Errorf("requestTemperature(nil) = %v, want 0.5", got)
	}
}
