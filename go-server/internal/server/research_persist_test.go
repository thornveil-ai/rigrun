// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/research"
)

// P3-89 / P3-171.
//
// persistResearchMessage wrote twelve fields and dropped nine the desktop's
// researchStore.hydrateFromMessageMetadata explicitly looks for, so reopening a
// research conversation after a restart lost the sub-agent cards, the wave
// breakdown, the digests, the domain chart and the credibility sort. The
// pipeline computed every one of them.
//
// These assert the METADATA CONTRACT — the exact camelCase keys the client
// reads. A rename on either side breaks the reload silently: the hydrate falls
// back to existing state on a missing key, so a dropped field looks like an
// empty panel and never like an error.

func fullTestReport() *research.Report {
	return &research.Report{
		Title:       "Fusion power in 2026",
		Content:     "# Report\n\nBody [^cite:1].",
		TotalTime:   95 * time.Second,
		QueryCount:  31,
		SourceCount: 3,
		Sources: []research.Source{
			{ID: 1, Title: "A", URL: "https://a.example/1", Domain: "a.example"},
			{ID: 2, Title: "B", URL: "https://b.example/2", Domain: "b.example"},
			{ID: 3, Title: "C", URL: "https://a.example/3", Domain: "a.example"},
		},
		Digests: []research.Digest{
			{SubTopicIndex: 0, Name: "Physics", Summary: "s0", SourceCount: 2},
			{SubTopicIndex: 1, Name: "Funding", Summary: "s1", SourceCount: 1},
		},
		Plan: &research.ResearchPlan{
			Title: "Fusion power in 2026",
			SubTopics: []research.SubTopic{
				{Name: "Physics", Queries: []string{"q1", "q2"}},
				{Name: "Funding", Queries: []string{"q3"}},
			},
		},
		Waves: []research.WaveSummary{
			{WaveNumber: 1, Reason: "initial", SourcesAdded: 2, TotalSources: 2},
			{WaveNumber: 2, Reason: "gaps_detected", SourcesAdded: 1, TotalSources: 3},
		},
		Credibilities: []research.SourceCredibility{
			{URL: "https://a.example/1", Domain: "a.example", OverallScore: 0.8},
		},
		FollowUps: []research.FollowUpQuestion{
			{Question: "What next?", Rationale: "because", Depth: "standard"},
		},
		Verification:       &research.Verification{Confidence: 0.81, Supported: 9, Flagged: 1},
		VerificationStatus: research.VerificationStatusCompleted,
	}
}

// TestBuildResearchMetadata_CarriesEveryFieldTheClientHydrates is the whole
// row. Each key below is read by name in
// researchStore.hydrateFromMessageMetadata; the nine marked P3-89 were the ones
// that were not being written.
func TestBuildResearchMetadata_CarriesEveryFieldTheClientHydrates(t *testing.T) {
	t.Parallel()

	meta := buildResearchMetadata("resp_1", "fusion?", fullTestReport())

	for _, key := range []string{
		"phase", "query", "title", "reportMarkdown", "pdfUrl", "responseId",
		"totalSources", "totalQueries", "elapsedSeconds", "sources",
		// P3-89: the nine that were dropped.
		"followUpQuestions", "sourceCredibility", "digests", "subTopics",
		"waves", "domainCounts", "queriesCompleted", "plan",
		// P3-171.
		"verificationStatus",
	} {
		if _, ok := meta[key]; !ok {
			t.Errorf("metadata.research is missing %q — researchStore.hydrateFromMessageMetadata reads that key by name, so a reloaded conversation loses it silently", key)
		}
	}
}

