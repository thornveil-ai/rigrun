// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"strings"
	"testing"
	"time"
)

// =============================================================================
// SCORE SOURCE TESTS
// =============================================================================

func TestScoreSource_HighCredibilityDomains(t *testing.T) {
	highCredDomains := []struct {
		name   string
		url    string
		domain string
	}{
		{"nature.com", "https://www.nature.com/articles/s41586-024-01234", "nature.com"},
		{"arxiv.org", "https://arxiv.org/abs/2401.00001", "arxiv.org"},
		{"ieee.org", "https://ieeexplore.ieee.org/document/1234567", "ieee.org"},
		{"nih.gov", "https://www.nih.gov/research", "nih.gov"},
		{"nasa.gov", "https://www.nasa.gov/missions", "nasa.gov"},
	}

	for _, tt := range highCredDomains {
		t.Run(tt.name, func(t *testing.T) {
			cred := ScoreSource(tt.url, time.Time{}, nil)
			if cred.DomainTier != 1 {
				t.Errorf("ScoreSource(%q).DomainTier = %d, want 1", tt.url, cred.DomainTier)
			}
			if cred.OverallScore < 0.5 {
				t.Errorf("ScoreSource(%q).OverallScore = %f, want >= 0.5 for high-credibility domain", tt.url, cred.OverallScore)
			}
		})
	}
}

func TestScoreSource_Tier2Domains(t *testing.T) {
	tier2Domains := []struct {
		name string
		url  string
	}{
		{"reuters", "https://www.reuters.com/article/test"},
		{"bbc", "https://www.bbc.com/news/test"},
		{"github", "https://github.com/user/repo"},
		{"stackoverflow", "https://stackoverflow.com/questions/12345"},
	}

	for _, tt := range tier2Domains {
		t.Run(tt.name, func(t *testing.T) {
			cred := ScoreSource(tt.url, time.Time{}, nil)
			if cred.DomainTier != 2 {
				t.Errorf("ScoreSource(%q).DomainTier = %d, want 2", tt.url, cred.DomainTier)
			}
		})
	}
}

func TestScoreSource_Tier3Domains(t *testing.T) {
	cred := ScoreSource("https://www.forbes.com/article/test", time.Time{}, nil)
	if cred.DomainTier != 3 {
		t.Errorf("ScoreSource(forbes.com).DomainTier = %d, want 3", cred.DomainTier)
	}
}

func TestScoreSource_UnknownDomain(t *testing.T) {
	cred := ScoreSource("https://randomwebsite12345.com/page", time.Time{}, nil)
	if cred.DomainTier != 4 {
		t.Errorf("ScoreSource(unknown domain).DomainTier = %d, want 4", cred.DomainTier)
	}
	if cred.OverallScore > 0.5 {
		t.Errorf("ScoreSource(unknown domain).OverallScore = %f, want <= 0.5", cred.OverallScore)
	}
}

func TestScoreSource_SubdomainInheritsTier(t *testing.T) {
	// blog.nature.com should inherit nature.com's tier 1 status
	cred := ScoreSource("https://blog.nature.com/some-article", time.Time{}, nil)
	if cred.DomainTier != 1 {
		t.Errorf("ScoreSource(blog.nature.com).DomainTier = %d, want 1 (inherited from nature.com)", cred.DomainTier)
	}
}

func TestScoreSource_SameSiteCountDoesNotRaiseTheScore(t *testing.T) {
	solo := ScoreSource("https://science.nasa.gov/a", time.Time{}, []string{"https://science.nasa.gov/a"})
	many := []string{"https://science.nasa.gov/a"}
	for i := 0; i < 14; i++ {
		many = append(many, "https://science.nasa.gov/other")
	}
	crowded := ScoreSource("https://science.nasa.gov/a", time.Time{}, many)
	if solo.OverallScore != crowded.OverallScore {
		t.Fatalf("same-site pages changed OverallScore: solo=%v crowded=%v", solo.OverallScore, crowded.OverallScore)
	}
	if crowded.CrossRefCount != 14 {
		t.Fatalf("CrossRefCount = %d, want 14", crowded.CrossRefCount)
	}
}

