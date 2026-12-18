// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

func collectSSEDeltaContent(t *testing.T, rawSSE string) string {
	t.Helper()
	var sb strings.Builder
	for _, line := range strings.Split(rawSSE, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		payload := strings.TrimPrefix(line, "data: ")
		if payload == "[DONE]" || payload == "" {
			continue
		}
		var chunk struct {
			Object  string `json:"object"`
			Choices []struct {
				Delta struct {
					Content string `json:"content"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(payload), &chunk); err != nil {
			continue
		}
		if chunk.Object != "chat.completion.chunk" {
			continue
		}
		for _, c := range chunk.Choices {
			sb.WriteString(c.Delta.Content)
		}
	}
	return sb.String()
}

func TestAirGappedAgenticTurnExplainsOfflinePostureEvenWhenModelReturnsEmpty(t *testing.T) {
	// Do not call t.Parallel(): offline.SetOfflineMode is process-wide.
	prevOffline := offline.IsOfflineMode()
	t.Cleanup(func() {
		offline.SetOfflineMode(prevOffline)
	})

	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())

	var mu sync.Mutex
	var seenMessages []llm.Message
	var seenTools []llm.Tool
	silentModel := false

	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, messages []llm.Message, offered []llm.Tool, cb llm.StreamCallback) error {
		mu.Lock()
		seenMessages = append([]llm.Message(nil), messages...)
		seenTools = append([]llm.Tool(nil), offered...)
		silent := silentModel
		mu.Unlock()

		if silent {
			// Reproduces today.log:249 where qwen2.5:7b emitted an unusable tool
			// attempt that Ollama dropped, returning 0 tool calls and 0 bytes.
			cb(llm.StreamChunk{Done: true})
			return nil
		}
		cb(llm.StreamChunk{Content: "Normal answer with air-gap off.", Done: true})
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

	// Positive control: Air-gapped OFF returns the model's normal text without
	// injecting an "offline by choice" warning or air_gapped_tools_withheld flag.
	offline.SetOfflineMode(false)
	srv.paranoidMode.Store(false)

	controlBody := map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{
			{"role": "system", "content": "Injected skills and memory preamble."},
			{"role": "user", "content": "Say hello."},
		},
	}
	controlResp := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", controlBody)
	if controlResp.Code != http.StatusOK {
		t.Fatalf("control status = %d, want 200; body=%s", controlResp.Code, controlResp.Body.String())
	}
	if strings.Contains(controlResp.Body.String(), `"air_gapped_tools_withheld":true`) {
		t.Fatalf("air-gapped off turn unexpectedly set air_gapped_tools_withheld: %s", controlResp.Body.String())
	}
	controlText := collectSSEDeltaContent(t, controlResp.Body.String())
	if controlText != "Normal answer with air-gap off." {
		t.Fatalf("control text = %q, want normal answer", controlText)
	}
	mu.Lock()
	controlSys := seenMessages[0].Content
	mu.Unlock()
	if strings.Contains(strings.ToLower(controlSys), "offline by choice") {
		t.Fatalf("control system prompt unexpectedly claimed offline posture: %q", controlSys)
	}

	// Air-gapped ON + pre-existing system message (skills/memory) + silent model:
	// 1. Egress and host-execution tools are withheld.
	// 2. Existing system message still receives the "offline by choice" guidance.
	// 3. Even when ChatStreamWithTools yields 0 tool calls and 0 text, the SSE
	//    stream delivers a plain-English sentence saying the computer is offline by choice.
	mu.Lock()
	silentModel = true
	mu.Unlock()
	offline.SetOfflineMode(true)
	srv.paranoidMode.Store(true)

	airGapBody := map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{
			{"role": "system", "content": "Injected skills and memory preamble."},
			{"role": "user", "content": "Use Python to fetch https://example.com and print the status code."},
		},
	}
	w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", airGapBody)
	if w.Code != http.StatusOK {
		t.Fatalf("air-gapped status = %d, want 200; body=%s", w.Code, w.Body.String())
	}

	mu.Lock()
	gotMsgs := append([]llm.Message(nil), seenMessages...)
	gotTools := append([]llm.Tool(nil), seenTools...)
	mu.Unlock()

	for _, tool := range gotTools {
		switch tool.Function.Name {
		case "CodeInterpreter", "Bash", "WebFetch", "WebSearch":
			t.Fatalf("air-gapped turn offered forbidden tool %q", tool.Function.Name)
		}
	}

	if len(gotMsgs) == 0 || gotMsgs[0].Role != "system" {
		t.Fatalf("expected leading system message, got %+v", gotMsgs)
	}
	if !strings.Contains(strings.ToLower(gotMsgs[0].Content), "offline by choice") {
		t.Errorf("air-gapped system prompt missing 'offline by choice' when caller/skills already supplied a system message: %q", gotMsgs[0].Content)
	}
	lowerSys := strings.ToLower(gotMsgs[0].Content)
	if !strings.Contains(lowerSys, "pretend") || !strings.Contains(lowerSys, "imagination") {
		t.Errorf("air-gapped system prompt must forbid pretending to be online or running code in imagination; got: %q", gotMsgs[0].Content)
	}
	if strings.Contains(lowerSys, "try an alternative approach") {
		t.Errorf("air-gapped system prompt must not instruct the model to 'try an alternative approach': %q", gotMsgs[0].Content)
	}

	answer := collectSSEDeltaContent(t, w.Body.String())
	if strings.TrimSpace(answer) == "" {
		t.Fatalf("air-gapped agentic turn returned a completely blank answer")
	}
	if !strings.Contains(strings.ToLower(answer), "offline by choice") {
		t.Errorf("air-gapped refusal answer = %q; want sentence stating computer is offline by choice", answer)
	}
	if !strings.Contains(w.Body.String(), `"air_gapped_tools_withheld":true`) {
		t.Errorf("expected routing_info SSE event to include \"air_gapped_tools_withheld\":true when Air-gapped is on and turn asked to fetch URL/run Python; got:\n%s", w.Body.String())
	}

	// Air-gapped ON + benign non-network/non-code prompt ("Say hello.") must NOT
	// stamp air_gapped_tools_withheld:true on every ordinary turn.
	mu.Lock()
	silentModel = false
	mu.Unlock()
	benignAirGapResp := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", controlBody)
	if benignAirGapResp.Code != http.StatusOK {
		t.Fatalf("benign air-gapped status = %d, want 200", benignAirGapResp.Code)
	}
	if strings.Contains(benignAirGapResp.Body.String(), `"air_gapped_tools_withheld":true`) {
		t.Errorf("benign Air-gapped greeting unexpectedly set air_gapped_tools_withheld:true:\n%s", benignAirGapResp.Body.String())
	}
}
