// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"context"
	"log"

	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// SEARXNG PROVIDER (T12-2)
//
// Wraps the existing tools.SearxNGSearchExecutor with a configurable base URL
// from SEARXNG_URL env var. Used as tertiary fallback in the search chain.
// Disabled when SEARXNG_URL is empty (default).

// SearXNGProvider implements web search using a SearxNG instance.
// Requires a configured base URL (SEARXNG_URL env var).
//
// ZERO CALLERS as of P3-197, and that is recorded rather than quietly relied
// on: nothing outside this file constructs a SearXNGProvider. executeSearch
// builds its own tools.SearxNGSearchExecutor instead. It is gated below anyway,
// because a provider that egresses without stating a marking is a hole the
// moment someone wires it up, and "it has no callers yet" is not a control.
type SearXNGProvider struct {
	BaseURL    string // SearxNG instance URL (from SEARXNG_URL env var)
	MaxResults int
	// Classification is the marking this search runs under. REQUIRED --
	// P3-197: an unset marking refuses rather than becoming UNCLASSIFIED at the
	// socket.
	Classification string
}

// Search performs a SearxNG search and returns parsed results.
// Returns nil, nil if BaseURL is empty (caller should skip).
func (s *SearXNGProvider) Search(ctx context.Context, query string) ([]SearchResult, error) {
	if s.BaseURL == "" {
		return nil, nil
	}

	if err := offline.CheckWebFetchAllowed(); err != nil {
		return nil, err
	}

	// P3-197: state the marking, or do not search.
	ctx, err := tools.StateEgressMarking(ctx, s.Classification)
	if err != nil {
		return nil, err
	}

	maxResults := s.MaxResults
	if maxResults == 0 {
		maxResults = 10
	}

	executor := &tools.SearxNGSearchExecutor{
		BaseURL:    s.BaseURL,
		MaxResults: maxResults,
	}

	result, err := executor.Execute(ctx, map[string]interface{}{
		"query":       query,
		"max_results": maxResults,
	})
	if err != nil {
		return nil, err
	}
	if !result.Success {
		return nil, nil
	}

	parsed := parseSearchOutput(result.Output, query)
	if len(parsed) > 0 {
		log.Printf("[research] searxng (%s): %d results for %q", s.BaseURL, len(parsed), query)
	}
	return parsed, nil
}
