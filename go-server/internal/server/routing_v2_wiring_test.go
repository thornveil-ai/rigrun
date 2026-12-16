// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/router"
)

// P1-1 / P1-2 / P1-3.
//
// RouteQueryV2, HealthMonitor, the circuit breaker and DailyBudgetCents were
// all complete and all tested, and every one of those tests called the helper
// directly. A test that calls RouteQueryV2 proves RouteQueryV2 works; it
// proves nothing about whether a request a user makes ever reaches it.
//
// Every test in this file goes through POST /v1/chat/completions on a real
// httptest socket, or through the registered /api/v1/routing/* mux. Revert the
// wiring and they fail.

// newV2TestServer builds a server backed by a mock Ollama, with a live
// routing engine attached. Returns the server and the engine so a test can
// inspect the state the request actually routed against.
func newV2TestServer(t *testing.T, ollamaURL string, cfg router.EngineConfig, budgetCents float64) (*Server, *router.Engine) {
	t.Helper()

	// checkInterval is long and Start() is never called: these tests drive the
	// monitor from request outcomes, not from background probes, so there is
	// no goroutine and no network reach-out.
	hm := router.NewHealthMonitor("", false, time.Hour)
	bt := router.NewBudgetTracker(budgetCents, "")
	engine, err := router.NewEngine(hm, bt, cfg)
	if err != nil {
		t.Fatalf("building the routing engine: %v", err)
	}

	srv := NewServer(0)
	srv.mu.Lock()
	srv.backend = backend.WrapOllamaClient(llm.NewClientWithConfig(&llm.ClientConfig{
		BaseURL:      ollamaURL,
		DefaultModel: "gemma4:e4b",
	}))
	srv.mu.Unlock()
	srv.WithAuth(NoAuthConfig())
	srv.SetRoutingEngine(engine)

	return srv, engine
}

// postChat sends a non-streaming chat completion and returns the response.
func postChat(t *testing.T, baseURL, model, content string) *http.Response {
	t.Helper()
	body, err := json.Marshal(ChatCompletionRequest{
		Model:    model,
		Messages: []ChatMessage{{Role: "user", Content: content}},
	})
	if err != nil {
		t.Fatalf("marshalling the request: %v", err)
	}
	req, err := http.NewRequest("POST", baseURL+"/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("building the request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/chat/completions: %v", err)
	}
	return resp
}

// P1-1
//
// TestRealChatRequestIsRoutedByV2 drives an ordinary auto-model chat request
// and then asks the engine what it decided.
//
// Engine.Route is the ONLY writer of the engine's analytics ring buffer, and
// routeRequest's "auto" branch is the only caller of Engine.Route. So a
// non-empty buffer after one HTTP request is proof that the request went
// through V2, and the recorded tier matching the served X-Routing-Tier header
// is proof that the recorded decision is the decision that was acted on.
//
// Revert routeRequest to router.RouteQuery and TotalDecisions stays 0.
func TestRealChatRequestIsRoutedByV2(t *testing.T) {
	mockOllama := mockOllamaServer(t, defaultMockChatHandler(t))
	defer mockOllama.Close()

	srv, engine := newV2TestServer(t, mockOllama.URL, router.EngineConfig{
		SliderPosition: 0.0, // speed: keeps the decision on the free tiers
		EnabledTiers:   []router.Tier{router.TierLocal},
	}, 0)

	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	if n := engine.Analytics().Count(); n != 0 {
		t.Fatalf("engine analytics started at %d decisions, want 0", n)
	}

	resp := postChat(t, ts.URL, "auto", "v2wiring: what is the capital of France")
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /v1/chat/completions = %d, want 200", resp.StatusCode)
	}

	summary := engine.Analytics().GetSummary("24h")
	if summary.TotalDecisions != 1 {
		t.Fatalf("engine recorded %d routing decisions after one real chat request, want 1.\n"+
			"Only Engine.Route writes this buffer. Zero means the request was routed by something else "+
			"and RouteQueryV2 still has no production caller.", summary.TotalDecisions)
	}

	servedTier := resp.Header.Get("X-Routing-Tier")
	if servedTier == "" {
		t.Fatal("no X-Routing-Tier header on the response; cannot confirm the served tier")
	}
	if summary.TierDistribution[servedTier] != 1 {
		t.Errorf("engine recorded tiers %v but the response was served by %q; "+
			"the decision that was recorded is not the decision that was acted on",
			summary.TierDistribution, servedTier)
	}
	if servedTier != router.TierLocal.String() {
		t.Errorf("served tier = %q, want %q: only Local was enabled", servedTier, router.TierLocal.String())
	}
}

