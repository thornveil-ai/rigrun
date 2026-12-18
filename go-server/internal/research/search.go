// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"context"
	"encoding/json"
	"fmt"
	"html"
	"log"
	"net"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// PARALLEL SEARCH EXECUTOR
//
// Executes multiple DuckDuckGo searches with rate limiting to avoid 429s.
// Max 3 concurrent requests, 500ms pacing between launches.

// SearchConfig controls the parallel search behavior.
type SearchConfig struct {
	MaxConcurrency int           // Max parallel requests (default: 3)
	Pacing         time.Duration // Delay between launches (default: 500ms)
	MaxResults     int           // Results per query (default: 8)
	MaxQueries     int           // Total query cap (default: 15)
	BraveAPIKey    string        // Brave Search API key (BRAVE_API_KEY env var) — primary when set
	SearXNGURL     string        // SearxNG base URL (SEARXNG_URL env var) — tertiary fallback when set

	// Classification is the marking this research runs under, and it is
	// REQUIRED: SearchAll refuses rather than searching without one.
	//
	// P3-197. Every provider below is external egress, and every one of them
	// reads its marking off the context. This package built them by hand and
	// passed whatever context it was handed, so a caller arriving with a bare
	// context.Background() got the absent-marking default -- UNCLASSIFIED --
	// which is the one value the AC-4 ceiling permits. The research HTTP
	// handler computes a classification and refuses CUI and above before the
	// pipeline starts; that check is real, it is in a different file from the
	// sockets, and nothing carried it here.
	//
	// Deliberately NOT set by DefaultSearchConfig. A default here would
	// recreate exactly the silent permission this field exists to remove.
	Classification string
}

// DefaultSearchConfig returns sensible defaults for SearxNG meta-search.
// Serialized queries (concurrency=1) with 2s pacing prevents rate limiting
// from upstream search engines (Google, Bing, DuckDuckGo). With prior
// settings (concurrency=2, 800ms pacing), only ~5 queries per wave succeeded
// before engines started returning empty results.
func DefaultSearchConfig() SearchConfig {
	return SearchConfig{
		MaxConcurrency: 1,
		Pacing:         2000 * time.Millisecond,
		MaxResults:     10,
		MaxQueries:     80, // Total across all waves
	}
}

// SearchAllResult is the outcome of a batch search.
type SearchAllResult struct {
	Batches      []SearchBatch
	TotalSources int
	EmptyQueries []string
}

// runQuery is the search execution seam used by SearchAll (overridden in
// offline pipeline tests).
var runQuery = executeSearch

var questionLeadWords = map[string]bool{
	"when": true, "what": true, "why": true, "how": true,
	"who": true, "where": true, "which": true,
}

var auxiliaryQueryWords = map[string]bool{
	"is": true, "are": true, "was": true, "were": true,
	"did": true, "does": true, "do": true,
}

// rewordQuery rewrites a natural-language question into keyword form enriched
// with distinct words from its sub-topic name. Returns "" when the rewritten
// string equals the trimmed input ignoring case.
func rewordQuery(query, topic string) string {
	trimmed := strings.TrimSpace(query)
	if len(trimmed) >= 2 && trimmed[0] == '"' && trimmed[len(trimmed)-1] == '"' {
		trimmed = strings.TrimSpace(trimmed[1 : len(trimmed)-1])
	}
	trimmed = strings.TrimSpace(strings.TrimSuffix(trimmed, "?"))
	if trimmed == "" {
		return ""
	}

	words := strings.Fields(trimmed)
	if len(words) > 0 && questionLeadWords[strings.ToLower(words[0])] {
		words = words[1:]
	}

	var kept []string
	seen := make(map[string]bool)
	for _, w := range words {
		lw := strings.ToLower(w)
		if auxiliaryQueryWords[lw] {
			continue
		}
		kept = append(kept, w)
		seen[lw] = true
	}

	for _, tw := range strings.Fields(topic) {
		ltw := strings.ToLower(strings.Trim(tw, "\"?"))
		if ltw == "" || seen[ltw] {
			continue
		}
		kept = append(kept, ltw)
		seen[ltw] = true
	}

	reworded := strings.Join(kept, " ")
	if reworded == "" || strings.EqualFold(reworded, trimmed) {
		return ""
	}
	return reworded
}

