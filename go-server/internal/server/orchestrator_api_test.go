// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/discovery"
	"github.com/thornveil-ai/rigrun/internal/orchestrator"
)

// reviewedPlanRequest is a minimal, valid POST /v1/orchestrator/run body.
//
// P0-80: this endpoint no longer accepts a bare goal, so every test that wants
// to reach anything past the review gate has to carry a plan. Keeping one
// fixture means a change to the required shape breaks in one place.
const reviewedPlanRequest = `{"goal":"g","plan":{"goal":"g","tasks":[` +
	`{"id":"T1","title":"do","detail":"d","criteria":[{"id":"T1-AC1","text":"works"}]}]}}`

// modelsEndpoint serves an OpenAI-compatible /v1/models listing plus a scripted
// chat completion, which is all the orchestrator endpoints touch.
//
// P0-138: it also answers the LIVENESS PROBE, separately from the scripted
// completion. /stack no longer accepts a model list as evidence that a role
// works — it makes the model complete a round-trip — and several tests here
// script an EMPTY completion on purpose, which is indistinguishable from a model
// that cannot answer. Matching on discovery.ProbePrompt lets those tests keep
// saying what they meant while the probe gets a real answer.
func modelsEndpoint(t *testing.T, served string, completion string) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/v1/models") {
			_, _ = fmt.Fprintf(w, `{"object":"list","data":[{"id":%q}]}`, served)
			return
		}
		body, _ := io.ReadAll(r.Body)
		if strings.Contains(string(body), discovery.ProbePrompt) {
			_, _ = fmt.Fprint(w, `{"choices":[{"message":{"content":"PONG"},"finish_reason":"stop"}],`+
				`"usage":{"completion_tokens":3}}`)
			return
		}
		_, _ = fmt.Fprintf(w, `{"choices":[{"message":{"content":%q},"finish_reason":"stop"}]}`, completion)
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

// deadProxyEndpoint replays the reference box's `:8090`: it advertises three
// entries, one of them twice, and serves none of them.
//
// This is the exact shape that made a model list worthless as evidence. Every
// completion is the proxy's own 502 HTML.
func deadProxyEndpoint(t *testing.T) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/v1/models") {
			_, _ = fmt.Fprint(w, `{"object":"list","data":[`+
				`{"id":"coder-m"},{"id":"verifier-m"},{"id":"breaker-m"},{"id":"verifier-m"}]}`)
			return
		}
		w.WriteHeader(http.StatusBadGateway)
		_, _ = fmt.Fprint(w, "<!DOCTYPE HTML>\n<html><body><h1>Error response</h1>"+
			"<p>Error code: 502</p><p>Message: Backend unavailable.</p></body></html>\n")
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

// P0-138 — a proxy that advertises three models and serves none is NOT a stack.
//
// Before the fix, this exact fixture produced `ready: true` with all three roles
// `reachable: true`, because probeRole only asked whether GET /v1/models
// mentioned the role's name. Three green badges over an endpoint that answers
// 502 for every completion.
func TestOrchestratorStackRefusesAProxyThatServesNothing(t *testing.T) {
	url := deadProxyEndpoint(t)
	s := &Server{roles: backend.NewRoleRegistry()}
	_ = s.roles.Set(backend.RoleCoder, url, "coder-m")
	_ = s.roles.Set(backend.RoleVerifier, url, "verifier-m")
	_ = s.roles.Set(backend.RoleBreaker, url, "breaker-m")

	rec := httptest.NewRecorder()
	s.handleOrchestratorStack(rec, httptest.NewRequest(http.MethodGet, "/v1/orchestrator/stack", nil))

	var resp stackStatusResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !resp.Complete {
		t.Error("all three roles are configured; Complete describes configuration, not liveness")
	}
	if resp.Ready {
		t.Fatalf("READY over an endpoint that answers 502 for every model it advertises: %+v", resp.Roles)
	}
	for _, r := range resp.Roles {
		if r.Reachable {
			t.Errorf("role %s reported reachable; a model list is a claim, not a capability", r.Role)
		}
		if !strings.Contains(r.Error, "502") {
			t.Errorf("role %s failed without the server's own reason: %q", r.Role, r.Error)
		}
	}
}

