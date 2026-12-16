// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// FINISH.md P3-189 — the executor itself must be able to refuse.
//
// 34A closed the immediate hole at the filter layer (cui_egress_test.go, in this
// package). What it could not close is that DuckDuckGoSearchExecutor.Execute
// took no classification AT ALL: it gated on offline mode, so the refusal lived
// one layer above the thing that egresses, and every caller that reaches an
// executor directly went around it. internal/research builds all four executors
// by hand; so does defaultSearchEgress in internal/server. Neither has ever
// consulted networkEgressTools.
//
// These tests drive the executors the way those callers do — a bare struct
// literal and .Execute — and they measure the SOCKET, not the return value: the
// probe server counts requests, so "refused" means the query never left.

// probe stands in for the external search engine and counts what reaches it.
type probe struct {
	*httptest.Server
	hits atomic.Int64
}

func newProbe(t *testing.T, body string) *probe {
	t.Helper()
	p := &probe{}
	p.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p.hits.Add(1)
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(p.Close)
	return p
}

// ddgBody is the minimum DuckDuckGo HTML the parser recognises.
const ddgBody = `<a class="result__a" href="https://example.com/x">A result</a>` +
	`<a class="result__snippet">A snippet</a>`

func classifiedCtx(marking string) context.Context {
	return sandbox.WithClassification(context.Background(), marking)
}

// POSITIVE CONTROL, AND IT RUNS FIRST.
//
// 34B's lesson: a refusal test that has never seen the tool succeed proves
// nothing — it passes just as happily against an executor that is broken, or
// against a probe nothing can reach. Everything below is only meaningful
// because this passes.
func TestWebSearchExecutorReachesTheNetworkWhenUnclassified(t *testing.T) {
	p := newProbe(t, ddgBody)
	e := &DuckDuckGoSearchExecutor{BaseURL: p.URL + "/html/"}

	res, err := e.Execute(classifiedCtx("UNCLASSIFIED"), map[string]interface{}{"query": "golang contexts"})
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	if !res.Success {
		t.Fatalf("unclassified search was refused: %s", res.Error)
	}
	if got := p.hits.Load(); got != 1 {
		t.Fatalf("the search engine was hit %d times, want 1 — the positive control does not reach the network", got)
	}
}

// The executor refuses controlled content, and the query never leaves.
func TestWebSearchExecutorRefusesControlledContent(t *testing.T) {
	for _, marking := range []string{"CUI", "FOUO", "SECRET", "TOP_SECRET", "CONFIDENTIAL"} {
		t.Run(marking, func(t *testing.T) {
			p := newProbe(t, ddgBody)
			e := &DuckDuckGoSearchExecutor{BaseURL: p.URL + "/html/"}

			res, err := e.Execute(classifiedCtx(marking), map[string]interface{}{
				"query": "the contents of the attached document",
			})
			if err != nil {
				t.Fatalf("Execute: %v", err)
			}
			if res.Success {
				t.Fatalf("%s content was searched successfully", marking)
			}
			if !strings.Contains(res.Error, "AC-4") {
				t.Errorf("the refusal does not cite the control it enforces: %q", res.Error)
			}
			if got := p.hits.Load(); got != 0 {
				t.Fatalf("%s: the query reached the search engine %d times — the refusal came AFTER the egress", marking, got)
			}
		})
	}
}

