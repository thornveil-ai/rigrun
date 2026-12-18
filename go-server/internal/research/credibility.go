// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"fmt"
	"math"
	"net/url"
	"sort"
	"strings"
	"time"
)

// SOURCE CREDIBILITY SCORING
//
// Evaluates the credibility of research sources using a multi-factor scoring
// system: domain reputation tier, content recency, and cross-reference count.
// Designed for IL5 research reports where source reliability matters.

// SourceCredibility holds the credibility assessment for a single source.
type SourceCredibility struct {
	URL           string  `json:"url"`
	Domain        string  `json:"domain"`
	DomainTier    int     `json:"domain_tier"`     // 1=gov/edu/established, 2=major news/tech, 3=general, 4=unrated, 5=known low-credibility
	RecencyScore  float64 `json:"recency_score"`   // 0.0-1.0 based on age
	Relevance     float64 `json:"relevance"`       // 0.0-1.0 share of title key words present in the question
	CrossRefCount int     `json:"cross_ref_count"` // other sources in this run from the same domain
	OverallScore  float64 `json:"overall_score"`   // 0.0-1.0 composite
	Tier          string  `json:"tier"`            // "high", "medium", "low", "unrated", "unknown"
}

// ScoreSource evaluates the credibility of a single source URL.
// publishDate can be zero if unknown. allSources is the full list of source
// URLs in the research for same-site counting.
func ScoreSource(sourceURL string, publishDate time.Time, allSources []string) SourceCredibility {
	domain := extractSourceDomain(sourceURL)

	cred := SourceCredibility{
		URL:    sourceURL,
		Domain: domain,
	}

	// Factor 1: Domain tier (0.0-1.0, weight: 50%)
	cred.DomainTier = getDomainTier(domain)
	domainScore := domainTierToScore(cred.DomainTier)

	// Factor 2: Recency (0.0-1.0, weight: 20%)
	cred.RecencyScore = calculateRecencyScore(publishDate)

	// Same-site count is retained for display only and does not inflate the score.
	cred.CrossRefCount = countCrossReferences(domain, allSources)

	// Composite score before question-level title relevance (added in ScoreAllSources).
	cred.OverallScore = domainScore*0.50 + cred.RecencyScore*0.20

	// Clamp to [0, 1].
	cred.OverallScore = math.Max(0.0, math.Min(1.0, cred.OverallScore))

	// Classify tier without painting unlisted domains red.
	cred.Tier = classifySourceTier(cred.DomainTier, cred.OverallScore)

	return cred
}

var questionWords = map[string]bool{
	"what": true, "how": true, "why": true, "when": true,
	"who": true, "where": true, "which": true,
}

func relevanceTokens(text string) map[string]bool {
	raw := tokenSet(text)
	out := make(map[string]bool, len(raw))
	for tok := range raw {
		if questionWords[tok] {
			continue
		}
		if len(tok) > 3 && strings.HasSuffix(tok, "s") {
			tok = tok[:len(tok)-1]
		}
		if questionWords[tok] {
			continue
		}
		out[tok] = true
	}
	return out
}

func relevanceScore(question, title string) float64 {
	titleKeys := relevanceTokens(title)
	if len(titleKeys) == 0 {
		return 0
	}
	qKeys := relevanceTokens(question)
	if len(qKeys) == 0 {
		return 0
	}
	hits := 0
	for tok := range titleKeys {
		if qKeys[tok] {
			hits++
		}
	}
	return float64(hits) / float64(len(titleKeys))
}

// ScoreAllSources evaluates credibility for a slice of Source structs.
// Returns a parallel slice of SourceCredibility assessments.
func ScoreAllSources(sources []Source, question string) []SourceCredibility {
	// Collect all URLs for same-site counting.
	allURLs := make([]string, len(sources))
	for i, s := range sources {
		allURLs[i] = s.URL
	}

	credibilities := make([]SourceCredibility, len(sources))
	for i, s := range sources {
		cred := ScoreSource(s.URL, time.Time{}, allURLs)
		rel := relevanceScore(question, s.Title)
		cred.Relevance = rel
		cred.OverallScore = math.Max(0.0, math.Min(1.0, cred.OverallScore+0.30*rel))
		cred.Tier = classifySourceTier(cred.DomainTier, cred.OverallScore)
		cred.Domain = s.Domain
		if cred.Domain == "" {
			cred.Domain = extractSourceDomain(s.URL)
		}
		credibilities[i] = cred
	}
	return credibilities
}

