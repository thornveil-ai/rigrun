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
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// TestU9_AgenticTrivialQueryAutoSwitchReportsLocalNotCache reproduces g12-02
// (U9): a first-time trivial prompt ("Name the four seasons.") with model="auto"
// and tools_enabled=true auto-switches from gemma3:4b to qwen2.5:7b and runs
// live on Ollama — it must report tier="Local", never tier="Cache" ("Answered
// by Cache").
func TestU9_AgenticTrivialQueryAutoSwitchReportsLocalNotCache(t *testing.T) {
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())
	installR5AuditLogger(t)

	mock := backend.NewMockBackend()
	mock.DefaultModel = "gemma3:4b"
	mock.ListModelsFunc = func(_ context.Context) ([]llm.ModelInfo, error) {
		return []llm.ModelInfo{
			{Name: "gemma3:4b"},
			{Name: "qwen2.5:7b"},
		}, nil
	}
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, _ []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		cb(llm.StreamChunk{
			Content: "The four seasons are Spring, Summer, Autumn, and Winter.",
			Done:    true,
		})
		return nil
	}

	reg := tools.NewRegistry()
	exec := tools.NewExecutor(reg)
	srv := NewServerWithConfig(0, ServerConfig{
		Auth:         NoAuthConfig(),
		Backend:      mock,
		ToolRegistry: reg,
		ToolExecutor: exec,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	body, _ := json.Marshal(ChatCompletionRequest{
		Model:        "auto",
		Stream:       true,
		ToolsEnabled: true,
		Messages: []ChatMessage{
			{Role: "user", Content: "Name the four seasons."},
		},
	})
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("X-Routing-Tier"); got != "Local" {
		t.Errorf("U9: X-Routing-Tier = %q, want %q on live agentic turn", got, "Local")
	}

	sseBody := rec.Body.String()
	if strings.Contains(sseBody, `"tier":"Cache"`) {
		t.Errorf("U9: live agentic reply mislabelled tier as Cache in routing_info:\n%s", sseBody)
	}
	if !strings.Contains(sseBody, `"tier":"Local"`) {
		t.Errorf("U9: expected routing_info tier=Local in SSE stream:\n%s", sseBody)
	}
}

// TestU9_StreamingTrivialQueryReportsLocalNotCache verifies plain streaming
// turns (which never look up the cache) report tier="Local" on trivial prompts.
func TestU9_StreamingTrivialQueryReportsLocalNotCache(t *testing.T) {
	mock := backend.NewMockBackend()
	mock.DefaultModel = "gemma3:4b"
	mock.ChatStreamFunc = func(_ context.Context, _ string, _ []llm.Message, cb llm.StreamCallback) error {
		cb(llm.StreamChunk{
			Content: "Spring, Summer, Autumn, Winter.",
			Done:    true,
		})
		return nil
	}

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:    NoAuthConfig(),
		Backend: mock,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	body, _ := json.Marshal(ChatCompletionRequest{
		Model:  "auto",
		Stream: true,
		Messages: []ChatMessage{
			{Role: "user", Content: "Name the four seasons."},
		},
	})
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("X-Routing-Tier"); got != "Local" {
		t.Errorf("U9: streaming X-Routing-Tier = %q, want %q", got, "Local")
	}
	if strings.Contains(rec.Body.String(), `"tier":"Cache"`) {
		t.Errorf("U9: streaming live reply mislabelled tier as Cache:\n%s", rec.Body.String())
	}
}

// TestU9_NonStreamingCacheMissReportsLocalNotCache verifies a non-streaming
// cache miss on a trivial prompt reports X-Routing-Tier="Local" rather than
// "Cache" when the local model actually generated the reply.
func TestU9_NonStreamingCacheMissReportsLocalNotCache(t *testing.T) {
	mock := backend.NewMockBackend()
	mock.DefaultModel = "gemma3:4b"

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:    NoAuthConfig(),
		Backend: mock,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	body, _ := json.Marshal(ChatCompletionRequest{
		Model:  "auto",
		Stream: false,
		Messages: []ChatMessage{
			{Role: "user", Content: "Name the four seasons."},
		},
	})
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("X-Routing-Tier"); got != "Local" {
		t.Errorf("U9: non-streaming cache-miss X-Routing-Tier = %q, want %q", got, "Local")
	}
}
