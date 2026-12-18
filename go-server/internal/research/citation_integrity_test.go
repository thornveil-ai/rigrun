// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"regexp"
	"strings"
	"testing"
)

func srcs(ids ...int) []Source {
	out := make([]Source, 0, len(ids))
	for _, id := range ids {
		out = append(out, Source{ID: id, Title: "T", URL: "https://example.test", Domain: "example.test"})
	}
	return out
}

// A citation naming a source that was never gathered is DELETED, not re-pointed
// at a nearby source and not left in place to render as a dead chip.
func TestValidateSectionCitations_DropsUnresolvable(t *testing.T) {
	sec := &GeneratedSection{
		Title:   "Market",
		Content: "The market grew 23% [^cite:3], outpacing projections [^cite:99].",
	}
	validateSectionCitations(sec, srcs(3, 7))

	if strings.Contains(sec.Content, "[^cite:99]") {
		t.Fatalf("unresolvable citation survived: %q", sec.Content)
	}
	if !strings.Contains(sec.Content, "[^cite:3]") {
		t.Fatalf("resolvable citation was removed: %q", sec.Content)
	}
	if sec.DroppedCitations != 1 {
		t.Errorf("DroppedCitations = %d, want 1", sec.DroppedCitations)
	}
	if len(sec.CitationIDs) != 1 || sec.CitationIDs[0] != 3 {
		t.Errorf("CitationIDs = %v, want [3]", sec.CitationIDs)
	}
	if sec.Unsupported {
		t.Error("section with one resolvable citation must not be marked unsupported")
	}
}

// THE ROW: a citation count is never a target. The validation pass must be
// incapable of producing a citation that was not already in the prose and
// resolvable — no quota, no top-up, no synthesis.
func TestValidateSectionCitations_CanOnlyRemove(t *testing.T) {
	cases := []string{
		"No citations at all in this prose.",
		"One [^cite:1] citation.",
		"Invented [^cite:400] [^cite:401] [^cite:402] only.",
		"Mixed [^cite:1] real and [^cite:900] invented [^cite:2].",
		"Template token [^cite:N] left over from the prompt.",
	}
	allowed := srcs(1, 2, 3)
	for _, in := range cases {
		before := map[int]bool{}
		for _, id := range extractCitationIDs(in) {
			before[id] = true
		}
		sec := &GeneratedSection{Title: "S", Content: in}
		validateSectionCitations(sec, allowed)
		for _, id := range sec.CitationIDs {
			if !before[id] {
				t.Errorf("%q: citation %d was SYNTHESISED (not present before validation)", in, id)
			}
			if id != 1 && id != 2 && id != 3 {
				t.Errorf("%q: citation %d does not resolve to a gathered source", in, id)
			}
		}
		if len(sec.CitationIDs) > len(before) {
			t.Errorf("%q: citation count grew %d -> %d", in, len(before), len(sec.CitationIDs))
		}
	}
}

// A section with no sources says so — and its unsourced prose is not rendered.
func TestValidateSectionCitations_UnsupportedWhenNothingResolves(t *testing.T) {
	t.Run("no sources gathered", func(t *testing.T) {
		sec := &GeneratedSection{Title: "Outlook", Content: "Growth will continue."}
		validateSectionCitations(sec, nil)
		if !sec.Unsupported {
			t.Fatal("want Unsupported")
		}
		if !strings.Contains(sec.UnsupportedReason, "No sources were gathered") {
			t.Errorf("reason does not say so: %q", sec.UnsupportedReason)
		}
	})
	t.Run("sources gathered but nothing cited", func(t *testing.T) {
		sec := &GeneratedSection{Title: "Outlook", Content: "Growth will continue."}
		validateSectionCitations(sec, srcs(1, 2))
		if !sec.Unsupported {
			t.Fatal("want Unsupported")
		}
		if !strings.Contains(sec.UnsupportedReason, "none were cited") {
			t.Errorf("reason does not say so: %q", sec.UnsupportedReason)
		}
	})
	t.Run("every citation invented", func(t *testing.T) {
		sec := &GeneratedSection{Title: "Outlook", Content: "Growth [^cite:88] will continue [^cite:91]."}
		validateSectionCitations(sec, srcs(1, 2))
		if !sec.Unsupported {
			t.Fatal("want Unsupported")
		}
		if sec.DroppedCitations != 2 {
			t.Errorf("DroppedCitations = %d, want 2", sec.DroppedCitations)
		}
	})
}

// The model's own refusal text reached the rendered report under a heading
// listed in the Contents. An unsupported section renders a disclosure instead.
func TestAssembleReport_UnsupportedSectionSaysSoAndHidesProse(t *testing.T) {
	refusal := "[No content can be generated for this section as no research findings or " +
		"source material were provided to support the required analytical prose and mandatory citations.]"
	sec := &GeneratedSection{Index: 0, Title: "Regulatory Outlook", Content: refusal}
	validateSectionCitations(sec, nil)

	good := GeneratedSection{Index: 1, Title: "Market", Content: "Grew 23% [^cite:3]."}
	validateSectionCitations(&good, srcs(3))

	report := assembleReport("T", "", []GeneratedSection{*sec, good}, "", "", srcs(3))

	if strings.Contains(report, "No content can be generated") {
		t.Fatalf("model refusal text rendered as report body:\n%s", report)
	}
	if !strings.Contains(report, "## Regulatory Outlook") {
		t.Error("unsupported section heading was silently dropped instead of disclosed")
	}
	if !strings.Contains(report, "**No sources.**") {
		t.Errorf("unsupported section did not say so:\n%s", report)
	}
	if !strings.Contains(report, "Grew 23% [^cite:3].") {
		t.Error("supported section body was lost")
	}
}