// ClassifyTier maps a composite score to a human-readable tier label.
func ClassifyTier(score float64) string {
	switch {
	case score >= 0.75:
		return "high"
	case score >= 0.50:
		return "medium"
	case score >= 0.25:
		return "low"
	default:
		return "unknown"
	}
}

// classifySourceTier maps a domain tier and composite score into a display tier.
// Only known low-credibility / content-farm domains (tier 5) are marked "low"
// (red); domains simply absent from the built-in list (tier 4) are "unrated"
// (neutral), while listed domains (tiers 1-3) are "high" or "medium".
func classifySourceTier(domainTier int, score float64) string {
	switch {
	case domainTier == 5:
		return "low"
	case domainTier == 4:
		return "unrated"
	case score >= 0.75:
		return "high"
	default:
		return "medium"
	}
}

// CredibilitySummary returns aggregate credibility statistics for a set of sources.
type CredibilitySummary struct {
	Total        int      `json:"total"`
	HighCount    int      `json:"high_count"`
	MedCount     int      `json:"medium_count"`
	LowCount     int      `json:"low_count"`
	UnratedCount int      `json:"unrated_count"`
	AvgScore     float64  `json:"avg_score"`
	TopDomains   []string `json:"top_domains"` // Most cited domains
}

// SummarizeCredibility computes aggregate statistics from source credibility scores.
func SummarizeCredibility(creds []SourceCredibility) CredibilitySummary {
	summary := CredibilitySummary{
		Total: len(creds),
	}

	if len(creds) == 0 {
		return summary
	}

	totalScore := 0.0
	domainCount := map[string]int{}

	for _, c := range creds {
		totalScore += c.OverallScore
		domainCount[c.Domain]++

		switch c.Tier {
		case "high":
			summary.HighCount++
		case "medium":
			summary.MedCount++
		case "low":
			summary.LowCount++
		case "unrated", "unknown":
			summary.UnratedCount++
		}
	}

	summary.AvgScore = totalScore / float64(len(creds))

	// Top 5 most cited domains.
	type domEntry struct {
		domain string
		count  int
	}
	var entries []domEntry
	for d, c := range domainCount {
		entries = append(entries, domEntry{d, c})
	}
	// Simple selection sort for top 5 (small list, no need for sort package).
	for i := 0; i < len(entries) && i < 5; i++ {
		for j := i + 1; j < len(entries); j++ {
			if entries[j].count > entries[i].count {
				entries[i], entries[j] = entries[j], entries[i]
			}
		}
	}
	limit := 5
	if len(entries) < limit {
		limit = len(entries)
	}
	for i := 0; i < limit; i++ {
		summary.TopDomains = append(summary.TopDomains, entries[i].domain)
	}

	return summary
}

// DOMAIN TIER MAP
//
// Classifies domains into credibility tiers:
//   Tier 1: Government (.gov, .mil), academic (.edu), established institutions
//   Tier 2: Major news outlets, established tech publications
//   Tier 3: General publications, tech blogs, industry sites
//   Tier 4: Unrated domains (not on the built-in list)
//   Tier 5: Known low-credibility or content-farm domains

// knownLowCredibilityDomains is a small curated list of content farms, SEO
// article mills, and known-unreliable publishers. Only domains matching this
// list receive Tier 5 ("low", shown in red); unlisted domains receive Tier 4
// ("unrated", shown neutrally).
var knownLowCredibilityDomains = map[string]bool{
	"ezinearticles.com":   true,
	"articlebase.com":     true,
	"buzzle.com":          true,
	"hubpages.com":        true,
	"squidoo.com":         true,
	"ehow.com":            true,
	"infowars.com":        true,
	"naturalnews.com":     true,
	"beforeitsnews.com":   true,
	"worldtruth.tv":       true,
	"yournewswire.com":    true,
	"newspunch.com":       true,
	"weeklyworldnews.com": true,
}

