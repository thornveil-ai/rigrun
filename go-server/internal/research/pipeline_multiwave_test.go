// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/security"
)

func TestShouldContinue_AllCovered(t *testing.T) {
	p := &Pipeline{Wave: WaveConfigForDepth("standard")}
	wave := ResearchWave{
		Plan: &ResearchPlan{
			SubTopics: []SubTopic{
				{Name: "A", Queries: []string{"q1"}},
				{Name: "B", Queries: []string{"q2"}},
			},
		},
		Digests: []Digest{
			{Name: "A", SourceCount: 20, Status: SectionStatusSummarized},
			{Name: "B", SourceCount: 3, Status: SectionStatusSummarized},
		},
	}
	if p.shouldContinue(wave) {
		t.Error("shouldContinue returned true when all sub-topics are summarized")
	}
}

func TestShouldContinue_GapsExist(t *testing.T) {
	p := &Pipeline{Wave: WaveConfigForDepth("standard")}
	wave := ResearchWave{
		Plan: &ResearchPlan{
			SubTopics: []SubTopic{
				{Name: "A", Queries: []string{"q1"}},
				{Name: "Mirror size", Queries: []string{"q2"}},
			},
		},
		Digests: []Digest{
			{Name: "A", SourceCount: 40, Status: SectionStatusSummarized},
			{Name: "Mirror size", SourceCount: 40, Status: SectionStatusFailed},
		},
	}
	if !p.shouldContinue(wave) {
		t.Error("shouldContinue returned false when Mirror size failed")
	}
}

func TestShouldContinue_NilPlan(t *testing.T) {
	p := &Pipeline{Wave: DefaultWaveConfig()}
	wave := ResearchWave{Plan: nil}
	if p.shouldContinue(wave) {
		t.Error("shouldContinue returned true with nil plan")
	}
}

func TestDetectGaps(t *testing.T) {
	p := &Pipeline{Wave: DefaultWaveConfig()}
	wave := ResearchWave{
		Digests: []Digest{
			{Name: "Covered Topic", SourceCount: 3, Status: SectionStatusSummarized},
			{Name: "Gap Topic 1", SourceCount: 40, Status: SectionStatusFailed},
			{Name: "Another Covered", SourceCount: 25, Status: SectionStatusSummarized},
			{Name: "Gap Topic 2", SourceCount: 0, Status: SectionStatusNoSources},
		},
	}

	gaps := p.detectGaps(wave)

	if len(gaps) != 2 {
		t.Fatalf("expected 2 gaps, got %d: %v", len(gaps), gaps)
	}
	if gaps[0] != "Gap Topic 1" || gaps[1] != "Gap Topic 2" {
		t.Errorf("unexpected gaps: %v", gaps)
	}
}

func TestDetectGaps_NoneFound(t *testing.T) {
	p := &Pipeline{Wave: DefaultWaveConfig()}
	wave := ResearchWave{
		Digests: []Digest{
			{Name: "A", SourceCount: 3, Status: SectionStatusSummarized},
			{Name: "B", SourceCount: 25, Status: SectionStatusSummarized},
		},
	}

	gaps := p.detectGaps(wave)
	if len(gaps) != 0 {
		t.Errorf("expected no gaps, got %d: %v", len(gaps), gaps)
	}
}

func TestMergeDigests_ReplacesFailedTopicAndProtectsSummarized(t *testing.T) {
	failed := []Digest{
		{
			Name:          "Mirror size",
			Summary:       "Summary generation failed.",
			Status:        SectionStatusFailed,
			FailureReason: "timeout",
			Sources:       []Source{{ID: 1, URL: "https://a.test/1"}},
			SourceCount:   1,
		},
	}
	summarized := []Digest{
		{
			Name:        "mirror size",
			Summary:     "The primary mirror is 6.5 m [2].",
			Status:      SectionStatusSummarized,
			Sources:     []Source{{ID: 2, URL: "https://a.test/2"}},
			SourceCount: 1,
		},
	}

	merged := mergeDigests(failed, summarized)
	if len(merged) != 1 {
		t.Fatalf("expected 1 merged digest, got %d", len(merged))
	}
	if merged[0].Status != SectionStatusSummarized {
		t.Errorf("Status = %q, want %q", merged[0].Status, SectionStatusSummarized)
	}
	if merged[0].FailureReason != "" {
		t.Errorf("FailureReason = %q, want empty", merged[0].FailureReason)
	}
	if strings.Contains(merged[0].Summary, "Summary generation failed.") {
		t.Errorf("Summary still contains failure text: %q", merged[0].Summary)
	}
	if merged[0].Summary != "The primary mirror is 6.5 m [2]." {
		t.Errorf("Summary = %q, want incoming summary", merged[0].Summary)
	}

	reverse := mergeDigests(summarized, failed)
	if reverse[0].Status != SectionStatusSummarized {
		t.Errorf("reverse Status = %q, want %q", reverse[0].Status, SectionStatusSummarized)
	}
	if reverse[0].Summary != "The primary mirror is 6.5 m [2]." {
		t.Errorf("reverse Summary = %q, want stored summary preserved", reverse[0].Summary)
	}
}

