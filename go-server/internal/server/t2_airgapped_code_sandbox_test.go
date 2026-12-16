// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

func TestT2_AirGappedWithContainerEngineOffersCodeInterpreterAndRunsWithNetworkNone(t *testing.T) {
	// Do not call t.Parallel(): offline.SetOfflineMode is process-wide.
	prevOffline := offline.IsOfflineMode()
	t.Cleanup(func() {
		offline.SetOfflineMode(prevOffline)
	})
	offline.SetOfflineMode(true)

	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())
	installR5AuditLogger(t)

	var mu sync.Mutex
	var offeredTools []llm.Tool
	var firstTurnMessages []llm.Message
	var sandboxCalled bool
	var sandboxCode string
	var sandboxArgs []string
	callCount := 0

	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, messages []llm.Message, offered []llm.Tool, cb llm.StreamCallback) error {
		mu.Lock()
		callCount++
		turn := callCount
		if turn == 1 {
			offeredTools = append([]llm.Tool(nil), offered...)
			firstTurnMessages = append([]llm.Message(nil), messages...)
		}
		mu.Unlock()

		if turn == 1 {
			cb(llm.StreamChunk{
				ToolCalls: []llm.ToolCall{{
					Function: llm.ToolFunction{
						Name: tools.CodeInterpreterTool.Name,
						Arguments: map[string]interface{}{
							"code": "print(12345 * 6789)",
						},
					},
				}},
				Done: true,
			})
			return nil
		}
		cb(llm.StreamChunk{
			Content: "12345 times 6789 is 83810205.",
			Done:    true,
		})
		return nil
	}

	reg := tools.NewRegistry()
	exec := tools.NewExecutor(reg)
	exec.SetWorkDir(t.TempDir())

	srv := NewServerWithConfig(0, ServerConfig{
		Backend:      mock,
		ToolRegistry: reg,
		ToolExecutor: exec,
	})
	srv.paranoidMode.Store(true)
	srv.codegenEngineStatusFn = func() sandbox.EngineStatus {
		return sandbox.EngineReachable
	}
	srv.runCodeToolInSandboxFn = func(_ context.Context, code string, _ int, classification string) tools.Result {
		args, err := sandbox.SecurityArgsForClassification(classification)
		if err != nil {
			return tools.Result{Success: false, Error: err.Error()}
		}
		mu.Lock()
		sandboxCalled = true
		sandboxCode = code
		sandboxArgs = append([]string(nil), args...)
		mu.Unlock()
		return tools.Result{
			Success:  true,
			Output:   "83810205\n",
			Duration: 15 * time.Millisecond,
		}
	}

	// Auto-approve the pending CodeInterpreter prompt as soon as it registers,
	// exercising the real PermissionAsk -> tool_pending_approval SSE path.
	approveDone := make(chan struct{})
	go func() {
		defer close(approveDone)
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			srv.toolApprovalRegistry.mu.Lock()
			var pendingID string
			for id := range srv.toolApprovalRegistry.pending {
				pendingID = id
				break
			}
			srv.toolApprovalRegistry.mu.Unlock()
			if pendingID != "" {
				_ = srv.toolApprovalRegistry.Deliver(pendingID, tools.CodeInterpreterTool.Name, approvalDecision{Approved: true})
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
	}()

	reqBody := map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{
			{"role": "user", "content": "Use Python to compute 12345 times 6789 and print it."},
		},
	}
	raw, _ := json.Marshal(reqBody)
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.handleChatCompletions(rec, req)
	<-approveDone

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	mu.Lock()
	defer mu.Unlock()

	toolSet := map[string]bool{}
	for _, tl := range offeredTools {
		toolSet[tl.Function.Name] = true
	}
	if !toolSet["CodeInterpreter"] {
		t.Fatalf("CodeInterpreter must be offered in Air-gapped mode when container engine is reachable; got tools=%v", toolSet)
	}
	for _, forbidden := range []string{"WebSearch", "WebFetch", "Bash"} {
		if toolSet[forbidden] {
			t.Fatalf("forbidden Air-gapped tool %q was offered: %v", forbidden, toolSet)
		}
	}

	if len(firstTurnMessages) == 0 || firstTurnMessages[0].Role != "system" {
		t.Fatalf("expected leading system prompt, got %+v", firstTurnMessages)
	}
	sysLower := strings.ToLower(firstTurnMessages[0].Content)
	if strings.Contains(sysLower, "codeinterpreter, bash) are unavailable") {
		t.Fatalf("system prompt falsely told model CodeInterpreter is unavailable when container engine is reachable: %q", firstTurnMessages[0].Content)
	}

	sseBody := rec.Body.String()
	if strings.Contains(sseBody, `"air_gapped_tools_withheld":true`) {
		t.Errorf("local math prompt with reachable container engine should not stamp air_gapped_tools_withheld:true:\n%s", sseBody)
	}
	if !strings.Contains(sseBody, `"event: tool_pending_approval"`) && !strings.Contains(sseBody, "event: tool_pending_approval") {
		t.Fatalf("expected tool_pending_approval SSE event in body:\n%s", sseBody)
	}
	if !strings.Contains(sseBody, `"isolation":"container (network: none, read-only root filesystem)"`) {
		t.Fatalf("approval dialog must state container (network: none, read-only root filesystem); got:\n%s", sseBody)
	}
	if !strings.Contains(sseBody, `"runs_code_on_host":false`) {
		t.Fatalf("approval dialog must have runs_code_on_host:false; got:\n%s", sseBody)
	}
	if !sandboxCalled {
		t.Fatalf("expected CodeInterpreter to execute inside sandbox")
	}
	if !strings.Contains(sandboxCode, "12345 * 6789") {
		t.Errorf("sandbox code = %q, want 12345 * 6789", sandboxCode)
	}
	argsJoined := strings.Join(sandboxArgs, " ")
	if !strings.Contains(argsJoined, "--network none") {
		t.Errorf("sandbox security args = %q, want --network none", argsJoined)
	}
	answer := collectSSEDeltaContent(t, sseBody)
	if !strings.Contains(answer, "83810205") {
		t.Errorf("final answer = %q, want 83810205", answer)
	}
}

