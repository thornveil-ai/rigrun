// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import "testing"

// TestParseClassification_Underscore is the regression for the AC-4 fail-open:
// "TOP_SECRET" (the canonical routing token) previously failed to parse and
// callers that swallowed the error treated it as UNCLASSIFIED (cloud-eligible).
func TestParseClassification_Underscore(t *testing.T) {
	cases := map[string]ClassificationLevel{
		"TOP_SECRET":                          ClassificationTopSecret,
		"TOP SECRET":                          ClassificationTopSecret,
		"top_secret":                          ClassificationTopSecret,
		"CONTROLLED_UNCLASSIFIED_INFORMATION": ClassificationCUI,
		"CUI":                                 ClassificationCUI,
		"SECRET":                              ClassificationSecret,
		"UNCLASSIFIED":                        ClassificationUnclassified,
	}
	for in, want := range cases {
		c, err := ParseClassification(in)
		if err != nil {
			t.Errorf("ParseClassification(%q) errored: %v", in, err)
			continue
		}
		if c.Level != want {
			t.Errorf("ParseClassification(%q).Level = %v, want %v", in, c.Level, want)
		}
	}
}