func TestMultiWave_SecondWavePlansAgainstOpenQuestions(t *testing.T) {
	prevCooldown := interWaveCooldown
	prevPause := singleShotUnloadPause
	interWaveCooldown = 0
	singleShotUnloadPause = 0
	t.Cleanup(func() {
		interWaveCooldown = prevCooldown
		singleShotUnloadPause = prevPause
	})

	prevRunQuery := runQuery
	var queryCall int
	runQuery = func(_ context.Context, q string, _ int, _, _ string) []SearchResult {
		queryCall++
		return []SearchResult{
			{
				Title:   "JWST Doc " + q,
				URL:     "https://science.nasa.gov/jwst/" + strings.ReplaceAll(q, " ", "-"),
				Domain:  "science.nasa.gov",
				Snippet: "JWST mirror diameter is 6.5 m and area is 25.4 square meters.",
			},
		}
	}
	t.Cleanup(func() { runQuery = prevRunQuery })

	t.Run("runs second wave for open question", func(t *testing.T) {
		var reviewCalls int
		var gapPlanPromptSeen string

		p := DefaultPipeline(nil)
		p.SetDepth("standard")
		p.EnableMultiPass = false
		p.Search.Pacing = 0
		p.Search.Classification = security.BannerUnclassified
		p.Chat = func(_ context.Context, _ string, msgs []llm.Message, _ *llm.Options, format string) (string, error) {
			last := msgs[len(msgs)-1].Content
			switch {
			case format == "json" && strings.Contains(last, "search_strategy"):
				return `{"topic":"JWST","depth_level":"standard","questions":[{"question":"What is the mirror diameter?","priority":1,"category":"factual"},{"question":"What is the total area?","priority":1,"category":"factual"}],"hypotheses":["Segmented beryllium mirror"],"search_strategy":[{"phase":1,"queries":["jwst mirror"],"purpose":"initial","max_results":10}],"estimated_time":"2m"}`, nil
			case format == "json" && strings.Contains(last, "GAP REVIEW"):
				reviewCalls++
				if reviewCalls == 1 {
					return `{"questions":[{"question":"What is the mirror diameter?","state":"answered","source_ids":[1],"missing":""},{"question":"What is the total area?","state":"open","source_ids":[],"missing":"collecting area in m2"}],"hypotheses":[{"hypothesis":"Segmented beryllium mirror","state":"supported","source_ids":[1]}]}`, nil
				}
				return `{"questions":[{"question":"What is the mirror diameter?","state":"answered","source_ids":[1],"missing":""},{"question":"What is the total area?","state":"answered","source_ids":[2],"missing":""}],"hypotheses":[{"hypothesis":"Segmented beryllium mirror","state":"supported","source_ids":[1,2]}]}`, nil
			case format == "json" && strings.Contains(last, "OPEN QUESTIONS"):
				gapPlanPromptSeen = last
				return `{"title":"Filling research gaps","sub_topics":[{"name":"Total mirror area","queries":["jwst primary mirror collecting area"]}]}`, nil
			case format == "json" && strings.Contains(last, "claims"):
				return `{"claims":[{"text":"6.5 m","support":"full","issue":"","note":"ok"}],"gaps":[]}`, nil
			case format == "json" && strings.Contains(last, "follow-up"):
				return `{"questions":[{"question":"How are segments aligned?","rationale":"r","depth":"quick"}]}`, nil
			case format == "json":
				return `{"title":"JWST Mirror","sub_topics":[{"name":"Mirror diameter","queries":["jwst mirror diameter"]}]}`, nil
			case strings.Contains(last, "Sources:"):
				return "The JWST mirror is 6.5 m across and 25.4 m2 in area [1].", nil
			default:
				return "## JWST Mirror\n\n### Dimensions\n\nThe mirror is 6.5 m across and covers 25.4 square meters [^cite:1].", nil
			}
		}

		rep, err := p.Run(context.Background(), "How big is the JWST mirror?")
		if err != nil {
			t.Fatalf("p.Run failed: %v", err)
		}
		if len(rep.Waves) != 2 {
			t.Fatalf("expected 2 waves, got %d (%+v)", len(rep.Waves), rep.Waves)
		}
		if len(rep.Waves[1].OpenQuestions) != 1 || rep.Waves[1].OpenQuestions[0] != "What is the total area?" {
			t.Errorf("Waves[1].OpenQuestions = %+v, want [What is the total area?]", rep.Waves[1].OpenQuestions)
		}
		if !strings.Contains(gapPlanPromptSeen, "total area") {
			t.Errorf("gap plan prompt did not mention open question 'total area':\n%s", gapPlanPromptSeen)
		}
		if strings.Contains(gapPlanPromptSeen, "What is the mirror diameter?") {
			t.Errorf("gap plan prompt unexpectedly included answered question:\n%s", gapPlanPromptSeen)
		}
	})

	t.Run("stops after wave 1 when all questions are answered", func(t *testing.T) {
		p := DefaultPipeline(nil)
		p.SetDepth("standard")
		p.EnableMultiPass = false
		p.Search.Pacing = 0
		p.Search.Classification = security.BannerUnclassified
		p.Chat = func(_ context.Context, _ string, msgs []llm.Message, _ *llm.Options, format string) (string, error) {
			last := msgs[len(msgs)-1].Content
			switch {
			case format == "json" && strings.Contains(last, "search_strategy"):
				return `{"topic":"JWST","depth_level":"standard","questions":[{"question":"What is the mirror diameter?","priority":1,"category":"factual"},{"question":"What is the total area?","priority":1,"category":"factual"}],"hypotheses":[],"search_strategy":[{"phase":1,"queries":["jwst mirror"],"purpose":"initial","max_results":10}],"estimated_time":"2m"}`, nil
			case format == "json" && strings.Contains(last, "GAP REVIEW"):
				return `{"questions":[{"question":"What is the mirror diameter?","state":"answered","source_ids":[1],"missing":""},{"question":"What is the total area?","state":"answered","source_ids":[1],"missing":""}],"hypotheses":[]}`, nil
			case format == "json" && strings.Contains(last, "claims"):
				return `{"claims":[{"text":"6.5 m","support":"full","issue":"","note":"ok"}],"gaps":[]}`, nil
			case format == "json" && strings.Contains(last, "follow-up"):
				return `{"questions":[{"question":"How are segments aligned?","rationale":"r","depth":"quick"}]}`, nil
			case format == "json":
				return `{"title":"JWST Mirror","sub_topics":[{"name":"Mirror dimensions","queries":["jwst mirror dimensions"]}]}`, nil
			case strings.Contains(last, "Sources:"):
				return "The JWST mirror is 6.5 m across and 25.4 m2 [1].", nil
			default:
				return "## JWST Mirror\n\n### Dimensions\n\nThe mirror is 6.5 m across [^cite:1].", nil
			}
		}

		rep, err := p.Run(context.Background(), "How big is the JWST mirror?")
		if err != nil {
			t.Fatalf("p.Run failed: %v", err)
		}
		if len(rep.Waves) != 1 {
			t.Fatalf("expected 1 wave, got %d", len(rep.Waves))
		}
		if rep.StopReason != "all 2 questions answered" {
			t.Errorf("StopReason = %q, want %q", rep.StopReason, "all 2 questions answered")
		}
	})
}

