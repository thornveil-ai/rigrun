// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"strings"
	"testing"
)

// TestEffortIsAMode guards that effort actually varies with ThinkingDepth.
//
// The prior implementation hardcoded one behavior for all reasoning models.
// If these prompts ever collapse back to a single string, the setting becomes
// a placebo — a control the user can move that changes nothing — which is the
// specific failure class this repo has spent many commits removing.
func TestEffortIsAMode(t *testing.T) {
	t.Parallel()

	quick := effortGuidance(EffortQuick)
	standard := effortGuidance(EffortStandard)
	deep := effortGuidance(EffortDeep)

	if quick == standard || standard == deep || quick == deep {
		t.Fatal("effort modes must produce distinct guidance; identical text means the setting does nothing")
	}

	// Deep is the mode that licenses spending compute.
	if !strings.Contains(deep, "Reason thoroughly") {
		t.Error("deep mode must instruct thorough reasoning")
	}
	// Quick is the mode that curtails it.
	if !strings.Contains(quick, "only as far as") {
		t.Error("quick mode must curtail reasoning effort")
	}

	// Every mode forbids padding. The axis is thinking and coverage, never
	// word count for its own sake.
	for name, text := range map[string]string{"quick": quick, "standard": standard, "deep": deep} {
		if !strings.Contains(text, "Never pad") && !strings.Contains(text, "never pad") {
			t.Errorf("%s mode must forbid padding", name)
		}
	}

	// An unknown value must not silently produce empty guidance.
	if effortGuidance("nonsense") != standard {
		t.Error("unknown effort must fall to standard, not to empty or deep")
	}
}

// TestAdaptiveEffortMatchesComplexity is the behavior asked for directly:
// low latency on trivial turns, full reasoning from medium complexity up.
func TestAdaptiveEffortMatchesComplexity(t *testing.T) {
	t.Parallel()

	cheap := []string{
		"hi",
		"thanks",
		"what port does HTTPS use?",
	}
	expensive := []string{
		"Design a rate limiter for a multi-tenant API. Cover the algorithm choice, storage, and failure modes.",
		"Why is my Go program deadlocking when two goroutines both take mutexes A and B in different orders?",
		"Compare event sourcing against a CRUD schema for an audit-heavy system and recommend one.",
	}

	for _, q := range cheap {
		got := classifyEffort(q)
		if got != EffortQuick {
			t.Errorf("trivial query %q -> %q, want %q (this is the latency floor we are removing)", q, got, EffortQuick)
		}
	}
	for _, q := range expensive {
		got := classifyEffort(q)
		if got != EffortDeep {
			t.Errorf("substantive query %q -> %q, want %q", q, got, EffortDeep)
		}
	}
}

// Signal words are matched on word boundaries, never as substrings.
//
// Every case below was promoted to deep effort by an earlier substring
// implementation: "app" inside "capital", "api" inside "rapid", "test" inside
// "latest", "cover" inside "discover", "race" inside "embrace", "plan" inside
// "explanation". Each one silently turned a lookup into a full reasoning pass,
// which is invisible except as latency.
func TestEffortSignalsAreWordBounded(t *testing.T) {
	t.Parallel()

	for _, q := range []string{
		"what is the capital of France",
		"whats the latest rapid test",
		"discover more",
		"embrace change",
		"give me the explanation",
	} {
		if got := classifyEffort(q); got != EffortQuick {
			t.Errorf("substring collision: %q -> %q, want %q", q, got, EffortQuick)
		}
	}

	// Short queries that DO carry a real signal must still go deep — the word
	// boundary rule must not cost genuine hits.
	for _, q := range []string{"fix this race", "debug my api", "review this"} {
		if got := classifyEffort(q); got != EffortDeep {
			t.Errorf("real signal missed: %q -> %q, want %q", q, got, EffortDeep)
		}
	}
}

// The classifier must see only the latest user turn. A long conversation must
// not make a one-word follow-up look expensive, and a system prompt must never
// be classified at all.
func TestLastUserTextIgnoresHistoryAndSystem(t *testing.T) {
	t.Parallel()

	msgs := []ChatMessage{
		{Role: "system", Content: "You are RigRun. Design robust distributed architectures."},
		{Role: "user", Content: "Design a fault-tolerant consensus protocol with partition handling."},
		{Role: "assistant", Content: "Here is a long answer about Raft..."},
		{Role: "user", Content: "thanks"},
	}
	if got := lastUserText(msgs); got != "thanks" {
		t.Fatalf("lastUserText = %q, want the latest user turn", got)
	}
	if got := classifyEffort(lastUserText(msgs)); got != EffortQuick {
		t.Errorf("follow-up %q resolved to %q; conversation history must not inflate it", "thanks", got)
	}
}

func TestDefaultEffortForModel(t *testing.T) {
	// Not parallel: mutates process env.
	t.Setenv(DefaultEffortEnv, "")

	// Local reasoning models default to ADAPTIVE: spend the compute where it
	// matters, skip it on pleasantries.
	if got := defaultEffortForModel("nemotron-3-super"); got != EffortAdaptive {
		t.Errorf("reasoning model default = %q, want %q", got, EffortAdaptive)
	}
	// Everything else stays standard. Note gemma4 does NOT belong here — it
	// emits <think> blocks and is correctly classified as a reasoning model.
	for _, m := range []string{"llama3.2:1b", "mistral:7b", "tinyllama"} {
		if got := defaultEffortForModel(m); got != EffortStandard {
			t.Errorf("non-reasoning model %q default = %q, want %q", m, got, EffortStandard)
		}
	}

	// Env override wins, so a metered deployment can dial it back.
	t.Setenv(DefaultEffortEnv, "quick")
	if got := defaultEffortForModel("nemotron-3-super"); got != EffortQuick {
		t.Errorf("env override = %q, want %q", got, EffortQuick)
	}

	// An invalid override must not be honored — it falls back to the derived
	// default rather than producing an empty effort block.
	t.Setenv(DefaultEffortEnv, "maximum-overdrive")
	if got := defaultEffortForModel("nemotron-3-super"); got != EffortAdaptive {
		t.Errorf("invalid override = %q, want the derived default %q", got, EffortAdaptive)
	}
}

// TestInjectIdentityHonorsRequestedEffort proves the mode reaches the prompt
// that is actually sent, not just the helper in isolation.
func TestInjectIdentityHonorsRequestedEffort(t *testing.T) {
	t.Parallel()

	systemFor := func(depth string) string {
		req := &ChatCompletionRequest{
			ThinkingDepth: depth,
			Messages:      []ChatMessage{{Role: "user", Content: "hi"}},
		}
		injectIdentityForModel(req, "nemotron-3-super")
		if len(req.Messages) == 0 || req.Messages[0].Role != "system" {
			t.Fatalf("expected a system message to be prepended for depth %q", depth)
		}
		return req.Messages[0].Content
	}

	deep := systemFor(EffortDeep)
	quick := systemFor(EffortQuick)

	if deep == quick {
		t.Fatal("ThinkingDepth did not change the injected system prompt — the setting is inert")
	}
	if !strings.Contains(deep, "Reason thoroughly") {
		t.Error("deep request did not receive the deep effort block")
	}
	if strings.Contains(quick, "Reason thoroughly") {
		t.Error("quick request received the deep effort block")
	}
}