// getDomainTier returns the credibility tier for a domain.
func getDomainTier(domain string) int {
	domain = strings.TrimPrefix(domain, "www.")
	domain = strings.ToLower(domain)

	// Check TLD-based tiers first.
	if strings.HasSuffix(domain, ".gov") || strings.HasSuffix(domain, ".mil") {
		return 1
	}
	if strings.HasSuffix(domain, ".edu") {
		return 1
	}

	// Check known low-credibility / content-farm domains (exact and parent).
	if knownLowCredibilityDomains[domain] {
		return 5
	}
	parts := strings.Split(domain, ".")
	for i := 1; i < len(parts)-1; i++ {
		parent := strings.Join(parts[i:], ".")
		if knownLowCredibilityDomains[parent] {
			return 5
		}
	}

	// Check known domain map.
	if tier, ok := domainTierMap[domain]; ok {
		return tier
	}

	// Check parent domains (e.g., "blog.nature.com" → "nature.com").
	for i := 1; i < len(parts)-1; i++ {
		parent := strings.Join(parts[i:], ".")
		if tier, ok := domainTierMap[parent]; ok {
			return tier
		}
	}

	// Unlisted domain (unrated).
	return 4
}

// domainTierMap maps known domains to their credibility tiers.
var domainTierMap = map[string]int{
	// Tier 1: Government / Academic / Established Research
	"nih.gov":                 1,
	"cdc.gov":                 1,
	"fda.gov":                 1,
	"epa.gov":                 1,
	"nasa.gov":                1,
	"nist.gov":                1,
	"energy.gov":              1,
	"defense.gov":             1,
	"state.gov":               1,
	"whitehouse.gov":          1,
	"congress.gov":            1,
	"gao.gov":                 1,
	"cbo.gov":                 1,
	"bls.gov":                 1,
	"census.gov":              1,
	"usgs.gov":                1,
	"noaa.gov":                1,
	"doi.gov":                 1,
	"va.gov":                  1,
	"dhs.gov":                 1,
	"fbi.gov":                 1,
	"sec.gov":                 1,
	"ftc.gov":                 1,
	"federalregister.gov":     1,
	"europa.eu":               1,
	"who.int":                 1,
	"un.org":                  1,
	"worldbank.org":           1,
	"imf.org":                 1,
	"nato.int":                1,
	"nature.com":              1,
	"science.org":             1,
	"thelancet.com":           1,
	"nejm.org":                1,
	"bmj.com":                 1,
	"pnas.org":                1,
	"cell.com":                1,
	"arxiv.org":               1,
	"pubmed.ncbi.nlm.nih.gov": 1,
	"scholar.google.com":      1,
	"jstor.org":               1,
	"ieee.org":                1,
	"acm.org":                 1,

	// Tier 2: Major News / Established Tech Publications
	"reuters.com":            2,
	"apnews.com":             2,
	"bbc.com":                2,
	"bbc.co.uk":              2,
	"nytimes.com":            2,
	"washingtonpost.com":     2,
	"wsj.com":                2,
	"economist.com":          2,
	"ft.com":                 2,
	"bloomberg.com":          2,
	"cnbc.com":               2,
	"cnn.com":                2,
	"npr.org":                2,
	"pbs.org":                2,
	"theguardian.com":        2,
	"politico.com":           2,
	"thehill.com":            2,
	"foreignaffairs.com":     2,
	"foreignpolicy.com":      2,
	"cfr.org":                2,
	"rand.org":               2,
	"brookings.edu":          2,
	"csis.org":               2,
	"arstechnica.com":        2,
	"wired.com":              2,
	"techcrunch.com":         2,
	"theverge.com":           2,
	"zdnet.com":              2,
	"technologyreview.com":   2,
	"scientificamerican.com": 2,
	"newscientist.com":       2,
	"nationalgeographic.com": 2,
	"statista.com":           2,
	"github.com":             2,
	"stackoverflow.com":      2,
	"microsoft.com":          2,
	"google.com":             2,
	"amazon.com":             2,
	"apple.com":              2,
	"docs.google.com":        2,
	"cloud.google.com":       2,
	"aws.amazon.com":         2,
	"learn.microsoft.com":    2,

	// Tier 3: General / Industry / Blogs
	"forbes.com":             3,
	"businessinsider.com":    3,
	"inc.com":                3,
	"fastcompany.com":        3,
	"venturebeat.com":        3,
	"engadget.com":           3,
	"cnet.com":               3,
	"tomshardware.com":       3,
	"anandtech.com":          3,
	"pcmag.com":              3,
	"howtogeek.com":          3,
	"makeuseof.com":          3,
	"digitaltrends.com":      3,
	"towardsdatascience.com": 3,
	"hackernews.com":         3,
	"infoworld.com":          3,
	"theregister.com":        3,
	"siliconangle.com":       3,
	"wikipedia.org":          3,
	"investopedia.com":       3,
	"healthline.com":         3,
	"mayoclinic.org":         3,
	"webmd.com":              3,

	// Tier 2: Reputable Science / Tech Sources (previously missing)
	"phys.org":              2,
	"sciencedaily.com":      2,
	"livescience.com":       2,
	"space.com":             2,
	"sciencenews.org":       2,
	"quantamagazine.org":    2,
	"spectrum.ieee.org":     2,
	"mitpress.mit.edu":      2,
	"docs.python.org":       2,
	"developer.mozilla.org": 2,
	"kubernetes.io":         2,
	"rust-lang.org":         2,
	"go.dev":                2,
	"doc.rust-lang.org":     2,
	"web.dev":               2,
	"datatracker.ietf.org":  2,
	"rfc-editor.org":        2,

	// Tier 3: General / Industry (previously missing)
	"dev.to":            3,
	"medium.com":        3,
	"hashnode.com":      3,
	"freecodecamp.org":  3,
	"baeldung.com":      3,
	"geeksforgeeks.org": 3,
}

