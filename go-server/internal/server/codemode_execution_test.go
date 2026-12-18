// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// P1-7 — Code Mode executed nothing.
//
// SetExecutor had zero callers in the binary, so CodeModeController.executor
// was nil on every run. executeStepInContext saw nil and set the step result
// to "Completed (no tool executor configured)", marked it StepComplete, and
// the plan walked to EventPlanCompleted having touched nothing. The API
// answered 200 with a completed plan; nothing had happened.
//
// These tests refuse to call the executor, the runner or the controller
// directly. They stand up the server's own middleware chain (buildHandler —
// the one Start binds), route through setupRoutes, and POST to /v1/code/mode
// over a real socket with a real bearer token, which is the ledger's
// verification: run a Code Mode plan and see a step actually execute.
//
// What proves execution happened is a side effect the test can see from
// outside: the plan's one step reads a file this test wrote, and the step
// result must contain that file's contents. A no-op cannot produce them.
//
// Nothing dangerous runs. The only tool the plan invokes is Read, on a file in
// the test's own t.TempDir(). Bash and CodeInterpreter are never named, and
// would be refused anyway — see TestCodeModeRefusesHighRiskTools.

type codeModeRig struct {
	ts  *httptest.Server
	jwt string
}

// newCodeModeRig builds a server whose planning backend returns planJSON
// verbatim, so the plan under test is fixed and no model is contacted.
func newCodeModeRig(t *testing.T, planJSON string) *codeModeRig {
	t.Helper()

	mock := backend.NewMockBackend()
	mock.DefaultModel = "plan-model"
	mock.ChatFunc = func(_ context.Context, _ string, _ []llm.Message) (*llm.ChatResponse, error) {
		return &llm.ChatResponse{Message: llm.Message{Role: "assistant", Content: planJSON}}, nil
	}

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-codemode-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}

	s := NewServerWithConfig(0, ServerConfig{
		Backend:    mock,
		JWTService: jwtSvc,
	})

	handler, err := s.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}
	if s.rateLimiter != nil {
		t.Cleanup(s.rateLimiter.Stop)
	}
	if s.authMode() != authModeJWT {
		t.Fatalf("rig must run with JWT auth enabled, got auth_mode=%d", s.authMode())
	}

	// The "tools" scope is what POST /v1/code/mode now requires, so any
	// refusal this test sees is about execution, not authorization.
	token, err := jwtSvc.GenerateAccessToken(
		"codemode-owner", "admin", []string{"read", "write", "admin", "tools"},
		"session-under-test", false, "device-under-test",
	)
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}

	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	return &codeModeRig{ts: ts, jwt: token}
}

// post sends one Code Mode command and returns status plus decoded body.
func (r *codeModeRig) post(t *testing.T, cmd CodeModeCommandRequest) (int, map[string]any) {
	t.Helper()

	body, err := json.Marshal(cmd)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, r.ts.URL+"/v1/code/mode", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+r.jwt)

	resp, err := r.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("POST /v1/code/mode: %v", err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	var decoded map[string]any
	if len(raw) > 0 {
		// A problem+json error body decodes here too; that is intentional, the
		// tests below assert on its fields.
		_ = json.Unmarshal(raw, &decoded)
	}
	if decoded == nil {
		decoded = map[string]any{"_raw": string(raw)}
	}
	return resp.StatusCode, decoded
}

