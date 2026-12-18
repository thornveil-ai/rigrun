// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/orchestrator"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// P0-78(3). EVERY AGENTIC BUILD WAS UNCLASSIFIED BY CONSTRUCTION.
//
// ClassificationMiddleware exists so that exactly one writer puts the request's
// marking into its context and every derived context carries it — the file says
// so, and names context.WithoutCancel and context.WithTimeout as the derivations
// that preserve values.
//
// Both build handlers then threw it away. handleStartBuild built its detached
// context with context.Background(), commented "the run must outlive this
// request", which is true of the LIFETIME and says nothing about the VALUES;
// handleTestBuild did the same. Background() carries nothing, so
// ClassificationFromContext answered UNCLASSIFIED — its documented behaviour for
// a context nobody marked — and the workbench ran on the host under the most
// permissive posture available, whatever header the desktop had sent.
//
// That is a control defeated by a constructor, which is worse than an absent
// one: the log line reads HOST_EXECUTION_AUTHORIZED | classification=UNCLASSIFIED
// and looks like a clean pass.
//
// buildClassOwner is the subject this rig authenticates as AND the owner the
// build is seeded with. P0-79 gates the build routes on ownership, so the two
// have to be the same string or every request here is a 404 about something
// else entirely.
const buildClassOwner = "build-class-owner"

// These tests drive POST /v1/orchestrator/builds/{id}/test — a real route, and
// the synchronous one, so the refusal lands in the response rather than in a
// goroutine a test has to chase. Reverting either handler to context.Background
// fails them.

// buildTestRig is an authenticated server with a build store holding one
// finished build, and the orchestrator routes live.
//
// Authenticated for real, with a JWT the server issued, rather than through a
// development bypass: this test's whole subject is a header travelling through
// the middleware chain, so it has to go through the chain the product uses.
func buildTestRig(t *testing.T) (*httptest.Server, string, string) {
	t.Helper()
	// The most permissive posture the gate offers for an unmarked request. Any
	// refusal observed below is therefore about the MARKING travelling, not
	// about the operator's policy — if the classification failed to arrive, the
	// request would be treated as UNCLASSIFIED and would proceed.
	t.Setenv(hostExecutionEnv, "unclassified")

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-build-classification-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}

	// P0-79: seeded owned by the identity this rig authenticates as below.
	// The build routes are ownership-gated now, and a build owned by nobody in
	// particular is 404 to everybody.
	store, id := storeWithBuild(t, buildClassOwner)
	s := NewServerWithConfig(0, ServerConfig{JWTService: jwtSvc})
	s.buildStore = store

	handler, err := s.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}
	if s.rateLimiter != nil {
		t.Cleanup(s.rateLimiter.Stop)
	}

	token, err := jwtSvc.GenerateAccessToken(
		buildClassOwner, "admin", []string{"read", "write", "admin", "tools"},
		"session-under-test", false, "device-under-test",
	)
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}

	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)
	return ts, token, id
}

// testBuild posts to POST /v1/orchestrator/builds/{id}/test and decodes the
// report, optionally under a classification header.
func testBuild(t *testing.T, ts *httptest.Server, token, id, classification string) orchestrator.TestReport {
	t.Helper()

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/v1/orchestrator/builds/"+id+"/test", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if classification != "" {
		req.Header.Set("X-Classification", classification)
	}

	client := ts.Client()
	client.Timeout = 5 * time.Minute
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("POST .../test: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	// Anything but 200 would make every assertion below vacuously true — a 401
	// and a refusal are both "nothing ran", and only one of them is the subject.
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /v1/orchestrator/builds/{id}/test answered %d: %s", resp.StatusCode, string(raw))
	}

	var report orchestrator.TestReport
	if err := json.Unmarshal(raw, &report); err != nil {
		t.Fatalf("response is not a TestReport: %v body=%s", err, string(raw))
	}
	return report
}

// TestBuildTestRouteCarriesTheRequestClassification is the differential.
func TestBuildTestRouteCarriesTheRequestClassification(t *testing.T) {
	ts, token, id := buildTestRig(t)

	report := testBuild(t, ts, token, id, "CUI")

	if len(report.Runs) != 0 {
		t.Fatalf("a build marked CUI ran %d toolchain command(s) on this host.\n"+
			"The marking reached the middleware and was dropped between there and the workbench: %+v",
			len(report.Runs), report.Runs)
	}
	if !strings.Contains(report.Skipped, "refused") {
		t.Fatalf("nothing ran, and the reason given is not a refusal — so either the marking never "+
			"arrived or the gate was never asked.\nskipped=%q", report.Skipped)
	}
	if !strings.Contains(report.Skipped, "CUI") {
		t.Errorf("the refusal does not name the marking that caused it; an operator reading this "+
			"cannot tell it from a missing toolchain: %q", report.Skipped)
	}
}

// TestBuildTestRouteProceedsUnmarked keeps the test above from passing on a
// broken workbench.
//
// Without it, a change that made RunTestsIn refuse unconditionally would look
// like a security improvement.
func TestBuildTestRouteProceedsUnmarked(t *testing.T) {
	ts, token, id := buildTestRig(t)

	// No X-Classification: the TUI and local CLI case, which
	// ClassificationFromContext documents as UNCLASSIFIED rather than a refusal.
	report := testBuild(t, ts, token, id, "")

	if strings.Contains(report.Skipped, "refused") {
		t.Fatalf("an unmarked build was REFUSED under host_execution=unclassified. "+
			"The gate is meant to answer UNCLASSIFIED for a context nobody marked, not to "+
			"fail closed on developers: %q", report.Skipped)
	}
}

// TestClassificationSurvivesADetachedContext is the unit-level statement of the
// property the two tests above exercise end to end.
//
// It is here because the mechanism is easy to break silently: swapping
// context.WithoutCancel back to context.Background compiles, passes every test
// about builds outliving requests, and quietly answers UNCLASSIFIED forever.
func TestClassificationSurvivesADetachedContext(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "/v1/orchestrator/builds", nil)
	req.Header.Set("X-Classification", "CUI")

	var got string
	ClassificationMiddleware()(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		// Exactly what handleStartBuild does with the request's context.
		detached := context.WithoutCancel(r.Context())
		got = sandbox.ClassificationFromContext(detached)
	})).ServeHTTP(httptest.NewRecorder(), req)

	if got != "CUI" {
		t.Fatalf("the marking did not survive detachment: got %q, want %q.\n"+
			"A build's goroutine outlives its request, and the context it is given must lose the "+
			"request's CANCELLATION and keep its VALUES.", got, "CUI")
	}
}