// SearchAll executes all queries from the research plan in parallel with
// rate limiting. Calls the onProgress callback after each query completes.
func SearchAll(
	ctx context.Context,
	plan *ResearchPlan,
	config SearchConfig,
	onProgress func(query string, subTopicIndex int, resultCount int),
) (*SearchAllResult, error) {
	// P3-197: state the marking before any provider is reached.
	//
	// Done ONCE, here, rather than at each of the eight executor constructions
	// below and in executeSearch: the marking is a property of this research
	// run, every provider derives its context from this one, and a per-provider
	// version is eight places for the next provider to be added without.
	//
	// An unset Classification REFUSES. That is the change: it used to be an
	// unremarkable zero value that became UNCLASSIFIED at the socket.
	ctx, err := tools.StateEgressMarking(ctx, config.Classification)
	if err != nil {
		return nil, fmt.Errorf("research search refused: %w", err)
	}

	// Flatten queries round-robin across sub-topics (U3) so every sub-topic gets
	// its first query before any sub-topic gets a second. Depth-first flattening
	// spent all early (pre-rate-limit) queries on sub-topic 0, starving the other
	// sub-topics into no_sources when keyless providers throttled after ~5 queries.
	type queryJob struct {
		subTopicIndex int
		subTopicName  string
		query         string
	}
	var jobs []queryJob
	for qIdx := 0; len(jobs) < config.MaxQueries; qIdx++ {
		addedInRound := false
		for i, st := range plan.SubTopics {
			if qIdx < len(st.Queries) {
				jobs = append(jobs, queryJob{subTopicIndex: i, subTopicName: st.Name, query: st.Queries[qIdx]})
				addedInRound = true
				if len(jobs) >= config.MaxQueries {
					break
				}
			}
		}
		if !addedInRound {
			break
		}
	}

	// Results collector.
	var (
		mu           sync.Mutex
		batches      []SearchBatch
		totalSrc     int
		emptyQueries []string
	)

	// Semaphore for concurrency control. Acquire before spawning each worker so
	// round-robin order is preserved deterministically instead of racing goroutines
	// on the channel under slow responses or zero pacing.
	maxConc := config.MaxConcurrency
	if maxConc <= 0 {
		maxConc = 1
	}
	sem := make(chan struct{}, maxConc)

	var wg sync.WaitGroup
jobLoop:
	for i, job := range jobs {
		// Pacing: delay between launches (skip first).
		if i > 0 && config.Pacing > 0 {
			select {
			case <-ctx.Done():
				break jobLoop
			case <-time.After(config.Pacing):
			}
		}

		if ctx.Err() != nil {
			break
		}

		// Acquire semaphore before launching goroutine to preserve round-robin order.
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			break jobLoop
		}

		wg.Add(1)
		go func(j queryJob) {
			defer wg.Done()
			defer func() { <-sem }()

			results := runQuery(ctx, j.query, config.MaxResults, config.BraveAPIKey, config.SearXNGURL)
			if len(results) == 0 {
				log.Printf("[research] search EMPTY for query %q", j.query)
				if reworded := rewordQuery(j.query, j.subTopicName); reworded != "" {
					results = runQuery(ctx, reworded, config.MaxResults, config.BraveAPIKey, config.SearXNGURL)
					if len(results) == 0 {
						log.Printf("[research] search EMPTY for query %q", reworded)
					} else {
						log.Printf("[research] search OK: %d results for query %q", len(results), reworded)
					}
				}
			} else {
				log.Printf("[research] search OK: %d results for query %q", len(results), j.query)
			}

			mu.Lock()
			batches = append(batches, SearchBatch{
				SubTopicIndex: j.subTopicIndex,
				Query:         j.query,
				Results:       results,
			})
			totalSrc += len(results)
			if len(results) == 0 {
				emptyQueries = append(emptyQueries, j.query)
			}
			mu.Unlock()

			if onProgress != nil {
				onProgress(j.query, j.subTopicIndex, len(results))
			}
		}(job)
	}

	wg.Wait()

	return &SearchAllResult{
		Batches:      batches,
		TotalSources: totalSrc,
		EmptyQueries: emptyQueries,
	}, nil
}

