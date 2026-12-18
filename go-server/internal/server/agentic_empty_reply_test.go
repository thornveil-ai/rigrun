// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"net/http"
	"sync"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

func TestAgenticEmptyToolTurnRetriesWithoutToolsToDeliverProseAnswer(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())

	var mu sync.Mutex
	withToolsCalls := 0
	plainChatCalls := 0

	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, _ []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		mu.Lock()
		withToolsCalls++
		mu.Unlock()
		// Reproduces today.log:171 where Ollama's tool parser dropped a malformed
		// <tool_call> from qwen2.5:7b and emitted 0 tool calls and 0 content bytes.
		cb(llm.StreamChunk{Done: true})
		return nil
	}
	mock.ChatStreamFunc = func(_ context.Context, _ string, _ []llm.Message, cb llm.StreamCallback) error {
		mu.Lock()
		plainChatCalls++
		mu.Unlock()
		cb(llm.StreamChunk{
			Content: "SHA-256 of rigrun is 0d8f2c...",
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

	body := map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{
			{"role": "user", "content": "compute the SHA-256 of the string rigrun"},
		},
	}
	w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", body)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", w.Code, w.Body.String())
	}

	mu.Lock()
	gotWithTools := withToolsCalls
	gotPlain := plainChatCalls
	mu.Unlock()

	if gotWithTools != 1 {
		t.Errorf("ChatStreamWithTools calls = %d, want 1", gotWithTools)
	}
	if gotPlain != 1 {
		t.Errorf("ChatStream fallback calls = %d, want 1", gotPlain)
	}

	got := collectSSEDeltaContent(t, w.Body.String())
	if got != "SHA-256 of rigrun is 0d8f2c..." {
		t.Fatalf("SSE delta content = %q, want fallback prose answer", got)
	}
}
