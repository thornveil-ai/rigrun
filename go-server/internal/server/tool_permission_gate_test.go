// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// P0-34. The tool permission callback must actually be consulted.
//
// NewServer installs tools.DenyHighRiskCallback on s.toolExecutor and
// comments the intent as "Auto-approve low-risk (read-only) tools for HTTP
// API; high-risk tools still require explicit permission". That intent was not
// achieved. PermissionAuto is 0 and PermissionAsk is 1; tools.NewExecutor
// defaulted autoApprove to PermissionAsk, and Executor.checkPermission
// short-circuits on `toolPermission <= autoApprove`. 1 <= 1, so every
// PermissionAsk tool — Write, Edit, and Bash, the last of them RiskCritical —
// was approved before the callback was ever reached. The callback was dead
// code, and POST /v1/tools/Bash/execute ran arbitrary shell commands.
//
// These tests drive the REAL path: an authenticated HTTP request over a real
// socket through the real middleware chain to the real registry and executor.
// A direct call to checkPermission would prove a unit contract, not that the
// hole is closed on the route that had it.
//
// The Bash case is deliberately written so that a regression is not merely a
// wrong status code: it asserts that a sentinel string, which can only appear
// in the response if a shell process actually ran and echoed it, is absent.

// permGateRig is a server with the tool routes live and a token that holds the
// "tools" scope, so any refusal observed is a permission decision and not P0-9
// turning the request away at the door.
type permGateRig struct {
	ts  *httptest.Server
	jwt string
}

func newPermGateRig(t *testing.T) *permGateRig {
	t.Helper()

	// The host-execution gate (P0-25) runs before the permission check for
	// tools marked RunsCodeOnHost, and it reads configuration. Pin it to the
	// documented default rather than letting the developer's environment
	// decide, so this test cannot pass for the wrong reason: "unclassified"
	// is the MOST permissive posture that gate allows for an unmarked
	// request, which means anything refused below was refused by the
	// permission check and by nothing else.
	t.Setenv(hostExecutionEnv, "unclassified")

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-tool-permission-test",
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
		FileStore:       fileStore,
		FileStoragePath: t.TempDir(),
	})

	// Assert the preconditions this test's conclusions rest on. Without these
	// the test could pass against a missing tool, a renamed tool, or a tool
	// that was quietly downgraded out of the risk class under examination.
	if s.toolRegistry == nil {
		t.Fatal("no tool registry; this test would be asserting against a 503")
	}
	bash := s.toolRegistry.Get("Bash")
	if bash == nil {
		t.Fatal("the Bash tool is not registered; this test would be asserting against a 404")
	}
	if bash.RiskLevel != tools.RiskCritical {
		t.Fatalf("Bash RiskLevel = %v, want RiskCritical; the callback under test only "+
			"refuses >= RiskHigh, so this test proves nothing at a lower risk level", bash.RiskLevel)
	}
	if got := s.toolRegistry.GetPermission("Bash"); got != tools.PermissionAsk {
		t.Fatalf("Bash Permission = %v, want PermissionAsk; P0-34 is specifically about "+
			"Ask-level tools being auto-approved", got)
	}

	handler, err := s.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}
	if s.rateLimiter != nil {
		t.Cleanup(s.rateLimiter.Stop)
	}

	token, err := jwtSvc.GenerateAccessToken(
		"perm-gate-owner", "admin", []string{"read", "write", "admin", "tools"},
		"session-under-test", false, "device-under-test",
	)
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}

	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	return &permGateRig{ts: ts, jwt: token}
}

