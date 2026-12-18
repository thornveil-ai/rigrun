// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import "testing"

// FINISH.md P3-2688 / P3-2689. P0-2682 gave `vision` a third state and said in
// as many words that thinking and tools have the same shape of question and
// were "NOT changed here". They now are.
//
// The defect is exactly the one P0-2682 fixed for vision: a two-state
// predicate answers `false` for "this model cannot do it" and for "nobody has
// catalogued this model" with identical confidence. Live, before this change,
// GET /v1/models/never-heard-of-it/capabilities answered
// {"vision":null,"thinking":false,"tools":false} -- one honest field and two
// claims nothing had measured.
//
// These run against the REAL handler through a real ServeMux (capsFor, shared
// with the P0-2682 file), so they read what a client reads and not what a
// helper returns.

func TestP32688AnUncataloguedModelReportsThinkingAndToolsAsNull(t *testing.T) {
	t.Parallel()
	// Neither name is in llm.thinkingModelPrefixes nor in
	// tools.toolSupportedModels. `tinyllama` is the one the old
	// capabilities_handlers_test asserted `Tools=false` for.
	for _, name := range []string{"never-heard-of-it", "tinyllama"} {
		out := capsFor(t, name)
		for _, field := range []string{"thinking", "tools"} {
			v, present := out[field]
			if !present {
				t.Errorf("%s: the %s member is missing entirely; a consumer cannot tell that from a field it forgot to read", name, field)
				continue
			}
			if v != nil {
				t.Errorf("%s: %s = %v, want null -- this build has no entry for the model, and false is a CLAIM that it cannot", name, field, v)
			}
		}
	}
}

func TestP32688AKnownAnswerIsStillABoolean(t *testing.T) {
	t.Parallel()
	// The third state is only an improvement while the two that were already
	// right keep their wire shape. Every name here is catalogued, so every
	// answer must still be a JSON boolean and not null.
	cases := []struct {
		model    string
		thinking bool
		tools    bool
	}{
		// gemma4 is in thinkingModelPrefixes and is ToolSupportExcellent.
		{"gemma4:e4b", true, true},
		{"gemma4:26b", true, true},
		{"deepseek-r1:8b", true, true},
		// Catalogued for tools, absent from thinkingModelPrefixes -> the
		// thinking answer is genuinely unknown, so it is excluded below and
		// covered by the null test instead. llama3.3 is tool-capable.
		{"llama3.3:70b", false, true},
		// gemma4-embedding: an embedding-only model is a DETERMINATE no for
		// thinking (the rule in front of the prefix list), and the catalogue
		// gives it ToolSupportNone explicitly. Both are real falses.
		{"gemma4-embedding", false, false},
	}
	for _, tc := range cases {
		out := capsFor(t, tc.model)

		// llama3.3 has no thinking entry; assert only what the tables know.
		if tc.model != "llama3.3:70b" {
			got, ok := out["thinking"].(bool)
			if !ok {
				t.Errorf("%s: thinking = %v (%T), want a boolean", tc.model, out["thinking"], out["thinking"])
			} else if got != tc.thinking {
				t.Errorf("%s: thinking = %v, want %v", tc.model, got, tc.thinking)
			}
		}

		got, ok := out["tools"].(bool)
		if !ok {
			t.Errorf("%s: tools = %v (%T), want a boolean", tc.model, out["tools"], out["tools"])
		} else if got != tc.tools {
			t.Errorf("%s: tools = %v, want %v", tc.model, got, tc.tools)
		}
	}
}

// TestP32688TheGatingCallersDidNotChange is the other half, and it is the half
// that would have made this fix a regression.
//
// llm.IsThinkingCapableModel decides whether to send Ollama `think: true`, and
// tools.SupportsTools decides whether to offer a tool schema. For a GATE,
// unknown and no are correctly the same answer -- Ollama rejects `think` for a
// model that does not support it. Both now delegate to the three-state reader
// and must still collapse unknown to false.
func TestP32688TheGatingCallersStillCollapseUnknownToFalse(t *testing.T) {
	t.Parallel()
	for _, name := range []string{"never-heard-of-it", "tinyllama", "gemma4-embedding"} {
		if thinkingGate(name) {
			t.Errorf("IsThinkingCapableModel(%q) = true; a gate must not guess an uncatalogued model into `think: true`", name)
		}
		if toolsGate(name) {
			t.Errorf("SupportsTools(%q) = true; a gate must not guess an uncatalogued model into a tool schema", name)
		}
	}
	// And the positives still pass the gate.
	if !thinkingGate("gemma4:e4b") {
		t.Error("IsThinkingCapableModel(gemma4:e4b) = false; the gate lost a catalogued positive")
	}
	if !toolsGate("gemma4:e4b") {
		t.Error("SupportsTools(gemma4:e4b) = false; the gate lost a catalogued positive")
	}
}
