// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package detect

import (
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// FINISH.md P2-2686 -- WHAT THE CATALOGUE CLAIMS AND WHAT THE GATE BELIEVES
// ARE THE SAME CLAIM.
//
// `LocalModelCatalogue` is the list a user reads before spending a
// multi-gigabyte download. It stated multimodality in free-text Descriptions
// for the gemma3 family and said nothing of the kind for FOUR tags the one
// vision table has a definite answer about -- `gemma4:26b` and `gemma4:31b`
// (both catalogued as seeing), `gemma4:e2b` and `llama3.2:3b` (both catalogued
// as text-only). So the README led its feature table with "Vision & Image
// Analysis" while the in-product catalogue never told a user that a single
// recommended model could do it.
//
// P0-280 counted this Description column as the FOURTH vision table. It is
// still prose, because prose is what a person reads -- but it is no longer
// unanswerable prose: this test makes `llm.VisionSupport` the authority and
// the Description the derived statement, in both directions.
//
// THE THREE STATES MATTER HERE TOO. `phi4:14b`, `llama3.3:70b`,
// `nemotron:70b` and `llama4:scout` are UNKNOWN to the vision table, and an
// unknown model's row must claim NOTHING either way -- inventing a "text only"
// for a model nobody catalogued is the same defect as inventing a "sees
// images", and it is the one that refuses a user's attachment.
//
// WHAT THIS TEST CANNOT SEE: it reads the Go catalogue only. The desktop
// carries two more copies of these descriptions -- `RECOMMENDED_MODELS` in
// `settings-models-tab.tsx` and the `model.opt.*` locale strings behind
// `onboarding.tsx` -- and their agreement with this one is gated on the
// TypeScript side, by `p2-2686-the-catalogue-agrees-about-vision.test.ts`,
// for the reason `p0-136-model-catalogue-provenance.test.ts` gives: `@/` spans
// two source roots and those files can only be read as text.

// seesPhrases are the ways this repository says a model reads images.
var seesPhrases = []string{"multimodal", "sees images"}

// blindPhrases are the ways it says a model cannot.
var blindPhrases = []string{"text only", "cannot read images"}

func containsAny(haystack string, needles []string) bool {
	low := strings.ToLower(haystack)
	for _, n := range needles {
		if strings.Contains(low, n) {
			return true
		}
	}
	return false
}

func TestCatalogueVisionClaimsAgreeWithTheOneVisionTable(t *testing.T) {
	t.Parallel()

	if len(LocalModelCatalogue) == 0 {
		t.Fatal("the catalogue is empty, so nothing was checked")
	}

	known, stated := 0, 0
	for _, e := range LocalModelCatalogue {
		supported, isKnown := llm.VisionSupport(e.Tag)
		claimsSees := containsAny(e.Description, seesPhrases)
		claimsBlind := containsAny(e.Description, blindPhrases)

		if claimsSees && claimsBlind {
			t.Errorf("%s: the description claims both that it sees and that it cannot: %q", e.Tag, e.Description)
			continue
		}

		if !isKnown {
			// Unknown is a third answer and the row must not resolve it.
			if claimsSees || claimsBlind {
				t.Errorf("%s: the description takes a position on images (%q) that llm.VisionSupport does not hold. An uncatalogued model is UNKNOWN; a catalogue row is not the place a verdict gets invented.", e.Tag, e.Description)
			}
			continue
		}

		known++
		if supported && !claimsSees {
			t.Errorf("%s: llm.VisionSupport says it reads images and the catalogue row does not say so: %q. This is the row a user reads before a multi-gigabyte download.", e.Tag, e.Description)
			continue
		}
		if !supported && !claimsBlind {
			t.Errorf("%s: llm.VisionSupport says it is text-only and the catalogue row does not say so: %q. A user who attaches a picture to this model is refused with no warning in the place they chose it.", e.Tag, e.Description)
			continue
		}
		if supported && claimsBlind {
			t.Errorf("%s: the catalogue says it cannot read images and llm.VisionSupport says it can: %q", e.Tag, e.Description)
			continue
		}
		if !supported && claimsSees {
			t.Errorf("%s: the catalogue says it reads images and llm.VisionSupport says it cannot: %q", e.Tag, e.Description)
			continue
		}
		stated++
	}

	if known == 0 {
		t.Fatal("no catalogue tag was known to the vision table, so this assertion proved nothing")
	}
	t.Logf("%d of %d catalogue tag(s) are known to llm.VisionSupport; %d state the answer in prose", stated, len(LocalModelCatalogue), stated)
}