// P1-1 (no fallbacks)
//
// TestChatRequestRefusedWhenNoTierIsEligible pins the rule that a router which
// cannot decide must say so. The engine here permits only Opus and then sets a
// latency budget Opus cannot meet, so every tier is ineligible.
//
// The old RouteQueryV2 answered this with TierLocal and the words "falling
// back to local" -- a default presented as a decision. The old routeRequest
// could not have reported it at all, because it returned no error.
//
// Revert either half and this request returns 200 from the local model.
func TestChatRequestRefusedWhenNoTierIsEligible(t *testing.T) {
	mockOllama := mockOllamaServer(t, defaultMockChatHandler(t))
	defer mockOllama.Close()

	srv, _ := newV2TestServer(t, mockOllama.URL, router.EngineConfig{
		SliderPosition:  0.5,
		EnabledTiers:    []router.Tier{router.TierOpus},
		LatencyBudgetMs: 5, // Opus is ~3000ms; nothing survives
	}, 0)

	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	resp := postChat(t, ts.URL, "auto", "explain the tradeoffs in consensus protocol design")
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("POST /v1/chat/completions = %d, want 503 when no tier is eligible.\n"+
			"Answering from a tier the user disabled and calling it success is the defect, not the fallback.\nBody: %s",
			resp.StatusCode, raw)
	}
	if !bytes.Contains(raw, []byte("no_eligible_tier")) {
		t.Errorf("refusal body does not name the cause; got: %s", raw)
	}
}

// P1-2
//
// TestFailedChatRequestsTripTheLocalBreaker proves the circuit breaker is fed
// by real traffic, not only by synthetic probes and unit tests. The backend
// here fails every request; after failureThreshold (3) consecutive failures
// the breaker must be open, and the next auto-routed request must be refused
// rather than sent at a provider we know is down.
//
// Revert recordRoutingOutcome and the monitor never learns anything from the
// HTTP path: ConsecutiveFails stays 0 and the fourth request returns 500
// forever.
func TestFailedChatRequestsTripTheLocalBreaker(t *testing.T) {
	brokenOllama := mockOllamaServer(t, func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "backend exploded", http.StatusInternalServerError)
	})
	defer brokenOllama.Close()

	srv, engine := newV2TestServer(t, brokenOllama.URL, router.EngineConfig{
		SliderPosition: 0.0,
		EnabledTiers:   []router.Tier{router.TierLocal},
	}, 0)

	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	for i := 0; i < 3; i++ {
		resp := postChat(t, ts.URL, "auto", "v2wiring breaker probe")
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			t.Fatalf("request %d succeeded against a backend that returns 500", i+1)
		}
	}

	h := engine.Health().GetHealth(router.TierLocal)
	if h.ConsecutiveFails < 3 {
		t.Fatalf("Local ConsecutiveFails = %d after 3 failed HTTP requests, want >= 3.\n"+
			"The breaker is not being fed by the request path.", h.ConsecutiveFails)
	}
	if h.State != router.ProviderCircuitOpen {
		t.Fatalf("Local circuit state = %v after 3 failures, want Open", h.State)
	}

	// The breaker now has to change what happens next, not merely be
	// observable. Local is the only enabled tier and it is open, so there is
	// no eligible tier and the request must be refused.
	resp := postChat(t, ts.URL, "auto", "v2wiring breaker post-open")
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Errorf("after the breaker opened, POST /v1/chat/completions = %d, want 503.\nBody: %s",
			resp.StatusCode, raw)
	}
}

