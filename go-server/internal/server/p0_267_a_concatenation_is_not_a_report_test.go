// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/research"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-267 -- A DEGRADED ARTEFACT MUST SAY IT IS DEGRADED.
// FINISH.md P0-405 -- and this is the branch its fix did not reach.
//
// THE HOLE, found in wave 68 by re-measuring a row that was believed closed.
//
// P0-470 built the signal P0-405 demanded: `SectionsFailed`, `SynthesisStatus`,
// three chat sentences and a `SynthesisNotice` in the renderer. All of it is
// real and all of it is driven. But `SynthesisStatus` is computed from SECTION
// outcomes only (research/types.go SectionOutcome), and the research pipeline
// has a SECOND way to produce a document that is not a synthesised report:
//
//	reportContent, err := p.generateReportWithCitations(...)
//	if err != nil {
//	    reportContent = p.fallbackReport(reportTitle, allDigests)
//	}
//
// `fallbackReport` concatenates the section digests. It is at least real
// gathered text -- that is why it is not P0-238's invention defect -- but it is
// not an analysis, and NOTHING downstream could tell. A run in which every
// section summarised perfectly and only the REPORT MODEL failed produced:
//
//	synthesis_status: "complete"     <- every section succeeded, and they did
//	SynthesisNotice:  renders null   <- it only reacts to none/partial
//	chat sentence:    "Click the report panel on the right to read the full
//	                   analysis."    <- the exact sentence P0-405 is about
//
// So the row that says a report must be distinguishable from a non-report BY A
// SIGNAL was satisfied on one branch and not on the other, and the branch it
// missed is the one the repo's standing rule speaks to directly: "there should
// be no hardcoded fallbacks to any function fully working or error". The
// fallback is kept -- concatenated digests are more use to a reader than a
// deleted run -- and it is now LABELLED, which is the other honest option
// P0-267 named.
//
// THE SIGNAL IS STILL NOT THE PROSE. `fallbackReport`'s output is assembled by
// the server and would be trivially greppable, and that is precisely the trap
// P0-470 refused: a renderer that recognises a degraded report by its text is
// one template change away from silence. The signal is the pipeline's own
// `err`, carried on the report as `SynthesisFallback`, exactly as the section
// outcome is carried.
// ---------------------------------------------------------------------------

func p0267Report(fallback bool, statuses ...string) *research.Report {
	digests := make([]research.Digest, 0, len(statuses))
	for i, st := range statuses {
		digests = append(digests, research.Digest{
			SubTopicIndex: i,
			Name:          "Section " + string(rune('A'+i)),
			Summary:       "A real summary of this section.",
			SourceCount:   40,
			Status:        st,
		})
	}
	return &research.Report{
		Title:             "Counter-UAS effector integration",
		Content:           "## Counter-UAS effector integration\n\n### Section A\n\nA real summary of this section.",
		SourceCount:       212,
		QueryCount:        24,
		TotalTime:         9*time.Minute + 3*time.Second,
		Digests:           digests,
		SynthesisFallback: fallback,
	}
}

// THE DEFECT ITSELF. Every section summarised; the report model failed; the
// document is a concatenation. That is not "complete".
func TestP0267_AConcatenatedReportIsNotReportedAsComplete(t *testing.T) {
	ok := research.SectionStatusSummarized

	r := p0267Report(true, ok, ok, ok)
	if got := r.SynthesisStatus(); got != research.SynthesisStatusFallback {
		t.Fatalf("SynthesisStatus() = %q for a report the REPORT MODEL failed to write; "+
			"want %q. Every section succeeded, so the section outcome alone says "+
			"'complete' -- which is how a concatenation of digests shipped under "+
			"'read the full analysis'.", got, research.SynthesisStatusFallback)
	}
}