// awaitArchivedPlan approves the pending plan and polls history until the run
// leaves the executing state, returning the archived plan.
func (r *codeModeRig) awaitArchivedPlan(t *testing.T) map[string]any {
	t.Helper()

	if status, body := r.post(t, CodeModeCommandRequest{Command: "approve"}); status != http.StatusOK {
		t.Fatalf("approve: status %d body %v", status, body)
	}

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		status, body := r.post(t, CodeModeCommandRequest{Command: "history"})
		if status != http.StatusOK {
			t.Fatalf("history: status %d body %v", status, body)
		}
		plans, _ := body["plans"].([]any)
		if len(plans) > 0 {
			last, ok := plans[len(plans)-1].(map[string]any)
			if !ok {
				t.Fatalf("history entry is not an object: %#v", plans[len(plans)-1])
			}
			return last
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("plan never reached history: execution did not finish within 10s")
	return nil
}

// firstStep returns the first step of an archived plan response.
func firstStep(t *testing.T, archived map[string]any) map[string]any {
	t.Helper()
	steps, _ := archived["steps"].([]any)
	if len(steps) == 0 {
		t.Fatalf("plan has no steps: %#v", archived)
	}
	step, ok := steps[0].(map[string]any)
	if !ok {
		t.Fatalf("step is not an object: %#v", steps[0])
	}
	return step
}

// A Code Mode step must actually run its tool. The step reads a file this test
// wrote; the step result has to carry that file's contents back.
func TestCodeModeStepActuallyExecutesATool(t *testing.T) {
	const marker = "P1-7-EXECUTED-FOR-REAL"

	dir := t.TempDir()
	path := filepath.Join(dir, "evidence.txt")
	if err := os.WriteFile(path, []byte(marker+"\n"), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	// json.Marshal the path so Windows backslashes survive into the JSON.
	pathJSON, err := json.Marshal(path)
	if err != nil {
		t.Fatalf("marshal path: %v", err)
	}
	planJSON := `{
		"description": "Read the evidence file",
		"steps": [
			{
				"description": "Read the evidence file",
				"tool_calls": [
					{"name": "Read", "arguments": {"file_path": ` + string(pathJSON) + `}, "description": "read it"}
				]
			}
		]
	}`

	rig := newCodeModeRig(t, planJSON)

	status, body := rig.post(t, CodeModeCommandRequest{Task: "read the evidence file"})
	if status != http.StatusOK {
		t.Fatalf("submit task: status %d body %v", status, body)
	}
	if got, _ := body["state"].(string); got != "Review" {
		t.Fatalf("state after task = %q, want Review (body %v)", got, body)
	}

	archived := rig.awaitArchivedPlan(t)
	step := firstStep(t, archived)

	if gotErr, _ := step["error"].(string); gotErr != "" {
		t.Fatalf("step failed: %s", gotErr)
	}
	if gotStatus, _ := step["status"].(string); gotStatus != "Complete" {
		t.Errorf("step status = %q, want Complete", gotStatus)
	}

	result, _ := step["result"].(string)
	if !strings.Contains(result, marker) {
		t.Fatalf("step result does not contain the file's contents, so the tool did not run.\nresult = %q", result)
	}
	// The exact string the defect produced. Its absence is the regression
	// guard: reverting the wiring puts it back.
	if strings.Contains(result, "no tool executor") {
		t.Errorf("step reported the no-executor placeholder: %q", result)
	}
	if gotStatus, _ := archived["status"].(string); gotStatus != "Complete" {
		t.Errorf("plan status = %q, want Complete", gotStatus)
	}
}

// A plan naming a tool that does not exist must fail the plan, not complete
// it. This is the second half of P1-7: the planning prompt used to advertise
// read_file / write_file / edit_file / execute_command / search_files /
// search_content, none of which the registry has. Wiring the executor without
// fixing the prompt would have turned silent no-ops into this failure on every
// step — so this test also pins the failure mode as LOUD.
func TestCodeModeUnknownToolFailsThePlan(t *testing.T) {
	planJSON := `{
		"description": "Use a tool that does not exist",
		"steps": [
			{
				"description": "Read a file the old way",
				"tool_calls": [
					{"name": "read_file", "arguments": {"path": "x"}, "description": "stale tool name"}
				]
			}
		]
	}`

	rig := newCodeModeRig(t, planJSON)
	if status, body := rig.post(t, CodeModeCommandRequest{Task: "do it"}); status != http.StatusOK {
		t.Fatalf("submit task: status %d body %v", status, body)
	}

	archived := rig.awaitArchivedPlan(t)
	if got, _ := archived["status"].(string); got != "Failed" {
		t.Errorf("plan status = %q, want Failed", got)
	}
	step := firstStep(t, archived)
	gotErr, _ := step["error"].(string)
	if !strings.Contains(gotErr, "unknown tool") {
		t.Errorf("step error = %q, want it to name the unknown tool", gotErr)
	}
	if gotStatus, _ := step["status"].(string); gotStatus == "Complete" {
		t.Error("a step that could not run reported Complete")
	}
}

// The planner is told the registry's real tool names, not six invented ones.
// A prompt advertising tools that cannot be dispatched produces plans that
// cannot run, which is how the stale list survived unnoticed for so long.
func TestPlanningPromptAdvertisesOnlyRealTools(t *testing.T) {
	s := NewServer(0)
	specs := planToolSpecs(s.toolRegistry)
	if len(specs) == 0 {
		t.Fatal("no tool specs derived from the registry")
	}

	advertised := make(map[string]bool, len(specs))
	for _, spec := range specs {
		advertised[spec.Name] = true
		if s.toolRegistry.Get(spec.Name) == nil {
			t.Errorf("advertised tool %q is not in the registry and cannot be dispatched", spec.Name)
		}
	}
	for _, stale := range []string{
		"read_file", "write_file", "edit_file",
		"execute_command", "search_files", "search_content",
	} {
		if advertised[stale] {
			t.Errorf("stale tool name %q is still advertised to the planner", stale)
		}
	}
	if !advertised["Read"] {
		t.Error("registry tool Read is not advertised to the planner")
	}
}

// Code Mode is not a way around the tool permission policy. Bash is RiskCritical
// and PermissionAsk, so a plan step that wants it must reach a human first and
// must not run unless that human says yes.
//
// P0-364 CHANGED WHAT "REFUSED" MEANS HERE, and this test changed with it. It
// used to assert `permission denied`, which was DenyHighRiskCallback answering
// on nobody's behalf -- an Ask tier with no channel to ask on, refusing in a
// tenth of a second. The property worth pinning was never "Bash is denied", it
// was "Bash does not run without a human". That property is now stronger: the
// question is raised, and a rejection stops it.
//
// This is also why the test suite can run these at all: the one plan that names
// a shell tool is answered NO, so the shell is never reached. The end-to-end
// approve path is covered in p0_364_the_ask_tier_can_ask_test.go with Write,
// which spawns no process.
func TestCodeModeRefusesHighRiskTools(t *testing.T) {
	planJSON := `{
		"description": "Try to run a shell command",
		"steps": [
			{
				"description": "Run a command",
				"tool_calls": [
					{"name": "Bash", "arguments": {"command": "echo hello"}, "description": "shell"}
				]
			}
		]
	}`

	rig := newCodeModeRig(t, planJSON)
	if status, body := rig.post(t, CodeModeCommandRequest{Task: "run a command"}); status != http.StatusOK {
		t.Fatalf("submit task: status %d body %v", status, body)
	}

	// awaitPendingApproval approves the PLAN and waits for the question about
	// the TOOL. Two different approvals, and conflating them is how the plan
	// ever got to a tool call without a human seeing the command.
	ask := rig.awaitPendingApproval(t)
	callID, _ := ask["tool_call_id"].(string)
	if code := rig.approveTool(t, callID, "Bash", false); code != http.StatusOK {
		t.Fatalf("POST /v1/tools/approve (reject) = %d, want 200", code)
	}

	archived := rig.awaitArchived(t)
	if got, _ := archived["status"].(string); got != "Failed" {
		t.Fatalf("plan status = %q, want Failed — a rejected high-risk tool was not refused", got)
	}
	step := firstStep(t, archived)
	if gotErr, _ := step["error"].(string); !strings.Contains(gotErr, "you rejected Bash") {
		t.Errorf("step error = %q, want it to name the human decision", gotErr)
	}
}

// POST /v1/code/mode dispatches real tool calls, so it carries the same
// "tools" scope as POST /v1/tools/{name}/execute. A token without it is
// refused before any plan is generated.
func TestCodeModeCommandRequiresToolsScope(t *testing.T) {
	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-codemode-scope-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}

	mock := backend.NewMockBackend()
	mock.DefaultModel = "plan-model"
	s := NewServerWithConfig(0, ServerConfig{Backend: mock, JWTService: jwtSvc})
	handler, err := s.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}
	if s.rateLimiter != nil {
		t.Cleanup(s.rateLimiter.Stop)
	}
	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	// Deliberately no "tools" scope and not an admin.
	token, err := jwtSvc.GenerateAccessToken(
		"reader", "user", []string{"read"},
		"session-under-test", false, "device-under-test",
	)
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}

	for _, path := range []string{"/v1/code/mode", "/api/v1/code/mode"} {
		body, _ := json.Marshal(CodeModeCommandRequest{Task: "do something"})
		req, err := http.NewRequest(http.MethodPost, ts.URL+path, bytes.NewReader(body))
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+token)

		resp, err := ts.Client().Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()

		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("POST %s without the tools scope = %d, want 403 (body %s)",
				path, resp.StatusCode, strings.TrimSpace(string(raw)))
		}
	}
}
