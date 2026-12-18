// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"

	"github.com/thornveil-ai/rigrun/internal/cloud"
	"github.com/thornveil-ai/rigrun/internal/router"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// FINISH.md P0-186 -- the server half.
//
// The router fix (internal/router/cloud_unconfigured_test.go) only reaches a
// real user if the live engine is actually TOLD whether cloud exists. That
// wiring is the failure mode this repo keeps producing: a value computed
// correctly and read by nobody (VramKnown, recommendation_known, the four-state
// health field). These tests assert the probe is installed on every path that
// can install an engine, and that routeRequest itself refuses to let an
// unservable paid tier out even if it were not.

// p0186Complex is the query measured in the packaged app: Complex enough that
// scoring picks GPT-4o.
const p0186Complex = "Explain how the TLS 1.3 handshake differs from 1.2 and why the change matters for forward secrecy."

func newEngineForTest(t *testing.T) *router.Engine {
	t.Helper()
	// ollamaEnabled=false and an empty URL: no probe goroutine, no HTTP.
	h := router.NewHealthMonitor("", false, 0)
	e, err := router.NewEngine(h, router.NewBudgetTracker(0, ""), router.EngineConfig{SliderPosition: 0.5})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	return e
}

// TestSetRoutingEngineInstallsCloudProbe: the default composer model is "auto",
// and on a machine with no OpenRouter key it must resolve to the local tier.
//
// Revert SetRoutingEngine's SetCloudAvailability call and this fails with
// tier=GPT-4o -- which is precisely what shipped.
func TestSetRoutingEngineInstallsCloudProbe(t *testing.T) {
	t.Parallel()

	s := NewServer(0)
	s.SetRoutingEngine(newEngineForTest(t))

	assertEngineItselfChoseLocal(t, s)
}

// assertEngineItselfChoseLocal proves the ENGINE knew cloud was missing, not
// merely that routeRequest's downstream guard caught an unservable tier.
//
// The distinction is the whole point of the probe. routeRequest's guard
// produces the same final tier either way, so a test asserting only the tier
// passes with the wiring deleted -- it just measures the backstop. Two signals
// separate them:
//
//   - the engine's own Explain(), which is the decision the ROUTE_V2 log line,
//     the analytics ring buffer and /routing/explain all report; and
//   - the override reason, which is empty when scoring genuinely chose Local
//     and "cloud_not_configured" when the backstop substituted it.
func assertEngineItselfChoseLocal(t *testing.T, s *Server) {
	t.Helper()

	e := s.RoutingEngine()
	if e == nil {
		t.Fatal("no routing engine installed")
	}
	d, err := e.Explain(p0186Complex, security.ClassificationUnclassified, false)
	if err != nil {
		t.Fatalf("Explain: %v", err)
	}
	if d.Tier != router.TierLocal {
		t.Fatalf("the engine decided %s (model %q) with no cloud provider configured -- it was never told, "+
			"so the log line, the analytics record and /routing/explain all name a tier this machine cannot serve",
			d.TierName, d.ModelName)
	}

	tier, reason, err := s.routeRequest("auto", p0186Complex, security.ClassificationUnclassified)
	if err != nil {
		t.Fatalf("routeRequest(auto) errored on a machine with a healthy local tier: %v", err)
	}
	if tier != router.TierLocal {
		t.Fatalf("auto routed to %s with no cloud provider configured; want Local (reason=%q)", tier, reason)
	}
	if reason != "" {
		t.Fatalf("override reason = %q, want \"\": Local was substituted by the backstop rather than chosen by the router", reason)
	}
}

// TestNewServerWithConfigInstallsCloudProbe covers the OTHER install path --
// the one cmd/serve actually uses.
func TestNewServerWithConfigInstallsCloudProbe(t *testing.T) {
	t.Parallel()

	s := NewServerWithConfig(0, ServerConfig{RoutingEngine: newEngineForTest(t)})

	assertEngineItselfChoseLocal(t, s)
}