// P0-138 — one model wearing two role names is not two roles.
//
// Every endpoint here is healthy and answers, so each per-role probe passes. The
// old arithmetic was `ready = Complete() && no probe errored`, which made this
// READY — and a verifier that is the same model as the coder agrees with itself,
// so the checking the whole design rests on was not happening.
func TestOrchestratorStackRefusesOneModelInTwoRoles(t *testing.T) {
	s := &Server{roles: backend.NewRoleRegistry()}
	_ = s.roles.Set(backend.RoleCoder, modelsEndpoint(t, "solo-27b", ""), "solo-27b")
	_ = s.roles.Set(backend.RoleVerifier, modelsEndpoint(t, "solo-27b", ""), "solo-27b")
	_ = s.roles.Set(backend.RoleBreaker, modelsEndpoint(t, "gemma4-26b-a4b", ""), "gemma4-26b-a4b")

	rec := httptest.NewRecorder()
	s.handleOrchestratorStack(rec, httptest.NewRequest(http.MethodGet, "/v1/orchestrator/stack", nil))

	var resp stackStatusResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.Ready {
		t.Fatal("READY with the coder and the verifier on one model — that stack agrees with itself")
	}
	var said bool
	for _, r := range resp.Roles {
		if strings.Contains(r.Error, "same model") {
			said = true
		}
	}
	if !said {
		t.Errorf("not-ready was reported without naming the collision: %+v", resp.Roles)
	}
}

func TestOrchestratorStackReportsMissingRoles(t *testing.T) {
	s := &Server{roles: backend.NewRoleRegistry()}
	_ = s.roles.Set(backend.RoleCoder, modelsEndpoint(t, "coder-m", ""), "coder-m")

	rec := httptest.NewRecorder()
	s.handleOrchestratorStack(rec, httptest.NewRequest(http.MethodGet, "/v1/orchestrator/stack", nil))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	var resp stackStatusResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.Complete {
		t.Error("a one-role stack reported complete")
	}
	if resp.Ready {
		t.Error("a one-role stack reported ready")
	}
	if len(resp.Roles) != 1 || !resp.Roles[0].Reachable {
		t.Errorf("expected one reachable role, got %+v", resp.Roles)
	}
}

// Pointing two roles at one port collapses the stack into a model reviewing
// itself. The probe must catch the mismatch rather than reporting green.
func TestOrchestratorStackDetectsWrongModelAtEndpoint(t *testing.T) {
	url := modelsEndpoint(t, "qwen3.8-27b", "")
	s := &Server{roles: backend.NewRoleRegistry()}
	_ = s.roles.Set(backend.RoleCoder, url, "qwen3.8-27b")
	// Verifier misconfigured to the coder's port.
	_ = s.roles.Set(backend.RoleVerifier, url, "muse-glimmer-30b")
	_ = s.roles.Set(backend.RoleBreaker, modelsEndpoint(t, "gemma4-26b-a4b", ""), "gemma4-26b-a4b")

	rec := httptest.NewRecorder()
	s.handleOrchestratorStack(rec, httptest.NewRequest(http.MethodGet, "/v1/orchestrator/stack", nil))

	var resp stackStatusResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !resp.Complete {
		t.Error("all three roles configured but Complete is false")
	}
	if resp.Ready {
		t.Fatal("a stack with the verifier pointed at the coder's model reported ready")
	}
	var verifier stackRoleStatus
	for _, r := range resp.Roles {
		if r.Role == "verifier" {
			verifier = r
		}
	}
	if verifier.Reachable {
		t.Error("misconfigured verifier reported reachable")
	}
	if !strings.Contains(verifier.Error, "qwen3.8-27b") {
		t.Errorf("error should name what the endpoint actually serves, got %q", verifier.Error)
	}
}

