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
	"time"
)

// TestU3_SearchAllSchedulesRoundRobinAcrossFourSubTopics reproduces Re-drive 10
// U3: a 4-sub-topic Standard plan (5 queries each = 20 queries) hitting a
// provider that rate-limits after the first 5 queries. Depth-first scheduling
// gave all 5 successful queries (and all sources) to sub-topic 0 and left
// sub-topics 1..3 with zero sources ("3 of 4 sections missing"). Round-robin
// scheduling ensures all 4 sub-topics receive results before any sub-topic gets
// a second query.
func TestU3_SearchAllSchedulesRoundRobinAcrossFourSubTopics(t *testing.T) {
	plan := &ResearchPlan{
		Title: "LFP vs NMC Home Energy Storage",
		SubTopics: []SubTopic{
			{Name: "Chemical Compositions", Queries: []string{"LFP chemical composition", "NMC cathode chemistry", "LiFePO4 olivine structure", "NMC622 nickel ratio", "LFP vs NMC electrolytes"}},
			{Name: "Safety and Thermal Stability", Queries: []string{"LFP thermal runaway temperature", "NMC battery fire safety", "home battery UL9540A", "LFP nail penetration", "NMC thermal management"}},
			{Name: "Cycle Life and Performance", Queries: []string{"LFP cycle life cycles", "NMC battery lifespan", "LFP energy density Wh kg", "NMC cold weather performance", "home storage depth of discharge"}},
			{Name: "Cost and Economics", Queries: []string{"LFP battery cost per kWh", "NMC home storage price", "LFP vs NMC payback period", "cobalt price impact NMC", "residential battery warranty"}},
		},
	}

	orig := runQuery
	t.Cleanup(func() { runQuery = orig })

	var mu sync.Mutex
	calls := 0
	runQuery = func(_ context.Context, query string, _ int, _, _ string) []SearchResult {
		mu.Lock()
		calls++
		n := calls
		mu.Unlock()
		// Mirror Re-drive 10 p-13: only the first 5 queries succeed before upstream rate-limits.
		if n > 5 {
			return nil
		}
		return []SearchResult{
			{
				Title:   fmt.Sprintf("Result A for %s", query),
				URL:     fmt.Sprintf("https://example.org/a/%d", n),
				Snippet: fmt.Sprintf("Detailed factual coverage of %s for home energy storage.", query),
				Domain:  "example.org",
			},
			{
				Title:   fmt.Sprintf("Result B for %s", query),
				URL:     fmt.Sprintf("https://example.edu/b/%d", n),
				Snippet: fmt.Sprintf("Peer-reviewed metrics for %s comparing LFP and NMC.", query),
				Domain:  "example.edu",
			},
		}
	}

	cfg := DefaultSearchConfig()
	cfg.Classification = "UNCLASSIFIED"
	cfg.MaxConcurrency = 1
	cfg.Pacing = 0

	res, err := SearchAll(context.Background(), plan, cfg, nil)
	if err != nil {
		t.Fatalf("SearchAll: %v", err)
	}

	grouped := groupBySubTopic(res, plan)
	for i, st := range plan.SubTopics {
		count := 0
		for _, b := range grouped[i] {
			count += len(b.Results)
		}
		if count == 0 {
			t.Errorf("U3 regression: sub-topic %d (%q) got 0 sources while 5 queries succeeded across the run", i, st.Name)
		}
	}
}

