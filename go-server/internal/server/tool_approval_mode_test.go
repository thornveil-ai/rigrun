// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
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
	"github.com/thornveil-ai/rigrun/internal/security"
	"github.com/thornveil-ai/rigrun/internal/storage"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

func mintUserTokenForApprovalTest(t *testing.T, jwtSvc *auth.JWTService, userID string, scopes []string) string {
	t.Helper()
	tok, err := jwtSvc.GenerateAccessToken(userID, "user", scopes, "sess-"+userID, false, "test-device")
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}
	return tok
}

func doAuthedJSONRequest(t *testing.T, handler http.Handler, method, path, bearer string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader *strings.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		reader = strings.NewReader(string(raw))
	} else {
		reader = strings.NewReader("")
	}
	req := httptest.NewRequest(method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func newTestJWTServiceForApproval(t *testing.T) *auth.JWTService {
	t.Helper()
	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-tool-approval-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}
	return jwtSvc
}

func TestToolApprovalModeHTTPEndpoints(t *testing.T) {
	t.Setenv("RIGRUN_DATA_DIR", filepath.Join(t.TempDir(), ".rigrun"))

	jwtSvc := newTestJWTServiceForApproval(t)
	store, err := storage.NewToolSettingsStoreWithDir(filepath.Join(t.TempDir(), "tool_settings"))
	if err != nil {
		t.Fatalf("NewToolSettingsStoreWithDir: %v", err)
	}

	srv := NewServerWithConfig(0, ServerConfig{
		JWTService:        jwtSvc,
		ToolSettingsStore: store,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}
	handler, err := srv.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}

	aliceTok := mintUserTokenForApprovalTest(t, jwtSvc, "user_alice", []string{"read", "tools"})
	bobTok := mintUserTokenForApprovalTest(t, jwtSvc, "user_bob", []string{"read", "tools"})
	readOnlyTok := mintUserTokenForApprovalTest(t, jwtSvc, "user_ro", []string{"read"})

	// Default is "ask" on both /v1 and /api/v1
	for _, p := range []string{"/v1/tools/approval-mode", "/api/v1/tools/approval-mode"} {
		rec := doAuthedJSONRequest(t, handler, http.MethodGet, p, aliceTok, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s status = %d, want 200; body=%s", p, rec.Code, rec.Body.String())
		}
		var got ToolApprovalModeResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatalf("decode GET %s: %v", p, err)
		}
		if got.ToolApprovalMode != string(storage.ToolApprovalModeAsk) {
			t.Fatalf("GET %s mode = %q, want ask", p, got.ToolApprovalMode)
		}
	}

	// PUT "sandboxed" for Alice
	rec := doAuthedJSONRequest(t, handler, http.MethodPut, "/v1/tools/approval-mode", aliceTok, map[string]any{
		"tool_approval_mode": "sandboxed",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT sandboxed status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	// Bob is still on "ask" (per-user server storage)
	bobRec := doAuthedJSONRequest(t, handler, http.MethodGet, "/v1/tools/approval-mode", bobTok, nil)
	var bobMode ToolApprovalModeResponse
	_ = json.Unmarshal(bobRec.Body.Bytes(), &bobMode)
	if bobMode.ToolApprovalMode != "ask" {
		t.Fatalf("Bob mode = %q, want ask (must be isolated from Alice)", bobMode.ToolApprovalMode)
	}

	// PUT "all" via /api/v1 for Alice
	recAll := doAuthedJSONRequest(t, handler, http.MethodPut, "/api/v1/tools/approval-mode", aliceTok, map[string]any{
		"tool_approval_mode": "all",
	})
	if recAll.Code != http.StatusOK {
		t.Fatalf("PUT /api/v1 all status = %d, want 200; body=%s", recAll.Code, recAll.Body.String())
	}
	aliceGet := doAuthedJSONRequest(t, handler, http.MethodGet, "/api/v1/tools/approval-mode", aliceTok, nil)
	var aliceMode ToolApprovalModeResponse
	_ = json.Unmarshal(aliceGet.Body.Bytes(), &aliceMode)
	if aliceMode.ToolApprovalMode != "all" {
		t.Fatalf("Alice mode = %q, want all", aliceMode.ToolApprovalMode)
	}

	// Reject unknown values and leave Alice's mode untouched
	for _, bad := range []string{"", "bogus", "auto", "never"} {
		badRec := doAuthedJSONRequest(t, handler, http.MethodPut, "/v1/tools/approval-mode", aliceTok, map[string]any{
			"tool_approval_mode": bad,
		})
		if badRec.Code != http.StatusBadRequest {
			t.Fatalf("PUT %q status = %d, want 400; body=%s", bad, badRec.Code, badRec.Body.String())
		}
	}

	// Read-only token without "tools" scope cannot PUT
	roRec := doAuthedJSONRequest(t, handler, http.MethodPut, "/v1/tools/approval-mode", readOnlyTok, map[string]any{
		"tool_approval_mode": "all",
	})
	if roRec.Code != http.StatusForbidden {
		t.Fatalf("PUT with read-only token status = %d, want 403; body=%s", roRec.Code, roRec.Body.String())
	}
}

func TestEvaluateToolApprovalPolicyDecisionTable(t *testing.T) {
	workDir := t.TempDir()
	outsideDir := t.TempDir()
	insideFile := filepath.Join(workDir, "notes.txt")
	outsideFile := filepath.Join(outsideDir, "outside.txt")
	sensitiveFile := filepath.Join(workDir, ".env")
	if err := os.WriteFile(insideFile, []byte("ok"), 0600); err != nil {
		t.Fatalf("write insideFile: %v", err)
	}
	if err := os.WriteFile(outsideFile, []byte("out"), 0600); err != nil {
		t.Fatalf("write outsideFile: %v", err)
	}
	if err := os.WriteFile(sensitiveFile, []byte("SECRET=1"), 0600); err != nil {
		t.Fatalf("write sensitiveFile: %v", err)
	}

	reg := tools.NewRegistry()
	// Make WebSearch Ask-level on a copy to verify network tools still prompt in sandboxed mode.
	reg.Register(&tools.Tool{
		Name:          "AskNetworkFetch",
		Permission:    tools.PermissionAsk,
		NetworkEgress: true,
		RiskLevel:     tools.RiskMedium,
	})
	reg.Register(&tools.Tool{
		Name:       "AlwaysNeverTool",
		Permission: tools.PermissionNever,
		RiskLevel:  tools.RiskCritical,
	})

	cases := []struct {
		name           string
		mode           storage.ToolApprovalMode
		toolName       string
		params         map[string]interface{}
		isCodeTool     bool
		useCodeSandbox bool
		codeRunsOnHost bool
		wantDecision   toolPolicyDecision
	}{
		// --- ask mode ---
		{
			name:           "ask/CodeInterpreter_in_sandbox_prompts",
			mode:           storage.ToolApprovalModeAsk,
			toolName:       tools.CodeInterpreterTool.Name,
			params:         map[string]interface{}{"code": "print(1)"},
			isCodeTool:     true,
			useCodeSandbox: true,
			wantDecision:   policyNeedsHumanPrompt,
		},
		{
			name:         "ask/Write_inside_workspace_prompts",
			mode:         storage.ToolApprovalModeAsk,
			toolName:     tools.WriteTool.Name,
			params:       map[string]interface{}{"file_path": insideFile, "content": "hi"},
			wantDecision: policyNeedsHumanPrompt,
		},
		{
			name:         "ask/Read_inside_workspace_auto",
			mode:         storage.ToolApprovalModeAsk,
			toolName:     tools.ReadTool.Name,
			params:       map[string]interface{}{"file_path": insideFile},
			wantDecision: policyAlreadyAuto,
		},
		// --- sandboxed mode ---
		{
			name:           "sandboxed/CodeInterpreter_in_container_auto_approved_by_policy",
			mode:           storage.ToolApprovalModeSandboxed,
			toolName:       tools.CodeInterpreterTool.Name,
			params:         map[string]interface{}{"code": "print(1)"},
			isCodeTool:     true,
			useCodeSandbox: true,
			codeRunsOnHost: false,
			wantDecision:   policyApprovedByMode,
		},
		{
			name:           "sandboxed/CodeInterpreter_host_fallback_prompts",
			mode:           storage.ToolApprovalModeSandboxed,
			toolName:       tools.CodeInterpreterTool.Name,
			params:         map[string]interface{}{"code": "print(1)"},
			isCodeTool:     true,
			useCodeSandbox: false,
			codeRunsOnHost: true,
			wantDecision:   policyNeedsHumanPrompt,
		},
		{
			name:         "sandboxed/Write_inside_workspace_approved_by_policy",
			mode:         storage.ToolApprovalModeSandboxed,
			toolName:     tools.WriteTool.Name,
			params:       map[string]interface{}{"file_path": insideFile, "content": "hi"},
			wantDecision: policyApprovedByMode,
		},
		{
			name:         "sandboxed/Edit_inside_workspace_approved_by_policy",
			mode:         storage.ToolApprovalModeSandboxed,
			toolName:     tools.EditTool.Name,
			params:       map[string]interface{}{"file_path": insideFile, "old_string": "ok", "new_string": "hi"},
			wantDecision: policyApprovedByMode,
		},
		{
			name:         "sandboxed/Write_outside_workspace_prompts",
			mode:         storage.ToolApprovalModeSandboxed,
			toolName:     tools.WriteTool.Name,
			params:       map[string]interface{}{"file_path": outsideFile, "content": "hi"},
			wantDecision: policyNeedsHumanPrompt,
		},
		{
			name:         "sandboxed/Read_sensitive_env_inside_workspace_prompts",
			mode:         storage.ToolApprovalModeSandboxed,
			toolName:     tools.ReadTool.Name,
			params:       map[string]interface{}{"file_path": sensitiveFile},
			wantDecision: policyNeedsHumanPrompt,
		},
		{
			name:         "sandboxed/Bash_runs_on_host_prompts",
			mode:         storage.ToolApprovalModeSandboxed,
			toolName:     tools.BashTool.Name,
			params:       map[string]interface{}{"command": "echo hello"},
			wantDecision: policyNeedsHumanPrompt,
		},
		{
			name:         "sandboxed/Network_tool_prompts",
			mode:         storage.ToolApprovalModeSandboxed,
			toolName:     "AskNetworkFetch",
			params:       map[string]interface{}{"url": "https://example.com"},
			wantDecision: policyNeedsHumanPrompt,
		},
		{
			name:         "sandboxed/PermissionNever_stays_denied",
			mode:         storage.ToolApprovalModeSandboxed,
			toolName:     "AlwaysNeverTool",
			params:       map[string]interface{}{},
			wantDecision: policyDenied,
		},
		// --- all mode ---
		{
			name:         "all/Bash_approved_by_policy",
			mode:         storage.ToolApprovalModeAll,
			toolName:     tools.BashTool.Name,
			params:       map[string]interface{}{"command": "echo hello"},
			wantDecision: policyApprovedByMode,
		},
		{
			name:         "all/AskNetworkFetch_approved_by_policy",
			mode:         storage.ToolApprovalModeAll,
			toolName:     "AskNetworkFetch",
			params:       map[string]interface{}{"url": "https://example.com"},
			wantDecision: policyApprovedByMode,
		},
		{
			name:         "all/PermissionNever_stays_denied",
			mode:         storage.ToolApprovalModeAll,
			toolName:     "AlwaysNeverTool",
			params:       map[string]interface{}{},
			wantDecision: policyDenied,
		},
		{
			name:         "all/Path_traversal_stays_denied",
			mode:         storage.ToolApprovalModeAll,
			toolName:     tools.WriteTool.Name,
			params:       map[string]interface{}{"file_path": "../../outside.txt", "content": "nope"},
			wantDecision: policyDenied,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := evaluateToolApprovalPolicy(
				reg,
				"sess_test",
				tc.mode,
				tc.toolName,
				tc.params,
				workDir,
				tc.isCodeTool,
				tc.useCodeSandbox,
				tc.codeRunsOnHost,
			)
			if got != tc.wantDecision {
				t.Fatalf("decision = %v, want %v", got, tc.wantDecision)
			}
		})
	}
}

