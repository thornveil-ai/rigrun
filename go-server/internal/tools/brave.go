// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

// PERFORMANCE: Pre-compiled regex for Brave Search HTML parsing

var (
	// Brave Search result patterns (2025+ HTML structure)
	// Each result is in: <div class="snippet svelte-..." data-pos="N" data-type="web">
	// Title+URL: <a href="URL" ... class="svelte-14r20fy l1"> ... <div class="title ...">Title</div>
	// Snippet:   <div class="content desktop-default-regular ...">Snippet</div>

	braveResultRegex  = regexp.MustCompile(`(?s)<div[^>]+class="snippet\s+svelte-[^"]*"[^>]+data-type="web"[^>]*>(.+?)</div>\s*</div>\s*</div>\s*</div>`)
	braveTitleRegex   = regexp.MustCompile(`(?s)<div[^>]+class="title[^"]*search-snippet-title[^"]*"[^>]*title="([^"]*)"[^>]*>`)
	braveURLRegex     = regexp.MustCompile(`<a\s+href="([^"]+)"[^>]+class="svelte-[^"]*\s*l1"`)
	braveSnippetRegex = regexp.MustCompile(`(?s)<div[^>]+class="content[^"]*line-clamp-dynamic[^"]*"[^>]*>(.+?)</div>`)
)

// BRAVE SEARCH EXECUTOR

// BraveSearchExecutor implements web search using Brave Search HTML scraping.
// No API key required — scrapes the public search results page.
type BraveSearchExecutor struct {
	// BaseURL is the Brave search endpoint. Empty means the public one.
	//
	// Its two siblings (DuckDuckGoSearchExecutor, SearxNGSearchExecutor) have
	// always had this and this one did not, which meant every test of this
	// executor either skipped the network path or made a real request to
	// search.brave.com. A negative test that cannot point the executor at a
	// probe cannot assert that a refusal happened BEFORE the egress -- only
	// that the error string looked right -- and a regression in the AC-4 gate
	// would have been discovered by Brave's rate limiter.
	BaseURL string

	MaxResults int
	Timeout    time.Duration
	UserAgent  string
}

// braveSearchURL is the public Brave endpoint used when BaseURL is empty.
const braveSearchURL = "https://search.brave.com/search"

// Execute performs a Brave search and returns formatted results.
func (e *BraveSearchExecutor) Execute(ctx context.Context, params map[string]interface{}) (Result, error) {
	if err := offline.CheckWebFetchAllowed(); err != nil {
		return Result{Success: false, Error: err.Error()}, nil
	}

	// AC-4: content that may not leave this machine does not leave this
	// machine. Checked BEFORE the query is read out of params, so a refusal
	// costs nothing and touches nothing.
	auth, err := AuthorizeEgressInContext(ctx, "WebSearch (Brave)")
	if err != nil {
		return egressRefusalResult(err), nil
	}

	// Resolve defaults without mutating the receiver (safe for concurrent use).
	maxResults := e.MaxResults
	if maxResults == 0 {
		maxResults = 8
	}
	if paramMax := getIntParam(params, "max_results", maxResults); paramMax > 0 {
		maxResults = paramMax
	}
	if maxResults > 10 {
		maxResults = 10
	}
	timeout := e.Timeout
	if timeout == 0 {
		timeout = 15 * time.Second
	}
	userAgent := e.UserAgent
	if userAgent == "" {
		userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
	}

	// Extract query
	query, ok := params["query"].(string)
	if !ok || query == "" {
		return Result{Success: false, Error: "query parameter is required"}, nil
	}

	results, err := e.searchWithConfig(ctx, query, auth, timeout, userAgent)
	if err != nil {
		return Result{Success: false, Error: err.Error()}, nil
	}

	if len(results) == 0 {
		return Result{
			Success: false,
			Error:   "Brave Search returned no parseable results (possible page change or rate limit)",
		}, nil
	}

	// Limit results
	if len(results) > maxResults {
		results = results[:maxResults]
	}

	return Result{
		Success:    true,
		Output:     e.formatResults(query, results),
		MatchCount: len(results),
	}, nil
}

