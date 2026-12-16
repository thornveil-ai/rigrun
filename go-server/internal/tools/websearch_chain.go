// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"context"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/offline"
)

// WebSearchProviderOrder is the single fallback order shared by the agentic
// WebSearch tool, Chat Web Search, Research, and the Settings provider check.
//
//  1. Brave Search API (when BRAVE_API_KEY is configured)
//  2. SearxNG (when SEARXNG_URL is configured or local localhost:8888 is listening)
//  3. DuckDuckGo HTML (keyless)
//  4. Brave Search HTML (keyless fallback)
var WebSearchProviderOrder = []string{
	"Brave Search API",
	"SearxNG",
	"DuckDuckGo",
	"Brave Search",
}

// WebSearchProviderAttempt records what one provider in the chain returned.
type WebSearchProviderAttempt struct {
	Provider     string `json:"provider"`
	Status       string `json:"status"` // "ok", "error", "not_configured", "unavailable", "blocked"
	Detail       string `json:"detail,omitempty"`
	ResultsCount int    `json:"results_count,omitempty"`
	LatencyMs    int64  `json:"latency_ms,omitempty"`
}

// WebSearchProbeResult is the structured result returned by Probe and
// POST /v1/web-search/test.
type WebSearchProbeResult struct {
	OK            bool                       `json:"ok"`
	Blocked       bool                       `json:"blocked"`
	Provider      string                     `json:"provider,omitempty"`
	ResultsCount  int                        `json:"results_count"`
	LatencyMs     int64                      `json:"latency_ms"`
	Reason        string                     `json:"reason,omitempty"`
	ProviderOrder []string                   `json:"provider_order"`
	Attempts      []WebSearchProviderAttempt `json:"attempts"`
}

// BraveAPISearchExecutor performs web search via the official Brave Search API
// when BRAVE_API_KEY is configured.
type BraveAPISearchExecutor struct {
	BaseURL    string
	APIKey     string
	MaxResults int
	Timeout    time.Duration
}

type braveAPIToolResponse struct {
	Web *struct {
		Results []struct {
			Title       string `json:"title"`
			URL         string `json:"url"`
			Description string `json:"description"`
		} `json:"results"`
	} `json:"web"`
}

// Execute queries the Brave Search JSON API.
func (e *BraveAPISearchExecutor) Execute(ctx context.Context, params map[string]interface{}) (Result, error) {
	if err := offline.CheckWebFetchAllowed(); err != nil {
		return Result{Success: false, Error: err.Error()}, nil
	}
	auth, err := AuthorizeEgressInContext(ctx, "WebSearch (Brave API)")
	if err != nil {
		return egressRefusalResult(err), nil
	}

	apiKey := e.APIKey
	if apiKey == "" {
		apiKey = strings.TrimSpace(os.Getenv("BRAVE_API_KEY"))
	}
	if apiKey == "" {
		return Result{Success: false, Error: "BRAVE_API_KEY not configured"}, nil
	}

	query := getStringParam(params, "query", "")
	if query == "" {
		return Result{Success: false, Error: "query parameter is required"}, nil
	}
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

	results, err := e.search(ctx, query, maxResults, apiKey, timeout, auth)
	if err != nil {
		return Result{Success: false, Error: err.Error()}, nil
	}
	if len(results) == 0 {
		return Result{Success: false, Error: "Brave Search API returned no results"}, nil
	}

	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("=== Brave Search API Results for: %s ===\n\n", query))
	for i, r := range results {
		sb.WriteString(fmt.Sprintf("[%d] %s\n", i+1, r.Title))
		sb.WriteString(fmt.Sprintf("    URL: %s\n", r.URL))
		if r.Snippet != "" {
			sb.WriteString(fmt.Sprintf("    %s\n", r.Snippet))
		}
		sb.WriteString("\n")
	}
	sb.WriteString(fmt.Sprintf("Found %d results.\n", len(results)))

	return Result{
		Success:    true,
		Output:     sb.String(),
		MatchCount: len(results),
	}, nil
}

