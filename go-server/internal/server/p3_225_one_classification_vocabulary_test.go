// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// FINISH.md P3-225 -- ONE CLASSIFICATION VOCABULARY.
//
// THE DEFECT. classificationForMemory carried its own hand-written switch over
// classification spellings, parallel to security.ParseClassification, which is
// the app's authoritative one. The two disagreed, and the row that found it
// named FOUO: ParseClassification canonicalises FOUO to CUI Basic per 32 CFR
// Part 2002 (classification.go:333, EM-11, with a log notice), and the memory
// copy had no FOUO case at all, so a FOUO ceiling fell through to the default
// arm and resolved to "unclassified".
//
// WHY THIS IS A FIX AND NOT A POLICY WIDENING -- the question P3-225 left open,
// and the reason it sat unclosed for thirty-one waves. The row read the change
// as "widening a classification filter", i.e. a product decision. It is not,
// and the distinction is exactly measurable:
//
//   - The DECISION -- that FOUO means CUI Basic -- was already taken, by the
//     authoritative parser, in the product, with the regulation cited. The
//     memory copy was not declining to follow it; it did not know about it.
//   - The ceiling is CALLER-SUPPLIED. A caller who wanted the CUI ceiling could
//     always get it by spelling it "cui", which the old switch already
//     accepted. So recognising "fouo", "C", "S", "TS" or "SECRET//NOFORN"
//     grants NO AUTHORITY the caller did not already have under a longer
//     spelling. It widens the set of SPELLINGS, not the set of POWERS -- and
//     TestP3225_AnAliasGrantsExactlyWhatTheFullSpellingGrants is the assertion
//     that keeps it that way.
//
// This is P3-88's defect one spelling further out: there, the desktop sent
// "UNCLASSIFIED" into a lowercase-keyed map, the lookup missed, and semantic
// search returned zero results with a 200. "SECRET//NOFORN" -- a marking with a
// caveat, which ParseClassification handles and the old switch could not -- did
// the same thing, silently, for anyone whose ceiling carried one.
//
// MUTATION THAT KILLS THIS AND NOTHING ELSE: restore any single arm of the old
// hand-written switch in place of the ParseClassification delegation.

// Every spelling the AUTHORITATIVE parser accepts must resolve to the memory
// tag for the level that parser assigns it. One vocabulary, one answer.
func TestP3225_MemoryTagsFollowTheAuthoritativeParser(t *testing.T) {
	t.Parallel()

	cases := []struct {
		spelling string
		want     string
		why      string
	}{
		// The arms the old hand-written switch already had. These must not move.
		{"unclassified", "unclassified", "the floor"},
		{"UNCLASSIFIED", "unclassified", "P3-88's spelling, uppercase"},
		{"cui", "cui", "the canonical CUI spelling"},
		{"controlled unclassified information", "cui", "CUI written out"},
		{"confidential", "confidential", ""},
		{"secret", "secret", ""},
		{"top secret", "top_secret", ""},
		{"top_secret", "top_secret", "the routing token spelling"},

		// The arms it did not have, and the reason this row exists.
		{"fouo", "cui", "32 CFR 2002: FOUO is CUI Basic -- P3-225's finding"},
		{"FOUO", "cui", "same, as the client would send it"},
		{"for official use only", "cui", "FOUO written out"},
		{"CONTROLLED_UNCLASSIFIED_INFORMATION", "cui", "the routing token spelling of CUI"},
		{"U", "unclassified", "the one-letter form"},
		{"C", "confidential", "the one-letter form"},
		{"S", "secret", "the one-letter form"},
		{"TS", "top_secret", "the two-letter form"},
		{"TOPSECRET", "top_secret", "the unspaced form"},

		// A marking with a caveat. ParseClassification splits on "//"; the old
		// switch compared the WHOLE string and fell through to unclassified, so
		// anyone whose ceiling carried a caveat silently got the floor.
		{"SECRET//NOFORN", "secret", "a caveat must not lower the level"},
		{"CUI//SP-PRVCY", "cui", "a CUI designator must not lower the level"},
	}

	for _, tc := range cases {
		t.Run(tc.spelling, func(t *testing.T) {
			t.Parallel()
			if got := classificationForMemory(tc.spelling); got != tc.want {
				t.Errorf("classificationForMemory(%q) = %q, want %q%s",
					tc.spelling, got, tc.want, p3225Reason(tc.why))
			}
		})
	}
}

// THE HALF THAT MUST NOT MOVE -- the property that makes this a spelling fix
// rather than a policy change.
//
// For every alias, the tag it resolves to is EXACTLY the tag the full-word
// spelling of the same level already resolved to under the old switch. No alias
// reaches a level its own canonical spelling could not already reach.
func TestP3225_AnAliasGrantsExactlyWhatTheFullSpellingGrants(t *testing.T) {
	t.Parallel()

	aliasOf := map[string]string{
		"U":                                   "unclassified",
		"C":                                   "confidential",
		"S":                                   "secret",
		"TS":                                  "top secret",
		"TOPSECRET":                           "top secret",
		"fouo":                                "cui",
		"for official use only":               "cui",
		"CONTROLLED_UNCLASSIFIED_INFORMATION": "cui",
		"SECRET//NOFORN":                      "secret",
		"CUI//SP-PRVCY":                       "cui",
	}

	for alias, canonical := range aliasOf {
		t.Run(alias, func(t *testing.T) {
			t.Parallel()
			got, want := classificationForMemory(alias), classificationForMemory(canonical)
			if got != want {
				t.Errorf("alias %q resolved to %q but its canonical spelling %q "+
					"resolves to %q -- an alias must grant exactly what the full "+
					"spelling grants, never more", alias, got, canonical, want)
			}
		})
	}
}

// FAIL CLOSED, unchanged. An unrecognised ceiling resolves to the LOWEST tag, so
// an unknown string narrows what memory is reachable rather than widening it.
// P3-88 pinned this through the HTTP handler; this pins the helper itself,
// because the delegation introduced a new way to get it wrong -- an error from
// ParseClassification swallowed into the wrong default.
func TestP3225_AnUnrecognisedCeilingStillFailsClosed(t *testing.T) {
	t.Parallel()

	for _, spelling := range []string{
		"",
		"   ",
		"COSMIC-TOP-BANANA",
		"//NOFORN",
		"secretish",
		"TOP SECRET SQUIRREL",
	} {
		t.Run("["+spelling+"]", func(t *testing.T) {
			t.Parallel()
			if got := classificationForMemory(spelling); got != "unclassified" {
				t.Errorf("classificationForMemory(%q) = %q; an unrecognised "+
					"ceiling must resolve to the LOWEST tag", spelling, got)
			}
		})
	}
}

// The tag set is closed. Delegating to a parser that knows more levels than the
// memory store has tags would be a silent widening if a new parser level ever
// mapped to something the store does not filter on; this asserts the mapping
// stays total and inside the known set.
func TestP3225_TheTagSetIsClosed(t *testing.T) {
	t.Parallel()

	known := map[string]bool{
		"unclassified": true, "cui": true, "confidential": true,
		"secret": true, "top_secret": true,
	}
	for _, level := range []security.ClassificationLevel{
		security.ClassificationUnclassified,
		security.ClassificationCUI,
		security.ClassificationConfidential,
		security.ClassificationSecret,
		security.ClassificationTopSecret,
	} {
		if got := classificationForMemory(level.String()); !known[got] {
			t.Errorf("level %v resolved to tag %q, which the memory store does "+
				"not filter on", level, got)
		}
	}
}

func p3225Reason(why string) string {
	if why == "" {
		return ""
	}
	return " (" + why + ")"
}