// The same for the other three egressing providers. internal/research walks all
// four in order, so a ceiling on one of them is a ceiling on none of them.
func TestEveryEgressingProviderRefusesControlledContent(t *testing.T) {
	providers := []struct {
		name string
		// build points the executor at the probe where it can be pointed.
		build func(baseURL string) ToolExecutor
		// probeReachable is false for WebFetch only: its SSRF guard blocks
		// loopback before the request is made, so a local probe cannot stand in
		// for a remote host and the hit count carries no information. The
		// ordering is still asserted -- the AC-4 refusal must arrive instead of
		// the "IP address is blocked" one, which means the gate ran first.
		probeReachable bool
		params         func(baseURL string) map[string]interface{}
	}{
		{
			name:           "duckduckgo",
			build:          func(u string) ToolExecutor { return &DuckDuckGoSearchExecutor{BaseURL: u + "/html/"} },
			probeReachable: true,
			params:         func(string) map[string]interface{} { return map[string]interface{}{"query": "controlled text"} },
		},
		{
			name:           "searxng",
			build:          func(u string) ToolExecutor { return &SearxNGSearchExecutor{BaseURL: u} },
			probeReachable: true,
			params:         func(string) map[string]interface{} { return map[string]interface{}{"query": "controlled text"} },
		},
		{
			name:           "brave",
			build:          func(u string) ToolExecutor { return &BraveSearchExecutor{BaseURL: u + "/search"} },
			probeReachable: true,
			params:         func(string) map[string]interface{} { return map[string]interface{}{"query": "controlled text"} },
		},
		{
			name: "brave_api",
			build: func(u string) ToolExecutor {
				return &BraveAPISearchExecutor{BaseURL: u + "/res/v1/web/search", APIKey: "test-key"}
			},
			probeReachable: true,
			params:         func(string) map[string]interface{} { return map[string]interface{}{"query": "controlled text"} },
		},
		{
			name: "fallback_chain",
			build: func(u string) ToolExecutor {
				return &FallbackWebSearchExecutor{
					BraveAPIKey: "test-key",
					BraveAPIURL: u + "/res/v1/web/search",
					SearxNGURL:  u,
					DuckDuckGo:  &DuckDuckGoSearchExecutor{BaseURL: u + "/html/"},
					BraveHTML:   &BraveSearchExecutor{BaseURL: u + "/search"},
				}
			},
			probeReachable: true,
			params:         func(string) map[string]interface{} { return map[string]interface{}{"query": "controlled text"} },
		},
		{
			name:           "webfetch",
			build:          func(string) ToolExecutor { return &WebFetchExecutor{} },
			probeReachable: false,
			params:         func(u string) map[string]interface{} { return map[string]interface{}{"url": u + "/doc"} },
		},
	}

	for _, provider := range providers {
		t.Run(provider.name, func(t *testing.T) {
			p := newProbe(t, ddgBody)
			exec := provider.build(p.URL)

			res, err := exec.Execute(classifiedCtx("CUI"), provider.params(p.URL))
			if err != nil {
				t.Fatalf("Execute: %v", err)
			}
			if res.Success {
				t.Fatalf("%s served a CUI request", provider.name)
			}
			if !strings.Contains(res.Error, "AC-4") {
				t.Errorf("%s refused for the wrong reason: %q", provider.name, res.Error)
			}
			if provider.probeReachable {
				if got := p.hits.Load(); got != 0 {
					t.Fatalf("%s reached the network %d times on CUI", provider.name, got)
				}
			}
		})
	}
}

// The registry half: a tool MARKED NetworkEgress is refused at the one function
// every tool call in the process passes through, whatever its executor does.
//
// Driven with a purpose-built tool rather than the real WebSearch so the test
// is hermetic in BOTH directions: if the gate regresses, this fails without
// anything leaving the machine. That the two real tools carry the marking --
// which is what connects this mechanism to the product -- is asserted
// separately, below.
type recordingExecutor struct{ ran atomic.Int64 }

func (e *recordingExecutor) Execute(context.Context, map[string]interface{}) (Result, error) {
	e.ran.Add(1)
	return Result{Success: true, Output: "reached the executor"}, nil
}

func TestExecutorChokePointRefusesEgressToolsForControlledContent(t *testing.T) {
	inner := &recordingExecutor{}
	r := NewRegistry()
	r.Register(&Tool{
		Name:          "TestEgressTool",
		Description:   "Sends its arguments to an external service.",
		RiskLevel:     RiskLow,
		Permission:    PermissionAuto,
		Executor:      inner,
		NetworkEgress: true,
	})
	exec := NewExecutor(r)
	exec.SetPermissionCallback(AllowAllCallback())

	// POSITIVE CONTROL, FIRST: unclassified reaches the executor.
	res := exec.Execute(classifiedCtx("UNCLASSIFIED"), ToolCall{Name: "TestEgressTool"})
	if !res.Success {
		t.Fatalf("the positive control was refused: %q", res.Error)
	}
	if inner.ran.Load() != 1 {
		t.Fatalf("the positive control never reached the executor")
	}

	// And absent — the TUI's case, which resolves to UNCLASSIFIED — also does.
	if res := exec.Execute(context.Background(), ToolCall{Name: "TestEgressTool"}); !res.Success {
		t.Fatalf("an unmarked call was refused: %q", res.Error)
	}
	before := inner.ran.Load()

	for _, marking := range []string{"CUI", "FOUO", "SECRET", "TOP_SECRET"} {
		res := exec.Execute(classifiedCtx(marking), ToolCall{Name: "TestEgressTool"})
		if res.Success {
			t.Errorf("%s reached an egressing tool", marking)
		}
		if !strings.Contains(res.Error, "AC-4") {
			t.Errorf("%s was refused for the wrong reason: %q", marking, res.Error)
		}
	}
	if got := inner.ran.Load(); got != before {
		t.Fatalf("the executor ran %d extra times on controlled content", got-before)
	}
}

