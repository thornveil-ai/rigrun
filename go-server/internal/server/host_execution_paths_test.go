// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/plan"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// P0-37. The two paths the ledger names, proved gated.
//
// authorizeHostExecution was called from exactly three places:
// tool_handlers.go, and codegen_handler.go twice. The agentic loop
// (agentic_handlers.go) and Code Mode (codemode_wiring.go) reach the identical
// CodeInterpreterExecutor and BashExecutor through neither, so a CUI payload
// that POST /v1/tools/CodeInterpreter/execute refuses would have run there.
//
// The gate now lives in tools.Executor.execute, and internal/tools proves the
// gate itself. What has to be proved HERE is the wiring either side of it:
//
//   - that the object the agentic loop reaches for -- s.toolExecutor, read at
//     agentic_handlers.go:273 -- is gated;
//   - that the executor Code Mode builds for itself is gated, since
//     newCodeModeToolExecutor constructs a second, separate one;
//   - that the classification a request carries actually arrives in the
//     context those two run under, because a gate that only ever sees
//     UNCLASSIFIED is a gate that always says yes.

// gateSpy is a host-executing tool that records whether it was entered.
type gateSpy struct{ ran atomic.Bool }

func (g *gateSpy) Execute(ctx context.Context, params map[string]interface{}) (tools.Result, error) {
	g.ran.Store(true)
	return tools.Result{Success: true, Output: "ran on the host"}, nil
}

func registryWithHostSpy(t *testing.T) (*tools.Registry, *gateSpy) {
	t.Helper()
	spy := &gateSpy{}
	reg := tools.NewRegistry()
	reg.Register(&tools.Tool{
		Name:           "SpyRunsCodeOnHost",
		Description:    "test double for a tool that spawns a process on this machine",
		Permission:     tools.PermissionAuto,
		RiskLevel:      tools.RiskLow,
		Executor:       spy,
		RunsCodeOnHost: true,
	})
	return reg, spy
}

// TestAgenticLoopExecutorRefusesCUIHostExecution takes the very field the
// agentic loop reads and puts a CUI payload through it.
func TestAgenticLoopExecutorRefusesCUIHostExecution(t *testing.T) {
	t.Setenv(hostExecutionEnv, "unclassified")

	reg, spy := registryWithHostSpy(t)
	exec := tools.NewExecutor(reg)
	exec.SetAutoApproveLevel(tools.PermissionAuto)
	exec.SetPermissionCallback(tools.AllowAllCallback())

	s := NewServerWithConfig(0, ServerConfig{ToolRegistry: reg, ToolExecutor: exec})

	// agentic_handlers.go: `executor := s.toolExecutor`.
	s.mu.RLock()
	loopExecutor := s.toolExecutor
	s.mu.RUnlock()
	if loopExecutor == nil {
		t.Fatal("s.toolExecutor is nil; the agentic loop would have nothing to run and this test proves nothing")
	}

	ctx := sandbox.WithClassification(context.Background(), "CUI")
	res := loopExecutor.Execute(ctx, tools.ToolCall{Name: "SpyRunsCodeOnHost", Params: map[string]interface{}{}})

	if res.Success || spy.ran.Load() {
		t.Fatal("the agentic loop's executor ran a CUI payload in a process on this host")
	}
	if !strings.Contains(res.Error, "code execution refused") {
		t.Errorf("refusal did not come from the host-execution gate: %q", res.Error)
	}
}