func TestOrchestratorPlanRequiresArchitect(t *testing.T) {
	s := &Server{roles: backend.NewRoleRegistry()}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/v1/orchestrator/plan",
		strings.NewReader(`{"goal":"build a thing"}`))
	s.handleOrchestratorPlan(rec, req)

	if rec.Code != http.StatusPreconditionFailed {
		t.Fatalf("status = %d, want 412 when no architect is configured", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "architect") {
		t.Errorf("body should explain the architect is unset, got %s", rec.Body.String())
	}
}

func TestOrchestratorPlanRejectsEmptyGoal(t *testing.T) {
	s := &Server{roles: backend.NewRoleRegistry()}
	rec := httptest.NewRecorder()
	s.handleOrchestratorPlan(rec, httptest.NewRequest(http.MethodPost,
		"/v1/orchestrator/plan", strings.NewReader(`{"goal":"   "}`)))

	if rec.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", rec.Code)
	}
}

func TestOrchestratorPlanReturnsArchitectPlan(t *testing.T) {
	plan := `{"goal":"g","tasks":[{"id":"T1","title":"do","detail":"d",` +
		`"criteria":[{"id":"T1-AC1","text":"works"}]}]}`
	s := &Server{
		roles:     backend.NewRoleRegistry(),
		architect: orchestrator.Endpoint{BaseURL: modelsEndpoint(t, "a", plan), Model: "a"},
	}
	_ = s.roles.Set(backend.RoleCoder, "http://127.0.0.1:1", "c")
	_ = s.roles.Set(backend.RoleVerifier, "http://127.0.0.1:2", "v")
	_ = s.roles.Set(backend.RoleBreaker, "http://127.0.0.1:3", "b")

	rec := httptest.NewRecorder()
	s.handleOrchestratorPlan(rec, httptest.NewRequest(http.MethodPost,
		"/v1/orchestrator/plan", strings.NewReader(`{"goal":"build a thing"}`)))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	var got orchestrator.Plan
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Tasks) != 1 || got.Tasks[0].ID != "T1" {
		t.Errorf("unexpected plan: %+v", got)
	}
}

// An incomplete local stack must block a run rather than producing results that
// carry a verification claim nothing backs.
func TestOrchestratorRunRefusesIncompleteStack(t *testing.T) {
	s := &Server{
		roles:     backend.NewRoleRegistry(),
		architect: orchestrator.Endpoint{BaseURL: "http://127.0.0.1:1", Model: "a"},
	}
	_ = s.roles.Set(backend.RoleCoder, "http://127.0.0.1:2", "c")

	// P0-80: a plan is now mandatory on this endpoint, so the request has to
	// carry one to reach the stack check at all. That is the point of the
	// change and not an inconvenience of the test: an unreviewed goal no
	// longer gets far enough to discover the stack is incomplete.
	rec := httptest.NewRecorder()
	s.handleOrchestratorRun(rec, httptest.NewRequest(http.MethodPost,
		"/v1/orchestrator/run", strings.NewReader(reviewedPlanRequest)))

	if rec.Code != http.StatusPreconditionFailed {
		t.Fatalf("status = %d, want 412", rec.Code)
	}
	body := rec.Body.String()
	if !strings.Contains(body, "verifier") {
		t.Errorf("body should name the missing verifier, got %s", body)
	}
}