// execute posts to POST /v1/tools/{name}/execute and returns the raw answer.
func (rig *permGateRig) execute(t *testing.T, tool string, input map[string]interface{}) (int, string) {
	t.Helper()

	body, err := json.Marshal(map[string]interface{}{"input": input})
	if err != nil {
		t.Fatalf("marshal input: %v", err)
	}

	req, err := http.NewRequest(http.MethodPost, rig.ts.URL+"/v1/tools/"+tool+"/execute", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+rig.jwt)
	req.Header.Set("Content-Type", "application/json")

	client := rig.ts.Client()
	client.Timeout = 60 * time.Second
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/tools/%s/execute: %v", tool, err)
	}
	defer func() { _ = resp.Body.Close() }()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	switch resp.StatusCode {
	case http.StatusNotFound, http.StatusMethodNotAllowed:
		t.Fatalf("/v1/tools/%s/execute is not reachable (%d); an assertion against an "+
			"unrouted path proves nothing: %s", tool, resp.StatusCode, string(raw))
	case http.StatusUnauthorized, http.StatusForbidden:
		// 403 is a legitimate outcome for the host-execution gate, but this
		// rig pins that gate open, so surface the body for diagnosis rather
		// than letting a scope failure masquerade as a permission refusal.
		if strings.Contains(string(raw), executionRefusalProblemType) {
			t.Fatalf("the host-execution gate refused before the permission check ran (%d): %s\n"+
				"this test must exercise the permission gate, not P0-25", resp.StatusCode, string(raw))
		}
	}

	return resp.StatusCode, string(raw)
}

// TestBashOverHTTPIsRefusedWithoutApproval is the P0-34 verification.
//
// Bash is RiskCritical and PermissionAsk. Over HTTP there is nobody to ask —
// handleExecuteTool has no approval flow, it calls executor.Execute directly —
// so "Ask" must resolve to a refusal, never to a silent yes.
//
// Reverting the executor default to PermissionAsk fails this test with the
// sentinel present in the body: proof that a shell process ran.
func TestBashOverHTTPIsRefusedWithoutApproval(t *testing.T) {
	rig := newPermGateRig(t)

	// Built at runtime so it cannot be a fixture, a cached body, or an echo of
	// the request: the only way this string reaches the response is if a shell
	// process was spawned and printed it.
	sentinel := fmt.Sprintf("RIGRUN-P0-34-SENTINEL-%d-%d", time.Now().UnixNano(), 0x5AFE)

	status, body := rig.execute(t, "Bash", map[string]interface{}{
		"command": "echo " + sentinel,
	})

	if strings.Contains(body, sentinel) {
		t.Fatalf("ARBITRARY SHELL EXECUTION: POST /v1/tools/Bash/execute ran the command "+
			"and returned its output.\nstatus=%d\nbody=%s\n"+
			"Bash is RiskCritical/PermissionAsk and the executor holds "+
			"DenyHighRiskCallback, which must have refused it.", status, body)
	}

	var resp ToolExecutionResponse
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatalf("response is not a ToolExecutionResponse (status=%d): %v\nbody=%s", err, status, body)
	}
	if resp.Success {
		t.Fatalf("Bash reported success over HTTP without approval; status=%d body=%s", status, body)
	}
	// A refusal, specifically. A tool that failed for some unrelated reason —
	// bash missing, a blocked pattern, a timeout — would also be !Success, and
	// would leave the hole open on any machine where that reason went away.
	if !strings.Contains(resp.Error, "permission denied") {
		t.Fatalf("Bash was not refused by the permission gate.\nstatus=%d\nerror=%q\n"+
			"want an error naming a permission denial; anything else means the request "+
			"reached the executor body and merely happened to fail", status, resp.Error)
	}
	if status != http.StatusUnprocessableEntity {
		t.Errorf("status = %d, want %d for a refused tool", status, http.StatusUnprocessableEntity)
	}
}