// TestCodeModeToolRunnerRefusesCUIHostExecution goes through the adapter Code
// Mode actually calls, not through a tools.Executor built here.
//
// newCodeModeToolExecutor builds its OWN executor with PermissionAuto and
// DenyHighRiskCallback, so this is a genuinely different object from the
// one the agentic loop uses and had to be covered separately.
func TestCodeModeToolRunnerRefusesCUIHostExecution(t *testing.T) {
	t.Setenv(hostExecutionEnv, "unclassified")

	reg, spy := registryWithHostSpy(t)
	// P0-364: the runner now consults the registry to decide whether a call
	// needs asking about, so it must be given the same registry it dispatches
	// against. The spy is PermissionAuto, so nothing is asked here and the
	// property under test -- the AC-4 gate refusing before the executor is
	// entered -- is unchanged.
	runner := &toolCallRunner{exec: newCodeModeToolExecutor(reg), registry: reg}

	ctx := sandbox.WithClassification(context.Background(), "CUI")
	out, err := runner.Run(ctx, plan.ToolCall{Name: "SpyRunsCodeOnHost", Arguments: map[string]interface{}{}})

	if err == nil {
		t.Fatalf("Code Mode ran a CUI payload on this host and reported success: %q", out)
	}
	if spy.ran.Load() {
		t.Fatal("the tool executor was entered; Code Mode reached the host before the gate")
	}
	if !strings.Contains(err.Error(), "code execution refused") {
		t.Errorf("refusal did not come from the host-execution gate: %v", err)
	}
}

// TestCodeModeActionContextCarriesTheClassification covers the detachment.
//
// Approve and resume run on a context built with WithoutCancel so the goroutine
// outlives the request. WithoutCancel drops the deadline and keeps the values,
// which is the property the gate depends on; if that ever became
// context.Background() the marking would vanish and every Code Mode run would
// look UNCLASSIFIED.
func TestCodeModeActionContextCarriesTheClassification(t *testing.T) {
	for _, action := range []plan.UserAction{plan.ActionApprove, plan.ActionResume, plan.ActionReject} {
		r := httptest.NewRequest(http.MethodPost, "/v1/chat/code-mode", nil)
		r.Header.Set("X-Classification", "CUI")
		r = r.WithContext(sandbox.WithClassification(r.Context(), requestClassification(r)))

		ctx, cancel := codeModeActionContext(r, action)
		got := sandbox.ClassificationFromContext(ctx)
		cancel()

		if got != "CUI" {
			t.Errorf("action %v runs under classification %q, not the CUI the request carried", action, got)
		}
	}
}

// TestClassificationMiddlewareIsInTheRealChain builds the handler Start binds
// and reads the classification back out of a route's own request context.
//
// Asserting on ClassificationMiddleware in isolation would pass while it sat
// outside the chain, which is the failure this whole item is about. The probe
// route is registered on the same mux setupRoutes used, so it travels through
// every middleware a real route does.
func TestClassificationMiddlewareIsInTheRealChain(t *testing.T) {
	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-classification-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}

	s := NewServerWithConfig(0, ServerConfig{JWTService: jwtSvc})
	s.router.HandleFunc("GET /v1/test/classification-probe", func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, sandbox.ClassificationFromContext(r.Context()))
	})

	handler, err := s.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}
	if s.rateLimiter != nil {
		t.Cleanup(s.rateLimiter.Stop)
	}

	token, err := jwtSvc.GenerateAccessToken(
		"classification-probe", "admin", []string{"read", "write", "admin", "tools"},
		"session-under-test", false, "device-under-test",
	)
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}

	for _, tc := range []struct{ header, want string }{
		{"CUI", "CUI"},
		{"SECRET", "SECRET"},
		{"", sandbox.DefaultClassification},
		// Not normalised on the way in. sandbox.classifyForExecution fails
		// closed on a marking it does not recognise, and a server-side
		// normalisation would have turned this into CUI and let it run.
		{"WEIRD//MARKING", "WEIRD//MARKING"},
	} {
		req := httptest.NewRequest(http.MethodGet, "/v1/test/classification-probe", nil)
		if tc.header != "" {
			req.Header.Set("X-Classification", tc.header)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("probe returned %d for X-Classification=%q; the request never reached a handler",
				rec.Code, tc.header)
		}
		if got := rec.Body.String(); got != tc.want {
			t.Errorf("X-Classification=%q arrived in the handler context as %q, want %q",
				tc.header, got, tc.want)
		}
	}
}