func TestTrimPlanToLimit_UnderLimit(t *testing.T) {
	plan := &ResearchPlan{
		SubTopics: []SubTopic{
			{Name: "A", Queries: []string{"q1", "q2"}},
			{Name: "B", Queries: []string{"q3", "q4", "q5"}},
		},
	}
	trimPlanToLimit(plan, 10)

	total := plan.TotalQueries()
	if total != 5 {
		t.Errorf("expected 5 queries (unchanged), got %d", total)
	}
}

func TestTrimPlanToLimit_ExactLimit(t *testing.T) {
	plan := &ResearchPlan{
		SubTopics: []SubTopic{
			{Name: "A", Queries: []string{"q1", "q2", "q3"}},
			{Name: "B", Queries: []string{"q4", "q5"}},
		},
	}
	trimPlanToLimit(plan, 5)

	total := plan.TotalQueries()
	if total != 5 {
		t.Errorf("expected 5 queries, got %d", total)
	}
}

func TestTrimPlanToLimit_TruncatesQueries(t *testing.T) {
	plan := &ResearchPlan{
		SubTopics: []SubTopic{
			{Name: "A", Queries: []string{"q1", "q2", "q3"}},
			{Name: "B", Queries: []string{"q4", "q5", "q6", "q7"}},
			{Name: "C", Queries: []string{"q8", "q9"}},
		},
	}
	trimPlanToLimit(plan, 5)

	total := plan.TotalQueries()
	if total != 5 {
		t.Errorf("expected 5 queries after trim, got %d", total)
	}
	// Round-robin trim (U3): A gets 2, B gets 2, C gets 1 — no sub-topic starved.
	if len(plan.SubTopics) != 3 {
		t.Errorf("expected all 3 sub-topics preserved after round-robin trim, got %d", len(plan.SubTopics))
	}
	if len(plan.SubTopics[0].Queries) != 2 {
		t.Errorf("expected A to have 2 queries, got %d", len(plan.SubTopics[0].Queries))
	}
	if len(plan.SubTopics[1].Queries) != 2 {
		t.Errorf("expected B to have 2 queries, got %d", len(plan.SubTopics[1].Queries))
	}
	if len(plan.SubTopics[2].Queries) != 1 {
		t.Errorf("expected C to have 1 query, got %d", len(plan.SubTopics[2].Queries))
	}
}

