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

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

type u8MockWebSearchExec struct {
	mu    sync.Mutex
	calls int
	err   string
}

func (e *u8MockWebSearchExec) Execute(_ context.Context, _ map[string]interface{}) (tools.Result, error) {
	e.mu.Lock()
	e.calls++
	e.mu.Unlock()
	return tools.Result{
		Success: false,
		Error:   e.err,
	}, nil
}

func (e *u8MockWebSearchExec) CallCount() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.calls
}

func newU8AgenticServer(t *testing.T, wsExec *u8MockWebSearchExec, chatStreamWithToolsFn func(ctx context.Context, model string, msgs []llm.Message, toolDefs []llm.Tool, cb llm.StreamCallback) error) *Server {
	t.Helper()
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())
	installR5AuditLogger(t)

	reg := tools.NewRegistry()
	reg.Register(&tools.Tool{
		Name:        "WebSearch",
		Description: "Search the web",
		RiskLevel:   tools.RiskLow,
		Permission:  tools.PermissionAuto,
		Executor:    wsExec,
	})
	exec := tools.NewExecutor(reg)

	mockBE := backend.NewMockBackend()
	mockBE.DefaultModel = "qwen2.5:7b"
	mockBE.ChatStreamWithToolsFunc = chatStreamWithToolsFn

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:         NoAuthConfig(),
		Backend:      mockBE,
		ToolRegistry: reg,
		ToolExecutor: exec,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}
	return srv
}

// TestU8_AgenticWebSearchNoConnectionStopsOnFirstFailure verifies U8:
// when WebSearch fails with DNS/no-connection errors, the agentic loop detects
// the offline condition on the FIRST failure, does not let the model retry 3
// times into "Stopped: 3 consecutive tool failures", and emits a single plain
// no-connection error event so the UI offers Retry once.
func TestU8_AgenticWebSearchNoConnectionStopsOnFirstFailure(t *testing.T) {
	wsExec := &u8MockWebSearchExec{
		err: `DuckDuckGo connection failed: Get "https://html.duckduckgo.com/html/?q=iceland": dial tcp: lookup html.duckduckgo.com: no such host; Brave Search connection failed: Get "https://search.brave.com/search?q=iceland": dial tcp: lookup search.brave.com: no such host`,
	}

	var (
		mu       sync.Mutex
		llmCalls int
	)
	srv := newU8AgenticServer(t, wsExec, func(_ context.Context, _ string, _ []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		mu.Lock()
		llmCalls++
		mu.Unlock()
		cb(llm.StreamChunk{
			ToolCalls: []llm.ToolCall{{
				Function: llm.ToolFunction{
					Name:      "WebSearch",
					Arguments: map[string]interface{}{"query": "current population of Iceland"},
				},
			}},
			Done: true,
		})
		return nil
	})

	body, _ := json.Marshal(ChatCompletionRequest{
		Model:        "qwen2.5:7b",
		Stream:       true,
		ToolsEnabled: true,
		WebSearch:    true,
		Messages: []ChatMessage{
			{Role: "user", Content: "Search the web for the current population of Iceland."},
		},
	})
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	mu.Lock()
	gotLLMCalls := llmCalls
	mu.Unlock()
	if gotLLMCalls != 1 {
		t.Errorf("U8: ChatStreamWithTools called %d times, want 1 (must stop on first offline WebSearch failure)", gotLLMCalls)
	}
	if gotWS := wsExec.CallCount(); gotWS != 1 {
		t.Errorf("U8: WebSearch called %d times, want 1", gotWS)
	}

	sseBody := rec.Body.String()
	if strings.Contains(sseBody, "consecutive tool failures") {
		t.Errorf("U8: stream emitted 'consecutive tool failures' instead of stopping on first offline failure:\n%s", sseBody)
	}
	if !strings.Contains(sseBody, "event: error") {
		t.Fatalf("U8: expected SSE error event for Retry UI, got:\n%s", sseBody)
	}
	if !strings.Contains(strings.ToLower(sseBody), "no internet connection") {
		t.Errorf("U8: expected plain 'no internet connection' wording in SSE error, got:\n%s", sseBody)
	}
	if strings.Contains(sseBody, "dial tcp") || strings.Contains(sseBody, "no such host") {
		t.Errorf("U8: raw dial/DNS error leaked into SSE output:\n%s", sseBody)
	}
}

// TestU8_AgenticWebSearchHTTP202BotCheckContinuesToModel verifies the control
// arm: provider bot checks / HTTP 429 are NOT treated as no-connection offline
// failures, so the model still receives the error and answers honestly (R1).
func TestU8_AgenticWebSearchHTTP202BotCheckContinuesToModel(t *testing.T) {
	wsExec := &u8MockWebSearchExec{
		err: "DuckDuckGo bot check (HTTP 202); Brave Search rate limited (HTTP 429)",
	}

	var (
		mu       sync.Mutex
		llmCalls int
	)
	srv := newU8AgenticServer(t, wsExec, func(_ context.Context, _ string, _ []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		mu.Lock()
		llmCalls++
		call := llmCalls
		mu.Unlock()
		if call == 1 {
			cb(llm.StreamChunk{
				ToolCalls: []llm.ToolCall{{
					Function: llm.ToolFunction{
						Name:      "WebSearch",
						Arguments: map[string]interface{}{"query": "latest Go version"},
					},
				}},
				Done: true,
			})
			return nil
		}
		cb(llm.StreamChunk{
			Content: "Web search providers rate-limited the request, so I cannot verify the latest version right now.",
			Done:    true,
		})
		return nil
	})

	body, _ := json.Marshal(ChatCompletionRequest{
		Model:        "qwen2.5:7b",
		Stream:       true,
		ToolsEnabled: true,
		WebSearch:    true,
		Messages: []ChatMessage{
			{Role: "user", Content: "What is the latest Go version?"},
		},
	})
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	mu.Lock()
	gotLLMCalls := llmCalls
	mu.Unlock()
	if gotLLMCalls != 2 {
		t.Errorf("control: expected model to receive HTTP 202/429 tool error on turn 2 (got %d calls)", gotLLMCalls)
	}
	if strings.Contains(rec.Body.String(), "event: error") {
		t.Errorf("control: HTTP 202/429 bot check must not short-circuit as no-connection error:\n%s", rec.Body.String())
	}
}
