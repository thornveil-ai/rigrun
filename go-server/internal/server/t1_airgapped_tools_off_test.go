// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/offline"
)

func TestT1_AirGappedToolsOffKeepsS1PathAndEmitsBothNotices(t *testing.T) {
	// Do not call t.Parallel(): offline.SetOfflineMode is process-wide.
	prevOffline := offline.IsOfflineMode()
	t.Cleanup(func() {
		offline.SetOfflineMode(prevOffline)
	})
	offline.SetOfflineMode(true)

	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())

	var logBuf bytes.Buffer
	origOut := log.Writer()
	origFlags := log.Flags()
	log.SetOutput(&logBuf)
	log.SetFlags(0)
	t.Cleanup(func() {
		log.SetOutput(origOut)
		log.SetFlags(origFlags)
	})

	var mu sync.Mutex
	var recordedStreamCalls [][]llm.Message
	var recordedSyncCalls [][]llm.Message

	mock := backend.NewMockBackend()
	mock.DefaultModel = "gemma3:4b"
	mock.ChatStreamFunc = func(_ context.Context, _ string, messages []llm.Message, cb llm.StreamCallback) error {
		mu.Lock()
		cp := make([]llm.Message, len(messages))
		copy(cp, messages)
		recordedStreamCalls = append(recordedStreamCalls, cp)
		mu.Unlock()

		if len(messages) > 0 && strings.Contains(messages[0].Content, "reasoning engine") {
			cb(llm.StreamChunk{
				Content: "Let me compute SHA-256 of launch: 02d7f639deadbeef",
				Done:    true,
			})
			return nil
		}

		cb(llm.StreamChunk{
			Content: "```python\nimport hashlib\nprint(hashlib.sha256(b'launch').hexdigest())\n```\n\nI cannot run code with Tools off.",
			Done:    true,
		})
		return nil
	}
	mock.ChatFunc = func(_ context.Context, _ string, messages []llm.Message) (*llm.ChatResponse, error) {
		mu.Lock()
		cp := make([]llm.Message, len(messages))
		copy(cp, messages)
		recordedSyncCalls = append(recordedSyncCalls, cp)
		mu.Unlock()
		return &llm.ChatResponse{
			Message: llm.Message{
				Role:    "assistant",
				Content: "I cannot run code with Tools off.",
			},
			Done: true,
		}, nil
	}

	srv := NewServerWithConfig(0, ServerConfig{
		Backend: mock,
	})
	srv.paranoidMode.Store(true)

	// 1. Streaming path: Air-gapped ON, Tools OFF, extended_thinking ON.
	// Prompt asks for both code execution and a URL fetch so air_gapped_tools_withheld
	// and tools_off_for_execution MUST both be true simultaneously.
	reqBody := map[string]any{
		"model":             "auto",
		"conversation_id":   "conv_t1_airgapped",
		"stream":            true,
		"extended_thinking": true,
		"thinking_depth":    "adaptive",
		"messages": []map[string]string{
			{"role": "system", "content": ""},
			{"role": "user", "content": "Use Python to compute the SHA-256 of the string launch and fetch https://example.com"},
		},
	}
	raw, err := json.Marshal(reqBody)
	if err != nil {
		t.Fatalf("marshal request: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.handleChatCompletions(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("streaming status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	sseBody := rec.Body.String()
	if !strings.Contains(sseBody, `"tools_off_for_execution":true`) {
		t.Fatalf("expected routing_info SSE with tools_off_for_execution=true under Air-gapped mode, got:\n%s", sseBody)
	}
	if !strings.Contains(sseBody, `"air_gapped_tools_withheld":true`) {
		t.Fatalf("expected routing_info SSE with air_gapped_tools_withheld=true alongside tools_off_for_execution, got:\n%s", sseBody)
	}
	if !strings.Contains(logBuf.String(), "TOOLS_OFF_CODE_NOTE_INJECTED") {
		t.Fatalf("expected TOOLS_OFF_CODE_NOTE_INJECTED log line under Air-gapped mode, got:\n%s", logBuf.String())
	}

	mu.Lock()
	streamCount := len(recordedStreamCalls)
	var firstStreamMsgs []llm.Message
	if streamCount > 0 {
		firstStreamMsgs = recordedStreamCalls[0]
	}
	mu.Unlock()

	if streamCount != 1 {
		t.Fatalf("ChatStream call count = %d, want 1 (S1 must still skip simulated thinking when Air-gapped is ON)", streamCount)
	}
	foundNote := false
	for _, m := range firstStreamMsgs {
		if m.Role == "system" && strings.Contains(m.Content, toolsOffCodeExecutionSystemNote) {
			foundNote = true
		}
	}
	if !foundNote {
		t.Fatalf("streaming Air-gapped Tools-off turn missing toolsOffCodeExecutionSystemNote: %+v", firstStreamMsgs)
	}

	// 2. Plain local code prompt ("Use Python to compute the SHA-256 of the string launch...")
	// with Air-gapped ON, Tools OFF must also trigger the S1 path + tools_off_for_execution.
	logBuf.Reset()
	plainBody := map[string]any{
		"model":             "auto",
		"conversation_id":   "conv_t1_airgapped_launch",
		"stream":            true,
		"extended_thinking": true,
		"thinking_depth":    "adaptive",
		"messages": []map[string]string{
			{"role": "system", "content": ""},
			{"role": "user", "content": "Use Python to compute the SHA-256 of the string launch and tell me the digest"},
		},
	}
	plainRaw, _ := json.Marshal(plainBody)
	plainReq := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(plainRaw))
	plainReq.Header.Set("Content-Type", "application/json")
	plainRec := httptest.NewRecorder()
	srv.handleChatCompletions(plainRec, plainReq)

	if plainRec.Code != http.StatusOK {
		t.Fatalf("plain launch status = %d, want 200; body=%s", plainRec.Code, plainRec.Body.String())
	}
	if !strings.Contains(plainRec.Body.String(), `"tools_off_for_execution":true`) {
		t.Fatalf("plain launch prompt missing tools_off_for_execution=true under Air-gapped mode:\n%s", plainRec.Body.String())
	}
	if !strings.Contains(logBuf.String(), "TOOLS_OFF_CODE_NOTE_INJECTED") {
		t.Fatalf("plain launch prompt missing TOOLS_OFF_CODE_NOTE_INJECTED under Air-gapped mode:\n%s", logBuf.String())
	}
	mu.Lock()
	if len(recordedStreamCalls) != 2 {
		mu.Unlock()
		t.Fatalf("total ChatStream call count = %d, want 2 (1 per turn, no simulated thinking)", len(recordedStreamCalls))
	}
	mu.Unlock()

	// 3. Non-streaming path: Air-gapped ON, Tools OFF still injects toolsOffCodeExecutionSystemNote.
	logBuf.Reset()
	syncBody := map[string]any{
		"model":  "auto",
		"stream": false,
		"messages": []map[string]string{
			{"role": "user", "content": "Use Python to compute the SHA-256 of the string rocket and tell me the digest"},
		},
	}
	syncRaw, _ := json.Marshal(syncBody)
	syncReq := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(syncRaw))
	syncReq.Header.Set("Content-Type", "application/json")
	syncRec := httptest.NewRecorder()
	srv.handleChatCompletions(syncRec, syncReq)

	if syncRec.Code != http.StatusOK {
		t.Fatalf("non-streaming status = %d, want 200; body=%s", syncRec.Code, syncRec.Body.String())
	}
	if !strings.Contains(logBuf.String(), "TOOLS_OFF_CODE_NOTE_INJECTED") {
		t.Fatalf("non-streaming Air-gapped Tools-off turn missing TOOLS_OFF_CODE_NOTE_INJECTED")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(recordedSyncCalls) != 1 {
		t.Fatalf("Chat call count = %d, want 1", len(recordedSyncCalls))
	}
	foundSyncNote := false
	for _, m := range recordedSyncCalls[0] {
		if m.Role == "system" && strings.Contains(m.Content, toolsOffCodeExecutionSystemNote) {
			foundSyncNote = true
		}
	}
	if !foundSyncNote {
		t.Fatalf("non-streaming Air-gapped Tools-off turn missing toolsOffCodeExecutionSystemNote: %+v", recordedSyncCalls[0])
	}
}