func TestOrchestratorRunStreamsSSE(t *testing.T) {
	plan := `{"goal":"g","tasks":[{"id":"T1","title":"do","detail":"d",` +
		`"criteria":[{"id":"T1-AC1","text":"works"}]}]}`
	verdict := `{"criteria":[{"id":"T1-AC1","met":true,"why":"line 1"}],"summary":"ok"}`

	s := &Server{
		roles:     backend.NewRoleRegistry(),
		architect: orchestrator.Endpoint{BaseURL: modelsEndpoint(t, "a", plan), Model: "a"},
	}
	// A real coder answer: path on its own line, then a fenced block. A bare
	// snippet parses to zero files and the run now rejects it, which is the
	// point — but it also means fixtures have to look like the contract.
	coderReply := "internal/x.go\n" + "```go\npackage x\n\nfunc F() {}\n```"
	_ = s.roles.Set(backend.RoleCoder, modelsEndpoint(t, "c", coderReply), "c")
	_ = s.roles.Set(backend.RoleVerifier, modelsEndpoint(t, "v", verdict), "v")

	rec := httptest.NewRecorder()
	// The plan is supplied rather than planned: P0-80 removed the branch where
	// this endpoint called the architect and then executed the answer in the
	// same request. The architect above stays configured because
	// newOrchestratorRunner requires it; it is simply no longer asked to plan.
	s.handleOrchestratorRun(rec, httptest.NewRequest(http.MethodPost,
		"/v1/orchestrator/run", strings.NewReader(`{"goal":"g","skip_breaker":true,"plan":`+plan+`}`)))

	if ct := rec.Header().Get("Content-Type"); ct != "text/event-stream" {
		t.Errorf("Content-Type = %q", ct)
	}
	body := rec.Body.String()
	for _, want := range []string{"event: progress", "event: result", "event: done", `"verified":true`} {
		if !strings.Contains(body, want) {
			t.Errorf("stream missing %q\n---\n%s", want, body)
		}
	}
}

// A run that cannot proceed must emit an error event, not a done event that a
// UI would render as success.
//
// P0-80 moved which failure this endpoint can have. It used to plan and execute
// in one request, so the reachable failure was "the architect returned 401
// mid-request"; that failure now belongs to POST /v1/orchestrator/plan and is
// asserted there by TestOrchestratorPlanSurfacesUpstreamFailureVerbatim. What
// remains reachable here is a plan that arrives unverifiable -- a task whose
// criteria were deleted between review and execution -- and the same rule
// holds: error event, no done event.
func TestOrchestratorRunEmitsErrorEventNotDone(t *testing.T) {
	s := &Server{
		roles:     backend.NewRoleRegistry(),
		architect: orchestrator.Endpoint{BaseURL: "http://127.0.0.1:1", Model: "a"},
	}
	_ = s.roles.Set(backend.RoleCoder, "http://127.0.0.1:1", "c")
	_ = s.roles.Set(backend.RoleVerifier, "http://127.0.0.1:2", "v")
	_ = s.roles.Set(backend.RoleBreaker, "http://127.0.0.1:3", "b")

	// A task with an empty criteria list: shaped like a plan, gradeable by
	// nothing. ValidatePlan refuses it.
	unverifiable := `{"goal":"g","tasks":[{"id":"T1","title":"do","detail":"d","criteria":[]}]}`

	rec := httptest.NewRecorder()
	s.handleOrchestratorRun(rec, httptest.NewRequest(http.MethodPost,
		"/v1/orchestrator/run", strings.NewReader(`{"goal":"g","plan":`+unverifiable+`}`)))

	body := rec.Body.String()
	if !strings.Contains(body, "event: error") {
		t.Errorf("expected an error event, got:\n%s", body)
	}
	if strings.Contains(body, "event: done") {
		t.Error("a refused run emitted a done event")
	}
	if !strings.Contains(body, "acceptance criteria") {
		t.Errorf("the refusal did not say what was wrong with the plan:\n%s", body)
	}
}