// searxngRetryBackoff is how long executeSearch waits before re-asking a
// SearxNG instance that failed. It exists to ride out rate limiting.
const searxngRetryBackoff = 5 * time.Second

// searxngProbeTimeout bounds the reachability probe below. A loopback refusal
// answers in well under a millisecond; this only bounds the pathological case
// of a host that blackholes rather than refuses.
const searxngProbeTimeout = 400 * time.Millisecond

// searxngWorthRetrying reports whether a five-second backoff could plausibly
// change the answer.
//
// FINISH.md P0-2664. The test is STRUCTURAL -- can a TCP connection be
// established at all -- rather than a match on the error text, because the
// executor flattens its error to a string and Go spells a refused connection
// differently on every platform ("connection refused" on Linux, "connectex: No
// connection could be made because the target machine actively refused it" on
// Windows). A string list would have been right on the author's machine and
// wrong on somebody else's.
//
// A dial that SUCCEEDS is deliberately not treated as proof the instance is
// healthy: it only says something is listening, which is the condition under
// which a backoff is worth spending. A 429, a 503 or a slow response all dial
// fine and all still get their retry, which is what the backoff was written
// for.
//
// An unparseable URL is judged not worth retrying: nothing about it improves
// in five seconds.
func searxngWorthRetrying(ctx context.Context, baseURL string) bool {
	u, err := url.Parse(strings.TrimRight(baseURL, "/"))
	if err != nil || u.Host == "" {
		return false
	}
	host := u.Host
	if u.Port() == "" {
		if u.Scheme == "https" {
			host = net.JoinHostPort(u.Hostname(), "443")
		} else {
			host = net.JoinHostPort(u.Hostname(), "80")
		}
	}
	d := net.Dialer{Timeout: searxngProbeTimeout}
	conn, err := d.DialContext(ctx, "tcp", host)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// executeSearch runs a web search with a multi-provider fallback chain:
//
//  1. Brave Search API (primary, when BRAVE_API_KEY is set)
//  2. SearxNG (when SEARXNG_URL is set, or local Docker instance)
//  3. DuckDuckGo HTML scraping (always available)
//  4. Brave HTML scraping (last resort)
//
// Each provider gets one retry with backoff before falling through.
func executeSearch(ctx context.Context, query string, maxResults int, braveAPIKey, searxngURL string) []SearchResult {
	// Guard: no web searches in offline mode
	if err := offline.CheckWebFetchAllowed(); err != nil {
		log.Printf("[research] offline mode active, skipping web search for %q", query)
		return nil
	}

	// 1. Brave Search API (primary when key is set)
	if braveAPIKey != "" {
		provider := &BraveSearchProvider{APIKey: braveAPIKey, MaxResults: maxResults}
		results, err := provider.Search(ctx, query)
		if err == nil && len(results) > 0 {
			return filterLowQualityResults(results)
		}
		if err != nil {
			log.Printf("[research] brave API failed for %q: %v", query, err)
		}
	}

	// 2. SearxNG (when URL is configured or local Docker available)
	searxURL := searxngURL
	if searxURL == "" {
		// Try default local Docker instance
		searxURL = config.DefaultSearxNGURL
	}
	searxExecutor := &tools.SearxNGSearchExecutor{
		BaseURL:    searxURL,
		MaxResults: maxResults,
	}
	result, err := searxExecutor.Execute(ctx, map[string]interface{}{
		"query":       query,
		"max_results": maxResults,
	})
	if err == nil && result.Success {
		parsed := filterLowQualityResults(parseSearchOutput(result.Output, query))
		if len(parsed) > 0 {
			return parsed
		}
	}

	// SearxNG retry with backoff (rate limiting recovery).
	//
	// FINISH.md P0-2664. This used to be entered UNCONDITIONALLY, so every
	// research query on a machine without SearxNG slept five seconds waiting to
	// re-ask a port that had refused the connection -- 5.0 s of a measured
	// 5.67 s search phase, on the dev docker-compose default a stranger does not
	// run, in front of the provider that actually answers. The backoff is for
	// rate limiting and it is kept for that; it is not spent on a provider that
	// is not there.
	if searxngWorthRetrying(ctx, searxURL) {
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(searxngRetryBackoff):
		}
		result, err = searxExecutor.Execute(ctx, map[string]interface{}{
			"query":       query,
			"max_results": maxResults,
		})
		if err == nil && result.Success {
			parsed := filterLowQualityResults(parseSearchOutput(result.Output, query))
			if len(parsed) > 0 {
				return parsed
			}
		}
	} else {
		log.Printf("[research] searxng at %s is not accepting connections; skipping the %s backoff and falling through to the next provider", searxURL, searxngRetryBackoff)
	}

	// 3. DuckDuckGo HTML scraping (always available)
	ddgExecutor := &tools.DuckDuckGoSearchExecutor{
		MaxResults: maxResults,
	}
	result, err = ddgExecutor.Execute(ctx, map[string]interface{}{
		"query":       query,
		"max_results": maxResults,
	})
	if err == nil && result.Success {
		parsed := filterLowQualityResults(parseSearchOutput(result.Output, query))
		if len(parsed) > 0 {
			return parsed
		}
	} else if err != nil {
		log.Printf("[research] DuckDuckGo failed for %q: %v", query, err)
	} else if result.Error != "" {
		log.Printf("[research] DuckDuckGo failed for %q: %s", query, result.Error)
	}

	// 4. Brave HTML scraping (last resort)
	braveHTMLExecutor := &tools.BraveSearchExecutor{
		MaxResults: maxResults,
	}
	result, err = braveHTMLExecutor.Execute(ctx, map[string]interface{}{
		"query":       query,
		"max_results": maxResults,
	})
	if err != nil {
		log.Printf("[research] all search providers failed for %q: %v", query, err)
		return nil
	}
	if !result.Success {
		log.Printf("[research] Brave HTML failed for %q: %s — retrying once", query, result.Error)
		// Retry once after 2s backoff.
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(2 * time.Second):
		}
		result, err = braveHTMLExecutor.Execute(ctx, map[string]interface{}{
			"query":       query,
			"max_results": maxResults,
		})
		if err != nil || !result.Success {
			log.Printf("[research] search retry failed for %q: %s", query, result.Error)
			return nil
		}
	}

	return filterLowQualityResults(parseSearchOutput(result.Output, query))
}

