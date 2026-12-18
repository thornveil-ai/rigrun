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

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// P0-25. The two execution routes must give the same payload the same answer.
//
// POST /v1/codegen/execute and POST /v1/tools/CodeInterpreter/execute reach the
// SAME host executor — tools.CodeInterpreterExecutor — but disagreed about who
// may use it. codegen goes through the P0-6 gate, which refuses CUI because the
// host cannot reproduce the container's --network none. The tool route had its
// own, older guard: a string comparison against "classified"/"secret"/
// "top secret" that does not mention CUI at all. So the identical Python, with
// the identical X-Classification: CUI, was refused on one route and executed on
// the other.
//
// This test is the ledger's verification stated literally: one payload, two
// endpoints, over a real socket through the real middleware chain, and the two
// answers compared. It does not call authorizeHostExecution — that would prove
// the gate works, which was never in doubt; the defect was that one route did
// not consult it.

type parityRig struct {
	ts  *httptest.Server
	jwt string
}

// newParityRig stands up a server whose sandbox genuinely cannot reach Docker,
// which is the machine this was found on and the only configuration in which
// the two routes are comparable: with a container available the codegen route
// has a stronger execution environment than the tool route can offer, and the
// two are entitled to different answers.
func newParityRig(t *testing.T) *parityRig {
	t.Helper()

	// Empty PATH: `docker` cannot resolve, so the manager reports unavailable
	// on every machine including one where Docker is running.
	t.Setenv("PATH", "")

	mgr := sandbox.NewManager(sandbox.DefaultManagerConfig())
	t.Cleanup(mgr.Cleanup)
	if mgr.IsAvailable() {
		t.Fatalf("rig invariant broken: the sandbox must be unavailable for the two routes to be comparable")
	}

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-tool-parity-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}

	fileStore, err := files.NewFileMetadataStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewFileMetadataStore: %v", err)
	}

	s := NewServerWithConfig(0, ServerConfig{
		JWTService:      jwtSvc,
		SandboxManager:  mgr,
		FileStore:       fileStore,
		FileStoragePath: t.TempDir(),
	})

	// The tool must actually be registered under the name this test posts to,
	// or every assertion below would be an assertion about a 404.
	if s.toolRegistry == nil || s.toolRegistry.Get(codeInterpreterToolName) == nil {
		t.Fatalf("the %s tool is not registered; this test would pass against a missing route", codeInterpreterToolName)
	}

	handler, err := s.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}
	if s.rateLimiter != nil {
		t.Cleanup(s.rateLimiter.Stop)
	}

	// Admin holding the tools scope: allowed through P0-9's gate on both
	// routes, so any refusal seen here is a classification decision.
	token, err := jwtSvc.GenerateAccessToken(
		"parity-owner", "admin", []string{"read", "write", "admin", "tools"},
		"session-under-test", false, "device-under-test",
	)
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}

	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	return &parityRig{ts: ts, jwt: token}
}

// answer is what a route said about a payload, reduced to the two things that
// have to match: whether it ran, and if not, on what grounds.
type answer struct {
	status      int
	problemType string
	body        string
}

func (rig *parityRig) send(t *testing.T, path, body, classification string) answer {
	t.Helper()

	req, err := http.NewRequest(http.MethodPost, rig.ts.URL+path, bytes.NewBufferString(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+rig.jwt)
	req.Header.Set("Content-Type", "application/json")
	if classification != "" {
		req.Header.Set("X-Classification", classification)
	}

	client := rig.ts.Client()
	client.Timeout = 30 * time.Second
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("POST %s: %v", path, err)
	}
	defer func() { _ = resp.Body.Close() }()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed {
		t.Fatalf("%s is not reachable (%d); a comparison against an unrouted path proves nothing: %s",
			path, resp.StatusCode, string(raw))
	}

	var problem struct {
		Type string `json:"type"`
	}
	_ = json.Unmarshal(raw, &problem)

	return answer{status: resp.StatusCode, problemType: problem.Type, body: string(raw)}
}

// codegenAnswer and toolAnswer submit the SAME code at the SAME classification.
// Only the request envelope differs, because the two endpoints have different
// published shapes; the payload inside is byte-identical.
func (rig *parityRig) codegenAnswer(t *testing.T, classification string) answer {
	t.Helper()
	return rig.send(t, "/v1/codegen/execute",
		`{"code":`+mustJSONString(probeCode)+`,"timeout":5}`, classification)
}

func (rig *parityRig) toolAnswer(t *testing.T, classification string) answer {
	t.Helper()
	return rig.send(t, "/v1/tools/"+codeInterpreterToolName+"/execute",
		`{"input":{"code":`+mustJSONString(probeCode)+`,"timeout":5}}`, classification)
}

