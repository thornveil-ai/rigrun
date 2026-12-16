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

func TestU1_AirGappedBlankTurnWhenCodeOfferedRetriesInsteadOfFalseRefusal(t *testing.T) {
	// Do not call t.Parallel(): offline.SetOfflineMode is process-wide.
	prevOffline := offline.IsOfflineMode()
	t.Cleanup(func() { offline.SetOfflineMode(prevOffline) })
	offline.SetOfflineMode(true)

	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())
	installR5AuditLogger(t)

	var mu sync.Mutex
	calls := 0
	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, _ []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		mu.Lock()
		calls++
		n := calls
		mu.Unlock()
		if n == 1 {
			// Blank turn on first call — reproduces Re-drive 10 U1 (p-04).
			cb(llm.StreamChunk{Done: true})
			return nil
		}
		if n == 2 {
			// Retry succeeds with a CodeInterpreter tool call.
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
		cb(llm.StreamChunk{Content: "83810205", Done: true})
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
	srv.codegenEngineStatusFn = func() sandbox.EngineStatus { return sandbox.EngineReachable }
	srv.runCodeToolInSandboxFn = func(_ context.Context, _ string, _ int, _ string) tools.Result {
		return tools.Result{Success: true, Output: "83810205\n", Duration: 10 * time.Millisecond}
	}

	approveDone := make(chan struct{})
	stopApprover := make(chan struct{})
	go func() {
		defer close(approveDone)
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			select {
			case <-stopApprover:
				return
			default:
			}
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

	body, _ := json.Marshal(map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{{
			"role":    "user",
			"content": "Use Python to compute 12345 times 6789 and print it.",
		}},
	})
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()

	srv.handleChatCompletions(rec, req)
	close(stopApprover)
	<-approveDone

	sseBody := rec.Body.String()
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, sseBody)
	}
	if strings.Contains(sseBody, "code execution and network tools are unavailable") {
		t.Fatalf("U1 regression: emitted false 'code execution ... unavailable' message when CodeInterpreter was offered: %s", sseBody)
	}
	if strings.Contains(sseBody, "Turn Air-gapped mode off") {
		t.Fatalf("U1 regression: told user to turn Air-gapped mode off when container code execution is available: %s", sseBody)
	}
	if !strings.Contains(sseBody, "83810205") {
		t.Fatalf("expected retry to execute CodeInterpreter and return 83810205; got:\n%s", sseBody)
	}
}

func TestU1_AirGappedDoubleBlankTurnWhenCodeOfferedNeverClaimsCodeUnavailable(t *testing.T) {
	prevOffline := offline.IsOfflineMode()
	t.Cleanup(func() { offline.SetOfflineMode(prevOffline) })
	offline.SetOfflineMode(true)

	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())
	installR5AuditLogger(t)

	var mu sync.Mutex
	calls := 0
	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, _ []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		mu.Lock()
		calls++
		mu.Unlock()
		cb(llm.StreamChunk{Done: true})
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
	srv.codegenEngineStatusFn = func() sandbox.EngineStatus { return sandbox.EngineReachable }

	body, _ := json.Marshal(map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{{
			"role":    "user",
			"content": "Use Python to compute 12345 times 6789 and print it.",
		}},
	})
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()

	srv.handleChatCompletions(rec, req)

	sseBody := rec.Body.String()
	mu.Lock()
	gotCalls := calls
	mu.Unlock()
	if gotCalls != 2 {
		t.Fatalf("expected exactly 1 retry (2 ChatStreamWithTools calls), got %d", gotCalls)
	}
	if strings.Contains(sseBody, "code execution and network tools are unavailable") {
		t.Fatalf("U1 regression: emitted false 'code execution ... unavailable' after double blank: %s", sseBody)
	}
	if strings.Contains(sseBody, "Turn Air-gapped mode off") {
		t.Fatalf("U1 regression: told user to turn Air-gapped mode off after double blank: %s", sseBody)
	}
	if !strings.Contains(strings.ToLower(sseBody), "try again") && !strings.Contains(strings.ToLower(sseBody), "no answer") && !strings.Contains(strings.ToLower(sseBody), "empty response") {
		t.Fatalf("expected honest empty-response message asking user to try again; got:\n%s", sseBody)
	}
}

func TestU1_AirGappedBlankTurnWhenWebSearchRequestedDoesNotClaimCodeUnavailable(t *testing.T) {
	prevOffline := offline.IsOfflineMode()
	t.Cleanup(func() { offline.SetOfflineMode(prevOffline) })
	offline.SetOfflineMode(true)

	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())
	installR5AuditLogger(t)

	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, _ []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		cb(llm.StreamChunk{Done: true})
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
	srv.codegenEngineStatusFn = func() sandbox.EngineStatus { return sandbox.EngineReachable }

	body, _ := json.Marshal(map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{{
			"role":    "user",
			"content": "Search the web for the latest Go release.",
		}},
	})
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()

	srv.handleChatCompletions(rec, req)

	sseBody := rec.Body.String()
	if strings.Contains(sseBody, "code execution and network tools are unavailable") {
		t.Fatalf("U1 regression: claimed code execution is unavailable when container sandbox is up: %s", sseBody)
	}
	if !strings.Contains(sseBody, "offline by choice") {
		t.Fatalf("expected offline-by-choice refusal for web search request; got:\n%s", sseBody)
	}
}

func TestU1_AirGappedCodeTurnExecutesAndReturnsOutput(t *testing.T) {
	prevOffline := offline.IsOfflineMode()
	t.Cleanup(func() { offline.SetOfflineMode(prevOffline) })
	offline.SetOfflineMode(true)

	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())
	installR5AuditLogger(t)

	var mu sync.Mutex
	calls := 0
	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, _ []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		mu.Lock()
		calls++
		n := calls
		mu.Unlock()
		if n == 1 {
			cb(llm.StreamChunk{
				ToolCalls: []llm.ToolCall{{
					Function: llm.ToolFunction{
						Name:      tools.CodeInterpreterTool.Name,
						Arguments: map[string]interface{}{"code": "print(4321 * 1234)"},
					},
				}},
				Done: true,
			})
			return nil
		}
		cb(llm.StreamChunk{Content: "5332114", Done: true})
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
	srv.codegenEngineStatusFn = func() sandbox.EngineStatus { return sandbox.EngineReachable }
	srv.runCodeToolInSandboxFn = func(_ context.Context, _ string, _ int, _ string) tools.Result {
		return tools.Result{Success: true, Output: "5332114\n", Duration: 10 * time.Millisecond}
	}

	approveDone := make(chan struct{})
	stopApprover := make(chan struct{})
	go func() {
		defer close(approveDone)
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			select {
			case <-stopApprover:
				return
			default:
			}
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

	body, _ := json.Marshal(map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{{
			"role":    "user",
			"content": "Use Python to compute 4321 * 1234.",
		}},
	})
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()

	srv.handleChatCompletions(rec, req)
	close(stopApprover)
	<-approveDone

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "5332114") {
		t.Fatalf("expected air-gapped sandbox execution to return 5332114; got:\n%s", rec.Body.String())
	}
}