func (e *BraveAPISearchExecutor) search(ctx context.Context, query string, maxResults int, apiKey string, timeout time.Duration, auth EgressAuthorization) ([]SearchResult, error) {
	if err := requireEgressAuthorization(auth, "WebSearch (Brave API)"); err != nil {
		return nil, err
	}
	base := e.BaseURL
	if base == "" {
		base = config.DefaultBraveSearchURL
	}
	apiURL := fmt.Sprintf("%s?q=%s&count=%d", base, url.QueryEscape(query), maxResults)

	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, "GET", apiURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Subscription-Token", apiKey)

	client := &http.Client{Timeout: timeout}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("Brave Search API connection failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		switch resp.StatusCode {
		case http.StatusTooManyRequests:
			return nil, fmt.Errorf("Brave Search API rate limited (HTTP 429)")
		case http.StatusUnauthorized, http.StatusForbidden:
			return nil, fmt.Errorf("Brave Search API key rejected (HTTP %d)", resp.StatusCode)
		default:
			return nil, fmt.Errorf("Brave Search API HTTP error: %d %s", resp.StatusCode, resp.Status)
		}
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, 5*1024*1024))
	if err != nil {
		return nil, err
	}
	var parsed braveAPIToolResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("Brave Search API JSON parse error: %w", err)
	}
	if parsed.Web == nil {
		return nil, nil
	}

	out := make([]SearchResult, 0, len(parsed.Web.Results))
	for _, r := range parsed.Web.Results {
		if r.URL == "" || r.Title == "" {
			continue
		}
		snippet := strings.TrimSpace(html.UnescapeString(r.Description))
		if len(snippet) > 300 {
			snippet = snippet[:300] + "..."
		}
		out = append(out, SearchResult{
			Title:   strings.TrimSpace(html.UnescapeString(r.Title)),
			URL:     r.URL,
			Snippet: snippet,
		})
	}
	return out, nil
}

// FallbackWebSearchExecutor walks the unified search provider chain in order:
// Brave Search API -> SearxNG -> DuckDuckGo HTML -> Brave Search HTML.
type FallbackWebSearchExecutor struct {
	MaxResults int

	// Optional overrides (primarily for tests; empty reads environment/defaults).
	BraveAPIKey string
	BraveAPIURL string
	SearxNGURL  string
	DuckDuckGo  *DuckDuckGoSearchExecutor
	BraveHTML   *BraveSearchExecutor
}

// searxngProbeTimeout bounds the local TCP check so an unstarted SearxNG
// instance fails fast instead of slowing every search query.
const searxngProbeTimeout = 400 * time.Millisecond

