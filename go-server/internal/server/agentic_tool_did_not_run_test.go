// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

func newServerForB10ApprovalTest(t *testing.T) (*Server, func() []llm.Message) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())

	var mu sync.Mutex
	var secondCallMessages []llm.Message
	callCount := 0

	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(ctx context.Context, model string, messages []llm.Message, _ []llm.Tool, callback llm.StreamCallback) error {
		mu.Lock()
		callCount++
		turn := callCount
		if turn == 2 {
			secondCallMessages = append([]llm.Message(nil), messages...)
		}
		mu.Unlock()

		if turn == 1 {
			callback(llm.StreamChunk{
				ToolCalls: []llm.ToolCall{{
					Function: llm.ToolFunction{
						Name:      "CodeInterpreter",
						Arguments: map[string]interface{}{"code": "import hashlib\nprint(hashlib.sha256(b'rigrun').hexdigest())"},
					},
				}},
				Done: true,
			})
			return nil
		}

		callback(llm.StreamChunk{
			Content: "The tool did not run.",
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

	getRecorded := func() []llm.Message {
		mu.Lock()
		defer mu.Unlock()
		return append([]llm.Message(nil), secondCallMessages...)
	}
	return srv, getRecorded
}

func findLastToolMessageContent(msgs []llm.Message) string {
	for i := len(msgs) - 1; i >= 0; i-- {
		if msgs[i].Role == "tool" {
			return msgs[i].Content
		}
	}
	return ""
}

func TestToolDidNotRunHelperTimeoutAndOutcomes(t *testing.T) {
	tag, userText, modelText := toolDidNotRun("CodeInterpreter", codeModeAskExpired)
	if tag != "approval_timeout" {
		t.Errorf("expired tag = %q, want \"approval_timeout\"", tag)
	}
	if !strings.Contains(userText, "timed out") {
		t.Errorf("expired userText missing \"timed out\": %q", userText)
	}
	if !strings.Contains(modelText, "did NOT run") || !strings.Contains(modelText, "timed out") {
		t.Errorf("expired modelText missing \"did NOT run\" or \"timed out\": %q", modelText)
	}

	rTag, rUser, rModel := toolDidNotRun("CodeInterpreter", codeModeAskRejected)
	if rTag != "rejected" {
		t.Errorf("rejected tag = %q, want \"rejected\"", rTag)
	}
	if !strings.Contains(rUser, "declined") {
		t.Errorf("rejected userText missing \"declined\": %q", rUser)
	}
	if !strings.Contains(rModel, "did NOT run") {
		t.Errorf("rejected modelText missing \"did NOT run\": %q", rModel)
	}

	aTag, _, aModel := toolDidNotRun("CodeInterpreter", codeModeAskAbandoned)
	if aTag != "abandoned" {
		t.Errorf("abandoned tag = %q, want \"abandoned\"", aTag)
	}
	if !strings.Contains(aModel, "did NOT run") {
		t.Errorf("abandoned modelText missing \"did NOT run\": %q", aModel)
	}
}

func TestAgenticRejectionTellsTheModelNothingRan(t *testing.T) {
	srv, getRecorded := newServerForB10ApprovalTest(t)

	go func() {
		for i := 0; i < 1000; i++ {
			if srv.toolApprovalRegistry.Deliver("call_1_1", "CodeInterpreter", approvalDecision{Approved: false}) == deliveryOK {
				return
			}
			time.Sleep(2 * time.Millisecond)
		}
	}()

	body := map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{
			{"role": "user", "content": "Compute the SHA-256 of rigrun."},
		},
	}
	w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", body)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", w.Code, w.Body.String())
	}

	sseBody := w.Body.String()
	if !strings.Contains(sseBody, `"outcome":"rejected"`) {
		t.Errorf("SSE body missing `\"outcome\":\"rejected\"`; got:\n%s", sseBody)
	}

	toolMsg := findLastToolMessageContent(getRecorded())
	if !strings.Contains(toolMsg, "did NOT run") {
		t.Fatalf("recorded tool message did not tell the model the tool did NOT run; got %q", toolMsg)
	}
}

func TestAgenticApprovalTimeoutIsNotARejection(t *testing.T) {
	if testing.Short() {
		t.Skip("takes ApprovalWindow (" + ApprovalWindow.String() + ") to run; -short skips it")
	}

	srv, getRecorded := newServerForB10ApprovalTest(t)

	body := map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{
			{"role": "user", "content": "Compute the SHA-256 of rigrun."},
		},
	}
	w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", body)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", w.Code, w.Body.String())
	}

	sseBody := w.Body.String()
	if !strings.Contains(sseBody, `"outcome":"approval_timeout"`) {
		t.Errorf("SSE body missing `\"outcome\":\"approval_timeout\"`; got:\n%s", sseBody)
	}

	toolMsg := findLastToolMessageContent(getRecorded())
	if !strings.Contains(toolMsg, "timed out") || !strings.Contains(toolMsg, "did NOT run") {
		t.Fatalf("recorded tool message for an approval timeout did not report timeout + did NOT run; got %q", toolMsg)
	}
	if strings.Contains(toolMsg, "rejected by the user") {
		t.Fatalf("approval timeout was still reported as %q", toolMsg)
	}
}