// LIGHTWEIGHT INLINE SCORING (T12-3)
//
// scoreSource provides a simplified credibility score suitable for sorting
// search results before they enter the digest pipeline.
// Factors: domain reputation, recency (1yr window), content length (>500).

// scoreSource returns a 0.0-1.0 credibility score for a single search result.
// Used to sort results by quality before digesting so listed domains (tiers
// 1-3) are preferred ahead of unrated domains (tier 4), and known-bad /
// content-farm domains (tier 5) sort last.
//   - domain: tier 1-2 = 1.0, tier 3 = 0.75, tier 4 (unrated) = 0.30, tier 5 (known-bad) = 0.0
//   - recency: published within last year = 1.0, older decays to 0.3
//   - contentLength: >500 chars = 1.0, otherwise 0.5
//
// Final score = (domainWeight*0.50 + recencyWeight*0.25 + lengthWeight*0.25).
func scoreSource(rawURL string, contentLength int, publishedAt time.Time) float64 {
	domain := extractSourceDomain(rawURL)
	tier := getDomainTier(domain)

	// Domain score
	var domainWeight float64
	switch {
	case tier <= 2:
		domainWeight = 1.0
	case tier == 3:
		domainWeight = 0.75
	case tier == 5:
		domainWeight = 0.0
	default:
		domainWeight = 0.30
	}

	// Recency score (1yr = 1.0, decaying)
	var recencyWeight float64
	if publishedAt.IsZero() {
		recencyWeight = 0.5 // unknown date
	} else {
		age := time.Since(publishedAt)
		days := age.Hours() / 24
		switch {
		case days <= 365:
			recencyWeight = 1.0
		case days <= 730:
			recencyWeight = 0.7
		case days <= 1825:
			recencyWeight = 0.5
		default:
			recencyWeight = 0.3
		}
	}

	// Content length score
	var lengthWeight float64
	if contentLength > 500 {
		lengthWeight = 1.0
	} else {
		lengthWeight = 0.5
	}

	return domainWeight*0.50 + recencyWeight*0.25 + lengthWeight*0.25
}

// SortResultsByCredibility sorts search results in-place by credibility score
// (highest first). Uses snippet length as a proxy for content length.
func SortResultsByCredibility(results []SearchResult) {
	sort.SliceStable(results, func(i, j int) bool {
		si := scoreSource(results[i].URL, len(results[i].Snippet), time.Time{})
		sj := scoreSource(results[j].URL, len(results[j].Snippet), time.Time{})
		return si > sj
	})
}