// =============================================================================
// CLASSIFY TIER TESTS
// =============================================================================

func TestClassifyTier(t *testing.T) {
	tests := []struct {
		name  string
		score float64
		want  string
	}{
		{"score 1.0 is high", 1.0, "high"},
		{"score 0.75 is high", 0.75, "high"},
		{"score 0.74 is medium", 0.74, "medium"},
		{"score 0.50 is medium", 0.50, "medium"},
		{"score 0.49 is low", 0.49, "low"},
		{"score 0.25 is low", 0.25, "low"},
		{"score 0.24 is unknown", 0.24, "unknown"},
		{"score 0.0 is unknown", 0.0, "unknown"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := ClassifyTier(tt.score)
			if got != tt.want {
				t.Errorf("ClassifyTier(%f) = %q, want %q", tt.score, got, tt.want)
			}
		})
	}
}

// =============================================================================
// RECENCY SCORING TESTS
// =============================================================================

func TestCalculateRecencyScore(t *testing.T) {
	tests := []struct {
		name      string
		daysAgo   int
		wantScore float64
		wantExact bool // if true, score must match exactly; if false, just check range
	}{
		{"zero time gives 0.5", -1, 0.5, true}, // special: -1 means zero time
		{"1 day ago gives 1.0", 1, 1.0, true},
		{"29 days ago gives 1.0", 29, 1.0, true},
		{"60 days ago gives 0.9", 60, 0.9, true},
		{"120 days ago gives 0.8", 120, 0.8, true},
		{"300 days ago gives 0.7", 300, 0.7, true},
		{"500 days ago gives 0.5", 500, 0.5, true},
		{"1000 days ago gives 0.3", 1000, 0.3, true},
		{"3000 days ago gives 0.1", 3000, 0.1, true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var pubDate time.Time
			if tt.daysAgo >= 0 {
				pubDate = time.Now().Add(-time.Duration(tt.daysAgo) * 24 * time.Hour)
			}
			// pubDate stays zero if daysAgo is -1

			got := calculateRecencyScore(pubDate)
			if tt.wantExact {
				if got != tt.wantScore {
					t.Errorf("calculateRecencyScore(%d days ago) = %f, want %f", tt.daysAgo, got, tt.wantScore)
				}
			}
		})
	}
}

func TestCalculateRecencyScore_NewerSourcesScoreHigher(t *testing.T) {
	recent := time.Now().Add(-7 * 24 * time.Hour)     // 1 week ago
	old := time.Now().Add(-365 * 24 * time.Hour)      // 1 year ago
	veryOld := time.Now().Add(-2000 * 24 * time.Hour) // ~5.5 years ago

	recentScore := calculateRecencyScore(recent)
	oldScore := calculateRecencyScore(old)
	veryOldScore := calculateRecencyScore(veryOld)

	if recentScore <= oldScore {
		t.Errorf("recent score (%f) should be > old score (%f)", recentScore, oldScore)
	}
	if oldScore <= veryOldScore {
		t.Errorf("old score (%f) should be > very old score (%f)", oldScore, veryOldScore)
	}
}

// =============================================================================
// CROSS REFERENCE TESTS
// =============================================================================

func TestCountCrossReferences(t *testing.T) {
	allSources := []string{
		"https://nature.com/article1",
		"https://nature.com/article2",
		"https://nature.com/article3",
		"https://arxiv.org/paper1",
		"https://reuters.com/news1",
	}

	// nature.com appears 3 times, so cross-refs = 3 - 1 = 2
	count := countCrossReferences("nature.com", allSources)
	if count != 2 {
		t.Errorf("countCrossReferences(nature.com) = %d, want 2", count)
	}

	// arxiv appears once, so cross-refs = 1 - 1 = 0
	count = countCrossReferences("arxiv.org", allSources)
	if count != 0 {
		t.Errorf("countCrossReferences(arxiv.org) = %d, want 0", count)
	}

	// empty domain returns 0
	count = countCrossReferences("", allSources)
	if count != 0 {
		t.Errorf("countCrossReferences(\"\") = %d, want 0", count)
	}
}

