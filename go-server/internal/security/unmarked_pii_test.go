// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// P0-89: the detector's vocabulary was markings only, and it structurally
// could not have been anything else.

package security

import (
	"strings"
	"testing"
)

// TestNormalizersDestroyDigits is the constraint the whole fix is shaped
// around, stated once so nobody has to rediscover it.
//
// Both normalizers replace digits with the letters they resemble, to defeat
// leetspeak bypasses. That is correct for marker WORDS and fatal for
// identifiers: an SSN reaches a normalized pattern with its digits gone. Any
// future numeric pattern must set MatchRaw, and if this test ever fails it
// means the normalizer changed and that requirement can be revisited.
func TestNormalizersDestroyDigits(t *testing.T) {
	const ssn = "123-45-6789"

	stripped := normalizeForDetection(ssn)
	spaced := normalizeForDetectionPreserveSpaces(ssn)
	t.Logf("normalizeForDetection(%q)              = %q", ssn, stripped)
	t.Logf("normalizeForDetectionPreserveSpaces(%q) = %q", ssn, spaced)

	if strings.Contains(stripped, "123") || strings.Contains(spaced, "123") {
		t.Errorf("the normalizers preserve digits now (%q / %q) -- the MatchRaw "+
			"requirement on identifier patterns can be reviewed", stripped, spaced)
	}
}

// TestDetect_UnmarkedIdentifiers exercises the patterns at the level they live
// at, in both directions.
func TestDetect_UnmarkedIdentifiers(t *testing.T) {
	m := NewSpillageManager()

	hit := func(content, patternName string) bool {
		for _, ev := range m.Detect(content) {
			if ev.PatternName == patternName {
				return true
			}
		}
		return false
	}

	cases := []struct {
		content string
		pattern string
		want    bool
	}{
		{"Employee SSN is 123-45-6789, summarise the record", "US Social Security Number", true},
		{"ssn 123 45 6789 on the form", "US Social Security Number", true},
		{"SSN: 078-05-1120", "US Social Security Number", true},

		{"part code 000-12-3456", "US Social Security Number", false},
		{"reference 912-34-5678", "US Social Security Number", false},
		{"sequence 123-00-4567", "US Social Security Number", false},
		{"serial 123-45-0000", "US Social Security Number", false},
		{"call 703-555-0147", "US Social Security Number", false},
		{"produced 123456789 tokens", "US Social Security Number", false},

		{"charge 4111111111111111", "Payment Card Number", true},
		{"card 378282246310005", "Payment Card Number", true},
		{"order 4111111111111112", "Payment Card Number", false},
		{"invoice 1234567890123456", "Payment Card Number", false},
	}

	for _, tc := range cases {
		if got := hit(tc.content, tc.pattern); got != tc.want {
			t.Errorf("Detect(%q) matched %s = %v, want %v", tc.content, tc.pattern, got, tc.want)
		}
	}
}

// TestDetect_IdentifiersAreCUI: the classification the event carries is what
// the chat handler maps onto a routing tier.
func TestDetect_IdentifiersAreCUI(t *testing.T) {
	m := NewSpillageManager()
	for _, ev := range m.Detect("Employee SSN is 123-45-6789") {
		if ev.PatternName == "US Social Security Number" {
			if ev.Classification != "CUI" {
				t.Errorf("SSN classification = %q, want CUI", ev.Classification)
			}
			return
		}
	}
	t.Fatal("no SSN detection at all")
}

// TestSanitize_RedactsIdentifiers: Sanitize's fuzzy path has no case for these
// and its default builds a pattern from the CLASSIFICATION word -- it would
// hunt for the string "CUI" and leave the number in place.
func TestSanitize_RedactsIdentifiers(t *testing.T) {
	m := NewSpillageManager()
	out := m.Sanitize("Employee SSN is 123-45-6789, summarise the record")
	if strings.Contains(out, "123-45-6789") {
		t.Errorf("Sanitize left the SSN in place: %q", out)
	}
	if !strings.Contains(out, "[REDACTED-CUI]") {
		t.Errorf("Sanitize output = %q, want the SSN replaced with [REDACTED-CUI]", out)
	}
}
