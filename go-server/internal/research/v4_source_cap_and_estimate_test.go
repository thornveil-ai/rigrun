// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// V4: Standard Research took 16m31s against "~5-8 minutes" because U3
// distributed 32-37 sources into every sub-topic digest (184 sources across
// 7 digests) with no per-sub-topic cap, while the planner still emitted
// "5-8 minutes" for 4B-7B local models.

func TestV4_DigestSubTopicCapsSourcesRoundRobin(t *testing.T) {
	t.Parallel()

	var capturedPrompt string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req llm.ChatRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		if len(req.Messages) > 0 {
			capturedPrompt = req.Messages[len(req.Messages)-1].Content
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"message": map[string]any{
				"role":    "assistant",
				"content": "Synthesized facts from top sources [1][2][3][4].",
			},
			"done": true,
		})
	}))
	defer srv.Close()

	// 4 queries x 10 results = 40 raw results for one sub-topic (matching
	// Re-drive 11's 32-37 sources per sub-topic).
	batches := make([]SearchBatch, 4)
	for q := 0; q < 4; q++ {
		results := make([]SearchResult, 10)
		for rank := 0; rank < 10; rank++ {
			results[rank] = SearchResult{
				Title:   fmt.Sprintf("Q%d Result %d", q, rank),
				URL:     fmt.Sprintf("https://example.org/q%d-r%d", q, rank),
				Domain:  "example.org",
				Snippet: strings.Repeat(fmt.Sprintf("fact-q%d-r%d ", q, rank), 20),
			}
		}
		batches[q] = SearchBatch{Query: fmt.Sprintf("query %d", q), Results: results}
	}

	p := DefaultPipeline(nil)
	p.SetDepth(DepthStandard)
	p.OllamaURL = srv.URL
	p.DigestModel = "qwen2.5:7b"

	seenURLs := map[string]int{}
	counter := 1
	var mu sync.Mutex

	outcome := p.digestSubTopicWithIDs(context.Background(), "Primary Mirror", batches, seenURLs, &counter, &mu)
	if outcome.Status != SectionStatusSummarized {
		t.Fatalf("digest status = %q, want %q (err=%q)", outcome.Status, SectionStatusSummarized, outcome.FailureReason)
	}

	// Standard depth with a 7B digest model caps each sub-topic to 12 sources.
	if len(outcome.Sources) != 12 {
		t.Fatalf("len(outcome.Sources) = %d, want 12 (per-sub-topic cap)", len(outcome.Sources))
	}
	if counter != 13 {
		t.Errorf("sourceIDCounter = %d, want 13 (unused sources must not reserve IDs)", counter)
	}

	// Round-robin fairness: every query must contribute its rank-0 result.
	urls := make(map[string]bool, len(outcome.Sources))
	for _, s := range outcome.Sources {
		urls[s.URL] = true
	}
	for q := 0; q < 4; q++ {
		want := fmt.Sprintf("https://example.org/q%d-r0", q)
		if !urls[want] {
			t.Errorf("missing rank-0 source %q from query %d (selection was not round-robin)", want, q)
		}
	}

	// Prompt must not include rank-9 tail items beyond the cap.
	if strings.Contains(capturedPrompt, "Q0 Result 9") {
		t.Errorf("digest prompt still contains uncapped tail result Q0 Result 9")
	}
}

func TestV4_DigestSubTopicCapScalesWithDepthAndModelSize(t *testing.T) {
	t.Parallel()

	cases := []struct {
		depth string
		model string
		want  int
	}{
		{DepthQuick, "qwen2.5:7b", 8},
		{DepthStandard, "qwen2.5:7b", 12},
		{DepthStandard, "gemma3:4b", 10},
		{DepthStandard, "llama3.2:3b", 8},
		{DepthDeep, "qwen2.5:7b", 18},
		{DepthDeep, "gemma3:4b", 12},
		{DepthDeep, "llama3.2:3b", 8},
	}

	for _, tc := range cases {
		t.Run(tc.depth+"_"+tc.model, func(t *testing.T) {
			if got := maxDigestSourcesPerSubTopic(tc.depth, tc.model); got != tc.want {
				t.Errorf("maxDigestSourcesPerSubTopic(%q, %q) = %d, want %d", tc.depth, tc.model, got, tc.want)
			}
		})
	}
}

func TestV4_PlanResearchTimeEstimateHonestForLocalModelSize(t *testing.T) {
	t.Parallel()

	chat := func(_ context.Context, _ string, _ []llm.Message, _ *llm.Options, _ string) (string, error) {
		return `{
			"topic": "Solid-state battery breakthroughs",
			"depth_level": "standard",
			"questions": [{"question": "What electrolytes are commercialized?", "priority": 1, "category": "factual"}],
			"hypotheses": ["Sulfide electrolytes lead prototypes"],
			"search_strategy": [{"phase": 1, "queries": ["q1", "q2", "q3", "q4", "q5"], "purpose": "Overview", "max_results": 10}],
			"estimated_time": "2 minutes"
		}`, nil
	}

	// Local 4B-14B models running 2-wave multi-pass Standard research take
	// 8-15 minutes, not 5-8 minutes.
	for _, model := range []string{"gemma3:4b", "qwen2.5:7b", "qwen3:8b"} {
		got, err := PlanResearch(context.Background(), "Solid-state batteries", DepthStandard, chat, model)
		if err != nil {
			t.Fatalf("PlanResearch(%s) error: %v", model, err)
		}
		if got.EstimatedTime != "8-15 minutes" {
			t.Errorf("PlanResearch(standard, %q).EstimatedTime = %q, want %q", model, got.EstimatedTime, "8-15 minutes")
		}
	}

	// Deep depth on a 7B local model must not claim 8-14 minutes either.
	gotDeep, err := PlanResearch(context.Background(), "Solid-state batteries", DepthDeep, chat, "qwen2.5:7b")
	if err != nil {
		t.Fatalf("PlanResearch(deep) error: %v", err)
	}
	if gotDeep.EstimatedTime != "15-25 minutes" {
		t.Errorf("PlanResearch(deep, qwen2.5:7b).EstimatedTime = %q, want %q", gotDeep.EstimatedTime, "15-25 minutes")
	}

	// Larger/server models keep the 5-8 minute Standard floor.
	gotLarge, err := PlanResearch(context.Background(), "Solid-state batteries", DepthStandard, chat, "qwen3:32b")
	if err != nil {
		t.Fatalf("PlanResearch(standard, 32b) error: %v", err)
	}
	if gotLarge.EstimatedTime != "5-8 minutes" {
		t.Errorf("PlanResearch(standard, qwen3:32b).EstimatedTime = %q, want %q", gotLarge.EstimatedTime, "5-8 minutes")
	}
}