// The ordering between the two independent degradations, stated once so it
// cannot drift. A run with NO summarised section is `none` whatever the report
// model did: there was nothing to concatenate either, and "built over nothing"
// is the stronger and more useful warning.
func TestP0267_TheStrongerDegradationWins(t *testing.T) {
	ok := research.SectionStatusSummarized
	f := research.SectionStatusFailed

	cases := []struct {
		name     string
		fallback bool
		statuses []string
		want     string
	}{
		{"nothing wrong", false, []string{ok, ok}, research.SynthesisStatusComplete},
		{"only the report model failed", true, []string{ok, ok}, research.SynthesisStatusFallback},
		{"some sections failed", false, []string{ok, f}, research.SynthesisStatusPartial},
		{"some sections failed AND the report model failed", true, []string{ok, f}, research.SynthesisStatusFallback},
		{"every section failed", false, []string{f, f}, research.SynthesisStatusNone},
		{"every section failed AND the report model failed", true, []string{f, f}, research.SynthesisStatusNone},
		// A report with no sectioned pipeline behind it at all. The fallback
		// flag is still the honest answer when it is set: the model errored.
		{"no digests, no fallback", false, nil, research.SynthesisStatusComplete},
		{"no digests, fallback", true, nil, research.SynthesisStatusFallback},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := p0267Report(tc.fallback, tc.statuses...).SynthesisStatus(); got != tc.want {
				t.Errorf("SynthesisStatus() = %q, want %q", got, tc.want)
			}
		})
	}
}

// THE SENTENCE THE USER READS. P0-405's whole subject: the chat message must
// not offer "the full analysis" for a document that is not one.
func TestP0267_TheChatMessageDoesNotOfferAnAnalysisItDoesNotHave(t *testing.T) {
	ok := research.SectionStatusSummarized
	got := researchChatSummary(p0267Report(true, ok, ok, ok), "9m 03s")

	if strings.Contains(got, "read the full analysis") {
		t.Fatalf("the chat message offers 'the full analysis' for a report the model never "+
			"wrote:\n  %s", got)
	}
	// It must still say what the run DID produce -- the sources are real and
	// they are what the nine minutes bought. A warning that erases the result
	// is its own kind of wrong (P3-494).
	if !strings.Contains(got, "212 sources") {
		t.Fatalf("the chat message dropped the source count, which is real:\n  %s", got)
	}
	for _, want := range []string{"could not be written", "section summaries"} {
		if !strings.Contains(got, want) {
			t.Fatalf("the chat message does not say WHAT is degraded (missing %q):\n  %s", want, got)
		}
	}
}

// The signal reaches the persisted metadata, so a panel rehydrated after a
// restart makes the same claim as the live one. This is P0-470's own argument
// for `synthesisStatus` always travelling, applied to the value it lacked.
func TestP0267_TheFallbackSignalSurvivesAReload(t *testing.T) {
	ok := research.SectionStatusSummarized
	meta := buildResearchMetadata("resp_fallback", "counter-uas",
		p0267Report(true, ok, ok, ok))

	if got := meta["synthesisStatus"]; got != research.SynthesisStatusFallback {
		t.Fatalf("persisted metadata synthesisStatus = %v, want %q -- a reloaded report "+
			"would render as a finished one", got, research.SynthesisStatusFallback)
	}
	// The counts still describe the sections truthfully: they DID succeed.
	// Reporting them as failures to force a warning would be a fabricated
	// measurement, which is the defect one level up.
	if got := meta["sectionsFailed"]; got != 0 {
		t.Fatalf("metadata sectionsFailed = %v, want 0 -- the sections succeeded; it is the "+
			"report model that did not, and the two must not be conflated", got)
	}
}

// THE RULE, pinned as source. Nothing may recognise the degraded document by
// reading it.
func TestP0267_TheFallbackIsNotDetectedByItsProse(t *testing.T) {
	ok := research.SectionStatusSummarized

	// A genuine, model-written report whose text happens to look exactly like
	// the concatenation: headings and section summaries, because that is what
	// a good report about the same sections also contains.
	r := p0267Report(false, ok, ok)
	r.Content = "## Counter-UAS effector integration\n\n### Section A\n\nA real summary of this section.\n\n" +
		"### Section B\n\nA real summary of this section."

	if got := r.SynthesisStatus(); got != research.SynthesisStatusComplete {
		t.Fatalf("a model-written report was classified as %q because its TEXT resembles a "+
			"concatenation -- the signal must come from the pipeline's err, not the prose", got)
	}
	if strings.Contains(researchChatSummary(r, "2m 00s"), "could not be written") {
		t.Fatal("a healthy report was given the degraded sentence")
	}
}