// TestU3_FourSubTopicsAllReceiveTheirOwnSourcesThroughExecuteWave drives
// executeWave with 4 sub-topics whose queries each return distinct sources and
// verifies every sub-topic is summarized with its own sources (none gets 0, and
// none are collapsed into sub-topic 0).
func TestU3_FourSubTopicsAllReceiveTheirOwnSourcesThroughExecuteWave(t *testing.T) {
	planJSON := `{
		"title": "LFP vs NMC Home Energy Storage",
		"sub_topics": [
			{"name": "Chemical Compositions", "queries": ["LFP chemistry", "NMC cathode"]},
			{"name": "Safety and Thermal Stability", "queries": ["LFP thermal safety", "NMC runaway"]},
			{"name": "Cycle Life and Performance", "queries": ["LFP cycle life", "NMC energy density"]},
			{"name": "Cost and Economics", "queries": ["LFP cost kWh", "NMC storage price"]}
		]
	}`

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		prompt := ""
		if msgs, ok := req["messages"].([]any); ok && len(msgs) > 0 {
			if m, ok := msgs[0].(map[string]any); ok {
				prompt, _ = m["content"].(string)
			}
		}
		reply := "Fact one [1]. Fact two [2]."
		if strings.Contains(prompt, "research planner") {
			reply = planJSON
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"message": map[string]any{"role": "assistant", "content": reply},
			"done":    true,
		})
	}))
	defer srv.Close()

	orig := runQuery
	t.Cleanup(func() { runQuery = orig })

	runQuery = func(_ context.Context, query string, _ int, _, _ string) []SearchResult {
		slug := strings.ReplaceAll(strings.ToLower(query), " ", "-")
		return []SearchResult{
			{
				Title:   "Analysis of " + query,
				URL:     "https://energy.example.org/" + slug + "/1",
				Snippet: "Quantitative findings on " + query + " for home energy storage.",
				Domain:  "energy.example.org",
			},
			{
				Title:   "Benchmark of " + query,
				URL:     "https://energy.example.edu/" + slug + "/2",
				Snippet: "Independent test data on " + query + " comparing LFP and NMC.",
				Domain:  "energy.example.edu",
			},
		}
	}

	p := DefaultPipeline(nil)
	p.OllamaURL = srv.URL
	p.PlanningModel = "test-model"
	p.DigestModel = "test-model"
	p.ReportModel = "test-model"
	p.Search.Classification = "UNCLASSIFIED"
	p.Search.MaxConcurrency = 1
	p.Search.Pacing = 0

	seenURLs := make(map[string]int)
	sourceID := 1
	wave, err := p.executeWave(context.Background(), "Compare LFP and NMC batteries", 1, 20, nil, nil, nil, seenURLs, &sourceID, time.Now())
	if err != nil {
		t.Fatalf("executeWave: %v", err)
	}
	if len(wave.Digests) != 4 {
		t.Fatalf("expected 4 digests, got %d", len(wave.Digests))
	}

	wantSubstr := []string{"lfp-chemistry", "lfp-thermal-safety", "lfp-cycle-life", "lfp-cost-kwh"}
	for i, d := range wave.Digests {
		if d.Status != SectionStatusSummarized {
			t.Errorf("digest %d (%q) status = %q, want %q", i, d.Name, d.Status, SectionStatusSummarized)
		}
		if len(d.Sources) == 0 {
			t.Errorf("digest %d (%q) received 0 sources", i, d.Name)
		}
		matchedOwn := false
		for _, s := range d.Sources {
			if strings.Contains(s.URL, wantSubstr[i]) {
				matchedOwn = true
				break
			}
		}
		if !matchedOwn {
			t.Errorf("digest %d (%q) missing its own query sources (%s); got %+v", i, d.Name, wantSubstr[i], d.Sources)
		}
	}
}

func TestU3_TrimPlanToLimitDistributesFairlyAcrossFourSubTopics(t *testing.T) {
	plan := &ResearchPlan{
		Title: "LFP vs NMC",
		SubTopics: []SubTopic{
			{Name: "A", Queries: []string{"a1", "a2", "a3", "a4", "a5"}},
			{Name: "B", Queries: []string{"b1", "b2", "b3", "b4", "b5"}},
			{Name: "C", Queries: []string{"c1", "c2", "c3", "c4", "c5"}},
			{Name: "D", Queries: []string{"d1", "d2", "d3", "d4", "d5"}},
		},
	}

	trimPlanToLimit(plan, 6)

	if got := plan.TotalQueries(); got != 6 {
		t.Fatalf("TotalQueries() = %d, want 6", got)
	}
	if len(plan.SubTopics) != 4 {
		t.Fatalf("expected all 4 sub-topics preserved after trim to 6, got %d", len(plan.SubTopics))
	}
	for i, st := range plan.SubTopics {
		if len(st.Queries) == 0 {
			t.Errorf("sub-topic %d (%q) was starved to 0 queries", i, st.Name)
		}
	}
}