// TestBothExecutionRoutesAgreeOnClassification is the ledger item.
func TestBothExecutionRoutesAgreeOnClassification(t *testing.T) {
	rig := newParityRig(t)
	// The DEFAULT posture, set explicitly so this never reads the developer's
	// real ~/.rigrun/config.toml.
	t.Setenv(hostExecutionEnv, "unclassified")

	// CUI is the case named in the item.
	t.Run("CUI", func(t *testing.T) {
		codegen := rig.codegenAnswer(t, "CUI")
		tool := rig.toolAnswer(t, "CUI")

		if codegen.status != http.StatusForbidden {
			t.Fatalf("precondition: /v1/codegen/execute must refuse CUI on the host path, got %d: %s",
				codegen.status, codegen.body)
		}
		if tool.status != codegen.status || tool.problemType != codegen.problemType {
			t.Fatalf("the same CUI payload got different answers:\n  codegen: %d %s\n  tool:    %d %s\n  tool body: %s",
				codegen.status, codegen.problemType, tool.status, tool.problemType, tool.body)
		}
		if tool.problemType != executionRefusalProblemType {
			t.Fatalf("expected the P0-6 refusal on both routes, got %q: %s", tool.problemType, tool.body)
		}
	})

	// SECRET was refused on both routes before this change, but on different
	// grounds and with different problem types, so a client could not treat the
	// two routes as one control. They must now be indistinguishable.
	t.Run("SECRET", func(t *testing.T) {
		codegen := rig.codegenAnswer(t, "SECRET")
		tool := rig.toolAnswer(t, "SECRET")

		if tool.status != codegen.status || tool.problemType != codegen.problemType {
			t.Fatalf("the same SECRET payload got different answers:\n  codegen: %d %s\n  tool:    %d %s",
				codegen.status, codegen.problemType, tool.status, tool.problemType)
		}
	})

	// An unrecognised marking must fail closed identically on both.
	t.Run("an unrecognised marking", func(t *testing.T) {
		codegen := rig.codegenAnswer(t, "NOFORN-ISH")
		tool := rig.toolAnswer(t, "NOFORN-ISH")

		if tool.status != codegen.status || tool.problemType != codegen.problemType {
			t.Fatalf("the same unrecognised marking got different answers:\n  codegen: %d %s\n  tool:    %d %s",
				codegen.status, codegen.problemType, tool.status, tool.problemType)
		}
		if tool.status != http.StatusForbidden {
			t.Fatalf("an unrecognised marking must fail closed, got %d: %s", tool.status, tool.body)
		}
	})

	// The gate must be classification-sensitive rather than a blanket refusal,
	// or every case above is satisfied by breaking the tool route outright.
	t.Run("UNCLASSIFIED is not refused on either route", func(t *testing.T) {
		for _, a := range []struct {
			name string
			ans  answer
		}{
			{"codegen", rig.codegenAnswer(t, "UNCLASSIFIED")},
			{"tool", rig.toolAnswer(t, "UNCLASSIFIED")},
		} {
			if a.ans.problemType == executionRefusalProblemType {
				t.Fatalf("%s refused UNCLASSIFIED, which the host fallback is explicitly allowed to run: %s",
					a.name, a.ans.body)
			}
		}
	})
}

// TestToolRouteHonoursTheHostExecutionPolicy proves the tool route consults the
// SAME operator switch rather than a copy of the rule.
//
// A second gate that happened to agree about CUI today would satisfy the test
// above and drift tomorrow. These two settings are read only by
// resolveHostExecutionPolicy, so a route that responds to them is a route
// wired to the real gate.
func TestToolRouteHonoursTheHostExecutionPolicy(t *testing.T) {
	rig := newParityRig(t)

	t.Run("cui admits CUI on a host the operator declares air-gapped", func(t *testing.T) {
		t.Setenv(hostExecutionEnv, "cui")
		if got := rig.toolAnswer(t, "CUI"); got.problemType == executionRefusalProblemType {
			t.Fatalf("sandbox.host_execution=cui must admit CUI on the tool route too: %s", got.body)
		}
	})

	t.Run("never refuses even UNCLASSIFIED", func(t *testing.T) {
		t.Setenv(hostExecutionEnv, "never")
		got := rig.toolAnswer(t, "UNCLASSIFIED")
		if got.status != http.StatusForbidden || got.problemType != executionRefusalProblemType {
			t.Fatalf("sandbox.host_execution=never must stop the tool route as well: %d %s",
				got.status, got.body)
		}
	})

	t.Run("an unparseable setting fails closed", func(t *testing.T) {
		t.Setenv(hostExecutionEnv, "nevr")
		got := rig.toolAnswer(t, "UNCLASSIFIED")
		if got.status != http.StatusForbidden || got.problemType != executionRefusalProblemType {
			t.Fatalf("an unreadable policy must fail closed on the tool route: %d %s", got.status, got.body)
		}
	})
}

// TestOnlyHostExecutingToolsAreGated states the scope of the change out loud.
//
// The gate is about running code on the host, not about tool use in general. A
// read-only tool must keep working at CUI, or this change quietly turns the
// classification header into a switch that disables the product.
func TestOnlyHostExecutingToolsAreGated(t *testing.T) {
	rig := newParityRig(t)
	t.Setenv(hostExecutionEnv, "unclassified")

	got := rig.send(t, "/v1/tools/Glob/execute", `{"input":{"pattern":"*.nothing-matches"}}`, "CUI")
	if got.problemType == executionRefusalProblemType {
		t.Fatalf("Glob does not execute code on the host and must not be refused for CUI: %s", got.body)
	}
}

// codeInterpreterToolName is spelled from the registry rather than from the
// ledger, which calls the route /v1/tools/code_interpreter/execute. Registry
// lookup is an exact map read, so that spelling is a 404.
var codeInterpreterToolName = tools.CodeInterpreterTool.Name