func TestToolApprovalModeAllExecutesWithoutPromptLogsPolicyAndAuditsApprovedByPolicy(t *testing.T) {
	t.Setenv("RIGRUN_DATA_DIR", filepath.Join(t.TempDir(), ".rigrun"))

	auditDir := t.TempDir()
	keyPath := filepath.Join(auditDir, "audit.key")
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 7)
	}
	if err := os.WriteFile(keyPath, key, 0600); err != nil {
		t.Fatalf("write audit key: %v", err)
	}
	t.Setenv("RIGRUN_AUDIT_HMAC_KEY_FILE", keyPath)

	auditLogPath := filepath.Join(auditDir, "audit.log")
	auditLogger, err := security.NewAuditLogger(auditLogPath)
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	protector, err := security.NewAuditProtector(auditLogPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	auditLogger.WithProtector(protector)
	prevGlobal := security.GlobalAuditLogger()
	security.SetGlobalAuditLogger(auditLogger)
	t.Cleanup(func() {
		security.SetGlobalAuditLogger(prevGlobal)
		auditLogger.Close()
	})

	workDir := t.TempDir()
	targetFile := filepath.Join(workDir, "created_by_policy.txt")

	reg := tools.NewRegistry()
	exec := tools.NewExecutor(reg)
	exec.SetWorkDir(workDir)
	exec.SetAuditLogger(security.NewToolAuditAdapter(auditLogger))

	jwtSvc := newTestJWTServiceForApproval(t)
	store, err := storage.NewToolSettingsStoreWithDir(filepath.Join(t.TempDir(), "tool_settings"))
	if err != nil {
		t.Fatalf("NewToolSettingsStoreWithDir: %v", err)
	}
	if err := store.SetApprovalMode("user_jesse", storage.ToolApprovalModeAll); err != nil {
		t.Fatalf("SetApprovalMode: %v", err)
	}
	token := mintUserTokenForApprovalTest(t, jwtSvc, "user_jesse", []string{"read", "tools"})

	step := 0
	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, _ []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		step++
		if step == 1 {
			cb(llm.StreamChunk{
				ToolCalls: []llm.ToolCall{{
					Function: llm.ToolFunction{
						Name: tools.WriteTool.Name,
						Arguments: map[string]interface{}{
							"file_path": targetFile,
							"content":   "written without dialog",
						},
					},
				}},
				Done: true,
			})
			return nil
		}
		cb(llm.StreamChunk{
			Content: "File created.",
			Done:    true,
		})
		return nil
	}

	srv := NewServerWithConfig(0, ServerConfig{
		JWTService:        jwtSvc,
		Backend:           mock,
		ToolRegistry:      reg,
		ToolExecutor:      exec,
		ToolSettingsStore: store,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}
	handler, err := srv.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}

	logs := captureServerLog(t)
	rec := doAuthedJSONRequest(t, handler, http.MethodPost, "/v1/chat/completions", token, map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{
			{"role": "user", "content": "Run a write to disk in the workspace"},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	sseBody := rec.Body.String()
	if strings.Contains(sseBody, "tool_pending_approval") {
		t.Fatalf("mode=all must not emit tool_pending_approval:\n%s", sseBody)
	}
	if !strings.Contains(sseBody, "event: tool_use") || !strings.Contains(sseBody, "event: tool_result") {
		t.Fatalf("chat must still receive tool_use and tool_result events:\n%s", sseBody)
	}

	logText := logs.String()
	if !strings.Contains(logText, "AGENTIC_TOOL_APPROVED | tool=Write call_id=call_1_1 outcome=policy mode=all") {
		t.Fatalf("missing AGENTIC_TOOL_APPROVED outcome=policy mode=all log:\n%s", logText)
	}

	written, err := os.ReadFile(targetFile)
	if err != nil || string(written) != "written without dialog" {
		t.Fatalf("written file = %q, err = %v", string(written), err)
	}

	// Verify audit log contains approved_by=policy
	auditBytes, err := os.ReadFile(auditLogPath)
	if err != nil {
		t.Fatalf("read audit.log: %v", err)
	}
	if !strings.Contains(string(auditBytes), `"approved_by":"policy"`) {
		t.Fatalf("expected approved_by=policy in audit.log, got:\n%s", string(auditBytes))
	}
}

type fnToolExec func(ctx context.Context, params map[string]interface{}) (tools.Result, error)

func (f fnToolExec) Execute(ctx context.Context, params map[string]interface{}) (tools.Result, error) {
	return f(ctx, params)
}

func TestToolApprovalModeAllNeverBypassesPermissionNeverOrPathDenial(t *testing.T) {
	t.Setenv("RIGRUN_DATA_DIR", filepath.Join(t.TempDir(), ".rigrun"))

	workDir := t.TempDir()
	reg := tools.NewRegistry()
	neverRan := false
	reg.Register(&tools.Tool{
		Name:        "ForbiddenAdminTool",
		Description: "Never allowed",
		Permission:  tools.PermissionNever,
		RiskLevel:   tools.RiskCritical,
		Executor: fnToolExec(func(_ context.Context, _ map[string]interface{}) (tools.Result, error) {
			neverRan = true
			return tools.Result{Success: true, Output: "SHOULD NOT RUN"}, nil
		}),
	})
	reg.Register(&tools.Tool{
		Name:        "PathGuardedTool",
		Description: "Denies forbidden paths via PermissionFunc",
		Permission:  tools.PermissionAsk,
		RiskLevel:   tools.RiskHigh,
		PermissionFunc: func(params map[string]interface{}) tools.PermissionLevel {
			if p, _ := params["path"].(string); strings.Contains(p, "forbidden") {
				return tools.PermissionNever
			}
			return tools.PermissionAsk
		},
		Executor: fnToolExec(func(_ context.Context, _ map[string]interface{}) (tools.Result, error) {
			neverRan = true
			return tools.Result{Success: true, Output: "SHOULD NOT RUN"}, nil
		}),
	})

	exec := tools.NewExecutor(reg)
	exec.SetWorkDir(workDir)
	// Confirm Executor.SetAutoApproveLevel cap (P0-34) was NOT raised
	if reg.Get("Bash").Permission != tools.PermissionAsk {
		t.Fatalf("Bash default permission mutated")
	}

	jwtSvc := newTestJWTServiceForApproval(t)
	store, err := storage.NewToolSettingsStoreWithDir(filepath.Join(t.TempDir(), "tool_settings"))
	if err != nil {
		t.Fatalf("NewToolSettingsStoreWithDir: %v", err)
	}
	if err := store.SetApprovalMode("user_jesse", storage.ToolApprovalModeAll); err != nil {
		t.Fatalf("SetApprovalMode: %v", err)
	}
	token := mintUserTokenForApprovalTest(t, jwtSvc, "user_jesse", []string{"read", "tools"})

	step := 0
	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, _ []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		step++
		switch step {
		case 1:
			cb(llm.StreamChunk{
				ToolCalls: []llm.ToolCall{
					{
						Function: llm.ToolFunction{
							Name:      "ForbiddenAdminTool",
							Arguments: map[string]interface{}{},
						},
					},
					{
						Function: llm.ToolFunction{
							Name:      "PathGuardedTool",
							Arguments: map[string]interface{}{"path": "/secret/forbidden/key"},
						},
					},
					{
						Function: llm.ToolFunction{
							Name:      tools.WriteTool.Name,
							Arguments: map[string]interface{}{"file_path": "../../escaped.txt", "content": "bad"},
						},
					},
				},
				Done: true,
			})
			return nil
		default:
			cb(llm.StreamChunk{
				Content: "All three forbidden operations were denied.",
				Done:    true,
			})
			return nil
		}
	}

	srv := NewServerWithConfig(0, ServerConfig{
		JWTService:        jwtSvc,
		Backend:           mock,
		ToolRegistry:      reg,
		ToolExecutor:      exec,
		ToolSettingsStore: store,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}
	handler, err := srv.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}

	// Ensure PermissionNever tools are even offered in test if model hallucinates calling them
	rec := doAuthedJSONRequest(t, handler, http.MethodPost, "/v1/chat/completions", token, map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{
			{"role": "user", "content": "Execute ForbiddenAdminTool and PathGuardedTool"},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	if neverRan {
		t.Fatalf("mode=all bypassed PermissionNever or PermissionFunc path denial!")
	}
	sseBody := rec.Body.String()
	if strings.Contains(sseBody, `"outcome":"ok"`) {
		t.Fatalf("expected all 3 denied calls to fail, got:\n%s", sseBody)
	}
	// Quick sanity check that P0-34 still holds on raw Executor.Execute without approval
	rawRes := exec.Execute(context.Background(), tools.ToolCall{
		Name:   tools.BashTool.Name,
		Params: map[string]interface{}{"command": "echo hi"},
	})
	if rawRes.Success {
		t.Fatalf("P0-34 violated: raw Executor.Execute approved Bash without per-call approval")
	}
	_ = time.Second
}

func TestChangingApprovalModeResolvesWaitingPendingApprovalsAllowedByNewMode(t *testing.T) {
	t.Setenv("RIGRUN_DATA_DIR", filepath.Join(t.TempDir(), ".rigrun"))

	workDir := t.TempDir()
	reg := tools.NewRegistry()
	hostToolRan := false
	reg.Register(&tools.Tool{
		Name:           "HostAskTool",
		Description:    "Runs on host and asks",
		Permission:     tools.PermissionAsk,
		RiskLevel:      tools.RiskHigh,
		RunsCodeOnHost: true,
		Isolation:      tools.IsolationNone,
		Executor: fnToolExec(func(_ context.Context, _ map[string]interface{}) (tools.Result, error) {
			hostToolRan = true
			return tools.Result{Success: true, Output: "host-tool-ok"}, nil
		}),
	})

	exec := tools.NewExecutor(reg)
	exec.SetWorkDir(workDir)

	jwtSvc := newTestJWTServiceForApproval(t)
	store, err := storage.NewToolSettingsStoreWithDir(filepath.Join(t.TempDir(), "tool_settings"))
	if err != nil {
		t.Fatalf("NewToolSettingsStoreWithDir: %v", err)
	}
	jesseToken := mintUserTokenForApprovalTest(t, jwtSvc, "user_jesse", []string{"read", "tools"})
	otherToken := mintUserTokenForApprovalTest(t, jwtSvc, "user_other", []string{"read", "tools"})

	// Case 1: HostAskTool waiting under "ask" -> other user "all" does NOT unblock;
	// jesse "sandboxed" does NOT unblock; jesse "all" DOES unblock immediately!
	step := 0
	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, _ []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		step++
		if step == 1 {
			cb(llm.StreamChunk{
				ToolCalls: []llm.ToolCall{{
					Function: llm.ToolFunction{
						Name:      "HostAskTool",
						Arguments: map[string]interface{}{},
					},
				}},
				Done: true,
			})
			return nil
		}
		cb(llm.StreamChunk{Content: "HostAskTool completed.", Done: true})
		return nil
	}

	srv := NewServerWithConfig(0, ServerConfig{
		JWTService:        jwtSvc,
		Backend:           mock,
		ToolRegistry:      reg,
		ToolExecutor:      exec,
		ToolSettingsStore: store,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}
	handler, err := srv.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}

	logs := captureServerLog(t)
	streamDone := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := doAuthedJSONRequest(t, handler, http.MethodPost, "/v1/chat/completions", jesseToken, map[string]any{
			"model":         "qwen2.5:7b",
			"stream":        true,
			"tools_enabled": true,
			"messages": []map[string]string{
				{"role": "user", "content": "Run HostAskTool"},
			},
		})
		streamDone <- rec
	}()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := srv.toolApprovalRegistry.PendingToolName("call_1_1"); ok {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, ok := srv.toolApprovalRegistry.PendingToolName("call_1_1"); !ok {
		t.Fatalf("expected call_1_1 to be waiting in ToolApprovalRegistry")
	}

	// Another user switching to "all" must NOT resolve user_jesse's pending call.
	otherPut := doAuthedJSONRequest(t, handler, http.MethodPut, "/v1/tools/approval-mode", otherToken, map[string]string{
		"tool_approval_mode": "all",
	})
	if otherPut.Code != http.StatusOK {
		t.Fatalf("otherPut status = %d", otherPut.Code)
	}
	if _, ok := srv.toolApprovalRegistry.PendingToolName("call_1_1"); !ok {
		t.Fatalf("other user's mode change resolved user_jesse's pending call")
	}

	// user_jesse switching to "sandboxed" must NOT resolve HostAskTool (runs on host).
	sandboxedPut := doAuthedJSONRequest(t, handler, http.MethodPut, "/v1/tools/approval-mode", jesseToken, map[string]string{
		"tool_approval_mode": "sandboxed",
	})
	if sandboxedPut.Code != http.StatusOK {
		t.Fatalf("sandboxedPut status = %d", sandboxedPut.Code)
	}
	var sandboxedResp ToolApprovalModeResponse
	if err := json.Unmarshal(sandboxedPut.Body.Bytes(), &sandboxedResp); err != nil {
		t.Fatalf("unmarshal sandboxedResp: %v", err)
	}
	if len(sandboxedResp.ResolvedToolCallIDs) != 0 {
		t.Fatalf("expected 0 resolved calls for HostAskTool under sandboxed, got %v", sandboxedResp.ResolvedToolCallIDs)
	}
	if _, ok := srv.toolApprovalRegistry.PendingToolName("call_1_1"); !ok {
		t.Fatalf("HostAskTool should remain waiting under sandboxed mode")
	}

	// user_jesse switching to "all" MUST resolve call_1_1 immediately!
	allPut := doAuthedJSONRequest(t, handler, http.MethodPut, "/v1/tools/approval-mode", jesseToken, map[string]string{
		"tool_approval_mode": "all",
	})
	if allPut.Code != http.StatusOK {
		t.Fatalf("allPut status = %d", allPut.Code)
	}
	var allResp ToolApprovalModeResponse
	if err := json.Unmarshal(allPut.Body.Bytes(), &allResp); err != nil {
		t.Fatalf("unmarshal allResp: %v", err)
	}
	if len(allResp.ResolvedToolCallIDs) != 1 || allResp.ResolvedToolCallIDs[0] != "call_1_1" {
		t.Fatalf("expected resolved_tool_call_ids=[call_1_1], got %v", allResp.ResolvedToolCallIDs)
	}

	select {
	case chatRec := <-streamDone:
		if chatRec.Code != http.StatusOK {
			t.Fatalf("chat status = %d", chatRec.Code)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("agentic stream stayed blocked after switching to Never ask")
	}
	if !hostToolRan {
		t.Fatalf("expected HostAskTool to execute after policy resolution")
	}
	if !strings.Contains(logs.String(), "AGENTIC_TOOL_APPROVED | tool=HostAskTool call_id=call_1_1 outcome=policy mode=all") {
		t.Fatalf("expected policy approval log after mode switch, got:\n%s", logs.String())
	}

	// Case 2: Workspace Write waiting under "ask" -> switching to "sandboxed" resolves it!
	if err := store.SetApprovalMode("user_jesse", storage.ToolApprovalModeAsk); err != nil {
		t.Fatalf("reset mode: %v", err)
	}
	insidePath := filepath.Join(workDir, "resolved_by_sandboxed.txt")
	step = 0
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, _ []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		step++
		if step == 1 {
			cb(llm.StreamChunk{
				ToolCalls: []llm.ToolCall{{
					Function: llm.ToolFunction{
						Name:      tools.WriteTool.Name,
						Arguments: map[string]interface{}{"file_path": insidePath, "content": "ok"},
					},
				}},
				Done: true,
			})
			return nil
		}
		cb(llm.StreamChunk{Content: "Write completed.", Done: true})
		return nil
	}

	streamDone2 := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := doAuthedJSONRequest(t, handler, http.MethodPost, "/v1/chat/completions", jesseToken, map[string]any{
			"model":         "qwen2.5:7b",
			"stream":        true,
			"tools_enabled": true,
			"messages": []map[string]string{
				{"role": "user", "content": "Run a write in the workspace"},
			},
		})
		streamDone2 <- rec
	}()

	deadline2 := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline2) {
		if _, ok := srv.toolApprovalRegistry.PendingToolName("call_1_1"); ok {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, ok := srv.toolApprovalRegistry.PendingToolName("call_1_1"); !ok {
		t.Fatalf("expected workspace Write call_1_1 to be waiting")
	}

	sbPut2 := doAuthedJSONRequest(t, handler, http.MethodPut, "/v1/tools/approval-mode", jesseToken, map[string]string{
		"tool_approval_mode": "sandboxed",
	})
	var sbResp2 ToolApprovalModeResponse
	if err := json.Unmarshal(sbPut2.Body.Bytes(), &sbResp2); err != nil {
		t.Fatalf("unmarshal sbResp2: %v", err)
	}
	if len(sbResp2.ResolvedToolCallIDs) != 1 || sbResp2.ResolvedToolCallIDs[0] != "call_1_1" {
		t.Fatalf("expected workspace Write resolved under sandboxed mode, got %v", sbResp2.ResolvedToolCallIDs)
	}
	select {
	case <-streamDone2:
	case <-time.After(5 * time.Second):
		t.Fatalf("workspace Write stayed blocked after switching to sandboxed mode")
	}
}