// parseSearchOutput extracts SearchResult structs from DuckDuckGo formatted output.
// Format:
//
//	[1] Title
//	    URL: https://example.com
//	    Snippet text...
func parseSearchOutput(output, query string) []SearchResult {
	var results []SearchResult
	lines := strings.Split(output, "\n")

	var current *SearchResult
	for _, line := range lines {
		line = strings.TrimSpace(line)

		// Match "[N] Title"
		if len(line) > 3 && line[0] == '[' {
			idx := strings.Index(line, "]")
			if idx > 0 && idx < len(line)-1 {
				title := strings.TrimSpace(html.UnescapeString(line[idx+1:]))
				if title != "" {
					if current != nil {
						results = append(results, *current)
					}
					current = &SearchResult{Title: title}
				}
			}
			continue
		}

		// Match "URL: https://..."
		if strings.HasPrefix(line, "URL:") && current != nil {
			u := strings.TrimSpace(strings.TrimPrefix(line, "URL:"))
			current.URL = u
			current.Domain = extractDomain(u)
			continue
		}

		// Everything else is snippet (if we have a current result).
		if current != nil && line != "" && !strings.HasPrefix(line, "=") &&
			!strings.HasPrefix(line, "DuckDuckGo") && !strings.HasPrefix(line, "Found") {
			if current.Snippet == "" {
				current.Snippet = strings.TrimSpace(html.UnescapeString(line))
			}
		}
	}

	if current != nil {
		results = append(results, *current)
	}

	return results
}