// =============================================================================
// DOMAIN TIER TO SCORE TESTS
// =============================================================================

func TestDomainTierToScore(t *testing.T) {
	tests := []struct {
		tier int
		want float64
	}{
		{1, 1.0},
		{2, 0.75},
		{3, 0.50},
		{4, 0.25},
		{99, 0.25}, // unknown tier defaults to 0.25
	}

	for _, tt := range tests {
		got := domainTierToScore(tt.tier)
		if got != tt.want {
			t.Errorf("domainTierToScore(%d) = %f, want %f", tt.tier, got, tt.want)
		}
	}
}

// =============================================================================
// CREDIBILITY BADGE TESTS
// =============================================================================

func TestCredibilityBadge(t *testing.T) {
	tests := []struct {
		tier string
		want string
	}{
		{"high", "[H]"},
		{"medium", "[M]"},
		{"low", "[L]"},
		{"unknown", "[?]"},
		{"", "[?]"},
	}

	for _, tt := range tests {
		got := CredibilityBadge(tt.tier)
		if got != tt.want {
			t.Errorf("CredibilityBadge(%q) = %q, want %q", tt.tier, got, tt.want)
		}
	}
}

// =============================================================================
// SUMMARIZE CREDIBILITY TESTS
// =============================================================================

func TestSummarizeCredibility_Empty(t *testing.T) {
	summary := SummarizeCredibility(nil)
	if summary.Total != 0 {
		t.Errorf("Total = %d, want 0", summary.Total)
	}
	if summary.AvgScore != 0 {
		t.Errorf("AvgScore = %f, want 0", summary.AvgScore)
	}
}

func TestSummarizeCredibility_Mixed(t *testing.T) {
	creds := []SourceCredibility{
		{Domain: "nature.com", OverallScore: 0.9, Tier: "high"},
		{Domain: "nature.com", OverallScore: 0.85, Tier: "high"},
		{Domain: "reuters.com", OverallScore: 0.6, Tier: "medium"},
		{Domain: "randomsite.com", OverallScore: 0.2, Tier: "unknown"},
	}

	summary := SummarizeCredibility(creds)

	if summary.Total != 4 {
		t.Errorf("Total = %d, want 4", summary.Total)
	}
	if summary.HighCount != 2 {
		t.Errorf("HighCount = %d, want 2", summary.HighCount)
	}
	if summary.MedCount != 1 {
		t.Errorf("MedCount = %d, want 1", summary.MedCount)
	}
	if summary.AvgScore < 0.6 || summary.AvgScore > 0.7 {
		t.Errorf("AvgScore = %f, want ~0.6375", summary.AvgScore)
	}
	if len(summary.TopDomains) == 0 {
		t.Error("TopDomains should not be empty")
	}
	// nature.com appears twice, so it should be the top domain
	if summary.TopDomains[0] != "nature.com" {
		t.Errorf("TopDomains[0] = %q, want %q", summary.TopDomains[0], "nature.com")
	}
}

// =============================================================================
// EXTRACT SOURCE DOMAIN TESTS
// =============================================================================

func TestExtractSourceDomain(t *testing.T) {
	tests := []struct {
		url  string
		want string
	}{
		{"https://www.nature.com/articles/test", "nature.com"},
		{"https://arxiv.org/abs/2401.00001", "arxiv.org"},
		{"https://WWW.BBC.COM/news", "www.bbc.com"}, // TrimPrefix runs before ToLower, so uppercase WWW. is not stripped
		{"not-a-url", ""},
		{"", ""},
	}

	for _, tt := range tests {
		got := extractSourceDomain(tt.url)
		if got != tt.want {
			t.Errorf("extractSourceDomain(%q) = %q, want %q", tt.url, got, tt.want)
		}
	}
}

