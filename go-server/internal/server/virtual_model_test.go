// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import "testing"

// TestIsVirtualModelName guards the regression that broke every chat request
// against a strict OpenAI-compatible backend.
//
// The UI composes "auto-think-deep" at runtime from the reasoning-effort
// setting. The old exact-match list covered "auto" but not that variant, so it
// was forwarded to vLLM as a literal model name and 404'd. Ollama had masked
// the same class of bug for years by falling back on unknown names.
func TestIsVirtualModelName(t *testing.T) {
	t.Parallel()

	virtual := []string{
		// Exact routing hints.
		"", "local", "auto", "cache", "cloud",
		"haiku", "sonnet", "opus", "gpt4", "gpt4o",
		// The auto-* family the UI composes. These are the regression.
		"auto-think-deep",
		"auto-think-fast",
		"auto_think_deep",
		"auto:think",
		"auto.think",
	}
	for _, name := range virtual {
		if !isVirtualModelName(name) {
			t.Errorf("isVirtualModelName(%q) = false, want true (routing hint must resolve to a real model)", name)
		}
	}

	real := []string{
		// Real models must pass through untouched, or an explicit user
		// selection would be silently replaced by the default.
		"nemotron-3-super",
		"gemma-4-31b-abliterated",
		"gemma4:e4b",
		"gemma4:26b",
		"llama4:scout",
		// Boundary: a real model whose name merely STARTS with "auto".
		// Prefix matching must not swallow it — hence the separator guard.
		"autocoder-7b",
		"automodel",
	}
	for _, name := range real {
		if isVirtualModelName(name) {
			t.Errorf("isVirtualModelName(%q) = true, want false (real model must not be rewritten)", name)
		}
	}
}