// TestAutoStillReachesCloudWhenConfigured is the negative control. "Always
// local" would pass both tests above while deleting the router.
func TestAutoStillReachesCloudWhenConfigured(t *testing.T) {
	t.Parallel()

	s := NewServer(0)
	// No request is sent: routeRequest asks IsConfigured(), a local check.
	s.cloud = cloud.NewOpenRouterClient("test-key-not-used-for-any-request")
	s.SetRoutingEngine(newEngineForTest(t))

	tier, _, err := s.routeRequest("auto", p0186Complex, security.ClassificationUnclassified)
	if err != nil {
		t.Fatalf("routeRequest(auto): %v", err)
	}
	if !tier.IsPaid() {
		t.Fatalf("auto routed to %s with a cloud provider configured; the paid tiers must stay reachable", tier)
	}
}

// TestPaidTierNeverEscapesRoutingWithoutCloud exercises the guard inside
// routeRequest independently of the engine's own gate, by installing an engine
// the wiring never reached (s.routingEngine assigned directly).
//
// That guard used to read `tier == TierCloud || tier == TierAuto`, and the
// router returns four OTHER paid tiers. Two of six were covered and the four
// that were not are the ones scoring actually picks.
func TestPaidTierNeverEscapesRoutingWithoutCloud(t *testing.T) {
	t.Parallel()

	s := NewServer(0)
	s.mu.Lock()
	s.routingEngine = newEngineForTest(t) // deliberately un-probed
	s.mu.Unlock()

	// Precondition: the un-probed engine really does pick a paid tier here.
	d, err := s.RoutingEngine().Explain(p0186Complex, security.ClassificationUnclassified, false)
	if err != nil {
		t.Fatalf("Explain: %v", err)
	}
	if !d.Tier.IsPaid() || d.Tier == router.TierCloud || d.Tier == router.TierAuto {
		t.Fatalf("precondition: un-probed engine chose %s; this test needs a paid tier the OLD guard did not cover", d.TierName)
	}

	tier, reason, err := s.routeRequest("auto", p0186Complex, security.ClassificationUnclassified)
	if err != nil {
		t.Fatalf("routeRequest: %v", err)
	}
	if tier != router.TierLocal {
		t.Fatalf("routeRequest let %s out of routing with no cloud provider; the streaming handler answers that "+
			"with a configuration error in the assistant's own voice", tier)
	}
	if reason != routingReasonCloudNotConfigured {
		t.Errorf("override reason = %q, want %q -- an undeclared substitution is a silent one",
			reason, routingReasonCloudNotConfigured)
	}
}

// TestExplicitCloudModelRefusedWithoutCloud is the attribution defect.
//
// The streaming handler emitted the sentence "Cloud routing is not configured.
// Set an OpenRouter API key to enable cloud models." as the assistant's MESSAGE
// CONTENT, inside a stream already stamped with the chosen tier. The tier badge
// read GPT-4o, the metadata footer read GPT-4o, and the conversation persisted
// GPT-4o -- for text that no model produced. Refusing at routing means there is
// no turn to misattribute.
//
// No local substitution: the caller named a cloud model.
func TestExplicitCloudModelRefusedWithoutCloud(t *testing.T) {
	t.Parallel()

	for _, model := range []string{"cloud", "haiku", "sonnet", "opus", "gpt4", "gpt4o"} {
		t.Run(model, func(t *testing.T) {
			t.Parallel()
			s := NewServer(0)

			_, _, err := s.routeRequest(model, "test", security.ClassificationUnclassified)
			if err == nil {
				t.Fatalf("routeRequest(%q) succeeded with no cloud provider configured", model)
			}
			if !errors.Is(err, errCloudNotConfigured) {
				t.Fatalf("routeRequest(%q) err = %v, want errCloudNotConfigured", model, err)
			}

			p := routingRefusalProblem(err)
			if p == nil {
				t.Fatal("routingRefusalProblem returned nil for a cloud-not-configured refusal")
			}
			if p.Status != http.StatusServiceUnavailable {
				t.Errorf("status = %d, want %d", p.Status, http.StatusServiceUnavailable)
			}
			// The user is told WHICH of the two facts is the problem and what
			// the two ways out are.
			if !strings.Contains(p.Detail, "no cloud provider is configured") {
				t.Errorf("detail does not name the missing credential: %q", p.Detail)
			}
			if !strings.Contains(p.Detail, "local model") {
				t.Errorf("detail does not offer the local route: %q", p.Detail)
			}
			// No homework. Every way out this sentence offers is a place
			// inside RigRun, never a terminal, a website or a command.
			for _, homework := range []string{"terminal", "command line", "http://", "https://", "ollama run", "ollama pull"} {
				if strings.Contains(strings.ToLower(p.Detail), homework) {
					t.Errorf("refusal copy sends the user outside the app (%q): %q", homework, p.Detail)
				}
			}
		})
	}
}