// =============================================================================
// SCORE ALL SOURCES TESTS
// =============================================================================

func TestScoreAllSources(t *testing.T) {
	sources := []Source{
		{ID: 1, Title: "Paper A", URL: "https://nature.com/paper-a", Domain: "nature.com"},
		{ID: 2, Title: "News B", URL: "https://reuters.com/news-b", Domain: "reuters.com"},
	}

	creds := ScoreAllSources(sources, "")

	if len(creds) != 2 {
		t.Fatalf("ScoreAllSources returned %d results, want 2", len(creds))
	}

	if creds[0].Domain != "nature.com" {
		t.Errorf("creds[0].Domain = %q, want %q", creds[0].Domain, "nature.com")
	}
	if creds[1].Domain != "reuters.com" {
		t.Errorf("creds[1].Domain = %q, want %q", creds[1].Domain, "reuters.com")
	}

	// nature.com (tier 1) should score higher than reuters.com (tier 2)
	if creds[0].OverallScore <= creds[1].OverallScore {
		t.Errorf("nature.com score (%f) should be > reuters.com score (%f)",
			creds[0].OverallScore, creds[1].OverallScore)
	}
}

func TestScoreAllSources_OffQuestionPageScoresLower(t *testing.T) {
	question := "What is the James Webb Space Telescope primary mirror made of and how big is it?"
	sources := []Source{
		{ID: 1, Title: "Webb's Mirrors - NASA Science", URL: "https://science.nasa.gov/mirrors", Domain: "science.nasa.gov"},
		{ID: 2, Title: "Webb Sunshield - NASA Science", URL: "https://science.nasa.gov/sunshield", Domain: "science.nasa.gov"},
	}

	creds := ScoreAllSources(sources, question)
	if len(creds) != 2 {
		t.Fatalf("len(creds) = %d, want 2", len(creds))
	}
	if creds[0].Relevance != 0.5 {
		t.Errorf("mirrors Relevance = %v, want 0.5", creds[0].Relevance)
	}
	if creds[1].Relevance != 0.25 {
		t.Errorf("sunshield Relevance = %v, want 0.25", creds[1].Relevance)
	}
	if creds[0].OverallScore <= creds[1].OverallScore {
		t.Fatalf("mirrors OverallScore (%v) should exceed sunshield (%v)", creds[0].OverallScore, creds[1].OverallScore)
	}
}

// =============================================================================
// GOV/EDU TLD TESTS
// =============================================================================

func TestGetDomainTier_TLDBased(t *testing.T) {
	tests := []struct {
		domain string
		want   int
	}{
		{"example.gov", 1},
		{"defense.mil", 1},
		{"mit.edu", 1},
		{"example.com", 4}, // not in map
	}

	for _, tt := range tests {
		got := getDomainTier(tt.domain)
		if got != tt.want {
			t.Errorf("getDomainTier(%q) = %d, want %d", tt.domain, got, tt.want)
		}
	}
}

