// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/cloud"
	"github.com/thornveil-ai/rigrun/internal/router"
)

// P1-32: silent substitution on the EXECUTION path.
//
// P1-1/P1-3 made the ROUTING path honest: a tier the budget or the breaker
// refuses is a 402/503, not a quiet downgrade. The execution path underneath
// it was still doing exactly what the routing path had stopped doing --
// executeCloudRequest fails, log CLOUD_FALLBACK, run the local model instead,
// return 200 with "model":"opus" in the body.
//
// Every test here drives POST /v1/chat/completions on a real httptest socket
// with a real (failing) OpenRouter client attached. None of them call the
// execute helpers directly.

// failingCloudServer returns an httptest server that answers every
// /chat/completions with a 500, plus a counter of how many times it was hit.
func failingCloudServer(t *testing.T) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":{"message":"upstream exploded"}}`))
	}))
	t.Cleanup(srv.Close)
	return srv, &hits
}

// attachCloud points the server's cloud client at baseURL with a key, so
// IsConfigured() is true and the request really leaves over HTTP.
func attachCloud(t *testing.T, srv *Server, baseURL string) {
	t.Helper()
	c := cloud.NewOpenRouterClient("sk-or-testkeytestkeytestkeytestkey12").
		WithBaseURL(baseURL).
		WithCertValidation(false).
		WithMaxRetries(1).
		WithTimeout(5 * time.Second)
	srv.mu.Lock()
	srv.cloud = c
	srv.mu.Unlock()
}

// P1-32
//
// An explicit model: "opus" whose cloud call fails must not be answered by the
// local model under a 200. The user named a model; a different model's answer
// wearing that name is a lie the caller has no way to detect.
//
// Revert the fix and this fails on the first assertion: status 200, body
// carrying the mock Ollama text.
func TestExplicitCloudModelFailureIsAnErrorNotALocalAnswer(t *testing.T) {
	mockOllama := mockOllamaServer(t, defaultMockChatHandler(t))
	defer mockOllama.Close()

	cloudSrv, cloudHits := failingCloudServer(t)

	srv, _ := newV2TestServer(t, mockOllama.URL, router.EngineConfig{
		SliderPosition: 0.5,
	}, 0)
	attachCloud(t, srv, cloudSrv.URL)

	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	resp := postChat(t, ts.URL, "opus", "p132: explain the halting problem")
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	body := string(raw)

	if cloudHits.Load() == 0 {
		t.Fatal("the cloud endpoint was never called; this test is not exercising the cloud execution path")
	}

	if resp.StatusCode == http.StatusOK {
		t.Fatalf("POST model=opus with a failing cloud provider returned 200.\n"+
			"The cloud call failed and something answered anyway. Body: %s", body)
	}
	if strings.Contains(body, "mock Ollama") {
		t.Fatalf("the response body carries the LOCAL model output for an explicit model=opus request: %s", body)
	}
	if resp.StatusCode != http.StatusBadGateway {
		t.Errorf("status = %d, want %d (the upstream the user chose failed)", resp.StatusCode, http.StatusBadGateway)
	}
	if !strings.Contains(body, "opus") {
		t.Errorf("the refusal does not name the model the user asked for; body: %s", body)
	}
}

// P1-32
//
// The failure has to reach the circuit breaker as a failure. The old fallback
// recorded the outcome against the SUBSTITUTE tier with success=true, so a
// cloud outage produced zero failure records, the breaker never opened, and
// every later request paid the cloud timeout before falling back again. The
// breaker is the sanctioned "cloud is down, use local" mechanism, and the
// fallback was starving it.
//
// Revert the fix and Cloud's recorded failure count stays 0.
func TestFailedCloudExecutionIsRecordedAgainstTheCloudTier(t *testing.T) {
	mockOllama := mockOllamaServer(t, defaultMockChatHandler(t))
	defer mockOllama.Close()

	cloudSrv, _ := failingCloudServer(t)

	srv, engine := newV2TestServer(t, mockOllama.URL, router.EngineConfig{
		SliderPosition: 0.5,
	}, 0)
	attachCloud(t, srv, cloudSrv.URL)

	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	// All tiers are pre-seeded with a LastCheck at construction, so the signal
	// for "Local produced a successful outcome" is a moved LastSuccess.
	localBefore := engine.Health().GetHealth(router.TierLocal).LastSuccess

	resp := postChat(t, ts.URL, "opus", "p132: record the failure against cloud")
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()

	h := engine.Health().GetHealth(router.TierCloud)
	if h.ConsecutiveFails == 0 {
		t.Fatalf("Cloud recorded %d consecutive failures after a failed cloud call, want >= 1.\n"+
			"The provider that actually failed learned nothing, so its breaker will never open.",
			h.ConsecutiveFails)
	}
	if lh := engine.Health().GetHealth(router.TierLocal); !lh.LastSuccess.Equal(localBefore) {
		t.Errorf("Local recorded a SUCCESS (last_success moved %s -> %s) for a model=opus request "+
			"it should never have run", localBefore, lh.LastSuccess)
	}
}