// TestCloudConfiguredIsLive: Settings -> Cloud installs and removes the key
// while the process runs, so a snapshot would route against a key the user
// already deleted.
func TestCloudConfiguredIsLive(t *testing.T) {
	t.Parallel()

	s := NewServer(0)
	if s.CloudConfigured() {
		t.Fatal("a server with no cloud client reported cloud configured")
	}
	s.mu.Lock()
	s.cloud = cloud.NewOpenRouterClient("test-key-not-used-for-any-request")
	s.mu.Unlock()
	if !s.CloudConfigured() {
		t.Fatal("after a key was installed, CloudConfigured still reported false")
	}
	s.mu.Lock()
	s.cloud = cloud.NewOpenRouterClient("")
	s.mu.Unlock()
	if s.CloudConfigured() {
		t.Fatal("after the key was cleared, CloudConfigured still reported true")
	}
}

// TestNoProviderRefusalNamesBothFactsAndBothFixes.
//
// P0-186's other end: no local model AND no credential. The user must be told
// which of the two is the problem, and there must be no silent substitution.
//
// Filed as its own case because the generic "no eligible tier" refusal sends
// the user to Settings -> Routing to widen tiers and raise budgets, which is
// the right advice for a user whose own constraints ruled everything out and
// useless advice to someone whose local model is not running.
func TestNoProviderRefusalNamesBothFactsAndBothFixes(t *testing.T) {
	t.Parallel()

	h := router.NewHealthMonitor("", false, 0)
	e, err := router.NewEngine(h, router.NewBudgetTracker(0, ""), router.EngineConfig{SliderPosition: 0.5})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	s := NewServer(0)
	s.SetRoutingEngine(e) // installs the cloud probe; this server has no cloud

	// Trip the local breaker the way a dead Ollama would.
	for i := 0; i < 5; i++ {
		h.RecordResult(router.TierLocal, false, 0)
	}

	_, _, routeErr := s.routeRequest("auto", p0186Complex, security.ClassificationUnclassified)
	if routeErr == nil {
		t.Fatal("routeRequest succeeded with no cloud provider and a dead local tier")
	}

	p := routingRefusalProblem(routeErr)
	if p == nil {
		t.Fatal("no problem document for the refusal")
	}
	if p.Status != http.StatusServiceUnavailable {
		t.Errorf("status = %d, want %d", p.Status, http.StatusServiceUnavailable)
	}
	// The copy is an ACTION RigRun performs, not homework. The owner's binding
	// principle: no sentence in this product tells a user to open a terminal,
	// visit a website or run a command -- if the app knows what needs to
	// happen, the app does it, behind a control that says what it is about to
	// do. Settings -> Models installs and starts a model in-app; naming an
	// in-app destination is configuration, which is a real choice, and is the
	// one legitimate exception.
	for _, want := range []string{
		"no cloud provider is configured", // fact one
		"local",                           // fact two
		"Settings -> Models installs and starts a local model", // fix one, done by the app
		"Settings -> Cloud takes an OpenRouter API key",        // fix two, in-app
		"Nothing was substituted",                              // and no silent fallback chain
	} {
		if !strings.Contains(p.Detail, want) {
			t.Errorf("refusal detail is missing %q:\n%s", want, p.Detail)
		}
	}
}

// GET /v1/models — FINISH.md P0-186 / P0-184.
//
// The handler used to answer with the backend's CONFIGURED default name
// whether or not that model existed, and with the hardcoded literal
// "gemma-4-31b-abliterated" when no backend was wired at all.
//
// The onboarding wizard reads this list to decide whether the backend can serve
// a chat model (`hasChat`), so a fresh machine with nothing installed was told
// yes, and told the name of a model that was never there. A default wearing a
// measurement's clothes, the same shape as the fabricated "4 GB VRAM".

