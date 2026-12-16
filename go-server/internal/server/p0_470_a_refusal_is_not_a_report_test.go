// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/research"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-470 -- THE PRODUCT PRESENTED A MODEL'S REFUSAL AS A FINISHED
// REPORT, WITH A SOURCE COUNT ON TOP OF IT.
//
// 52A, packaged build `d1fb034`, a real 296-source / 13m 42s run. All six
// section summaries failed. The report model was handed six copies of "Summary
// generation failed." and refused, correctly:
//
//	"I cannot fulfill this request because the 'Research Findings' provided do
//	 not contain any information. Every section in your input contains the error
//	 message: 'Summary generation failed.'"
//
// The product put that under the heading "Research Report", labelled it
// "296 sources cited", and wrote into the chat transcript:
//
//	"...found 296 sources across 30 search queries in 13m 42s. Click the report
//	 panel on the right to read the full analysis."
//
// Reproduced at 237 sources. The upstream summariser failure is one defect.
// THIS is the second and independent one: the product's willingness to frame a
// refusal as a deliverable.
//
// WHAT THIS FILE PINS. Not the refusal text -- deliberately. Detecting a
// refusal by matching apology text is a hardcoded fallback: English-only in a
// product shipping en/es/ar/ja/ko, model-dependent, and wrong on a genuine
// report whose subject is refusals. The honest signal is the summariser's own
// `err`, which the pipeline holds, and these tests assert it is carried from
// there to every surface a user reads.
// ---------------------------------------------------------------------------

func reportWithSections(statuses ...string) *research.Report {
	digests := make([]research.Digest, 0, len(statuses))
	for i, st := range statuses {
		summary := "A real summary of this section."
		if st == research.SectionStatusFailed {
			summary = "Summary generation failed."
		}
		digests = append(digests, research.Digest{
			SubTopicIndex: i,
			Name:          "Section " + string(rune('A'+i)),
			Summary:       summary,
			SourceCount:   50,
			Status:        st,
		})
	}
	return &research.Report{
		Title:       "Thermal Infrared Small Object Detection for Drones",
		Content:     "I cannot fulfill this request because the 'Research Findings' provided do not contain any information.",
		SourceCount: 296,
		QueryCount:  30,
		TotalTime:   13*time.Minute + 42*time.Second,
		Digests:     digests,
	}
}

func TestP0470_SynthesisStatusIsComputedFromTheSummarisersError(t *testing.T) {
	f := research.SectionStatusFailed
	ok := research.SectionStatusSummarized

	cases := []struct {
		name       string
		statuses   []string
		wantStatus string
		wantFailed int
	}{
		{"52A's run: six of six failed", []string{f, f, f, f, f, f}, research.SynthesisStatusNone, 6},
		{"four of six failed", []string{ok, f, f, f, f, ok}, research.SynthesisStatusPartial, 4},
		{"none failed", []string{ok, ok, ok}, research.SynthesisStatusComplete, 0},
		// A report with no digests did not come from the sectioned pipeline.
		// Inventing a warning for it would be its own false claim.
		{"no sections at all", nil, research.SynthesisStatusComplete, 0},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := reportWithSections(tc.statuses...)
			total, failed := r.SectionOutcome()
			if got := r.SynthesisStatus(); got != tc.wantStatus {
				t.Fatalf("SynthesisStatus() = %q, want %q (total=%d failed=%d)",
					got, tc.wantStatus, total, failed)
			}
			if failed != tc.wantFailed {
				t.Fatalf("failed sections = %d, want %d", failed, tc.wantFailed)
			}
		})
	}
}

