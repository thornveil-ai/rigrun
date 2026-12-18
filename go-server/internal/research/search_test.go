// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"bytes"
	"context"
	"log"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/security"
)

func TestIsLowQualityDomain_ExactMatch(t *testing.T) {
	tests := []struct {
		domain string
		want   bool
	}{
		{"reddit.com", true},
		{"quora.com", true},
		{"medium.com", true},
		{"twitter.com", true},
		{"x.com", true},
		{"linkedin.com", true},
		{"vetromebel.com", true},
		// Legitimate domains
		{"iter.org", false},
		{"iaea.org", false},
		{"energy.gov", false},
		{"congress.gov", false},
		{"nature.com", false},
		{"science.org", false},
		{"mit.edu", false},
		{"reuters.com", false},
	}

	for _, tc := range tests {
		got := isLowQualityDomain(tc.domain)
		if got != tc.want {
			t.Errorf("isLowQualityDomain(%q) = %v, want %v", tc.domain, got, tc.want)
		}
	}
}

func TestIsLowQualityDomain_Subdomains(t *testing.T) {
	tests := []struct {
		domain string
		want   bool
	}{
		{"old.reddit.com", true},
		{"np.reddit.com", true},
		{"m.facebook.com", true},
		{"mobile.twitter.com", true},
		{"www.quora.com", true},
		// Legitimate subdomains that shouldn't match
		{"energy.mit.edu", false},
		{"news.google.com", false},
		{"blog.nature.com", false},
	}

	for _, tc := range tests {
		got := isLowQualityDomain(tc.domain)
		if got != tc.want {
			t.Errorf("isLowQualityDomain(%q) = %v, want %v", tc.domain, got, tc.want)
		}
	}
}

func TestFilterLowQualityResults(t *testing.T) {
	input := []SearchResult{
		{Title: "Good Source", URL: "https://iter.org/article", Domain: "iter.org"},
		{Title: "Reddit Post", URL: "https://reddit.com/r/fusion/123", Domain: "reddit.com"},
		{Title: "IAEA Report", URL: "https://iaea.org/report", Domain: "iaea.org"},
		{Title: "Quora Answer", URL: "https://quora.com/answer", Domain: "quora.com"},
		{Title: "Nature Paper", URL: "https://nature.com/paper", Domain: "nature.com"},
	}

	filtered := filterLowQualityResults(input)

	if len(filtered) != 3 {
		t.Fatalf("expected 3 results after filtering, got %d", len(filtered))
	}

	expectedDomains := []string{"iter.org", "iaea.org", "nature.com"}
	for i, want := range expectedDomains {
		if filtered[i].Domain != want {
			t.Errorf("filtered[%d].Domain = %q, want %q", i, filtered[i].Domain, want)
		}
	}
}

func TestFilterLowQualityResults_AllGood(t *testing.T) {
	input := []SearchResult{
		{Title: "A", Domain: "iter.org"},
		{Title: "B", Domain: "energy.gov"},
	}

	filtered := filterLowQualityResults(input)
	if len(filtered) != 2 {
		t.Errorf("expected 2 results (none filtered), got %d", len(filtered))
	}
}

func TestFilterLowQualityResults_AllBad(t *testing.T) {
	input := []SearchResult{
		{Title: "A", Domain: "reddit.com"},
		{Title: "B", Domain: "quora.com"},
	}

	filtered := filterLowQualityResults(input)
	if len(filtered) != 0 {
		t.Errorf("expected 0 results (all filtered), got %d", len(filtered))
	}
}

func TestExtractDomain(t *testing.T) {
	tests := []struct {
		rawURL string
		want   string
	}{
		{"https://www.iter.org/article", "iter.org"},
		{"https://energy.mit.edu/paper", "energy.mit.edu"},
		{"http://reddit.com/r/fusion", "reddit.com"},
		{"https://old.reddit.com/r/test", "old.reddit.com"},
		{"", ""},
	}

	for _, tc := range tests {
		got := extractDomain(tc.rawURL)
		if got != tc.want {
			t.Errorf("extractDomain(%q) = %q, want %q", tc.rawURL, got, tc.want)
		}
	}
}

func TestParseSearchOutputDecodesHTMLEntities(t *testing.T) {
	raw := "[1] Webb&#x27;s Mirrors - NASA Science\n" +
		"    URL: https://science.nasa.gov/mission/webb/webbs-mirrors/\n" +
		"    Webb&#x27;s mirror is 6.5 m &amp; gold-coated\n"
	got := parseSearchOutput(raw, "q")
	if len(got) != 1 {
		t.Fatalf("expected 1 result, got %d", len(got))
	}
	if got[0].Title != "Webb's Mirrors - NASA Science" {
		t.Errorf("Title = %q, want %q", got[0].Title, "Webb's Mirrors - NASA Science")
	}
	if got[0].Snippet != "Webb's mirror is 6.5 m & gold-coated" {
		t.Errorf("Snippet = %q, want %q", got[0].Snippet, "Webb's mirror is 6.5 m & gold-coated")
	}
	if got[0].URL != "https://science.nasa.gov/mission/webb/webbs-mirrors/" {
		t.Errorf("URL = %q, want unchanged", got[0].URL)
	}
}

func TestSearchAllRewordsEmptyQueries(t *testing.T) {
	prevOffline := offline.IsOfflineMode()
	offline.SetOfflineMode(true)
	t.Cleanup(func() { offline.SetOfflineMode(prevOffline) })

	var buf bytes.Buffer
	prevOut := log.Writer()
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(prevOut) })

	cfg := DefaultSearchConfig()
	cfg.Pacing = 0
	cfg.Classification = security.BannerUnclassified

	plan := &ResearchPlan{
		Title: "Model formats",
		SubTopics: []SubTopic{
			{
				Name:    "File format history",
				Queries: []string{"when GGUF was introduced"},
			},
		},
	}

	res, err := SearchAll(context.Background(), plan, cfg, nil)
	if err != nil {
		t.Fatalf("SearchAll failed: %v", err)
	}
	logs := buf.String()
	wantReword := `skipping web search for "GGUF introduced file format history"`
	if !strings.Contains(logs, wantReword) {
		t.Errorf("expected reworded search log %s, got logs:\n%s", wantReword, logs)
	}
	if len(res.Batches) != 1 || res.Batches[0].Query != "when GGUF was introduced" {
		t.Errorf("Batches = %+v, want planned query preserved", res.Batches)
	}

	buf.Reset()
	planNoChange := &ResearchPlan{
		Title: "Model formats",
		SubTopics: []SubTopic{
			{
				Name:    "File format",
				Queries: []string{"GGUF file format"},
			},
		},
	}
	if _, err := SearchAll(context.Background(), planNoChange, cfg, nil); err != nil {
		t.Fatalf("SearchAll (no-op reword) failed: %v", err)
	}
	if count := strings.Count(buf.String(), "skipping web search"); count != 1 {
		t.Errorf("expected 1 skipping web search log when reword matches input, got %d:\n%s", count, buf.String())
	}
}