func TestTrimPlanToLimit_ZeroLimit(t *testing.T) {
	plan := &ResearchPlan{
		SubTopics: []SubTopic{
			{Name: "A", Queries: []string{"q1", "q2"}},
		},
	}
	trimPlanToLimit(plan, 0)

	if len(plan.SubTopics) != 0 {
		t.Errorf("expected 0 sub-topics with limit=0, got %d", len(plan.SubTopics))
	}
}

func TestDefaultWaveConfig(t *testing.T) {
	wc := DefaultWaveConfig()
	if wc.MaxWaves != 3 {
		t.Errorf("expected MaxWaves=3, got %d", wc.MaxWaves)
	}
	if wc.Wave1Queries != 50 {
		t.Errorf("expected Wave1Queries=50, got %d", wc.Wave1Queries)
	}
	if wc.MinSourcesPerTopic != 18 {
		t.Errorf("expected MinSourcesPerTopic=18, got %d", wc.MinSourcesPerTopic)
	}
}

func TestQueryBudget(t *testing.T) {
	wc := DefaultWaveConfig()

	tests := []struct {
		wave     int
		expected int
	}{
		{1, 50},
		{2, 25},
		{3, 15},
		{4, 15}, // Falls through to wave 3 budget
	}

	for _, tc := range tests {
		got := wc.QueryBudget(tc.wave)
		if got != tc.expected {
			t.Errorf("QueryBudget(%d) = %d, want %d", tc.wave, got, tc.expected)
		}
	}
}

func TestResearchWave_UniqueSourceCount(t *testing.T) {
	wave := ResearchWave{
		Digests: []Digest{
			{
				Sources: []Source{
					{ID: 1, URL: "https://a.com"},
					{ID: 2, URL: "https://b.com"},
				},
			},
			{
				Sources: []Source{
					{ID: 3, URL: "https://b.com"}, // Duplicate URL
					{ID: 4, URL: "https://c.com"},
				},
			},
		},
	}

	count := wave.UniqueSourceCount()
	if count != 3 {
		t.Errorf("expected 3 unique sources, got %d", count)
	}
}

// TestFallbackPlanQueries removed along with FallbackPlanQueries itself.
//
// The function generated a hardcoded six-sub-topic plan by appending suffixes
// to the user's raw text whenever LLM planning failed. That masked real
// breakage — a reasoning model exhausting its token budget mid-JSON showed up
// as a plausible-looking plan of nonsense queries rather than as an error.
// Planning now either succeeds or returns an error. This test asserted the
// fabrication behaved consistently, so it goes with it.

