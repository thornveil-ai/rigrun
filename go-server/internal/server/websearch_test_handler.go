// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"log"
	"net/http"
	"time"

	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// handleWebSearchTest runs a live diagnostic probe through the unified web
// search fallback chain (Brave Search API -> SearxNG -> DuckDuckGo HTML ->
// Brave Search HTML) so Settings can report which provider answered or why
// search failed without sending any user conversation data.
func (s *Server) handleWebSearchTest(w http.ResponseWriter, r *http.Request) {
	if s.paranoidMode.Load() || offline.IsOfflineMode() {
		result := tools.WebSearchProbeResult{
			OK:            false,
			Blocked:       true,
			Reason:        "air_gapped",
			ProviderOrder: append([]string(nil), tools.WebSearchProviderOrder...),
			Attempts: []tools.WebSearchProviderAttempt{
				{
					Provider: "Policy",
					Status:   "blocked",
					Detail:   "air_gapped",
				},
			},
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(result)
		return
	}

	probeCtx := sandbox.WithClassification(r.Context(), "UNCLASSIFIED")
	const probeQuery = "RigRun search test"

	var result tools.WebSearchProbeResult
	if s.webSearchProbeFn != nil {
		result = s.webSearchProbeFn(probeCtx, probeQuery)
	} else {
		chain := &tools.FallbackWebSearchExecutor{MaxResults: 5}
		result = chain.Probe(probeCtx, probeQuery)
	}

	log.Printf("WEB_SEARCH_TEST | ok=%v blocked=%v provider=%q results=%d latency_ms=%d reason=%q",
		result.OK, result.Blocked, result.Provider, result.ResultsCount, result.LatencyMs, result.Reason)
	recordNetworkCallAudit(r, "", "web_search_test", result.Provider, "probe", result.OK, result.Reason, time.Duration(result.LatencyMs)*time.Millisecond)

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(result)
}