func searxngReachable(ctx context.Context, baseURL string) bool {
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

func (e *FallbackWebSearchExecutor) effectiveBraveAPIKey() string {
	if e.BraveAPIKey != "" {
		return e.BraveAPIKey
	}
	return strings.TrimSpace(os.Getenv("BRAVE_API_KEY"))
}

func (e *FallbackWebSearchExecutor) effectiveSearxNGURL() (string, bool) {
	if e.SearxNGURL != "" {
		return e.SearxNGURL, false
	}
	if envURL := strings.TrimSpace(os.Getenv("SEARXNG_URL")); envURL != "" {
		return envURL, true
	}
	return config.DefaultSearxNGURL, false
}

// Execute runs a search through the fallback chain, returning the first
// provider that succeeds with results or a combined classified failure reason.
func (e *FallbackWebSearchExecutor) Execute(ctx context.Context, params map[string]interface{}) (Result, error) {
	if err := offline.CheckWebFetchAllowed(); err != nil {
		return Result{Success: false, Error: err.Error()}, nil
	}
	if _, err := AuthorizeEgressInContext(ctx, "WebSearch"); err != nil {
		return egressRefusalResult(err), nil
	}

	query := getStringParam(params, "query", "")
	if query == "" {
		return Result{Success: false, Error: "query parameter is required"}, nil
	}

	maxResults := e.MaxResults
	if maxResults == 0 {
		maxResults = 5
	}
	if paramMax := getIntParam(params, "max_results", maxResults); paramMax > 0 {
		maxResults = paramMax
	}
	if maxResults > 10 {
		maxResults = 10
	}

	res, _ := e.runChain(ctx, query, maxResults)
	return res, nil
}

// Probe runs a diagnostic check against the search provider chain and reports
// which provider answered (or every provider failure) for Settings.
func (e *FallbackWebSearchExecutor) Probe(ctx context.Context, query string) WebSearchProbeResult {
	order := append([]string(nil), WebSearchProviderOrder...)
	if query == "" {
		query = "RigRun search test"
	}

	if err := offline.CheckWebFetchAllowed(); err != nil {
		reason := err.Error()
		return WebSearchProbeResult{
			OK:            false,
			Blocked:       true,
			Reason:        reason,
			ProviderOrder: order,
			Attempts: []WebSearchProviderAttempt{
				{Provider: "Policy", Status: "blocked", Detail: reason},
			},
		}
	}
	if _, err := AuthorizeEgressInContext(ctx, "WebSearch (Probe)"); err != nil {
		reason := err.Error()
		return WebSearchProbeResult{
			OK:            false,
			Blocked:       true,
			Reason:        reason,
			ProviderOrder: order,
			Attempts: []WebSearchProviderAttempt{
				{Provider: "Policy", Status: "blocked", Detail: reason},
			},
		}
	}

	maxResults := e.MaxResults
	if maxResults == 0 {
		maxResults = 5
	}
	_, probe := e.runChain(ctx, query, maxResults)
	return probe
}

func (e *FallbackWebSearchExecutor) runChain(ctx context.Context, query string, maxResults int) (Result, WebSearchProbeResult) {
	order := append([]string(nil), WebSearchProviderOrder...)
	startTotal := time.Now()
	var attempts []WebSearchProviderAttempt
	var failureReasons []string

	params := map[string]interface{}{
		"query":       query,
		"max_results": maxResults,
	}

	// 1. Brave Search API (when BRAVE_API_KEY is configured)
	if key := e.effectiveBraveAPIKey(); key != "" {
		t0 := time.Now()
		exec := &BraveAPISearchExecutor{
			BaseURL:    e.BraveAPIURL,
			APIKey:     key,
			MaxResults: maxResults,
		}
		res, err := exec.Execute(ctx, params)
		ms := time.Since(t0).Milliseconds()
		if err == nil && res.Success && res.MatchCount > 0 {
			attempts = append(attempts, WebSearchProviderAttempt{
				Provider:     "Brave Search API",
				Status:       "ok",
				ResultsCount: res.MatchCount,
				LatencyMs:    ms,
			})
			return res, WebSearchProbeResult{
				OK:            true,
				Provider:      "Brave Search API",
				ResultsCount:  res.MatchCount,
				LatencyMs:     time.Since(startTotal).Milliseconds(),
				ProviderOrder: order,
				Attempts:      attempts,
			}
		}
		detail := res.Error
		if err != nil {
			detail = err.Error()
		}
		if detail == "" {
			detail = "Brave Search API returned no results"
		}
		attempts = append(attempts, WebSearchProviderAttempt{
			Provider:  "Brave Search API",
			Status:    "error",
			Detail:    detail,
			LatencyMs: ms,
		})
		failureReasons = append(failureReasons, detail)
	} else {
		attempts = append(attempts, WebSearchProviderAttempt{
			Provider: "Brave Search API",
			Status:   "not_configured",
		})
	}

	// 2. SearxNG (configured SEARXNG_URL or local localhost:8888 if listening)
	searxURL, searxExplicit := e.effectiveSearxNGURL()
	if searxngReachable(ctx, searxURL) {
		t0 := time.Now()
		exec := &SearxNGSearchExecutor{
			BaseURL:    searxURL,
			MaxResults: maxResults,
		}
		res, err := exec.Execute(ctx, params)
		ms := time.Since(t0).Milliseconds()
		if err == nil && res.Success && res.MatchCount > 0 {
			attempts = append(attempts, WebSearchProviderAttempt{
				Provider:     "SearxNG",
				Status:       "ok",
				ResultsCount: res.MatchCount,
				LatencyMs:    ms,
			})
			return res, WebSearchProbeResult{
				OK:            true,
				Provider:      "SearxNG",
				ResultsCount:  res.MatchCount,
				LatencyMs:     time.Since(startTotal).Milliseconds(),
				ProviderOrder: order,
				Attempts:      attempts,
			}
		}
		detail := res.Error
		if err != nil {
			detail = err.Error()
		}
		if detail == "" {
			detail = "SearxNG returned no results"
		}
		attempts = append(attempts, WebSearchProviderAttempt{
			Provider:  "SearxNG",
			Status:    "error",
			Detail:    detail,
			LatencyMs: ms,
		})
		failureReasons = append(failureReasons, detail)
	} else {
		detail := fmt.Sprintf("not listening on %s", searxURL)
		attempts = append(attempts, WebSearchProviderAttempt{
			Provider: "SearxNG",
			Status:   "unavailable",
			Detail:   detail,
		})
		if searxExplicit {
			failureReasons = append(failureReasons, "SearxNG "+detail)
		}
	}

	// 3. DuckDuckGo HTML (keyless)
	ddgExec := e.DuckDuckGo
	if ddgExec == nil {
		ddgExec = &DuckDuckGoSearchExecutor{MaxResults: maxResults}
	}
	{
		t0 := time.Now()
		res, err := ddgExec.Execute(ctx, params)
		ms := time.Since(t0).Milliseconds()
		if err == nil && res.Success && res.MatchCount > 0 {
			attempts = append(attempts, WebSearchProviderAttempt{
				Provider:     "DuckDuckGo",
				Status:       "ok",
				ResultsCount: res.MatchCount,
				LatencyMs:    ms,
			})
			return res, WebSearchProbeResult{
				OK:            true,
				Provider:      "DuckDuckGo",
				ResultsCount:  res.MatchCount,
				LatencyMs:     time.Since(startTotal).Milliseconds(),
				ProviderOrder: order,
				Attempts:      attempts,
			}
		}
		detail := res.Error
		if err != nil {
			detail = err.Error()
		}
		if detail == "" {
			detail = "DuckDuckGo returned no results"
		}
		attempts = append(attempts, WebSearchProviderAttempt{
			Provider:  "DuckDuckGo",
			Status:    "error",
			Detail:    detail,
			LatencyMs: ms,
		})
		failureReasons = append(failureReasons, detail)
	}

	// 4. Brave Search HTML (keyless fallback)
	braveExec := e.BraveHTML
	if braveExec == nil {
		braveExec = &BraveSearchExecutor{MaxResults: maxResults}
	}
	{
		t0 := time.Now()
		res, err := braveExec.Execute(ctx, params)
		ms := time.Since(t0).Milliseconds()
		if err == nil && res.Success && res.MatchCount > 0 {
			attempts = append(attempts, WebSearchProviderAttempt{
				Provider:     "Brave Search",
				Status:       "ok",
				ResultsCount: res.MatchCount,
				LatencyMs:    ms,
			})
			return res, WebSearchProbeResult{
				OK:            true,
				Provider:      "Brave Search",
				ResultsCount:  res.MatchCount,
				LatencyMs:     time.Since(startTotal).Milliseconds(),
				ProviderOrder: order,
				Attempts:      attempts,
			}
		}
		detail := res.Error
		if err != nil {
			detail = err.Error()
		}
		if detail == "" {
			detail = "Brave Search returned no results"
		}
		attempts = append(attempts, WebSearchProviderAttempt{
			Provider:  "Brave Search",
			Status:    "error",
			Detail:    detail,
			LatencyMs: ms,
		})
		failureReasons = append(failureReasons, detail)
	}

	combined := strings.Join(failureReasons, "; ")
	if combined == "" {
		combined = "all web search providers failed"
	}
	return Result{
			Success: false,
			Error:   combined,
		}, WebSearchProbeResult{
			OK:            false,
			Blocked:       false,
			ResultsCount:  0,
			LatencyMs:     time.Since(startTotal).Milliseconds(),
			Reason:        combined,
			ProviderOrder: order,
			Attempts:      attempts,
		}
}