func modelIDs(t *testing.T, s *Server) []string {
	t.Helper()
	req := httptest.NewRequest("GET", "/v1/models", nil)
	w := serve(s, req)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /v1/models = %d, want 200", w.Code)
	}
	var body struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v (body %s)", err, w.Body.String())
	}
	ids := make([]string, 0, len(body.Data))
	for _, m := range body.Data {
		ids = append(ids, m.ID)
	}
	return ids
}

func TestModelsListsOnlyAModelThatExists(t *testing.T) {
	t.Parallel()

	mb := backend.NewMockBackend()
	mb.DefaultModel = "gemma4:12b"
	mb.ModelExistsFunc = func(context.Context, string) bool { return true }
	s := NewServerWithConfig(0, ServerConfig{Backend: mb})

	if got := modelIDs(t, s); len(got) != 1 || got[0] != "gemma4:12b" {
		t.Fatalf("GET /v1/models = %v, want [gemma4:12b]", got)
	}
}

func TestModelsAdvertisesNothingWhenTheConfiguredModelIsNotInstalled(t *testing.T) {
	t.Parallel()

	// The P0-184 machine: a model name in the configuration, nothing on disk.
	mb := backend.NewMockBackend()
	mb.DefaultModel = "gemma4:12b"
	mb.ModelExistsFunc = func(context.Context, string) bool { return false }
	s := NewServerWithConfig(0, ServerConfig{Backend: mb})

	if got := modelIDs(t, s); len(got) != 0 {
		t.Fatalf("GET /v1/models = %v on a machine with no installed model; want an empty list. "+
			"The wizard reads this as \"the backend can serve a chat model\".", got)
	}
}

func TestModelsInventsNoModelWhenNoneIsConfigured(t *testing.T) {
	t.Parallel()

	// Nothing configured. The old handler answered the source literal
	// "gemma-4-31b-abliterated" -- a constant in a file, reported as this
	// machine's model, and the reason a clean install could be told it had a
	// 31B model it had never downloaded.
	//
	// A MockBackend and not NewServer(0)'s default: the default backend is a
	// real Ollama client pointed at 127.0.0.1:11434, and a test that reaches
	// the developer's live model server is not hermetic. The existence probe
	// is the right thing for the HANDLER to do and the wrong thing for a test
	// to let out of the process.
	mb := backend.NewMockBackend()
	mb.GetDefaultModelFunc = func() string { return "" }
	mb.ModelExistsFunc = func(context.Context, string) bool {
		t.Error("the handler probed for a model when none was configured")
		return true
	}
	s := NewServerWithConfig(0, ServerConfig{Backend: mb})

	got := modelIDs(t, s)
	if len(got) != 0 {
		t.Fatalf("GET /v1/models = %v with no model configured; want an empty list", got)
	}
	for _, id := range got {
		if strings.Contains(id, "abliterated") {
			t.Fatalf("the hardcoded model name is back: %q", id)
		}
	}
}

func TestModelsReportsNothingWhenTheProbeCannotFinish(t *testing.T) {
	t.Parallel()

	// A hung model server. "I could not find out" is an unknown, and an
	// unknown is reported as an empty list rather than as a model -- and it is
	// reported promptly, because the caller is a UI deciding what to draw.
	mb := backend.NewMockBackend()
	mb.DefaultModel = "gemma4:12b"
	mb.ModelExistsFunc = func(ctx context.Context, _ string) bool {
		<-ctx.Done()
		return false
	}
	s := NewServerWithConfig(0, ServerConfig{Backend: mb})

	start := time.Now()
	got := modelIDs(t, s)
	elapsed := time.Since(start)

	if len(got) != 0 {
		t.Fatalf("GET /v1/models = %v while the probe was hung; want an empty list", got)
	}
	if elapsed > modelsProbeTimeout+2*time.Second {
		t.Fatalf("GET /v1/models took %s; the probe is not bounded", elapsed)
	}
}