// P1-3
//
// TestExceedingDailyBudgetRefusesTheNextCloudRequest drives the literal
// verification: spend past the limit, then make a cloud request and be
// refused.
//
// The model here is an explicit cloud alias, which is the hard case: the
// router does not get to talk the user out of it by scoring a cheaper tier, so
// the budget has to be checked on that path or it is enforceable only in auto
// mode. Serving this from the local model and returning 200 would be the
// silent-default failure this item exists to remove.
//
// Revert the AuthorizeTier call in routeRequest and this returns 200.
func TestExceedingDailyBudgetRefusesTheNextCloudRequest(t *testing.T) {
	// routeRequest's cloud branch builds an AC-4 enforcer and FAILS CLOSED to
	// TierLocal when it cannot be audited, which would short-circuit the
	// budget check for an unrelated reason. Install a real audit logger so the
	// request reaches the budget gate.
	installProtectedAuditLogger(t)

	mockOllama := mockOllamaServer(t, defaultMockChatHandler(t))
	defer mockOllama.Close()

	srv, engine := newV2TestServer(t, mockOllama.URL, router.EngineConfig{
		SliderPosition: 0.5,
	}, 100.0) // one dollar for the day

	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	// Under budget: the cloud request is authorized. It will not succeed --
	// no cloud client is configured in this test -- but it must not be
	// refused for BUDGET reasons, which is what the 402 below is about.
	resp := postChat(t, ts.URL, "opus", "v2wiring budget under limit")
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if resp.StatusCode == http.StatusPaymentRequired {
		t.Fatalf("a request under the daily budget was refused with 402")
	}

	// Now spend the day's budget.
	engine.Budget().Record(150.0)

	resp = postChat(t, ts.URL, "opus", "v2wiring budget over limit")
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	if resp.StatusCode != http.StatusPaymentRequired {
		t.Fatalf("after spending 150 cents against a 100 cent daily limit, "+
			"POST /v1/chat/completions with an explicit cloud model = %d, want 402.\n"+
			"An unenforced budget is a number in a map.\nBody: %s", resp.StatusCode, raw)
	}
	if !bytes.Contains(raw, []byte("budget_exceeded")) {
		t.Errorf("refusal body does not name the cause; got: %s", raw)
	}
}

// P1-3
//
// TestSuccessfulRequestDebitsTheDailyBudget closes the other half: something
// has to move the spend counter, or the limit is never reached no matter how
// much is spent. A local request is free and must NOT be debited.
//
// Revert the recordRoutingOutcome call at the stats site and SpentTodayCents
// never leaves 0.
func TestSuccessfulRequestDebitsTheDailyBudget(t *testing.T) {
	mockOllama := mockOllamaServer(t, defaultMockChatHandler(t))
	defer mockOllama.Close()

	srv, engine := newV2TestServer(t, mockOllama.URL, router.EngineConfig{
		SliderPosition: 0.0,
		EnabledTiers:   []router.Tier{router.TierLocal},
	}, 500.0)

	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	resp := postChat(t, ts.URL, "auto", "v2wiring debit local turn")
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /v1/chat/completions = %d, want 200", resp.StatusCode)
	}

	// The SUCCESS path must report too, or the breaker only ever learns about
	// failures and can never recover. LastSuccess is written by
	// HealthMonitor.RecordResult, whose only caller on the HTTP path is
	// recordRoutingOutcome.
	if h := engine.Health().GetHealth(router.TierLocal); h.LastSuccess.IsZero() {
		t.Error("Local has no recorded success after a 200 chat response; " +
			"the success path is not reporting outcomes to the engine")
	}

	// Local is free: a local turn must not consume cloud budget.
	if spent := engine.Budget().SpentTodayCents(); spent != 0 {
		t.Errorf("a local request debited %.4f cents of the cloud budget, want 0", spent)
	}

	// A paid outcome must move the counter. This is the same call the chat
	// handler makes; what is under test is that the tracker accumulates and
	// that the engine is the thing holding it.
	engine.RecordOutcome(router.TierSonnet, true, time.Second, 12.5)
	if spent := engine.Budget().SpentTodayCents(); spent != 12.5 {
		t.Errorf("SpentTodayCents = %.4f after a 12.5 cent cloud turn, want 12.5", spent)
	}
}
