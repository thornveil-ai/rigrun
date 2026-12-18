// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"strings"
	"testing"
)

// THE MARKDOWN-FENCE CONFLICT (P0-190)
//
// Two system messages are injected on an artifact-enabled turn, in this order:
// the identity prompt, then the artifact protocol. The identity prompt told the
// model to answer Mermaid and HTML with a bare markdown code fence. The
// artifact prompt then offered, as a permission rather than a rule, that it
// "can" create artifacts for exactly those types.
//
// Measured against the owner's three local models on 2026-09-11: 10 of 10
// misses were the model taking the identity rule and emitting a fence. Zero
// malformed tags, zero nonce failures. The contract was never the problem; the
// contradiction above it was.
//
// These tests hold the reconciliation in place. They are string assertions
// because a prompt IS its string, and the repo already asserts this way
// (TestArtifactSystemPromptRequestsPaths, TestArtifactSystemPromptExplainsRevision).

// identityFenceRule is the instruction, verbatim, that the artifact prompt must
// override. It appears in BOTH the >8B identity prompt and the reasoning-model
// identity prompt, so every model that reaches the artifact protocol sees it.
//
// If this constant stops matching the identity prompt, that is not a failure to
// wave through: it means someone reworded the rule and the override below is
// now quoting a sentence that no longer exists.
const identityFenceRule = "just output the code block"

// TestIdentityPromptStillCarriesTheFenceRule is the POSITIVE CONTROL. Without
// it, the override test below could pass forever against a conflict that had
// quietly been removed, and nobody would know the override was now inert.
func TestIdentityPromptStillCarriesTheFenceRule(t *testing.T) {
	t.Parallel()

	for _, model := range []string{"gemma4:26b", "gemma4:12b", "gemma4:e4b", "some-cloud-model"} {
		req := ChatCompletionRequest{
			Model:    model,
			Messages: []ChatMessage{{Role: "user", Content: "hi"}},
		}
		injectIdentityForModel(&req, model)
		if len(req.Messages) == 0 || req.Messages[0].Role != "system" {
			t.Fatalf("%s: identity injection produced no leading system message", model)
		}
		if !strings.Contains(req.Messages[0].Content, identityFenceRule) {
			t.Errorf("%s: identity prompt no longer contains %q. Either the conflict was fixed at the source — in which case delete identityFenceRule and the override that quotes it — or it was reworded, in which case re-quote it. Leaving the override quoting a dead sentence makes it inert.",
				model, identityFenceRule)
		}
	}
}

// TestArtifactPromptOverridesTheFenceRule is the falsification test for the
// P0-190 prompt change. Reverting the WHEN TO USE ONE section fails it.
func TestArtifactPromptOverridesTheFenceRule(t *testing.T) {
	t.Parallel()

	prompt := buildArtifactSystemPrompt("deadbeefdeadbeefdeadbeefdeadbeef")

	// It must name the rule it overrides, or a model has no way to know the
	// two instructions are about the same decision.
	if !strings.Contains(prompt, identityFenceRule) {
		t.Errorf("artifact system prompt does not quote %q, so it never tells the model which earlier instruction it supersedes. Measured cost of omitting this: gemma4:26b emitted a markdown fence instead of an artifact on 4 of 6 requests that wanted one.",
			identityFenceRule)
	}
	if !strings.Contains(prompt, "OVERRIDES") {
		t.Error("artifact system prompt no longer states that it OVERRIDES the earlier formatting instruction; a permission loses to a rule and the models took the rule")
	}

	// The operational trigger. Without a concrete decision point the section is
	// advice, and advice is what "You can create artifacts" already was.
	for _, want := range []string{"three backticks", "INSTEAD of a markdown code fence"} {
		if !strings.Contains(prompt, want) {
			t.Errorf("artifact system prompt is missing %q — the WHEN rule needs a decision point the model can apply while writing, not a description of artifacts", want)
		}
	}

	// The negative half. A WHEN rule that says "always" would trade a miss rate
	// for a false-positive rate and call it a fix.
	if !strings.Contains(prompt, "ONLY for a fragment") {
		t.Error("artifact system prompt no longer says when NOT to use an artifact; a rule that only ever says yes wraps one-line shell commands in artifact panels")
	}
}

// TestArtifactPromptIsInjectedAfterIdentity guards the structural precondition
// the override depends on. An override that arrives FIRST is not an override.
func TestArtifactPromptIsInjectedAfterIdentity(t *testing.T) {
	t.Parallel()

	const model = "gemma4:26b"
	const nonce = "0123456789abcdef0123456789abcdef"

	req := ChatCompletionRequest{
		Model:          model,
		ConversationID: "conv_order",
		Messages:       []ChatMessage{{Role: "user", Content: "draw me a login flowchart"}},
	}
	injectIdentityForModel(&req, model)
	var s Server
	s.injectArtifactSystemPrompt(&req, nonce)

	identityAt, artifactAt := -1, -1
	for i, m := range req.Messages {
		if m.Role != "system" {
			continue
		}
		if identityAt < 0 && strings.Contains(m.Content, identityFenceRule) {
			identityAt = i
		}
		if artifactAt < 0 && strings.Contains(m.Content, "WHEN TO USE ONE") {
			artifactAt = i
		}
	}
	if identityAt < 0 {
		t.Fatalf("no injected system message carried the identity fence rule; message roles were %v", roles(req.Messages))
	}
	if artifactAt < 0 {
		t.Fatalf("no injected system message carried the artifact WHEN rule; message roles were %v", roles(req.Messages))
	}
	if artifactAt <= identityAt {
		t.Errorf("artifact protocol is at message %d and the identity prompt at %d: the override is delivered BEFORE the rule it overrides, which is not an override. Injection order is load-bearing.",
			artifactAt, identityAt)
	}
}

func roles(msgs []ChatMessage) []string {
	out := make([]string, 0, len(msgs))
	for _, m := range msgs {
		out = append(out, m.Role)
	}
	return out
}

// TestArtifactPromptKeepsTheNonceRequirement is the guard the row explicitly
// asked for: the nonce is an authentication property, and the measurement gave
// no reason to weaken it. If someone later softens the contract because it
// "feels" hard for local models, this fails and points at the data.
func TestArtifactPromptKeepsTheNonceRequirement(t *testing.T) {
	t.Parallel()

	const nonce = "0123456789abcdef0123456789abcdef"
	prompt := buildArtifactSystemPrompt(nonce)

	if !strings.Contains(prompt, `nonce="`+nonce+`"`) {
		t.Error("artifact system prompt no longer shows the nonce in the example open tag")
	}
	if !strings.Contains(prompt, "The nonce attribute MUST exactly match: "+nonce) {
		t.Error("artifact system prompt no longer requires an exact nonce match. The nonce authenticates that an open tag was produced under THIS turn's system prompt, which is what stops a user-pasted or history-echoed marker from minting a stored, classification-inheriting, path-carrying artifact. Measured 2026-09-11: 0 of 13 accepted tags across three local models failed on the nonce, so it is not what local models find hard — do not trade it away.")
	}
}