// P1-32
//
// Selecting "opus" has to ask the provider for Opus. executeCloudRequest called
// cloudClient.Chat, which uses the client's own default model --
// "openrouter/auto" -- so an explicit Opus request was served by whatever
// OpenRouter felt like picking, under a 200 that said "model":"opus".
//
// Revert the fix and the captured model is "openrouter/auto".
func TestExplicitCloudModelIsSentToTheProviderAsThatModel(t *testing.T) {
	mockOllama := mockOllamaServer(t, defaultMockChatHandler(t))
	defer mockOllama.Close()

	var gotModel atomic.Value
	gotModel.Store("")
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Model string `json:"model"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		gotModel.Store(body.Model)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"x","choices":[{"message":{"role":"assistant","content":"cloud answer"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":7,"total_tokens":12}}`))
	}))
	defer cloudSrv.Close()

	srv, _ := newV2TestServer(t, mockOllama.URL, router.EngineConfig{SliderPosition: 0.5}, 0)
	attachCloud(t, srv, cloudSrv.URL)

	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	resp := postChat(t, ts.URL, "opus", "p132: which model actually gets asked")
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200; body: %s", resp.StatusCode, raw)
	}

	want := "anthropic/claude-3-opus"
	if got := gotModel.Load().(string); got != want {
		t.Fatalf("the provider was asked for model %q but the user asked for opus (want %q).\n"+
			"An explicit model choice that does not reach the provider is a substitution with extra steps.",
			got, want)
	}

	var out ChatCompletionResponse
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("decoding the response: %v", err)
	}
	if out.Model != want {
		t.Errorf("response model = %q, want %q: the response must name the model that answered", out.Model, want)
	}
}

// P1-32
//
// The reverse direction. An explicit model: "local" whose local call fails used
// to be answered by the CLOUD -- an unrequested egress and an unrequested
// charge, on a tier that never passed AuthorizeTier, reported as 200.
//
// Revert the fix and the cloud endpoint is hit and the request returns 200.
func TestLocalExecutionFailureDoesNotSilentlyEgressToCloud(t *testing.T) {
	deadOllama := mockOllamaServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	})
	defer deadOllama.Close()

	var cloudHits atomic.Int32
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cloudHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"x","choices":[{"message":{"role":"assistant","content":"cloud answer"},"finish_reason":"stop"}],"usage":{}}`))
	}))
	defer cloudSrv.Close()

	srv, _ := newV2TestServer(t, deadOllama.URL, router.EngineConfig{SliderPosition: 0.5}, 0)
	attachCloud(t, srv, cloudSrv.URL)

	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	resp := postChat(t, ts.URL, "local", "p132: local is down, do not phone home")
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	if n := cloudHits.Load(); n != 0 {
		t.Fatalf("a failed LOCAL request egressed to the cloud %d time(s). "+
			"The user asked for local; the cloud tier was never authorized by the budget or the breaker.", n)
	}
	if resp.StatusCode == http.StatusOK {
		t.Fatalf("a failed local request returned 200; body: %s", raw)
	}
}

// P1-32
//
// A substitution the system is entitled to make -- AC-4 forcing an explicit
// cloud model down to Local because the content is CUI -- stays a 200, because
// policy did decide and it can say so before any work happens. But it must be
// DECLARED: the body must not claim the model that did not run, and the
// response must say it was overridden and why. The streaming path has
// advertised X-Routing-Override for a while; the non-streaming path claimed
// "model":"opus" with no marker at all.
//
// Revert the fix and out.Model is "opus" and X-Routing-Override is empty.
func TestPolicyOverrideIsDeclaredAndNamesTheModelThatAnswered(t *testing.T) {
	mockOllama := mockOllamaServer(t, defaultMockChatHandler(t))
	defer mockOllama.Close()

	srv, _ := newV2TestServer(t, mockOllama.URL, router.EngineConfig{SliderPosition: 0.5}, 0)

	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	resp := postChat(t, ts.URL, "opus", "CUI: p132 this content may not leave the boundary")
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200; body: %s", resp.StatusCode, raw)
	}
	if tier := resp.Header.Get("X-Routing-Tier"); tier != router.TierLocal.String() {
		t.Fatalf("X-Routing-Tier = %q, want %q: CUI must stay local", tier, router.TierLocal.String())
	}
	if resp.Header.Get("X-Routing-Override") != "true" {
		t.Errorf("X-Routing-Override is %q; an answer from a model the user did not pick must say so",
			resp.Header.Get("X-Routing-Override"))
	}
	if reason := resp.Header.Get("X-Routing-Reason"); reason != "classification_override" {
		t.Errorf("X-Routing-Reason = %q, want %q", reason, "classification_override")
	}

	var out ChatCompletionResponse
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("decoding the response: %v", err)
	}
	if out.Model == "opus" {
		t.Fatal("response model = \"opus\" but Opus never ran; the local model answered")
	}
	if out.Model != "gemma4:e4b" {
		t.Errorf("response model = %q, want the local model %q that actually produced the text",
			out.Model, "gemma4:e4b")
	}
}
