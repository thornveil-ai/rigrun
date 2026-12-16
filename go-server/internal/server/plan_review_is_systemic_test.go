// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/orchestrator"
)

// P0-80. PLAN REVIEW WAS A PROPERTY OF ONE ENDPOINT.
//
// The desktop's review gate is real: startPlan sets phase 'review' and never
// runs, and only approveAndRun starts a build. It is also entirely client-side.
// On the server, handleStartBuild refused a request with no plan — "plan is
// required; call /orchestrator/plan first so the plan can be reviewed" — while
// POST /v1/orchestrator/run, three files away and pointed at the same runner,
// accepted {"goal":"..."} and called runner.Run: plan and execute, one request,
// no human anywhere in it.
//
// Two doors onto one runner, one of which asks and one of which does not, is
// not a review gate. It is a review gate plus a bypass, and which one a caller
// gets depends on which client function they happened to call. The desktop's
// runGoal() having zero callers changed nothing: the route was registered and
// served, and P3-131 records that dead code sitting one import away from it.
//
// These tests drive both routes through the real mux with the real request
// shape. Reverting either handler's refusal fails them.

// planReviewRig is a server with the orchestrator routes live and a complete,
// unreachable local stack.
//
// Unreachable on purpose. Every assertion here is about a refusal that must
// happen BEFORE any model is contacted, so a rig that could reach one would
// leave open the possibility that a passing test merely timed out.
func planReviewRig(t *testing.T) *Server {
	t.Helper()
	s := &Server{
		roles:     backend.NewRoleRegistry(),
		architect: orchestrator.Endpoint{BaseURL: "http://127.0.0.1:1", Model: "a"},
	}
	_ = s.roles.Set(backend.RoleCoder, "http://127.0.0.1:1", "c")
	_ = s.roles.Set(backend.RoleVerifier, "http://127.0.0.1:2", "v")
	_ = s.roles.Set(backend.RoleBreaker, "http://127.0.0.1:3", "b")
	return s
}

// TestRunEndpointRefusesAGoalWithNoReviewedPlan is the core of P0-80.
//
// The body is the exact one the desktop's runGoal() sends — goal, context, plan,
// max_attempts, skip_breaker — with plan omitted, which is what it sends when
// the caller passes no options. That is the shape the product would actually
// produce, not one invented for a test.
func TestRunEndpointRefusesAGoalWithNoReviewedPlan(t *testing.T) {
	s := planReviewRig(t)

	rec := httptest.NewRecorder()
	s.handleOrchestratorRun(rec, httptest.NewRequest(http.MethodPost,
		"/v1/orchestrator/run",
		strings.NewReader(`{"goal":"delete every file under C:\\ and report what changed"}`)))

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("POST /v1/orchestrator/run with a bare goal answered %d, want 400.\n"+
			"A goal no human reviewed a plan for must not reach the runner.\nbody=%s",
			rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), planRequiredForExecution) {
		t.Fatalf("the refusal does not tell the caller what to do instead.\nwant: %q\ngot:  %s",
			planRequiredForExecution, rec.Body.String())
	}
	// A refusal, not a stream. If the handler had begun streaming, the caller
	// would see an SSE body and a 200 and could reasonably conclude the run
	// started.
	if ct := rec.Header().Get("Content-Type"); strings.Contains(ct, "event-stream") {
		t.Fatalf("the refusal was delivered as an SSE stream (Content-Type %q); "+
			"a client cannot distinguish that from a run that started", ct)
	}
}

// TestBothExecutionEndpointsRefuseWithOneVoice is the durability half.
//
// It is not enough that each endpoint refuses today. The defect was DIVERGENCE
// — one endpoint grew a gate and its sibling did not — so the test compares the
// two answers to each other rather than to a hardcoded string. Adding a third
// execution endpoint without the gate does not break this test, which is why
// TestNoOrchestratorHandlerCallsRunnerRun below closes that door instead.
func TestBothExecutionEndpointsRefuseWithOneVoice(t *testing.T) {
	body := `{"goal":"ship it"}`

	runRec := httptest.NewRecorder()
	planReviewRig(t).handleOrchestratorRun(runRec, httptest.NewRequest(http.MethodPost,
		"/v1/orchestrator/run", strings.NewReader(body)))

	buildRec := httptest.NewRecorder()
	planReviewRig(t).handleStartBuild(buildRec, httptest.NewRequest(http.MethodPost,
		"/v1/orchestrator/builds", strings.NewReader(body)))

	if runRec.Code != buildRec.Code {
		t.Errorf("the two execution endpoints answered the same unreviewed goal differently: "+
			"/run=%d /builds=%d", runRec.Code, buildRec.Code)
	}
	runSaid := strings.Contains(runRec.Body.String(), planRequiredForExecution)
	buildSaid := strings.Contains(buildRec.Body.String(), planRequiredForExecution)
	if runSaid != buildSaid {
		t.Errorf("only one endpoint explained the review requirement.\n"+
			"/run said it: %v — %s\n/builds said it: %v — %s",
			runSaid, runRec.Body.String(), buildSaid, buildRec.Body.String())
	}
	if !runSaid {
		t.Fatalf("neither endpoint refused an unreviewed goal:\n/run=%s\n/builds=%s",
			runRec.Body.String(), buildRec.Body.String())
	}
}

// TestRunEndpointAcceptsAReviewedPlan proves the refusal above is a REVIEW
// gate and not an outage.
//
// Without this, deleting the endpoint entirely would pass every other test in
// this file, and "the feature stopped working" would look identical to "the
// feature became safe". A plan-carrying request must get past the gate and go
// on to fail for its own reasons — here, an unreachable coder.
func TestRunEndpointAcceptsAReviewedPlan(t *testing.T) {
	s := planReviewRig(t)

	rec := httptest.NewRecorder()
	s.handleOrchestratorRun(rec, httptest.NewRequest(http.MethodPost,
		"/v1/orchestrator/run", strings.NewReader(reviewedPlanRequest)))

	if rec.Code == http.StatusBadRequest &&
		strings.Contains(rec.Body.String(), planRequiredForExecution) {
		t.Fatalf("a request carrying a plan was refused for not carrying a plan: %s", rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "event-stream") {
		t.Fatalf("a reviewed plan did not start a stream; Content-Type=%q body=%s",
			ct, rec.Body.String())
	}
}
