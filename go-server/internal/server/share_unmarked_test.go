// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import "testing"

// FINISH.md P0-124 — an unmarked conversation must not be publicly shareable.
//
// isClassificationBlocked was a denylist: it named the markings that block and
// returned false for everything else. So "" — a conversation with no recorded
// marking — passed the share gate and could be published to a public URL.
//
// 33B is what made this reachable and therefore visible. Its export gate refuses
// an unmarked conversation with 403 classification_unknown and deliberately does
// NOT backfill "unclassified" on read, because inventing a marking nobody chose
// is the defect it was removing from import_handler.go. That left conversations
// which refuse to export but share fine — share being the last egress path in
// the product that read "unknown" as "safe".
//
// The table below is the whole point: every case that is not exactly
// "unclassified" must block, including the ones nobody has thought of yet.
func TestShareGateBlocksEverythingItDoesNotRecognise(t *testing.T) {
	cases := []struct {
		name           string
		classification string
		wantBlocked    bool
	}{
		// The only shareable marking.
		{"unclassified", "unclassified", false},
		{"unclassified uppercase", "UNCLASSIFIED", false},
		{"unclassified padded", "  unclassified  ", false},

		// The regression this test exists for.
		{"EMPTY — no marking recorded", "", true},
		{"whitespace only", "   ", true},

		// Markings the old denylist named. Still blocked.
		{"cui", "cui", true},
		{"confidential", "confidential", true},
		{"secret", "secret", true},
		{"top_secret", "top_secret", true},
		{"classified", "classified", true},
		{"secret uppercase", "SECRET", true},

		// Markings the old denylist did NOT name, which it therefore permitted.
		// FOUO is the sharpest. When this test was written it was a level the
		// TypeScript enum had and Go's ValidClassifications did not (P3-158),
		// with the client mapping it onto CONFIDENTIAL (P0-99) -- and under a
		// denylist it published. P0-99 has since made "fouo" a first-class
		// member of Go's enum, which is precisely why the allowlist shape
		// matters: a level gaining recognition elsewhere in the product must
		// not gain the right to be published here as a side effect. Adding a
		// shareable level is still a deliberate edit to the switch above.
		{"fouo", "fouo", true},
		{"noforn", "noforn", true},
		{"typo — secrett", "secrett", true},
		{"future level nobody has added here yet", "restricted", true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := isClassificationBlocked(tc.classification)
			if got != tc.wantBlocked {
				t.Fatalf("isClassificationBlocked(%q) = %v, want %v\n"+
					"a marking that is not exactly \"unclassified\" must block sharing; "+
					"permitting by default is how an unmarked conversation became publishable",
					tc.classification, got, tc.wantBlocked)
			}
		})
	}
}
