// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"strings"
	"testing"
)

func TestV2_NormalizeBareNumericCitationsConvertsGroupedAndSingleBrackets(t *testing.T) {
	t.Parallel()

	allowed := map[int]bool{
		1:  true,
		39: true,
		41: true,
		42: true,
		48: true,
		52: true,
		61: true,
	}

	input := strings.Join([]string{
		"LFP has high thermal stability [39, 41, 42].",
		"Lattice parameters are 0.4693 um [42].",
		"NMC density is 200-300 Wh/kg [48, 52] and molar ratio matters [61].",
		"Mixed real and bogus [39, 999] plus year [2026] and link [1](https://example.com).",
		"```python",
		"arr = [1, 42]",
		"```",
	}, "\n")

	got := normalizeBareNumericCitations(input, allowed)

	for _, want := range []string{
		"[^cite:39][^cite:41][^cite:42]",
		"0.4693 um [^cite:42].",
		"[^cite:48][^cite:52]",
		"[^cite:61]",
		"Mixed real and bogus [^cite:39]",
		"year [2026]",
		"link [1](https://example.com)",
		"arr = [1, 42]",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("V2: normalized output missing %q.\nGot:\n%s", want, got)
		}
	}
	if strings.Contains(got, "999") {
		t.Errorf("V2: bogus source ID 999 survived normalization:\n%s", got)
	}
}

func TestV2_ValidateSectionCitationsAcceptsNumberedBracketCitations(t *testing.T) {
	t.Parallel()

	sec := &GeneratedSection{
		Index:   1,
		Title:   "Chemical Composition",
		Content: "LFP has high stability [39, 41, 42]. NMC has higher energy density [48, 52].",
	}
	sources := []Source{
		{ID: 39, Title: "S39", URL: "https://example.com/39"},
		{ID: 41, Title: "S41", URL: "https://example.com/41"},
		{ID: 42, Title: "S42", URL: "https://example.com/42"},
		{ID: 48, Title: "S48", URL: "https://example.com/48"},
		{ID: 52, Title: "S52", URL: "https://example.com/52"},
	}

	validateSectionCitations(sec, sources)

	if sec.Unsupported {
		t.Fatalf("V2: section with valid numbered citations [39, 41, 42] and [48, 52] was marked Unsupported: %s", sec.UnsupportedReason)
	}
	if len(sec.CitationIDs) != 5 {
		t.Fatalf("V2: CitationIDs = %v (len %d), want 5", sec.CitationIDs, len(sec.CitationIDs))
	}
	if !strings.Contains(sec.Content, "[^cite:39]") || !strings.Contains(sec.Content, "[^cite:52]") {
		t.Errorf("V2: expected [^cite:N] markers in normalized section content, got:\n%s", sec.Content)
	}
}
