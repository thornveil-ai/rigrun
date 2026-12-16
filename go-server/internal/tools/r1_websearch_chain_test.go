// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

const braveSampleHTML = `
<div class="snippet svelte-abc" data-pos="0" data-type="web">
  <a href="https://go.dev/doc/devel/release" class="svelte-14r20fy l1">
    <div class="title search-snippet-title" title="Go Release History">Go Release History</div>
  </a>
  <div class="content line-clamp-dynamic">Go 1.26 is the latest stable release.</div>
</div>`

func closedLoopbackURL(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return "http://127.0.0.1:" + strconv.Itoa(port)
}

func TestR1_DuckDuckGoClassifies202And429AndUnparseableHTML(t *testing.T) {
	t.Run("202 bot check", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`<html><body>anomaly challenge</body></html>`))
		}))
		defer srv.Close()

		e := &DuckDuckGoSearchExecutor{BaseURL: srv.URL + "/html/"}
		res, err := e.Execute(sandbox.WithClassification(context.Background(), "UNCLASSIFIED"), map[string]interface{}{"query": "golang release"})
		if err != nil {
			t.Fatalf("Execute: %v", err)
		}
		if res.Success {
			t.Fatalf("expected failure on HTTP 202, got success: %q", res.Output)
		}
		lower := strings.ToLower(res.Error)
		if !strings.Contains(lower, "bot check") || !strings.Contains(res.Error, "202") {
			t.Errorf("error should classify HTTP 202 as bot check, got: %q", res.Error)
		}
	})

	t.Run("429 rate limited", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusTooManyRequests)
		}))
		defer srv.Close()

		e := &DuckDuckGoSearchExecutor{BaseURL: srv.URL + "/html/"}
		res, err := e.Execute(sandbox.WithClassification(context.Background(), "UNCLASSIFIED"), map[string]interface{}{"query": "golang release"})
		if err != nil {
			t.Fatalf("Execute: %v", err)
		}
		if res.Success {
			t.Fatalf("expected failure on HTTP 429")
		}
		lower := strings.ToLower(res.Error)
		if !strings.Contains(lower, "rate limit") || !strings.Contains(res.Error, "429") {
			t.Errorf("error should classify HTTP 429 as rate limited, got: %q", res.Error)
		}
	})

	t.Run("200 with changed HTML fails instead of silent empty success", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`<html><body><div>Unexpected layout changed</div></body></html>`))
		}))
		defer srv.Close()

		e := &DuckDuckGoSearchExecutor{BaseURL: srv.URL + "/html/"}
		res, err := e.Execute(sandbox.WithClassification(context.Background(), "UNCLASSIFIED"), map[string]interface{}{"query": "golang release"})
		if err != nil {
			t.Fatalf("Execute: %v", err)
		}
		if res.Success {
			t.Fatalf("expected failure when 200 HTML yields 0 parseable results, got success: %q", res.Output)
		}
	})
}

func TestR1_BraveClassifies429AndUnparseableHTMLFails(t *testing.T) {
	t.Run("429 rate limited", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusTooManyRequests)
		}))
		defer srv.Close()

		e := &BraveSearchExecutor{BaseURL: srv.URL + "/search"}
		res, err := e.Execute(sandbox.WithClassification(context.Background(), "UNCLASSIFIED"), map[string]interface{}{"query": "golang release"})
		if err != nil {
			t.Fatalf("Execute: %v", err)
		}
		if res.Success {
			t.Fatalf("expected failure on HTTP 429")
		}
		lower := strings.ToLower(res.Error)
		if !strings.Contains(lower, "rate limit") || !strings.Contains(res.Error, "429") {
			t.Errorf("error should classify HTTP 429 as rate limited, got: %q", res.Error)
		}
	})

	t.Run("200 with zero parsed results fails so fallback continues", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`<html><body><div>Brave changed markup</div></body></html>`))
		}))
		defer srv.Close()

		e := &BraveSearchExecutor{BaseURL: srv.URL + "/search"}
		res, err := e.Execute(sandbox.WithClassification(context.Background(), "UNCLASSIFIED"), map[string]interface{}{"query": "golang release"})
		if err != nil {
			t.Fatalf("Execute: %v", err)
		}
		if res.Success {
			t.Fatalf("BraveSearchExecutor returned Success=true on 0 parsed results, which breaks fallback chains")
		}
	})
}

