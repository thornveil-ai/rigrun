// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

func TestR1_WebSearchTestEndpoint(t *testing.T) {
	srv := NewServerWithConfig(0, ServerConfig{})

	t.Run("is not a public unauthenticated path", func(t *testing.T) {
		for _, p := range []string{"/v1/web-search/test", "/api/v1/web-search/test"} {
			if isPublicPath(p) {
				t.Fatalf("%s must require authentication", p)
			}
		}
		// Verify fail-closed auth middleware blocks unauthenticated callers.
		unauthSrv := &Server{}
		rec := httptest.NewRecorder()
		unauthSrv.applyAuthMiddleware(srv.router).ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/web-search/test", nil))
		if rec.Code == http.StatusOK {
			t.Fatalf("unauthenticated request reached /api/v1/web-search/test: %d %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("returns probe result on both /v1 and /api/v1", func(t *testing.T) {
		offline.SetOfflineMode(false)
		srv.paranoidMode.Store(false)

		called := 0
		srv.webSearchProbeFn = func(ctx context.Context, query string) tools.WebSearchProbeResult {
			called++
			return tools.WebSearchProbeResult{
				OK:            true,
				Provider:      "Brave Search",
				ResultsCount:  5,
				LatencyMs:     123,
				ProviderOrder: []string{"Brave Search API", "SearxNG", "DuckDuckGo", "Brave Search"},
				Attempts: []tools.WebSearchProviderAttempt{
					{Provider: "DuckDuckGo", Status: "error", Detail: "DuckDuckGo bot check (HTTP 202)"},
					{Provider: "Brave Search", Status: "ok", ResultsCount: 5, LatencyMs: 123},
				},
			}
		}

		for _, path := range []string{"/v1/web-search/test", "/api/v1/web-search/test"} {
			w := doRequest(t, srv, http.MethodPost, path, nil)
			if w.Code != http.StatusOK {
				t.Fatalf("%s returned %d: %s", path, w.Code, w.Body.String())
			}
			var body tools.WebSearchProbeResult
			if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
				t.Fatalf("unmarshal %s: %v", path, err)
			}
			if !body.OK || body.Provider != "Brave Search" || body.ResultsCount != 5 {
				t.Errorf("%s unexpected payload: %+v", path, body)
			}
		}
		if called != 2 {
			t.Errorf("expected probe to be invoked twice, got %d", called)
		}
	})

	t.Run("refuses cleanly when offline/air-gapped", func(t *testing.T) {
		offline.SetOfflineMode(true)
		defer offline.SetOfflineMode(false)

		srv2 := NewServerWithConfig(0, ServerConfig{})
		probeCalled := false
		srv2.webSearchProbeFn = func(ctx context.Context, query string) tools.WebSearchProbeResult {
			probeCalled = true
			return tools.WebSearchProbeResult{OK: true}
		}

		w := doRequest(t, srv2, http.MethodPost, "/api/v1/web-search/test", nil)
		if w.Code != http.StatusOK {
			t.Fatalf("expected 200 blocked payload in offline mode, got %d: %s", w.Code, w.Body.String())
		}
		if probeCalled {
			t.Fatalf("probe function ran while offline mode was enabled")
		}
		var body tools.WebSearchProbeResult
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if body.OK || !body.Blocked {
			t.Fatalf("expected ok=false blocked=true in offline mode, got %+v", body)
		}
	})
}