func TestBB3_UnlistedSitesAreUnratedNotRedAndScoresAreNotInflated(t *testing.T) {
	unlisted := ScoreAllSources([]Source{
		{ID: 1, Title: "Understanding SQLite WAL mode", URL: "https://sitepoint.com/sqlite-wal", Domain: "sitepoint.com"},
		{ID: 2, Title: "SQLite benchmarks", URL: "https://dasroot.net/sqlite-bench", Domain: "dasroot.net"},
		{ID: 3, Title: "SQLite guide", URL: "https://dev.to/sqlite-guide", Domain: "dev.to"},
		{ID: 4, Title: "SQLite tips", URL: "https://www.ezinearticles.com/?sqlite-tips", Domain: "ezinearticles.com"},
	}, "How does SQLite WAL mode compare to PostgreSQL?")

	// Unlisted sites stay Tier 4 with uninflated score (<= 0.50), classified as "unrated" (not "low").
	for _, idx := range []int{0, 1} {
		c := unlisted[idx]
		if c.DomainTier != 4 {
			t.Errorf("%s DomainTier = %d, want 4", c.Domain, c.DomainTier)
		}
		if c.Tier != "unrated" {
			t.Errorf("%s Tier = %q, want %q", c.Domain, c.Tier, "unrated")
		}
		if c.OverallScore > 0.50 {
			t.Errorf("%s OverallScore = %.3f, must not be inflated above 0.50", c.Domain, c.OverallScore)
		}
	}

	// Listed Tier 3 domain is established ("medium"), never red ("low").
	if unlisted[2].DomainTier != 3 || unlisted[2].Tier != "medium" {
		t.Errorf("dev.to got DomainTier=%d Tier=%q, want 3 / medium", unlisted[2].DomainTier, unlisted[2].Tier)
	}

	// Known content-farm domain is Tier 5 and "low" (red).
	if unlisted[3].DomainTier != 5 || unlisted[3].Tier != "low" {
		t.Errorf("ezinearticles.com got DomainTier=%d Tier=%q, want 5 / low", unlisted[3].DomainTier, unlisted[3].Tier)
	}

	summary := SummarizeCredibility(unlisted)
	if summary.UnratedCount != 2 {
		t.Errorf("UnratedCount = %d, want 2", summary.UnratedCount)
	}
	if summary.LowCount != 1 {
		t.Errorf("LowCount = %d, want 1", summary.LowCount)
	}
	if summary.HighCount+summary.MedCount != 1 {
		t.Errorf("established count = %d, want 1", summary.HighCount+summary.MedCount)
	}
}

func TestBB3_SortResultsByCredibilityPrefersListedOverUnratedAndKnownBadLast(t *testing.T) {
	longSnippet := strings.Repeat("detailed technical text ", 40) // > 500 chars
	shortSnippet := "brief summary"

	results := []SearchResult{
		{Title: "Content Farm", URL: "https://ezinearticles.com/farm", Snippet: longSnippet},
		{Title: "Unrated Blog", URL: "https://sitepoint.com/post", Snippet: longSnippet},
		{Title: "Tier 3 Industry", URL: "https://dev.to/article", Snippet: shortSnippet},
		{Title: "Tier 1 Research", URL: "https://nature.com/paper", Snippet: shortSnippet},
	}

	SortResultsByCredibility(results)

	wantOrder := []string{"Tier 1 Research", "Tier 3 Industry", "Unrated Blog", "Content Farm"}
	for i, want := range wantOrder {
		if results[i].Title != want {
			t.Errorf("position %d = %q, want %q (full order: %+v)", i, results[i].Title, want, results)
		}
	}
}

func TestBB3_AppendSourceMixNoteInsertsBeforeReferences(t *testing.T) {
	report := "# Report\n\nBody text [^cite:1].\n\n## References\n\n1. Source"
	summary := CredibilitySummary{Total: 57, MedCount: 3, UnratedCount: 54}

	updated := appendSourceMixNote(report, summary)
	if !strings.Contains(updated, "**Source mix:** 3 established, 54 unrated") {
		t.Fatalf("missing source mix note in:\n%s", updated)
	}
	if strings.Index(updated, "**Source mix:**") > strings.Index(updated, "## References") {
		t.Fatalf("source mix note should appear before ## References:\n%s", updated)
	}
	// Idempotent if called again.
	if again := appendSourceMixNote(updated, summary); again != updated {
		t.Errorf("appendSourceMixNote should be idempotent")
	}
}

func TestSourceMixNoteDoesNotClaimNeutralWeightingForUnratedSites(t *testing.T) {
	note := formatSourceMixNote(CredibilitySummary{Total: 5, HighCount: 3, UnratedCount: 2})
	if strings.Contains(strings.ToLower(note), "neutral") {
		t.Errorf("source mix note must not call unrated weighting neutral: %q", note)
	}
	want := "Unrated sites score lower on the domain part of the confidence figure than established ones."
	if !strings.Contains(note, want) {
		t.Errorf("source mix note = %q, want it to contain %q", note, want)
	}
}