// lowQualityDomains contains domains that produce unreliable or low-quality
// research citations. Results from these domains are filtered out before
// entering the digest pipeline. User-generated content sites, content farms,
// and social media are excluded because they lack editorial review and
// produce weak citations in formal reports.
var lowQualityDomains = map[string]bool{
	// Social media / user-generated content
	"reddit.com":    true,
	"quora.com":     true,
	"medium.com":    true,
	"twitter.com":   true,
	"x.com":         true,
	"facebook.com":  true,
	"linkedin.com":  true,
	"tiktok.com":    true,
	"instagram.com": true,
	"pinterest.com": true,
	"tumblr.com":    true,
	"threads.net":   true,
	// Content farms / SEO spam
	"ehow.com":        true,
	"buzzfeed.com":    true,
	"screenrant.com":  true,
	"cbr.com":         true,
	"gamerant.com":    true,
	"distractify.com": true,
	// AI-generated / low editorial
	"vetromebel.com": true, // showed up in fusion report as dubious source
}

// isLowQualityDomain checks if a domain (or any of its parent domains) is
// in the blocklist. Handles subdomains: "old.reddit.com" matches "reddit.com".
func isLowQualityDomain(domain string) bool {
	domain = strings.TrimPrefix(domain, "www.")
	// Check exact match first.
	if lowQualityDomains[domain] {
		return true
	}
	// Check if it's a subdomain of a blocked domain.
	// e.g., "old.reddit.com" → check "reddit.com"
	parts := strings.Split(domain, ".")
	for i := 1; i < len(parts)-1; i++ {
		parent := strings.Join(parts[i:], ".")
		if lowQualityDomains[parent] {
			return true
		}
	}
	return false
}

// filterLowQualityResults removes search results from unreliable domains.
func filterLowQualityResults(results []SearchResult) []SearchResult {
	filtered := make([]SearchResult, 0, len(results))
	for _, r := range results {
		if isLowQualityDomain(r.Domain) {
			log.Printf("[research] filtered low-quality source: %s (%s)", r.Domain, r.Title)
			continue
		}
		filtered = append(filtered, r)
	}
	return filtered
}

// extractDomain gets the domain from a URL string.
func extractDomain(rawURL string) string {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return ""
	}
	host := parsed.Hostname()
	// Strip "www." prefix.
	host = strings.TrimPrefix(host, "www.")
	return host
}

// REFINED SEARCH (Feature 5: Enhanced Deep Research)
//
// Iterative query refinement that uses initial results to generate better
// follow-up queries. Budgets 20-30% of search capacity for refined queries.

// generateRefinedQueries uses the LLM to generate refined queries from initial results.
func generateRefinedQueries(ctx context.Context, topic string, initial *SearchAllResult, ollamaURL string, model string) []QueryRefinement {
	// Summarize what was found per query.
	var queryResults strings.Builder
	seen := map[string]bool{}
	for _, batch := range initial.Batches {
		if seen[batch.Query] {
			continue
		}
		seen[batch.Query] = true
		queryResults.WriteString(fmt.Sprintf("- Query: \"%s\" → %d results", batch.Query, len(batch.Results)))
		if len(batch.Results) > 0 {
			queryResults.WriteString(" (e.g., " + batch.Results[0].Title + ")")
		}
		queryResults.WriteString("\n")
		if queryResults.Len() > 2000 {
			break
		}
	}

	prompt := fmt.Sprintf(QueryRefinementPrompt, topic, queryResults.String())

	messages := []llm.Message{
		{Role: "user", Content: prompt},
	}

	reqBody := llm.ChatRequest{
		Model:    model,
		Messages: messages,
		Stream:   false,
		Format:   "json",
		Options: &llm.Options{
			Temperature: 0.3,
			NumPredict:  512,
		},
	}

	resp, err := ollamaChatDirect(ctx, ollamaURL, reqBody)
	if err != nil {
		log.Printf("[research] query refinement LLM call failed: %v", err)
		return nil
	}

	var refinements []QueryRefinement
	if err := json.Unmarshal([]byte(resp), &refinements); err != nil {
		// Try extracting JSON array.
		cleaned := extractJSON(resp)
		if cleanErr := json.Unmarshal([]byte(cleaned), &refinements); cleanErr != nil {
			log.Printf("[research] query refinement parse failed: %v", err)
			return nil
		}
	}

	log.Printf("[research] generated %d refined queries", len(refinements))
	return refinements
}