// TestCodeInterpreterOverHTTPIsRefusedWithoutApproval is the P1-35 verification.
//
// CodeInterpreter was RiskCritical and PermissionAuto, so checkPermission
// returned true before DenyHighRiskCallback — the callback whose entire job
// is refusing RiskCritical — was consulted. The defence written next to the
// field was "LLM generates code, not user input"; the reasoning for rejecting
// it is now in that same place, in internal/tools/code_interpreter.go.
//
// What this test pins is the consequence over the route: Ask plus no approval
// flow means refused, exactly as Bash already is. Reverting the field to
// PermissionAuto fails this test, and on any machine with Python it fails with
// the sentinel present — proof that a Python process ran on the host.
func TestCodeInterpreterOverHTTPIsRefusedWithoutApproval(t *testing.T) {
	rig := newPermGateRig(t)

	name := tools.CodeInterpreterTool.Name
	if got := rig.toolPermission(t, name); got != tools.PermissionAsk {
		t.Fatalf("%s Permission = %v, want PermissionAsk; P1-35 is about this tool not asking", name, got)
	}
	if rig.toolRiskLevel(t, name) != tools.RiskCritical {
		t.Fatalf("%s is no longer RiskCritical; the callback under test only refuses >= RiskHigh", name)
	}

	// Built at runtime so it cannot be a fixture or an echo of the request: the
	// only way this string reaches the response is if Python ran and printed it.
	sentinel := fmt.Sprintf("RIGRUN-P1-35-SENTINEL-%d", time.Now().UnixNano())

	status, body := rig.execute(t, name, map[string]interface{}{
		"code":    "print('" + sentinel + "')",
		"timeout": 30,
	})

	if strings.Contains(body, sentinel) {
		t.Fatalf("ARBITRARY HOST CODE EXECUTION: POST /v1/tools/%s/execute ran the Python and "+
			"returned its output.\nstatus=%d\nbody=%s\n"+
			"%s is RiskCritical and the executor holds DenyHighRiskCallback, which must "+
			"have refused it.", name, status, body, name)
	}

	var resp ToolExecutionResponse
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatalf("response is not a ToolExecutionResponse (status=%d): %v\nbody=%s", status, err, body)
	}
	if resp.Success {
		t.Fatalf("%s reported success over HTTP without approval; status=%d body=%s", name, status, body)
	}
	// A refusal, specifically. "python not found" is also !Success and would
	// leave the hole open on every machine that has Python installed.
	if !strings.Contains(resp.Error, "permission denied") {
		t.Fatalf("%s was not refused by the permission gate.\nstatus=%d\nerror=%q\n"+
			"want an error naming a permission denial; anything else means the request reached "+
			"the executor body and merely happened to fail", name, status, resp.Error)
	}
	if status != http.StatusUnprocessableEntity {
		t.Errorf("status = %d, want %d for a refused tool", status, http.StatusUnprocessableEntity)
	}
}

// TestReadOnlyToolsStillRunOverHTTP is the other half of the contract.
//
// The fix must not be "refuse everything". NewServer's stated posture is that
// low-risk read-only tools run without prompting; if closing P0-34 broke Glob,
// the agentic loop and Code Mode would be equally broken and somebody would
// reopen the hole to fix them.
func TestReadOnlyToolsStillRunOverHTTP(t *testing.T) {
	rig := newPermGateRig(t)

	if got := rig.toolPermission(t, "Glob"); got != tools.PermissionAuto {
		t.Fatalf("Glob Permission = %v, want PermissionAuto; this test only speaks to "+
			"the auto-approved class", got)
	}

	status, body := rig.execute(t, "Glob", map[string]interface{}{
		"pattern": "*.nothing-matches-p0-34",
	})

	var resp ToolExecutionResponse
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatalf("response is not a ToolExecutionResponse (status=%d): %v\nbody=%s", err, status, body)
	}
	if strings.Contains(resp.Error, "permission denied") {
		t.Fatalf("Glob is PermissionAuto and RiskLow but was refused: status=%d error=%q\n"+
			"closing P0-34 must not disable the read-only tools", status, resp.Error)
	}
}

// toolPermission reads a tool's effective static permission from the rig's
// registry. It goes through a fresh registry rather than the server's so the
// helper stays usable from tests that do not hold the server lock.
func (rig *permGateRig) toolPermission(t *testing.T, name string) tools.PermissionLevel {
	t.Helper()
	reg := tools.NewRegistry()
	if reg.Get(name) == nil {
		t.Fatalf("tool %q is not in the default registry", name)
	}
	return reg.GetPermission(name)
}

// toolRiskLevel reads a tool's declared risk from a fresh default registry, for
// the same reason toolPermission does.
func (rig *permGateRig) toolRiskLevel(t *testing.T, name string) tools.RiskLevel {
	t.Helper()
	reg := tools.NewRegistry()
	tool := reg.Get(name)
	if tool == nil {
		t.Fatalf("tool %q is not in the default registry", name)
	}
	return tool.RiskLevel
}
