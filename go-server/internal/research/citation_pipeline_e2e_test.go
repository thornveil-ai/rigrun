// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// FINISH.md P0-93, end to end through the REAL report path.
//
// generateReportMultiPass is what produced the audited report. This test drives
// it with an injected model (Pipeline.Chat) scripted to reproduce, verbatim, the
// three artefacts the auditor found:
//
//  1. a section whose entire body is the model's own refusal, describing the
//     quota prompt to the user under a heading listed in the Contents;
//  2. a section written with no sourcing at all, whose citations name source ids
//     that were never gathered;
//  3. a raw template token, "[^cite:N]", shipped verbatim into the prose.
//
// The assertion is the row's remediation: a citation count is never a target, so
// nothing may be added; and a section with no sources says so.
func TestMultiPass_NeverManufacturesCitations(t *testing.T) {
	const refusal = "[No content can be generated for this section as no research findings or " +
		"source material were provided to support the required analytical prose and mandatory citations.]"

	outlineJSON := `{"sections":[
		{"title":"Market Growth","description":"d","digest_names":["Market"],"priority":1},
		{"title":"Regulatory Outlook","description":"d","digest_names":["Regulation"],"priority":1},
		{"title":"Technology Trends","description":"d","digest_names":["Technology"],"priority":2}
	]}`

	var seenSections int
	chat := func(_ context.Context, _ string, messages []llm.Message, _ *llm.Options, format string) (string, error) {
		last := messages[len(messages)-1].Content

		switch {
		case format == "json" && strings.Contains(last, "outline"):
			return outlineJSON, nil

		// Verification pass — reproduce the audited failure exactly:
		// "parse verification JSON: unexpected end of JSON input".
		case strings.Contains(last, "audit") || strings.Contains(last, "Audit") ||
			strings.Contains(last, "verify") || strings.Contains(last, "Verify"):
			return `{"claims":[`, nil

		case strings.Contains(last, "Executive Summary"):
			// Carries one real id and one invented id.
			return "The sector expanded sharply [^cite:1], with regulators lagging [^cite:707].", nil

		case strings.Contains(last, "Key Takeaways"):
			return "- **Growth**: the sector expanded [^cite:1]\n- **Risk**: regulation lags [^cite:808]", nil

		case strings.Contains(last, "one section of a research report"):
			seenSections++
			switch seenSections {
			case 1:
				// Honest section: real id, plus a template token echoed from the
				// prompt's own example.
				return "The market grew 23% in 2025 [^cite:1], and will keep growing " +
					"over the next two decades [^cite:N]. Supply tightened [^cite:2].", nil
			case 2:
				// The model refuses, describing its own quota prompt.
				return refusal, nil
			default:
				// Confident prose whose every citation names a source that was
				// never gathered.
				return "Adoption accelerated worldwide [^cite:901] and costs collapsed [^cite:902].", nil
			}
		}
		return "unexpected prompt", nil
	}

	p := &Pipeline{
		PlanningModel:   "test-plan",
		ProseModel:      "test-prose",
		ReportModel:     "test-report",
		Wave:            DefaultWaveConfig(),
		EnableMultiPass: true,
		Chat:            chat,
	}

	sources := []Source{
		{ID: 1, Title: "Market Report", URL: "https://example.test/market", Domain: "example.test"},
		{ID: 2, Title: "Supply Study", URL: "https://example.test/supply", Domain: "example.test"},
		{ID: 3, Title: "Reg Filing", URL: "https://reg.test/filing", Domain: "reg.test"},
		{ID: 4, Title: "Tech Note", URL: "https://tech.test/note", Domain: "tech.test"},
	}
	digests := []Digest{
		{Name: "Market", Summary: "growth data", SourceCount: 2, Sources: sources[0:2]},
		{Name: "Regulation", Summary: "", SourceCount: 1, Sources: sources[2:3]},
		{Name: "Technology", Summary: "tech data", SourceCount: 1, Sources: sources[3:4]},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	report, verification, verificationStatus, err := p.generateReportMultiPass(ctx, "Test Report", digests, sources, time.Now())
	if err != nil {
		t.Fatalf("generateReportMultiPass: %v", err)
	}
	if verification != nil {
		t.Errorf("verification should be nil after a parse failure, got %+v", verification)
	}
	// P3-171: a nil Verification is not self-describing. This fixture makes the
	// audit pass FAIL (its verification response does not parse), and that has
	// to be reported as a failure -- not as "no audit was scheduled", which is
	// the other thing a nil used to mean.
	if verificationStatus != VerificationStatusFailed {
		t.Errorf("verification status = %q after the audit pass failed, want %q", verificationStatus, VerificationStatusFailed)
	}

	// 1. Nothing is manufactured: every surviving citation resolves to a source
	//    that was actually gathered.
	byID := map[int]bool{1: true, 2: true, 3: true, 4: true}
	for _, id := range extractCitationIDs(report) {
		if !byID[id] {
			t.Errorf("report cites source %d, which was never gathered:\n%s", id, report)
		}
	}
	for _, invented := range []string{"[^cite:707]", "[^cite:808]", "[^cite:901]", "[^cite:902]"} {
		if strings.Contains(report, invented) {
			t.Errorf("invented citation %s survived into the report", invented)
		}
	}

	// 2. The raw template token does not ship.
	if strings.Contains(report, "[^cite:N]") {
		t.Error("raw template token [^cite:N] shipped verbatim into the report")
	}

	// 3. The model's refusal is not presented as report body.
	if strings.Contains(report, "No content can be generated") {
		t.Errorf("model refusal rendered as report body:\n%s", report)
	}

	// 4. A section with no sources SAYS so, under its own heading.
	if !strings.Contains(report, "## Regulatory Outlook") {
		t.Error("unsupported section was silently dropped rather than disclosed")
	}
	if !strings.Contains(report, "## Technology Trends") {
		t.Error("section whose citations were all invented was silently dropped")
	}
	if n := strings.Count(report, "**No sources.**"); n != 2 {
		t.Errorf("expected 2 no-sources disclosures, got %d:\n%s", n, report)
	}

	// 5. The honest section and its references survive intact.
	if !strings.Contains(report, "The market grew 23% in 2025 [^cite:1]") {
		t.Errorf("supported prose was damaged:\n%s", report)
	}
	if !strings.Contains(report, "https://example.test/market") {
		t.Error("References section lost a real, resolvable source")
	}

	t.Logf("final report:\n%s", report)
}

func TestDigestSubTopicStripsPreamble(t *testing.T) {
	ctx := context.Background()
	batches := []SearchBatch{
		{
			Query: "jwst mirror",
			Results: []SearchResult{
				{Title: "JWST Mirror", URL: "https://science.nasa.gov/jwst", Domain: "science.nasa.gov", Snippet: "The primary mirror is 6.5 m across."},
			},
		},
	}

	t.Run("strips uncited lead-in ending with colon", func(t *testing.T) {
		p := &Pipeline{
			DigestModel: "m",
			Chat: func(_ context.Context, _ string, _ []llm.Message, _ *llm.Options, _ string) (string, error) {
				return "Here's a synthesis of the key facts extracted from the provided sources, adhering to all the specified rules:\n\nThe primary mirror is 6.5 m across [1].", nil
			},
		}
		counter := 1
		var mu sync.Mutex
		out := p.digestSubTopicWithIDs(ctx, "Mirror size", batches, map[string]int{}, &counter, &mu)
		if out.Summary != "The primary mirror is 6.5 m across [1]." {
			t.Errorf("Summary = %q, want preamble stripped", out.Summary)
		}
	})

	t.Run("keeps first line when it cites a source", func(t *testing.T) {
		want := "Key dimensions [1]:\n\nThe mirror is 6.5 m [1]."
		p := &Pipeline{
			DigestModel: "m",
			Chat: func(_ context.Context, _ string, _ []llm.Message, _ *llm.Options, _ string) (string, error) {
				return want, nil
			},
		}
		counter := 1
		var mu sync.Mutex
		out := p.digestSubTopicWithIDs(ctx, "Mirror size", batches, map[string]int{}, &counter, &mu)
		if out.Summary != want {
			t.Errorf("Summary = %q, want %q", out.Summary, want)
		}
	})
}

func TestSingleShotReportIsAudited(t *testing.T) {
	ctx := context.Background()
	digests := []Digest{
		{Name: "Mirror", Summary: "The mirror is 6.5 m [1].", SourceCount: 1, Status: SectionStatusSummarized},
	}

	t.Run("completed verification", func(t *testing.T) {
		p := &Pipeline{
			ProseModel: "m",
			Chat: func(_ context.Context, _ string, _ []llm.Message, _ *llm.Options, _ string) (string, error) {
				return `{"claims":[{"text":"The mirror is 6.5 m","support":"full","issue":"","note":"in [1]"}],"gaps":["total area not found"]}`, nil
			},
		}
		v, status := p.auditSingleShot(ctx, "T", "### A\n\nThe mirror is 6.5 m [^cite:1].", digests)
		if status != VerificationStatusCompleted {
			t.Fatalf("status = %q, want %q", status, VerificationStatusCompleted)
		}
		if v == nil || v.Supported != 1 || len(v.Gaps) != 1 {
			t.Errorf("verification = %+v, want Supported=1 and 1 gap", v)
		}
	})

	t.Run("failed verification on malformed JSON", func(t *testing.T) {
		p := &Pipeline{
			ProseModel: "m",
			Chat: func(_ context.Context, _ string, _ []llm.Message, _ *llm.Options, _ string) (string, error) {
				return `{"claims":[`, nil
			},
		}
		v, status := p.auditSingleShot(ctx, "T", "### A\n\nThe mirror is 6.5 m [^cite:1].", digests)
		if status != VerificationStatusFailed {
			t.Errorf("status = %q, want %q", status, VerificationStatusFailed)
		}
		if v != nil {
			t.Errorf("verification = %+v, want nil on failed audit", v)
		}
	})
}

func TestSmallModelReportRequestsAchievableLength(t *testing.T) {
	var seenPrompts []string
	p := &Pipeline{
		ReportModel: "qwen3:4b",
		Chat: func(_ context.Context, _ string, msgs []llm.Message, _ *llm.Options, _ string) (string, error) {
			for _, m := range msgs {
				seenPrompts = append(seenPrompts, m.Content)
			}
			return "## Title\n\n### Summary\n\nFact [^cite:1].", nil
		},
	}
	_, err := p.generateReportWithCitations(
		context.Background(),
		"Title",
		[]Digest{{Name: "D", Summary: "Fact [1].", SourceCount: 1, Status: SectionStatusSummarized}},
		[]Source{{ID: 1, Title: "S", URL: "https://example.test/1", Domain: "example.test"}},
	)
	if err != nil {
		t.Fatalf("generateReportWithCitations failed: %v", err)
	}
	joined := strings.Join(seenPrompts, "\n")
	if !strings.Contains(joined, "600-1,200 words") {
		t.Errorf("expected 600-1,200 words target for <=7B model, got:\n%s", joined)
	}
	if strings.Contains(joined, "2000-4000 words") {
		t.Errorf("unexpected 2000-4000 words target sent to <=7B model")
	}
}

func TestSingleWave_ReportCitesItsSources(t *testing.T) {
	prevRunQuery := runQuery
	runQuery = func(_ context.Context, _ string, _ int, _, _ string) []SearchResult {
		return []SearchResult{
			{
				Title:   "GGUF file format",
				URL:     "https://example.test/gguf",
				Domain:  "example.test",
				Snippet: "GGUF is a single-file model format.",
			},
		}
	}
	t.Cleanup(func() { runQuery = prevRunQuery })

	p := DefaultPipeline(nil)
	p.SetDepth("quick")
	p.Search.Pacing = 0
	p.Search.Classification = security.BannerUnclassified
	p.Chat = func(_ context.Context, _ string, msgs []llm.Message, _ *llm.Options, format string) (string, error) {
		last := msgs[len(msgs)-1].Content
		switch {
		case format == "json":
			return `{"title":"GGUF Overview","sub_topics":[{"name":"Format","queries":["GGUF file format"]}]}`, nil
		case strings.Contains(last, "Sources:"):
			return "GGUF is one file [1].", nil
		case strings.Contains(last, "Source Index"):
			return "### Summary\n\nGGUF is one file [^cite:1].", nil
		default:
			return "### Summary\n\nGGUF is one file.", nil
		}
	}

	report, err := p.Run(context.Background(), "What is GGUF?")
	if err != nil {
		t.Fatalf("p.Run failed: %v", err)
	}
	if !strings.Contains(report.Content, "[^cite:1]") {
		t.Errorf("expected [^cite:1] in single-wave report, got:\n%s", report.Content)
	}
	if !strings.Contains(report.Content, "## References") {
		t.Errorf("expected ## References in single-wave report, got:\n%s", report.Content)
	}
	if len(report.Sources) != 1 || report.Sources[0].ID != 1 {
		t.Errorf("Sources = %+v, want 1 source with ID=1", report.Sources)
	}
}

func TestFinishReportEmitsVerificationOnCompleteEvent(t *testing.T) {
	ch := make(chan ProgressEvent, 8)
	p := &Pipeline{Progress: ch}
	verdict := &Verification{
		Confidence: 0.55,
		Supported:  5,
		Flagged:    6,
		Claims: []ClaimVerdict{
			{Text: "Primary mirror is 6.5 m", Status: "supported"},
		},
		Gaps: []string{"areal density"},
	}

	_ = p.finishReport(
		"JWST Mirror",
		"### Mirror\n\nPrimary mirror is 6.5 m [^cite:1].",
		[]Source{{ID: 1, Title: "NASA", URL: "https://nasa.gov/jwst", Domain: "nasa.gov"}},
		[]Digest{{Name: "Mirror", Summary: "6.5 m [1].", SourceCount: 1, Status: SectionStatusSummarized}},
		20,
		0,
		time.Now(),
		verdict,
		VerificationStatusCompleted,
		false,
		"",
	)

	var gotComplete *CompleteData
	close(ch)
	for ev := range ch {
		if ev.Phase == "complete" {
			if cd, ok := ev.Data.(CompleteData); ok {
				cdCopy := cd
				gotComplete = &cdCopy
			}
		}
	}
	if gotComplete == nil {
		t.Fatal("finishReport did not emit a complete ProgressEvent with CompleteData")
	}
	if gotComplete.Verification == nil || gotComplete.Verification.Confidence != 0.55 {
		t.Errorf("CompleteData.Verification = %+v, want confidence=0.55", gotComplete.Verification)
	}
	if gotComplete.VerificationStatus != VerificationStatusCompleted {
		t.Errorf("CompleteData.VerificationStatus = %q, want %q", gotComplete.VerificationStatus, VerificationStatusCompleted)
	}
}