// TestOrchestratorPlanSurfacesUpstreamFailureVerbatim keeps the assertion that
// used to live in TestOrchestratorRunEmitsErrorEventNotDone: when the architect
// answers 401, the operator is shown what it actually said rather than
// "internal error". The endpoint it belongs to moved; the requirement did not.
func TestOrchestratorPlanSurfacesUpstreamFailureVerbatim(t *testing.T) {
	badArchitect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = fmt.Fprint(w, `{"error":{"message":"No auth credentials found"}}`)
	}))
	defer badArchitect.Close()

	s := &Server{
		roles:     backend.NewRoleRegistry(),
		architect: orchestrator.Endpoint{BaseURL: badArchitect.URL, Model: "a"},
	}
	// The local stack must be complete or newOrchestratorRunner refuses with
	// 412 before the architect is ever called, and this test would pass on a
	// precondition failure while proving nothing about upstream messages.
	_ = s.roles.Set(backend.RoleCoder, "http://127.0.0.1:1", "c")
	_ = s.roles.Set(backend.RoleVerifier, "http://127.0.0.1:2", "v")
	_ = s.roles.Set(backend.RoleBreaker, "http://127.0.0.1:3", "b")

	rec := httptest.NewRecorder()
	s.handleOrchestratorPlan(rec, httptest.NewRequest(http.MethodPost,
		"/v1/orchestrator/plan", strings.NewReader(`{"goal":"g"}`)))

	if !strings.Contains(rec.Body.String(), "No auth credentials found") {
		t.Errorf("upstream message was swallowed (status=%d):\n%s", rec.Code, rec.Body.String())
	}
}

func TestArchitectFromEnvPrefersExplicitKey(t *testing.T) {
	t.Setenv("RIGRUN_ARCHITECT_MODEL", "deepseek/deepseek-chat")
	t.Setenv("RIGRUN_ARCHITECT_KEY", "sk-explicit")
	t.Setenv("OPENROUTER_API_KEY", "sk-fallback")

	ep := architectFromEnv()
	if ep.Model != "deepseek/deepseek-chat" {
		t.Errorf("model = %q", ep.Model)
	}
	if ep.APIKey != "sk-explicit" {
		t.Errorf("key = %q, want the explicit architect key", ep.APIKey)
	}
	if ep.BaseURL != "https://openrouter.ai/api" {
		t.Errorf("base URL = %q", ep.BaseURL)
	}
}

func TestArchitectFromEnvFallsBackToOpenRouterKey(t *testing.T) {
	t.Setenv("RIGRUN_ARCHITECT_MODEL", "m")
	t.Setenv("RIGRUN_ARCHITECT_KEY", "")
	t.Setenv("OPENROUTER_API_KEY", "sk-fallback")

	if ep := architectFromEnv(); ep.APIKey != "sk-fallback" {
		t.Errorf("key = %q, want the OpenRouter fallback", ep.APIKey)
	}
}

// No default architect model: choosing one spends the user's money unasked.
func TestArchitectFromEnvHasNoDefaultModel(t *testing.T) {
	t.Setenv("RIGRUN_ARCHITECT_MODEL", "")
	if ep := architectFromEnv(); ep.Model != "" {
		t.Errorf("model defaulted to %q; it must stay unset", ep.Model)
	}
}

// One secret, three names: the architect must accept the key the rest of the
// server already uses rather than requiring a second copy that can drift.
func TestArchitectFromEnvAcceptsServerOpenRouterKey(t *testing.T) {
	t.Setenv("RIGRUN_ARCHITECT_MODEL", "m")
	t.Setenv("RIGRUN_ARCHITECT_KEY", "")
	t.Setenv("RIGRUN_OPENROUTER_KEY", "sk-server")
	t.Setenv("OPENROUTER_API_KEY", "")

	if ep := architectFromEnv(); ep.APIKey != "sk-server" {
		t.Errorf("key = %q, want RIGRUN_OPENROUTER_KEY", ep.APIKey)
	}
}

// The desktop app's API base is /api/v1. s.route() aliases both prefixes;
// s.router.HandleFunc registers only /v1. Four message endpoints were on the
// bare router while POST was aliased, so the app could WRITE a message and then
// get 405 reading it back — messages appeared to save and vanished on reload.
func TestMessageEndpointsAreReachableAtTheAppsBasePath(t *testing.T) {
	s := &Server{router: http.NewServeMux()}
	s.route("GET /v1/conversations/{id}/messages", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	for _, path := range []string{
		"/v1/conversations/c1/messages",
		"/api/v1/conversations/c1/messages",
	} {
		rec := httptest.NewRecorder()
		s.router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusOK {
			t.Errorf("GET %s = %d, want 200 — the app cannot read what it just wrote", path, rec.Code)
		}
	}
}