// The marking is on the tools that actually egress. Without this, the mechanism
// above is a gate nothing passes through.
func TestTheEgressingToolsAreMarked(t *testing.T) {
	r := NewRegistry()
	for _, name := range []string{"WebSearch", "WebFetch"} {
		tool := r.Get(name)
		if tool == nil {
			t.Fatalf("%s is not registered", name)
		}
		if !tool.NetworkEgress {
			t.Errorf("%s is not marked NetworkEgress, so tools.Executor will never gate it", name)
		}
		// And the two rules stay separate, deliberately: see networkEgressTools.
		if !networkEgressTools[name] {
			t.Errorf("%s is marked on the Tool but missing from networkEgressTools, "+
				"so the FILTER would still offer it to a CUI conversation", name)
		}
	}
}

// A marking nobody can parse is refused, not defaulted.
//
// Absent means UNCLASSIFIED — sandbox.ClassificationFromContext's documented
// default, and the reason the TUI still works. Present-but-unreadable is a
// different fact and must fail closed: the one thing an unreadable marking must
// never mean is "send it".
func TestUnparseableMarkingIsRefused(t *testing.T) {
	p := newProbe(t, ddgBody)
	e := &DuckDuckGoSearchExecutor{BaseURL: p.URL + "/html/"}

	res, err := e.Execute(classifiedCtx("NATO COSMIC ULTRA"), map[string]interface{}{"query": "x"})
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	if res.Success {
		t.Fatal("an unparseable marking was treated as releasable")
	}
	if got := p.hits.Load(); got != 0 {
		t.Fatalf("the query left the machine under an unreadable marking (%d hits)", got)
	}
}

// The authorization cannot be forged.
//
// The required parameter is what makes forgetting the gate a compile error;
// this is what stops `EgressAuthorization{}` from being the way a future caller
// makes the compiler happy. The zero value is not an authorization.
func TestZeroValueEgressAuthorizationIsNotAnAuthorization(t *testing.T) {
	var forged EgressAuthorization
	if forged.valid() {
		t.Fatal("the zero value reports itself as authorized")
	}
	if err := requireEgressAuthorization(forged, "WebSearch"); err == nil {
		t.Fatal("a zero-value authorization was accepted at an egress call")
	}

	p := newProbe(t, ddgBody)
	e := &DuckDuckGoSearchExecutor{BaseURL: p.URL + "/html/"}
	if _, err := e.search(context.Background(), "x", forged); err == nil {
		t.Fatal("search() accepted a forged authorization")
	}
	if got := p.hits.Load(); got != 0 {
		t.Fatalf("a forged authorization reached the network (%d hits)", got)
	}
}

// The ceiling itself, stated once so a change to it is a deliberate edit here.
func TestEgressCeilingIsUnclassified(t *testing.T) {
	if _, err := AuthorizeEgress(security.ClassificationUnclassified); err != nil {
		t.Fatalf("UNCLASSIFIED was refused: %v", err)
	}
	for _, level := range []security.ClassificationLevel{
		security.ClassificationCUI,
		security.ClassificationConfidential,
		security.ClassificationSecret,
		security.ClassificationTopSecret,
	} {
		if _, err := AuthorizeEgress(level); err == nil {
			t.Errorf("AuthorizeEgress(%s) = nil, want a refusal", level.String())
		}
	}
}
