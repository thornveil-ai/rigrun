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
)

func TestS1_StreamingToolsOffWithExtendedThinkingSkipsSimulatedThinkingAndKeepsNote(t *testing.T) {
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
	var recordedCalls [][]llm.Message

	mock := backend.NewMockBackend()
	mock.DefaultModel = "gemma3:4b"
	mock.ChatStreamFunc = func(_ context.Context, _ string, messages []llm.Message, cb llm.StreamCallback) error {
		mu.Lock()
		cp := make([]llm.Message, len(messages))
		copy(cp, messages)
		recordedCalls = append(recordedCalls, cp)
		mu.Unlock()

		// If simulated thinking ran, it would pass the "reasoning engine" system prompt.
		if len(messages) > 0 && strings.Contains(messages[0].Content, "reasoning engine") {
			cb(llm.StreamChunk{
				Content: "Let me compute SHA-256 of christmas: c8334c4285744b334992d929204898e4069d730349c795c70119f6e1a2386c98",
				Done:    true,
			})
			return nil
		}

		cb(llm.StreamChunk{
			Content: "```python\nimport hashlib\nprint(hashlib.sha256(b'christmas').hexdigest())\n```\n\nI cannot run code with Tools off.",
			Done:    true,
		})
		return nil
	}

	srv := NewServerWithConfig(0, ServerConfig{
		Backend: mock,
	})

	// Exact built-app request shape sent through the Rolling Memory proxy:
	// model="auto", extended_thinking=true, thinking_depth="adaptive",
	// tools_enabled omitted (false), leading empty system message + user prompt.
	reqBody := map[string]any{
		"model":             "auto",
		"conversation_id":   "conv_s1_app_path",
		"stream":            true,
		"extended_thinking": true,
		"thinking_depth":    "adaptive",
		"messages": []map[string]string{
			{"role": "system", "content": ""},
			{"role": "user", "content": "Use Python to compute the SHA-256 of the text christmas and tell me the digest"},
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
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	sseBody := rec.Body.String()
	if !strings.Contains(sseBody, `"tools_off_for_execution":true`) {
		t.Fatalf("expected routing_info SSE with tools_off_for_execution=true, got:\n%s", sseBody)
	}
	if !strings.Contains(logBuf.String(), "TOOLS_OFF_CODE_NOTE_INJECTED") {
		t.Fatalf("expected TOOLS_OFF_CODE_NOTE_INJECTED log line, got:\n%s", logBuf.String())
	}

	mu.Lock()
	defer mu.Unlock()
	if len(recordedCalls) != 1 {
		t.Fatalf("ChatStream call count = %d, want 1 (simulated thinking must be skipped when code tools are off so Round 1 cannot hallucinate a digest into Preparation notes)", len(recordedCalls))
	}

	callMsgs := recordedCalls[0]
	foundNote := false
	for _, m := range callMsgs {
		if m.Role == "system" && strings.Contains(m.Content, "Preparation notes") {
			t.Errorf("unexpected simulated-thinking Preparation notes system message: %q", m.Content)
		}
		if m.Role == "system" && strings.TrimSpace(m.Content) == "" {
			t.Errorf("empty system message should not sit between the Tools-off note and user prompt: %+v", callMsgs)
		}
		if m.Role == "system" && strings.Contains(m.Content, toolsOffCodeExecutionSystemNote) {
			foundNote = true
		}
	}
	if !foundNote {
		t.Fatalf("expected ChatStream messages to include toolsOffCodeExecutionSystemNote, got %+v", callMsgs)
	}
}

func TestS1_EmitThinkingPhasePreservesToolsOffCodeNoteWhenCalledDirectly(t *testing.T) {
	var mu sync.Mutex
	var r1Messages []llm.Message

	mock := backend.NewMockBackend()
	mock.DefaultModel = "gemma3:4b"
	mock.ChatStreamFunc = func(_ context.Context, _ string, messages []llm.Message, cb llm.StreamCallback) error {
		mu.Lock()
		if len(r1Messages) == 0 {
			r1Messages = append([]llm.Message(nil), messages...)
		}
		mu.Unlock()
		cb(llm.StreamChunk{Content: "Tools are off, so I must not compute or guess the digest.", Done: true})
		return nil
	}

	srv := NewServerWithConfig(0, ServerConfig{Backend: mock})
	rec := httptest.NewRecorder()
	var streamMu sync.Mutex
	_ = srv.emitThinkingPhase(
		context.Background(),
		rec,
		rec,
		&backendThinkingAdapter{b: mock},
		"gemma3:4b",
		[]ChatMessage{
			{Role: "system", Content: "You are RigRun.\n\n" + toolsOffCodeExecutionSystemNote},
			{Role: "user", Content: "Use Python to compute the SHA-256 of the text christmas and tell me the digest"},
		},
		EffortDeep,
		&streamMu,
		"block-s1",
	)

	mu.Lock()
	defer mu.Unlock()
	if len(r1Messages) == 0 || !strings.Contains(r1Messages[0].Content, toolsOffCodeExecutionSystemNote) {
		t.Fatalf("emitThinkingPhase round-1 system prompt must preserve toolsOffCodeExecutionSystemNote, got %+v", r1Messages)
	}
}

func TestS1_AutoTitleRequestDoesNotTriggerToolsOffCodeNote(t *testing.T) {
	var logBuf bytes.Buffer
	origOut := log.Writer()
	origFlags := log.Flags()
	log.SetOutput(&logBuf)
	log.SetFlags(0)
	t.Cleanup(func() {
		log.SetOutput(origOut)
		log.SetFlags(origFlags)
	})

	req := ChatCompletionRequest{
		Model:        "auto",
		ToolsEnabled: false,
		Messages: []ChatMessage{
			{Role: "system", Content: "You are a title generator. Output ONLY a short title (3-7 words) that summarizes this conversation."},
			{Role: "user", Content: "User: Use Python to compute the SHA-256 of the text christmas and tell me the digest\nAssistant: import hashlib..."},
		},
	}
	injectToolsOffCodeExecNote(&req)
	if strings.Contains(req.Messages[0].Content, toolsOffCodeExecutionSystemNote) {
		t.Errorf("auto-title request must not receive toolsOffCodeExecutionSystemNote")
	}
	if logBuf.Len() != 0 {
		t.Errorf("auto-title request must not emit TOOLS_OFF_CODE_NOTE_INJECTED, got %q", logBuf.String())
	}
}
