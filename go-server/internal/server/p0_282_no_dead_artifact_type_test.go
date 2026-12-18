// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"strings"
	"testing"
)

// FINISH.md P0-282 -- DO NOT OFFER A CAPABILITY THE SHELL REFUSES.
//
// The artifact system prompt told the model `react-component` was a supported
// type. The desktop's preview for it is unconditionally dead under the
// production CSP: the three CDN scripts are blocked by
// `script-src 'self' app: 'unsafe-inline'`, and INDEPENDENTLY
// `new Function(Babel.transform(...))` is blocked because production carries no
// `'unsafe-eval'`. 48E measured it in real Chromium under the byte-exact
// policy: a blank white rectangle.
//
// Repair was costed and refused -- ~3 MB of bundled React+Babel, a dropped
// sandbox (a sandboxed frame has an OPAQUE origin, so `'self'` matches nothing
// and self-hosting alone does not help), and an app-wide `'unsafe-eval'`, which
// P0-249 settled does not ride along on another row. So the fix is to stop
// offering it.
//
// THE TYPE IS NOT DELETED FROM chat.ValidArtifactTypes, AND THAT IS DELIBERATE:
// artifacts of this type are already stored in users' conversations, and a
// parser that rejected the type would make existing history unreadable rather
// than merely unpreviewable. The panel refuses honestly and opens on Code.
// What changes is that the model is no longer TOLD to produce more of them.
func TestArtifactPromptDoesNotOfferTheDeadReactType(t *testing.T) {
	t.Parallel()

	prompt := buildArtifactSystemPrompt("0123456789abcdef0123456789abcdef")

	// The supported-types line must not list it.
	for _, line := range strings.Split(prompt, "\n") {
		if !strings.HasPrefix(line, "Supported types:") {
			continue
		}
		if strings.Contains(line, "react-component") {
			t.Errorf("the prompt still offers a type whose preview is dead under the production CSP:\n  %s", line)
		}
		for _, live := range []string{"code", "document", "mermaid", "html", "svg"} {
			if !strings.Contains(line, live) {
				t.Errorf("the supported-types line lost %q while removing react-component:\n  %s", live, line)
			}
		}
	}

	// Withdrawing a type is not enough on its own -- a model asked for a React
	// component will produce SOMETHING, and without a named alternative it
	// picks one. The prompt says what to do instead, so the answer is readable
	// source rather than an artifact the shell cannot draw.
	if !strings.Contains(prompt, `language="jsx"`) {
		t.Error("the prompt withdraws react-component without telling the model what to emit instead.\n" +
			"A model asked for a React component still answers; unsteered, it invents a type or a fence.")
	}
	if !strings.Contains(prompt, "no react-component type") {
		t.Error("the prompt does not state that react-component is unavailable, so a model that has\n" +
			"seen it in earlier turns of the same conversation will keep emitting it.")
	}
}

// TestArtifactPromptStillOffersTheLiveTypes is the POSITIVE CONTROL for this
// file (FINISH.md P3-190), and writing it exposed that the guard above was
// PARTLY VACUOUS.
//
// The live-type loop in the test above runs only for a line with the prefix
// "Supported types:". If that line were removed -- which is exactly the
// over-correction a later wave reaching for "just delete the offer" would make
// -- the loop body never executes, and the only surviving assertions are two
// `Contains` checks on prose. Withdrawing the whole supported-types line, so
// the model is told nothing about what it MAY emit, passes it.
//
// So this asserts the line EXISTS before asserting what is on it, and it is
// the half that cannot be satisfied by a prompt that offers nothing.
func TestArtifactPromptStillOffersTheLiveTypes(t *testing.T) {
	t.Parallel()

	prompt := buildArtifactSystemPrompt("0123456789abcdef0123456789abcdef")

	var supported string
	for _, line := range strings.Split(prompt, "\n") {
		if strings.HasPrefix(line, "Supported types:") {
			supported = line
			break
		}
	}
	if supported == "" {
		t.Fatalf("the artifact prompt has no \"Supported types:\" line at all, so the model is "+
			"told what it must NOT produce and nothing about what it may. Withdrawing "+
			"react-component is not the same as withdrawing the capability.\nprompt:\n%s", prompt)
	}
	for _, live := range []string{"code", "document", "mermaid", "html", "svg"} {
		if !strings.Contains(supported, live) {
			t.Errorf("the artifact system prompt no longer offers %q:\n  %s", live, supported)
		}
	}
}