// A raw template token from the prompt's own example shipped verbatim into a
// rendered report. It cannot resolve to a source, so it is removed.
func TestPostProcessReport_StripsRawTemplateToken(t *testing.T) {
	in := "...over the next two decades [^cite:N] and beyond [^cite:7]."
	out := postProcessReport(in)
	if strings.Contains(out, "[^cite:N]") {
		t.Fatalf("raw template token survived: %q", out)
	}
	if !strings.Contains(out, "[^cite:7]") {
		t.Fatalf("real citation removed: %q", out)
	}
}

// Seen in a rendered executive summary: a marker opened around other markers
// and never closed. The renderer matched only the inner marker, so the outer
// half showed as literal "[^cite:26, " in front of the chip.
func TestPostProcessReport_FlattensNestedCiteMarkers(t *testing.T) {
	cases := []struct{ name, in, want string }{
		{"unclosed, one inner",
			"efforts [^cite:26, [^cite:23]. While air-source",
			"efforts [^cite:26][^cite:23]. While air-source"},
		{"unclosed, several inner",
			"expenditures [^cite:20, [^cite:12][^cite:19][^cite:73], and so on",
			"expenditures [^cite:20][^cite:12][^cite:19][^cite:73], and so on"},
		{"closed outer bracket",
			"amps [^cite:8, [^cite:2]] today",
			"amps [^cite:8][^cite:2] today"},
		{"prefix repeated inside one bracket",
			"costs [^cite:26, ^cite:23] rise",
			"costs [^cite:26][^cite:23] rise"},
		{"plain list still handled",
			"costs [^cite:100, 112] rise",
			"costs [^cite:100][^cite:112] rise"},
		{"adjacent single markers untouched",
			"costs [^cite:4][^cite:9] rise",
			"costs [^cite:4][^cite:9] rise"},
		{"single marker untouched",
			"costs [^cite:4] rise",
			"costs [^cite:4] rise"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := postProcessReport(c.in); got != c.want {
				t.Fatalf("\n in:   %q\n got:  %q\n want: %q", c.in, got, c.want)
			}
		})
	}
}

// The prompts must not state a citation count. A number in the prompt is the
// quota; the refinement loop was only the second half of the same mechanism.
func TestPrompts_ContainNoCitationQuota(t *testing.T) {
	quota := regexp.MustCompile(`(?i)(target:?\s*\d+\s*[-–]\s*\d+\+?\s*(total\s+)?citations|target\s+\d+\s*[-–]\s*\d+\s+citations|\d+\s*[-–]\s*\d+\+?\s*(total\s+)?citations|citations?\s+minimum|more is better)`)
	prompts := map[string]string{
		"SectionPrompt":             SectionPrompt,
		"ReportPromptWithCitations": ReportPromptWithCitations,
		"ExecSummaryPrompt":         ExecSummaryPrompt,
		"KeyTakeawaysPrompt":        KeyTakeawaysPrompt,
		// SynthesisPrompt was here. It is deleted (P3-171): a zero-caller
		// duplicate of SectionPrompt, so this rule was being enforced against a
		// prompt no model ever received. The remaining four are the prompts
		// that actually reach a model.
	}
	for name, p := range prompts {
		if m := quota.FindString(p); m != "" {
			t.Errorf("%s states a citation quota: %q — a citation count is never a target", name, m)
		}
	}
	if !strings.Contains(SectionPrompt, "NO citation quota") {
		t.Error("SectionPrompt does not tell the model there is no quota")
	}
}

// stripUnresolvableCitations is the only citation-mutating primitive on the
// server, and it must be removal-only for any input.
func TestStripUnresolvableCitations_RemovalOnly(t *testing.T) {
	allowed := map[int]bool{5: true}
	for _, in := range []string{
		"", "no markers", "[^cite:5]", "[^cite:6]", "[^cite:5][^cite:6]",
		"[^cite:]", "[^cite:N]", "a [^cite:6] b [^cite:5] c",
	} {
		out, dropped := stripUnresolvableCitations(in, allowed)
		got := extractCitationIDs(out)
		for _, id := range got {
			if !allowed[id] {
				t.Errorf("%q -> %q: kept unresolvable id %d", in, out, id)
			}
		}
		if dropped < 0 {
			t.Errorf("%q: negative dropped count", in)
		}
		if strings.Count(out, "[^cite:") > strings.Count(in, "[^cite:") {
			t.Errorf("%q -> %q: markers were ADDED", in, out)
		}
	}
}