// THE CENTRAL ASSERTION. The sentence a skimming user reads first must not
// invite them to read an analysis that does not exist.
func TestP0470_TheChatSentenceDoesNotOfferAnAnalysisThatWasNeverWritten(t *testing.T) {
	f := research.SectionStatusFailed

	allFailed := researchChatSummary(reportWithSections(f, f, f, f, f, f), "13m 42s")

	if strings.Contains(allFailed, "read the full analysis") {
		t.Fatalf("THE DEFECT IS LIVE: a run with 0 of 6 sections summarised still invites the user "+
			"to read the full analysis.\ngot: %s", allFailed)
	}
	// It must still report the real work. 296 sources took thirteen minutes and
	// they exist; refusing to mention them would be the opposite error.
	for _, want := range []string{"296 sources", "None of the 6 sections could be summarised"} {
		if !strings.Contains(allFailed, want) {
			t.Fatalf("summary is missing %q.\ngot: %s", want, allFailed)
		}
	}

	ok := research.SectionStatusSummarized
	partial := researchChatSummary(reportWithSections(ok, ok, f, f, ok, ok), "13m 42s")
	if strings.Contains(partial, "read the full analysis") {
		t.Fatalf("a partial run still offers 'the full analysis'.\ngot: %s", partial)
	}
	if !strings.Contains(partial, "2 of 6 sections could not be summarised") {
		t.Fatalf("a partial run does not say how much is missing.\ngot: %s", partial)
	}

	// The good path is unchanged. A regression here would be a product that
	// warns about every report, which is a warning nobody reads (P3-215).
	good := researchChatSummary(reportWithSections(ok, ok, ok), "13m 42s")
	if !strings.Contains(good, "Click the report panel on the right to read the full analysis.") {
		t.Fatalf("a fully-summarised run lost its ordinary sentence.\ngot: %s", good)
	}
	if strings.Contains(good, "could not be summarised") {
		t.Fatalf("a fully-summarised run grew a warning it has no basis for.\ngot: %s", good)
	}
}

// The RELOAD path. P3-89's lesson was that the SSE payload and the persisted
// metadata are two different serialisers and the second one silently dropped
// nine fields. A warning that only survives while the stream is connected is a
// warning that vanishes on restart -- which is when a user is most likely to be
// reading an old report cold.
func TestP0470_ThePersistedMetadataCarriesTheSectionOutcome(t *testing.T) {
	f := research.SectionStatusFailed
	meta := buildResearchMetadata("resp_p0470", "thermal drones", reportWithSections(f, f, f, f, f, f))

	if got := meta["synthesisStatus"]; got != research.SynthesisStatusNone {
		t.Fatalf("metadata synthesisStatus = %v, want %q", got, research.SynthesisStatusNone)
	}
	if got := meta["sectionsTotal"]; got != 6 {
		t.Fatalf("metadata sectionsTotal = %v, want 6", got)
	}
	if got := meta["sectionsFailed"]; got != 6 {
		t.Fatalf("metadata sectionsFailed = %v, want 6", got)
	}

	// The key must be present on the GOOD path too. A key that appears only
	// when something is wrong is a key the client's hydrate falls back past --
	// P3-171's exact argument for verificationStatus, one field over.
	good := buildResearchMetadata("resp_ok", "thermal drones",
		reportWithSections(research.SectionStatusSummarized, research.SectionStatusSummarized))
	if _, present := good["synthesisStatus"]; !present {
		t.Fatal("synthesisStatus is absent from a healthy report's metadata, so a client cannot " +
			"distinguish 'this report is fine' from 'this report predates the field'")
	}
}

// The sub-agent cards. This serialiser wrote the LITERAL string "complete" for
// every sub-topic, on the argument -- stated in its own doc comment -- that "a
// finished report's sub-topics are the digests, all complete".
func TestP0470_SubTopicStatusIsNotAssertedToBeComplete(t *testing.T) {
	digests := []research.Digest{
		{SubTopicIndex: 0, Name: "A", Status: research.SectionStatusSummarized},
		{SubTopicIndex: 1, Name: "B", Status: research.SectionStatusFailed},
		{SubTopicIndex: 2, Name: "C", Status: research.SectionStatusNoSources},
		// No status at all: a report persisted before P0-470. It must NOT
		// retroactively grow a warning the server cannot substantiate.
		{SubTopicIndex: 3, Name: "D"},
	}
	out := researchSubTopicsForClient(digests)
	want := []string{"complete", "failed", "no_sources", "complete"}
	for i, w := range want {
		if got := out[i]["status"]; got != w {
			t.Fatalf("sub-topic %d status = %v, want %q", i, got, w)
		}
	}

	// The digest serialiser carries the same fact, so the client never has to
	// read `summary` to learn it.
	dOut := researchDigestsForClient(digests)
	if got := dOut[1]["status"]; got != research.SectionStatusFailed {
		t.Fatalf("digest 1 status = %v, want %q", got, research.SectionStatusFailed)
	}
}