// auth is required: see the note on DuckDuckGoSearchExecutor.search (P3-189).
func (e *BraveSearchExecutor) search(ctx context.Context, query string, auth EgressAuthorization) ([]SearchResult, error) {
	timeout := e.Timeout
	if timeout == 0 {
		timeout = 15 * time.Second
	}
	userAgent := e.UserAgent
	if userAgent == "" {
		userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
	}
	return e.searchWithConfig(ctx, query, auth, timeout, userAgent)
}

func (e *BraveSearchExecutor) searchWithConfig(ctx context.Context, query string, auth EgressAuthorization, timeout time.Duration, userAgent string) ([]SearchResult, error) {
	if err := requireEgressAuthorization(auth, "WebSearch (Brave)"); err != nil {
		return nil, err
	}
	base := e.BaseURL
	if base == "" {
		base = braveSearchURL
	}
	searchURL := base + "?q=" + url.QueryEscape(query)

	req, err := http.NewRequestWithContext(ctx, "GET", searchURL, nil)
	if err != nil {
		return nil, err
	}

	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9")

	client := &http.Client{Timeout: timeout}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("Brave Search connection failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		switch resp.StatusCode {
		case http.StatusTooManyRequests:
			return nil, fmt.Errorf("Brave Search rate limited (HTTP 429)")
		case http.StatusAccepted, http.StatusForbidden:
			return nil, fmt.Errorf("Brave Search bot check (HTTP %d)", resp.StatusCode)
		default:
			return nil, fmt.Errorf("Brave Search HTTP error: %d %s", resp.StatusCode, resp.Status)
		}
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, 5*1024*1024))
	if err != nil {
		return nil, err
	}

	return e.parseHTML(string(body)), nil
}

func (e *BraveSearchExecutor) parseHTML(html string) []SearchResult {
	var results []SearchResult

	// Strategy: Find all title divs and URL anchors, pair them with snippets.
	// Brave's structure per result:
	//   <div class="snippet" data-pos="N" data-type="web">
	//     <a href="URL" class="svelte-xxx l1">
	//       <div class="title search-snippet-title" title="Full Title">...</div>
	//     </a>
	//     <div class="content ... line-clamp-dynamic">Snippet text</div>
	//   </div>

	titleMatches := braveTitleRegex.FindAllStringSubmatch(html, 30)
	urlMatches := braveURLRegex.FindAllStringSubmatch(html, 30)
	snippetMatches := braveSnippetRegex.FindAllStringSubmatch(html, 30)

	// Use the minimum of title and URL matches
	count := len(titleMatches)
	if len(urlMatches) < count {
		count = len(urlMatches)
	}

	for i := 0; i < count; i++ {
		title := ""
		if len(titleMatches[i]) >= 2 {
			title = cleanHTML(titleMatches[i][1])
		}
		rawURL := ""
		if len(urlMatches[i]) >= 2 {
			rawURL = urlMatches[i][1]
		}

		// Skip non-http URLs (internal brave links, etc.)
		if rawURL == "" || (!strings.HasPrefix(rawURL, "http://") && !strings.HasPrefix(rawURL, "https://")) {
			continue
		}

		snippet := ""
		if i < len(snippetMatches) && len(snippetMatches[i]) >= 2 {
			snippet = cleanHTML(snippetMatches[i][1])
			snippet = strings.TrimSpace(snippet)
			if len(snippet) > 300 {
				snippet = snippet[:300] + "..."
			}
		}

		if title != "" && rawURL != "" {
			results = append(results, SearchResult{
				Title:   title,
				URL:     rawURL,
				Snippet: snippet,
			})
		}
	}

	return results
}

func (e *BraveSearchExecutor) formatResults(query string, results []SearchResult) string {
	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("=== Brave Search Results for: %s ===\n\n", query))
	for i, r := range results {
		sb.WriteString(fmt.Sprintf("[%d] %s\n", i+1, r.Title))
		sb.WriteString(fmt.Sprintf("    URL: %s\n", r.URL))
		if r.Snippet != "" {
			sb.WriteString(fmt.Sprintf("    %s\n", r.Snippet))
		}
		sb.WriteString("\n")
	}
	sb.WriteString(fmt.Sprintf("Found %d results.\n", len(results)))
	return sb.String()
}