func TestPostProcessReport_StripsSummaryParagraphs(t *testing.T) {
	input := `Some good content here about fusion [^cite:1].

More analysis of the topic with specific data [^cite:5].

In summary, the history of nuclear fusion research is marked by significant milestones that have gradually transformed theoretical concepts into tangible technological achievements [^cite:12].

## Next Section`

	result := postProcessReport(input)

	if strings.Contains(result, "In summary") {
		t.Error("postProcessReport failed to strip 'In summary' paragraph")
	}
	if !strings.Contains(result, "More analysis") {
		t.Error("postProcessReport incorrectly removed legitimate content")
	}
	if !strings.Contains(result, "## Next Section") {
		t.Error("postProcessReport incorrectly removed next section heading")
	}
}

func TestPostProcessReport_StripsCJK(t *testing.T) {
	input := "growth opportunities and\u521b\u65b0\u9a71\u52a8\u7684 economic benefits"
	result := postProcessReport(input)
	if strings.Contains(result, "\u521b") {
		t.Error("postProcessReport failed to strip CJK characters")
	}
	if !strings.Contains(result, "growth opportunities and") {
		t.Error("postProcessReport removed non-CJK content")
	}
}

func TestPostProcessReport_FixesDollarSigns(t *testing.T) {
	input := "The market is worth $98.96 million"
	result := postProcessReport(input)
	if strings.Contains(result, "$9") {
		t.Error("postProcessReport failed to fix dollar sign")
	}
	if !strings.Contains(result, "USD 98.96 million") {
		t.Errorf("expected 'USD 98.96 million', got: %s", result)
	}
}

func TestPostProcessReport_PreservesLegitimateContent(t *testing.T) {
	// "Overall" at start of a sentence mid-paragraph should NOT be stripped
	// Only strip when it's the start of a new paragraph after a blank line
	input := `First paragraph with data [^cite:1].

The overall market grew 23%% in 2025 [^cite:3].`

	result := postProcessReport(input)
	if !strings.Contains(result, "overall market grew") {
		t.Error("postProcessReport incorrectly stripped 'overall' mid-sentence")
	}
}

func TestGenerateGapPlan_UsesAdequateTokenBudgetAndRecoversFromTruncatedAttempt(t *testing.T) {
	var seenPredict []int
	calls := 0
	p := &Pipeline{
		PlanningModel: "qwen2.5:7b",
		Chat: func(_ context.Context, _ string, _ []llm.Message, opts *llm.Options, _ string) (string, error) {
			calls++
			if opts != nil {
				seenPredict = append(seenPredict, opts.NumPredict)
			}
			if calls == 1 {
				// Reproduces today.log:917 ("unexpected end of JSON input"): first response truncated mid-object.
				return `{"title":"Filling research gaps","sub_topics":[{"name":"Primary mirror areal density","queries":["JWST beryllium areal density`, nil
			}
			// Second attempt includes prose citation [1] and a closing brace inside a JSON string literal.
			return `Note [1]: {"title":"Filling research gaps","sub_topics":[{"name":"Mirror {beryllium} areal density","queries":["JWST mirror areal density kg m2","JWST segment mass specification"]}]}`, nil
		},
	}

	gaps := []WaveGap{
		{Kind: "question", Text: "What is the primary mirror areal density?", Detail: "exact kg/m2 figure"},
	}
	plan, err := p.generateGapPlan(context.Background(), "What is the JWST primary mirror made of?", gaps, nil)
	if err != nil {
		t.Fatalf("generateGapPlan returned error: %v", err)
	}
	if len(seenPredict) == 0 || seenPredict[0] < 2048 {
		t.Errorf("generateGapPlan NumPredict = %v, want >= 2048 for 7B model so JSON is not cut off at 768 tokens", seenPredict)
	}
	if len(plan.SubTopics) != 1 || len(plan.SubTopics[0].Queries) != 2 {
		t.Fatalf("unexpected gap plan: %+v", plan)
	}
}