// SCORING FUNCTIONS

// domainTierToScore converts a domain tier (1-5) to a 0.0-1.0 score.
func domainTierToScore(tier int) float64 {
	switch tier {
	case 1:
		return 1.0
	case 2:
		return 0.75
	case 3:
		return 0.50
	case 4:
		return 0.25
	case 5:
		return 0.10
	default:
		return 0.25
	}
}

// calculateRecencyScore computes a recency score based on publish date.
// Returns 1.0 for content less than 30 days old, decaying to 0.1 for
// content older than 5 years. Returns 0.5 if the date is unknown (zero).
func calculateRecencyScore(publishDate time.Time) float64 {
	if publishDate.IsZero() {
		return 0.5 // Unknown date — neutral score.
	}

	age := time.Since(publishDate)
	days := age.Hours() / 24

	switch {
	case days <= 30:
		return 1.0
	case days <= 90:
		return 0.9
	case days <= 180:
		return 0.8
	case days <= 365:
		return 0.7
	case days <= 730: // 2 years
		return 0.5
	case days <= 1825: // 5 years
		return 0.3
	default:
		return 0.1
	}
}

// countCrossReferences counts how many other sources share the same domain.
// This is a simple heuristic: if multiple results come from the same domain,
// it suggests the domain is a significant source for this topic.
func countCrossReferences(domain string, allSources []string) int {
	if domain == "" {
		return 0
	}

	count := 0
	for _, src := range allSources {
		srcDomain := extractSourceDomain(src)
		if srcDomain == domain {
			count++
		}
	}

	// Subtract 1 to not count self.
	if count > 0 {
		count--
	}
	return count
}

// extractSourceDomain extracts the domain from a URL string, stripping www.
func extractSourceDomain(rawURL string) string {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return ""
	}
	host := parsed.Hostname()
	host = strings.TrimPrefix(host, "www.")
	return strings.ToLower(host)
}

// CredibilityBadge returns a short text indicator for a credibility tier.
// Used in LaTeX reports to annotate citations.
func CredibilityBadge(tier string) string {
	switch tier {
	case "high":
		return "[H]"
	case "medium":
		return "[M]"
	case "low":
		return "[L]"
	default:
		return "[?]"
	}
}

// formatSourceMixNote builds a concise plain-language disclosure of how many
// gathered sources were on the built-in established domain list vs unrated or
// known low-credibility. Returns "" when all sources are established.
func formatSourceMixNote(summary CredibilitySummary) string {
	if summary.Total == 0 || (summary.UnratedCount == 0 && summary.LowCount == 0) {
		return ""
	}
	established := summary.HighCount + summary.MedCount
	parts := []string{fmt.Sprintf("%d established", established)}
	if summary.UnratedCount > 0 {
		parts = append(parts, fmt.Sprintf("%d unrated", summary.UnratedCount))
	}
	if summary.LowCount > 0 {
		parts = append(parts, fmt.Sprintf("%d low-credibility", summary.LowCount))
	}
	if summary.UnratedCount > 0 {
		return fmt.Sprintf(
			"**Source mix:** %s. Sources from sites that are not on RigRun's built-in lists are marked unrated. Unrated sites score lower on the domain part of the confidence figure than established ones.",
			strings.Join(parts, ", "),
		)
	}
	return fmt.Sprintf("**Source mix:** %s.", strings.Join(parts, ", "))
}

// appendSourceMixNote inserts the source-mix disclosure into the report body
// (immediately before "## References" when present, or at the end of the
// report) so exported and displayed reports transparently state how many
// sources were unrated.
func appendSourceMixNote(reportContent string, summary CredibilitySummary) string {
	note := formatSourceMixNote(summary)
	if note == "" || strings.TrimSpace(reportContent) == "" {
		return reportContent
	}
	if strings.Contains(reportContent, "**Source mix:**") {
		return reportContent
	}
	if refIdx := strings.Index(reportContent, "\n## References"); refIdx >= 0 {
		return reportContent[:refIdx] + "\n\n" + note + "\n" + reportContent[refIdx:]
	}
	return strings.TrimRight(reportContent, "\n") + "\n\n" + note + "\n"
}
