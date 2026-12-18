// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package llm

import "testing"

// ---------------------------------------------------------------------------
// FINISH.md P0-300, the named risk: substring matching decided whether a user's
// image is REFUSED.
//
// VisionSupport matched `HasPrefix(name, p) || Contains(name, p)` — which is
// Contains, since Contains subsumes HasPrefix. Since P0-280 this table stopped
// being a read-only capability report and became a 400, so a model inheriting
// a verdict from an unrelated name it happens to contain is a user's image
// being refused for a reason that is not about their model.
// ---------------------------------------------------------------------------

func TestP0300VisionMatchingIsNotSubstring(t *testing.T) {
	cases := []struct {
		model         string
		wantSupported bool
		wantKnown     bool
		why           string
	}{
		// THE TWO NAMED RISKS.
		{
			model: "haiku-writer:3b", wantSupported: false, wantKnown: false,
			why: "a local model whose name merely contains 'haiku' must not INHERIT vision from Anthropic's Haiku",
		},
		{
			model: "mistral-small3.1", wantSupported: false, wantKnown: false,
			why: "Mistral Small 3.1 is multimodal; the bare 'mistral' text-only entry marked it text-only and would now REFUSE its images. Unknown is the honest answer until it is catalogued",
		},

		// The virtual aliases still resolve exactly.
		{"haiku", true, true, "RigRun's virtual alias for Anthropic Haiku"},
		{"sonnet", true, true, "virtual alias"},
		{"opus", true, true, "virtual alias"},

		// Real cloud identifiers resolve on the claude family, which is what
		// the entries were justified by in the first place.
		{"claude-3-5-sonnet-20241022", true, true, "the identifier the list's own comment cites"},
		{"claude-3-5-haiku-20241022", true, true, "same family"},
		{"anthropic/claude-opus-4", true, true, "OpenRouter puts a provider prefix in front"},
		{"gpt-4o-mini", true, true, "the other identifier the comment cites"},
		{"openai/gpt-4o", true, true, "provider prefix"},

		// Families still own their tags and quantisations — the behaviour the
		// old rule got right and which must survive the change.
		{"llava:13b", true, true, "tag"},
		{"llava-phi3", true, true, "variant"},
		{"minicpm-v:8b-2.6-q4_K_M", true, true, "tag plus quantisation"},
		{"gemma3:4b-it-qat", true, true, "tag plus variant"},
		{"gemma4:12b", true, true, "exact"},

		// The narrower negative still beats the family positive.
		{"gemma3:1b", false, true, "the text-only member of a multimodal family"},
		{"gemma3:1b-it-q4_0", false, true, "and its quantisations"},
		{"gemma4:e2b", false, true, "known text-only"},
		{"gemma4:e4b", false, true, "P0-2765: every table said it sees and it is blind"},
		{"gemma4:e4b:latest", false, true, "and its tags"},

		// The mistral entries, narrowed to what their stated source claims.
		{"mistral", false, true, "the bare family tag, from model.ModelCapabilities"},
		{"mistral:7b", false, true, "the tag the source actually names"},
		{"mistral:7b-instruct-q4_0", false, true, "and its variants"},

		// Unknown stays unknown.
		{"some-model-nobody-catalogued:7b", false, false, "the third answer"},
		{"my-sonnet-finetune", false, false, "contains 'sonnet' mid-name; not a claude model"},
	}

	for _, tc := range cases {
		t.Run(tc.model, func(t *testing.T) {
			supported, known := VisionSupport(tc.model)
			if supported != tc.wantSupported || known != tc.wantKnown {
				t.Errorf("VisionSupport(%q) = (supported=%v, known=%v), want (%v, %v) — %s",
					tc.model, supported, known, tc.wantSupported, tc.wantKnown, tc.why)
			}
		})
	}
}

// TestP0300SubstringMatchingWouldStillGetTheseWrong pins WHY the rule changed,
// so nobody restores `Contains` believing it equivalent. It runs the old rule
// over the two named risks.
func TestP0300SubstringMatchingWouldStillGetTheseWrong(t *testing.T) {
	contains := func(name, pattern string) bool {
		return len(name) >= len(pattern) && indexOf(name, pattern) >= 0
	}

	if !contains("haiku-writer:3b", "haiku") {
		t.Fatal("INSTRUMENT BROKEN: the premise of this test is that 'haiku' is a substring of 'haiku-writer:3b'")
	}
	if !contains("mistral-small3.1", "mistral") {
		t.Fatal("INSTRUMENT BROKEN: 'mistral' is a substring of 'mistral-small3.1'")
	}

	// Under the old rule both would have resolved. Under the new one neither
	// does, and both are correct.
	if _, known := VisionSupport("haiku-writer:3b"); known {
		t.Error("haiku-writer:3b still resolves to a verdict; substring matching is back")
	}
	if _, known := VisionSupport("mistral-small3.1"); known {
		t.Error("mistral-small3.1 still resolves to a verdict; the bare 'mistral' entry is back")
	}
}

func indexOf(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}