func TestReviewGaps_UsesAdequateTokenBudgetAndRecoversFromTruncatedAttempt(t *testing.T) {
	var seenPredict []int
	calls := 0
	p := &Pipeline{
		PlanningModel: "qwen2.5:7b",
		Chat: func(_ context.Context, _ string, _ []llm.Message, opts *llm.Options, _ string) (string, error) {
			calls++
			if opts != nil {
				seenPredict = append(seenPredict, opts.NumPredict)
			}
			if calls == 1 {
				// Reproduces today2.log:440 ("parse gap review JSON: unexpected end of JSON input"):
				// first gap review response truncated mid-object under 1024 NumPredict.
				return `{"questions":[{"question":"What is the JWST primary mirror made of?","state":"answered","source_ids":[1],"missing":""},{"question":"What is its areal density?","state":"open","source_ids":[],"missing":"exact kg/m2`, nil
			}
			return `Review [1]: {"questions":[{"question":"What is the JWST primary mirror made of?","state":"answered","source_ids":[1],"missing":""},{"question":"What is its areal density?","state":"open","source_ids":[],"missing":"exact {kg/m2} figure"}],"hypotheses":[]}`, nil
		},
	}

	strat := &ResearchStrategy{
		Topic: "JWST Mirror",
		Questions: []ResearchQuestion{
			{Question: "What is the JWST primary mirror made of?", Priority: 1},
			{Question: "What is its areal density?", Priority: 1},
		},
	}
	digests := []Digest{
		{Name: "Materials", Summary: "Optical-grade beryllium coated in gold [1].", Status: SectionStatusSummarized},
	}

	review, err := p.reviewGaps(context.Background(), "JWST primary mirror", strat, digests)
	if err != nil {
		t.Fatalf("reviewGaps returned error: %v", err)
	}
	if len(seenPredict) == 0 || seenPredict[0] < 2048 {
		t.Errorf("reviewGaps NumPredict = %v, want >= 2048 for 7B model so 5-question gap review JSON is not cut off", seenPredict)
	}
	if review == nil || len(review.Questions) != 2 || review.Questions[1].State != "open" {
		t.Fatalf("unexpected gap review: %+v", review)
	}
}

func TestMultiWave_GapReviewFailureStillStartsWave2WhenStrategyQuestionsRemainUnverified(t *testing.T) {
	prevCooldown := interWaveCooldown
	prevPause := singleShotUnloadPause
	interWaveCooldown = 0
	singleShotUnloadPause = 0
	t.Cleanup(func() {
		interWaveCooldown = prevCooldown
		singleShotUnloadPause = prevPause
	})

	prevRunQuery := runQuery
	var qSeq int
	runQuery = func(_ context.Context, q string, _ int, _, _ string) []SearchResult {
		qSeq++
		return []SearchResult{
			{
				Title:   fmt.Sprintf("JWST Doc %d", qSeq),
				URL:     fmt.Sprintf("https://nasa.gov/jwst-%d-%s", qSeq, strings.ReplaceAll(q, " ", "-")),
				Domain:  "nasa.gov",
				Snippet: "JWST beryllium mirror and areal density details.",
			},
		}
	}
	t.Cleanup(func() { runQuery = prevRunQuery })

	eventsCh := make(chan ProgressEvent, 64)
	p := DefaultPipeline(eventsCh)
	p.SetDepth("standard")
	p.EnableMultiPass = false
	p.Search.Pacing = 0
	p.Search.Classification = security.BannerUnclassified

	p.Chat = func(_ context.Context, _ string, msgs []llm.Message, _ *llm.Options, format string) (string, error) {
		last := msgs[len(msgs)-1].Content
		switch {
		case format == "json" && strings.Contains(last, "search_strategy"):
			return `{"topic":"JWST","depth_level":"standard","questions":[{"question":"What is the primary mirror made of?","priority":1,"category":"factual"},{"question":"What is its areal density?","priority":1,"category":"factual"}],"hypotheses":[],"search_strategy":[{"phase":1,"queries":["jwst mirror"],"purpose":"initial","max_results":10}],"estimated_time":"5-8 minutes"}`, nil
		case format == "json" && (strings.Contains(last, "GAP REVIEW") || strings.Contains(last, "compact gap review")):
			// Both attempts fail to return valid JSON.
			return `{"questions":[{"question":"truncated`, nil
		case format == "json" && strings.Contains(last, "OPEN QUESTIONS"):
			return `{"title":"Filling research gaps","sub_topics":[{"name":"Areal density","queries":["jwst mirror areal density"]}]}`, nil
		case format == "json" && strings.Contains(last, "claims"):
			return `{"claims":[{"text":"beryllium","support":"full","issue":"","note":"ok"}],"gaps":[]}`, nil
		case format == "json" && strings.Contains(last, "follow-up"):
			return `{"questions":[{"question":"How thin is the gold coating?","rationale":"r","depth":"quick"}]}`, nil
		case format == "json":
			return `{"title":"JWST Mirror","sub_topics":[{"name":"Mirror Specs","queries":["jwst mirror specs"]}]}`, nil
		case strings.Contains(last, "Sources:"):
			return "JWST uses beryllium segments [1].", nil
		default:
			return "## JWST Mirror\n\n### Specs\n\nJWST uses beryllium segments [^cite:1].", nil
		}
	}

	rep, err := p.Run(context.Background(), "What is the JWST primary mirror made of and what is its areal density?")
	if err != nil {
		t.Fatalf("p.Run failed: %v", err)
	}
	if len(rep.Waves) != 2 {
		t.Fatalf("expected Wave 2 to run when gap review fails with unverified strategy questions, got %d wave(s) (stop_reason=%q)", len(rep.Waves), rep.StopReason)
	}
	close(eventsCh)
	var events []ProgressEvent
	for ev := range eventsCh {
		events = append(events, ev)
	}
	sawGapReviewFallbackNotice := false
	for _, ev := range events {
		if strings.Contains(strings.ToLower(ev.Status), "gap review") {
			sawGapReviewFallbackNotice = true
			break
		}
	}
	if !sawGapReviewFallbackNotice {
		t.Errorf("expected panel ProgressEvent noting gap review fallback, got events=%+v", events)
	}
}