func TestR1_FallbackChainFallsBackToBraveWhenDuckDuckGoReturns202(t *testing.T) {
	var ddgHits, braveHits atomic.Int64
	ddgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		ddgHits.Add(1)
		w.WriteHeader(http.StatusAccepted)
	}))
	defer ddgSrv.Close()

	braveSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		braveHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(braveSampleHTML))
	}))
	defer braveSrv.Close()

	chain := &FallbackWebSearchExecutor{
		BraveAPIKey: "",
		SearxNGURL:  closedLoopbackURL(t),
		DuckDuckGo:  &DuckDuckGoSearchExecutor{BaseURL: ddgSrv.URL + "/html/"},
		BraveHTML:   &BraveSearchExecutor{BaseURL: braveSrv.URL + "/search"},
	}

	start := time.Now()
	res, err := chain.Execute(sandbox.WithClassification(context.Background(), "UNCLASSIFIED"), map[string]interface{}{
		"query": "latest stable Go release",
	})
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	if !res.Success {
		t.Fatalf("expected Brave fallback to succeed when DDG returns 202, got error: %s", res.Error)
	}
	if !strings.Contains(res.Output, "Go Release History") {
		t.Errorf("expected Brave result in output, got: %q", res.Output)
	}
	if ddgHits.Load() != 1 || braveHits.Load() != 1 {
		t.Errorf("expected ddg=1 brave=1 hits, got ddg=%d brave=%d", ddgHits.Load(), braveHits.Load())
	}
	if elapsed > 3*time.Second {
		t.Errorf("closed SearxNG port should be skipped quickly, took %v", elapsed)
	}

	probeRes := chain.Probe(sandbox.WithClassification(context.Background(), "UNCLASSIFIED"), "latest stable Go release")
	if !probeRes.OK {
		t.Fatalf("expected probe OK, got reason=%q attempts=%+v", probeRes.Reason, probeRes.Attempts)
	}
	if probeRes.Provider != "Brave Search" {
		t.Errorf("probe Provider = %q, want %q", probeRes.Provider, "Brave Search")
	}
	if len(probeRes.ProviderOrder) != 4 {
		t.Errorf("expected 4 providers in order, got %v", probeRes.ProviderOrder)
	}
}

func TestR1_FallbackChainAllFailReportsClassifiedReasons(t *testing.T) {
	ddgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusAccepted)
	}))
	defer ddgSrv.Close()

	braveSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer braveSrv.Close()

	chain := &FallbackWebSearchExecutor{
		BraveAPIKey: "",
		SearxNGURL:  closedLoopbackURL(t),
		DuckDuckGo:  &DuckDuckGoSearchExecutor{BaseURL: ddgSrv.URL + "/html/"},
		BraveHTML:   &BraveSearchExecutor{BaseURL: braveSrv.URL + "/search"},
	}

	res, err := chain.Execute(sandbox.WithClassification(context.Background(), "UNCLASSIFIED"), map[string]interface{}{
		"query": "latest stable Go release",
	})
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	if res.Success {
		t.Fatalf("expected failure when all providers fail")
	}
	lower := strings.ToLower(res.Error)
	if !strings.Contains(lower, "duckduckgo") || !strings.Contains(lower, "202") {
		t.Errorf("combined failure should mention DuckDuckGo 202, got: %q", res.Error)
	}
	if !strings.Contains(lower, "brave") || !strings.Contains(lower, "429") {
		t.Errorf("combined failure should mention Brave 429, got: %q", res.Error)
	}
}

func TestR1_FallbackChainRespectsOfflineAndAC4WithoutNetwork(t *testing.T) {
	var hits atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(ddgBody))
	}))
	defer srv.Close()

	chain := &FallbackWebSearchExecutor{
		SearxNGURL: closedLoopbackURL(t),
		DuckDuckGo: &DuckDuckGoSearchExecutor{BaseURL: srv.URL + "/html/"},
		BraveHTML:  &BraveSearchExecutor{BaseURL: srv.URL + "/search"},
	}

	// AC-4 CUI refusal
	res, err := chain.Execute(sandbox.WithClassification(context.Background(), "CUI"), map[string]interface{}{"query": "secret"})
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	if res.Success || !strings.Contains(res.Error, "AC-4") {
		t.Fatalf("expected AC-4 refusal, got success=%v err=%q", res.Success, res.Error)
	}
	if hits.Load() != 0 {
		t.Fatalf("AC-4 refusal still hit network %d times", hits.Load())
	}

	// Offline / Air-gapped refusal
	offline.SetOfflineMode(true)
	defer offline.SetOfflineMode(false)

	probeRes := chain.Probe(sandbox.WithClassification(context.Background(), "UNCLASSIFIED"), "test")
	if probeRes.OK || !probeRes.Blocked {
		t.Fatalf("expected Blocked=true in offline mode, got %+v", probeRes)
	}
	if hits.Load() != 0 {
		t.Fatalf("offline probe still hit network %d times", hits.Load())
	}
}

func TestR1_WebSearchToolUsesFallbackChain(t *testing.T) {
	if _, ok := WebSearchTool.Executor.(*FallbackWebSearchExecutor); !ok {
		t.Fatalf("WebSearchTool.Executor is %T, want *FallbackWebSearchExecutor", WebSearchTool.Executor)
	}
}