// THE RULE ITSELF, pinned as source. A future agent reaching for a regex over
// the report text will find this test first.
func TestP0470_NothingDetectsARefusalByMatchingApologyText(t *testing.T) {
	// A perfectly good report that happens to be ABOUT refusals. Under text
	// matching this would be flagged; under the section outcome it is not.
	ok := research.SectionStatusSummarized
	r := reportWithSections(ok, ok, ok)
	r.Content = "## When models refuse\n\nA model may answer \"I cannot fulfill this request\" " +
		"when its context is empty [1]. This report examines that behaviour."

	if r.SynthesisStatus() != research.SynthesisStatusComplete {
		t.Fatalf("a genuine report ABOUT refusals was classified as %q -- which is what "+
			"apology-text matching would do, and is why the signal comes from the summariser's err",
			r.SynthesisStatus())
	}
	if strings.Contains(researchChatSummary(r, "1m 00s"), "could not be summarised") {
		t.Fatal("the chat sentence warned about a report whose sections all succeeded")
	}
}


// ---------------------------------------------------------------------------
// THE JOIN, pinned separately from the function -- and this test exists
// BECAUSE THE FIRST FALSIFICATION PASS CAUGHT ME.
//
// F1 of my own falsification restored the old unconditional sentence AT THE
// CALL SITE and left `researchChatSummary` intact. Every test above went on
// passing: they call the function directly, so they certify a function the
// handler no longer uses. That is this repo's signature defect -- a fully built
// half with no caller -- reproduced inside the test written to prevent it.
//
// Driving the whole SSE handler for one sentence is not worth its cost, so this
// is the P3-361 shape instead: a text assertion over the module's own source,
// which fails the moment the assumption it encodes expires.
// ---------------------------------------------------------------------------

func TestP0470_TheHandlerActuallyCallsResearchChatSummary(t *testing.T) {
	src, err := os.ReadFile("research_handlers.go")
	if err != nil {
		// WAVES.md three exit codes: an instrument that cannot find its subject
		// says COULD NOT CHECK rather than passing.
		t.Fatalf("COULD NOT CHECK: cannot read research_handlers.go: %v", err)
	}
	text := string(src)

	if !strings.Contains(text, "summary := researchChatSummary(result.report, prettyElapsed)") {
		t.Fatal("THE JOIN IS BROKEN: research_handlers.go no longer builds the chat message " +
			"through researchChatSummary. The tests above still pass, because they call that " +
			"function directly -- which is exactly the unjoined-halves defect this ledger keeps " +
			"finding. Whatever builds the summary now must make the same three-way distinction.")
	}

	// The old sentence may exist in exactly ONE place: researchChatSummary's
	// own default branch. A second copy anywhere is a second author of the
	// claim, and the two will diverge.
	const phrase = "read the full analysis"
	fnStart := strings.Index(text, "func researchChatSummary(")
	if fnStart < 0 {
		t.Fatalf("COULD NOT CHECK: researchChatSummary is not declared in this file")
	}
	fnEnd := strings.Index(text[fnStart:], "\n}\n")
	if fnEnd < 0 {
		t.Fatalf("COULD NOT CHECK: could not find the end of researchChatSummary")
	}
	fnEnd += fnStart

	// AUDIT THE GATE BEFORE TRUSTING IT (WAVES.md: "a gate that just started
	// seeing more is not yet a gate that sees correctly"). The first run of
	// this check reported 3 occurrences and 1 inside the function -- and the
	// two extras were COMMENT PROSE: P0-238's comment quoting the old sentence,
	// and researchChatSummary's own doc comment quoting the incident. Both are
	// documentation of the defect, which is the opposite of the defect. Only
	// CODE lines are counted.
	occurrences := countInCode(text, phrase)
	inFn := countInCode(text[fnStart:fnEnd], phrase)
	if occurrences != inFn {
		t.Fatalf("%q appears %d time(s) in research_handlers.go and only %d of them are inside "+
			"researchChatSummary. Every copy outside it is a place that can offer an analysis "+
			"without consulting the section outcome -- which is the P0-470 defect.",
			phrase, occurrences, inFn)
	}
}

// countInCode counts occurrences of phrase outside line comments. Crude by
// design: it is checking for a duplicated user-facing STRING, and every such
// string in this file is on a non-comment line.
func countInCode(text, phrase string) int {
	n := 0
	for _, line := range strings.Split(text, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		n += strings.Count(line, phrase)
	}
	return n
}