func TestParallelDigestWithIDs_SetsDeduplicatedUniqueSourceCountOnTopicCard(t *testing.T) {
	p := &Pipeline{
		DigestModel: "gemma3:4b",
		Chat: func(_ context.Context, _ string, _ []llm.Message, _ *llm.Options, _ string) (string, error) {
			return "GGUF adds extensible key-value metadata [1].", nil
		},
	}

	plan := &ResearchPlan{
		Title: "GGUF vs Safetensors",
		SubTopics: []SubTopic{
			{Name: "GGUF History and Development", Queries: []string{"q1", "q2", "q3", "q4"}},
		},
	}

	// Build 12 raw search results across 8 unique URLs (4 duplicate URLs across queries),
	// staying within the V4 per-sub-topic digest cap for gemma3:4b (10) so dedup itself is
	// verified independently of capping.
	var batchResults []SearchResult
	for i := 1; i <= 12; i++ {
		uniqueIdx := i
		if uniqueIdx > 8 {
			uniqueIdx -= 8
		}
		batchResults = append(batchResults, SearchResult{
			Title:   fmt.Sprintf("Doc %d", uniqueIdx),
			URL:     fmt.Sprintf("https://example.org/doc-%d", uniqueIdx),
			Domain:  "example.org",
			Snippet: "GGUF history and development binary tensor container format details.",
		})
	}

	subTopicResults := map[int][]SearchBatch{
		0: {{Query: "q1", SubTopicIndex: 0, Results: batchResults}},
	}
	agentSources := []AgentSourceInfo{
		{AgentIndex: 0, Name: "GGUF History and Development", Status: "searching", SourceCount: 12},
	}
	seenURLs := make(map[string]int)
	counter := 1

	digests := p.parallelDigestWithIDs(context.Background(), plan, subTopicResults, agentSources, seenURLs, &counter, time.Now())
	allSources := collectSources(digests)

	if len(allSources) != 8 {
		t.Fatalf("len(allSources) = %d, want 8", len(allSources))
	}
	if len(digests) != 1 {
		t.Fatalf("len(digests) = %d, want 1", len(digests))
	}
	if digests[0].SourceCount != 8 {
		t.Errorf("digests[0].SourceCount = %d, want 8 (matching deduped header total)", digests[0].SourceCount)
	}
	if agentSources[0].SourceCount != 8 {
		t.Errorf("agentSources[0].SourceCount = %d, want 8 after digest dedup", agentSources[0].SourceCount)
	}
}