// The nested shapes must match what the LIVE SSE path stores, or a reloaded
// card and a live one disagree about the same run.
func TestBuildResearchMetadata_NestedShapesMatchTheLivePath(t *testing.T) {
	t.Parallel()

	meta := buildResearchMetadata("resp_1", "fusion?", fullTestReport())
	raw, err := json.Marshal(meta)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var got map[string]json.RawMessage
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}

	var digests []struct {
		AgentIndex  int    `json:"agentIndex"`
		Name        string `json:"name"`
		Summary     string `json:"summary"`
		SourceCount int    `json:"sourceCount"`
	}
	if err := json.Unmarshal(got["digests"], &digests); err != nil {
		t.Fatalf("digests: %v", err)
	}
	if len(digests) != 2 || digests[1].Name != "Funding" || digests[1].SourceCount != 1 {
		t.Errorf("digests did not round-trip into the client shape: %+v", digests)
	}

	var subTopics []struct {
		AgentIndex int    `json:"agentIndex"`
		Name       string `json:"name"`
		Status     string `json:"status"`
	}
	if err := json.Unmarshal(got["subTopics"], &subTopics); err != nil {
		t.Fatalf("subTopics: %v", err)
	}
	if len(subTopics) != 2 || subTopics[0].Status != "complete" {
		t.Errorf("subTopics on a FINISHED report must all be complete: %+v", subTopics)
	}

	var waves []struct {
		WaveNumber   int    `json:"waveNumber"`
		Reason       string `json:"reason"`
		SourcesAdded int    `json:"sourcesAdded"`
		TotalSources int    `json:"totalSources"`
	}
	if err := json.Unmarshal(got["waves"], &waves); err != nil {
		t.Fatalf("waves: %v", err)
	}
	if len(waves) != 2 || waves[1].Reason != "gaps_detected" || waves[1].TotalSources != 3 {
		t.Errorf("waves did not round-trip into the client shape: %+v", waves)
	}

	var domainCounts map[string]int
	if err := json.Unmarshal(got["domainCounts"], &domainCounts); err != nil {
		t.Fatalf("domainCounts: %v", err)
	}
	// Derived the same way the client derives it on the live path.
	if domainCounts["a.example"] != 2 || domainCounts["b.example"] != 1 {
		t.Errorf("domainCounts = %v, want a.example:2 b.example:1", domainCounts)
	}

	var plan struct {
		Title     string `json:"title"`
		SubTopics []struct {
			Name       string   `json:"name"`
			Queries    []string `json:"queries"`
			AgentIndex int      `json:"agentIndex"`
		} `json:"subTopics"`
		TotalQueries int `json:"totalQueries"`
	}
	if err := json.Unmarshal(got["plan"], &plan); err != nil {
		t.Fatalf("plan: %v", err)
	}
	if plan.TotalQueries != 3 || len(plan.SubTopics) != 2 || plan.SubTopics[1].AgentIndex != 1 {
		t.Errorf("plan did not round-trip into the client shape: %+v", plan)
	}
}

// TestBuildResearchMetadata_VerificationStatusIsAlwaysPresent is P3-171(2).
//
// A nil Verification is what BOTH "the audit failed" and "no audit ran" look
// like, and the client rendered one generic badge for both. The status key must
// therefore survive precisely the case where there is no verdict to attach it
// to — which is the case the old code omitted.
func TestBuildResearchMetadata_VerificationStatusIsAlwaysPresent(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name   string
		report *research.Report
		want   string
	}{
		{
			name:   "audit ran",
			report: &research.Report{Verification: &research.Verification{Confidence: 0.9}, VerificationStatus: research.VerificationStatusCompleted},
			want:   research.VerificationStatusCompleted,
		},
		{
			name:   "audit attempted and FAILED",
			report: &research.Report{VerificationStatus: research.VerificationStatusFailed},
			want:   research.VerificationStatusFailed,
		},
		{
			name:   "audit never attempted",
			report: &research.Report{VerificationStatus: research.VerificationStatusNotAttempted},
			want:   research.VerificationStatusNotAttempted,
		},
		{
			// A report written before the pipeline set the field at all.
			// Unknown must not be reported as a failure.
			name:   "status unset, no verdict",
			report: &research.Report{},
			want:   research.VerificationStatusNotAttempted,
		},
		{
			name:   "status unset, verdict present",
			report: &research.Report{Verification: &research.Verification{Confidence: 0.5}},
			want:   research.VerificationStatusCompleted,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			meta := buildResearchMetadata("resp", "q", tc.report)
			got, ok := meta["verificationStatus"].(string)
			if !ok {
				t.Fatalf("verificationStatus absent or not a string: %#v", meta["verificationStatus"])
			}
			if got != tc.want {
				t.Errorf("verificationStatus = %q, want %q", got, tc.want)
			}
			if got == research.VerificationStatusFailed {
				if _, hasVerdict := meta["verification"]; hasVerdict {
					t.Error("a FAILED audit must not also ship a verdict")
				}
			}
		})
	}
}

// A field the pipeline did not produce is OMITTED, not written empty.
// hydrateFromMessageMetadata falls back to existing state on a missing key, so
// an empty array is an assertion that there were none — a different claim.
func TestBuildResearchMetadata_OmitsWhatThePipelineDidNotProduce(t *testing.T) {
	t.Parallel()

	meta := buildResearchMetadata("resp", "q", &research.Report{Title: "bare", Content: "x"})

	for _, key := range []string{"digests", "subTopics", "waves", "domainCounts", "sourceCredibility", "followUpQuestions", "plan", "strategy", "verification"} {
		if _, present := meta[key]; present {
			t.Errorf("%q is present on a report that produced none; write nothing rather than an empty container", key)
		}
	}
	// ...except the status, which is a claim about the report and is always made.
	if _, present := meta["verificationStatus"]; !present {
		t.Error("verificationStatus must be present even on a bare report")
	}
}