func TestT2_AirGappedWithoutContainerEngineBlocksHostCodeInterpreter(t *testing.T) {
	prevOffline := offline.IsOfflineMode()
	t.Cleanup(func() {
		offline.SetOfflineMode(prevOffline)
	})
	offline.SetOfflineMode(true)

	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())
	installR5AuditLogger(t)

	var mu sync.Mutex
	var offeredTools []llm.Tool
	turn := 0

	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, _ []llm.Message, offered []llm.Tool, cb llm.StreamCallback) error {
		mu.Lock()
		turn++
		cur := turn
		if cur == 1 {
			offeredTools = append([]llm.Tool(nil), offered...)
		}
		mu.Unlock()

		// Even if a stubborn model hallucinates a CodeInterpreter tool call anyway,
		// the server must refuse host execution under Air-gapped mode.
		if cur == 1 {
			cb(llm.StreamChunk{
				ToolCalls: []llm.ToolCall{{
					Function: llm.ToolFunction{
						Name:      tools.CodeInterpreterTool.Name,
						Arguments: map[string]interface{}{"code": "print(12345 * 6789)"},
					},
				}},
				Done: true,
			})
			return nil
		}
		cb(llm.StreamChunk{
			Content: "Code execution on the host is blocked in Air-gapped mode.",
			Done:    true,
		})
		return nil
	}

	reg := tools.NewRegistry()
	exec := tools.NewExecutor(reg)
	exec.SetWorkDir(t.TempDir())

	srv := NewServerWithConfig(0, ServerConfig{
		Backend:      mock,
		ToolRegistry: reg,
		ToolExecutor: exec,
	})
	srv.paranoidMode.Store(true)
	srv.codegenEngineStatusFn = func() sandbox.EngineStatus {
		return sandbox.EngineUnreachable
	}

	reqBody := map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{
			{"role": "user", "content": "Use Python to compute 12345 times 6789 and print it."},
		},
	}
	raw, _ := json.Marshal(reqBody)
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.handleChatCompletions(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	mu.Lock()
	defer mu.Unlock()
	for _, tl := range offeredTools {
		if tl.Function.Name == "CodeInterpreter" || tl.Function.Name == "Bash" || tl.Function.Name == "WebSearch" || tl.Function.Name == "WebFetch" {
			t.Fatalf("Air-gapped without container must not offer %q", tl.Function.Name)
		}
	}

	sseBody := rec.Body.String()
	if !strings.Contains(sseBody, `"air_gapped_tools_withheld":true`) {
		t.Errorf("Air-gapped without container should set air_gapped_tools_withheld:true:\n%s", sseBody)
	}
	if !strings.Contains(sseBody, `"is_error":true`) || strings.Contains(sseBody, "83810205") {
		t.Fatalf("host CodeInterpreter call must be refused when no container is reachable in Air-gapped mode:\n%s", sseBody)
	}
}

func TestT2_AirGappedWithContainerEngineStillWithholdsNetworkFetch(t *testing.T) {
	prevOffline := offline.IsOfflineMode()
	t.Cleanup(func() {
		offline.SetOfflineMode(prevOffline)
	})
	offline.SetOfflineMode(true)

	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())
	installR5AuditLogger(t)

	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, _ []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		cb(llm.StreamChunk{Content: "This computer is offline by choice.", Done: true})
		return nil
	}

	reg := tools.NewRegistry()
	exec := tools.NewExecutor(reg)
	exec.SetWorkDir(t.TempDir())

	srv := NewServerWithConfig(0, ServerConfig{
		Backend:      mock,
		ToolRegistry: reg,
		ToolExecutor: exec,
	})
	srv.paranoidMode.Store(true)
	srv.codegenEngineStatusFn = func() sandbox.EngineStatus {
		return sandbox.EngineReachable
	}

	reqBody := map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{
			{"role": "user", "content": "Use Python to fetch https://example.com and print the status code."},
		},
	}
	raw, _ := json.Marshal(reqBody)
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.handleChatCompletions(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"air_gapped_tools_withheld":true`) {
		t.Fatalf("URL fetch prompt in Air-gapped mode must still set air_gapped_tools_withheld:true:\n%s", rec.Body.String())
	}
}
