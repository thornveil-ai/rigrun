// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// The text a local model server returns when a model writes a tool call with
// broken JSON arguments.
const malformedToolCallServerError = `invalid arguments in call to tool "CodeInterpreter": ` +
	`invalid character '"' after object key:value pair repair failed to produce valid JSON arguments`

func newServerWithMalformedToolCalls(t *testing.T, failures int) (*Server, func() (int, []llm.Message)) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())

	var mu sync.Mutex
	calls := 0
	var lastMessages []llm.Message

	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, messages []llm.Message, _ []llm.Tool, callback llm.StreamCallback) error {
		mu.Lock()
		calls++
		turn := calls
		lastMessages = append([]llm.Message(nil), messages...)
		mu.Unlock()

		if turn <= failures {
			return errors.New(malformedToolCallServerError)
		}
		callback(llm.StreamChunk{Content: "The answer is 42.", Done: true})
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
	return srv, func() (int, []llm.Message) {
		mu.Lock()
		defer mu.Unlock()
		return calls, append([]llm.Message(nil), lastMessages...)
	}
}

func malformedToolCallRequest() map[string]any {
	return map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{
			{"role": "user", "content": "Compute the SHA-256 of rigrun."},
		},
	}
}

func TestIsMalformedToolCallError(t *testing.T) {
	cases := []struct {
		err  error
		want bool
	}{
		{errors.New(malformedToolCallServerError), true},
		{errors.New("error parsing tool call: raw='{\"code\": ...'"), true},
		{errors.New("connection refused"), false},
		{errors.New("model \"x\" not found"), false},
		{nil, false},
	}
	for _, c := range cases {
		if got := isMalformedToolCallError(c.err); got != c.want {
			t.Errorf("isMalformedToolCallError(%v) = %v, want %v", c.err, got, c.want)
		}
	}
}

func TestAgenticMalformedToolCallIsRetried(t *testing.T) {
	srv, recorded := newServerWithMalformedToolCalls(t, 1)

	w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", malformedToolCallRequest())
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", w.Code, w.Body.String())
	}
	sseBody := w.Body.String()
	if strings.Contains(sseBody, "Chat error") {
		t.Errorf("one malformed tool call must not fail the turn; got:\n%s", sseBody)
	}
	if !strings.Contains(sseBody, "The answer is 42.") {
		t.Errorf("the retried reply did not reach the stream; got:\n%s", sseBody)
	}

	calls, msgs := recorded()
	if calls != 2 {
		t.Fatalf("model calls = %d, want 2 (one failure, one retry)", calls)
	}
	last := msgs[len(msgs)-1]
	if last.Role != "user" || !strings.Contains(last.Content, "not valid JSON") {
		t.Errorf("the retry did not tell the model what went wrong; last message = %+v", last)
	}
	if strings.Contains(sseBody, "not valid JSON") {
		t.Errorf("the correction is for the model only and must not be streamed to the user")
	}
}

func TestAgenticMalformedToolCallRetriesAreBounded(t *testing.T) {
	srv, recorded := newServerWithMalformedToolCalls(t, 100)

	w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", malformedToolCallRequest())
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "Chat error") {
		t.Errorf("a model that never recovers must end in the chat error; got:\n%s", w.Body.String())
	}
	if calls, _ := recorded(); calls != maxMalformedToolCallRetries+1 {
		t.Errorf("model calls = %d, want %d", calls, maxMalformedToolCallRetries+1)
	}
}

func TestExtractFencedCode(t *testing.T) {
	cases := []struct{ in, want string }{
		{"```python\nprint(6*7)\n```", "print(6*7)"},
		{"Here you go:\n```py\r\nimport math\nprint(math.pi)\r\n```\nDone.", "import math\nprint(math.pi)"},
		{"```\nx = 1\n```", "x = 1"},
		{"no code here", ""},
		{"```python\nunterminated", ""},
	}
	for _, c := range cases {
		if got := extractFencedCode(c.in); got != c.want {
			t.Errorf("extractFencedCode(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

// A model that cannot write the call as JSON at all is asked for fenced code;
// that code becomes a normal CodeInterpreter call, approval prompt included.
func TestAgenticMalformedToolCallFallsBackToFencedCode(t *testing.T) {
	// The declined approval is written to an audit log under the home
	// directory, and Windows can still hold that file open when the test
	// ends, so the directory is removed best-effort instead of by t.TempDir.
	home, err := os.MkdirTemp("", "rigrun-fenced-code-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(home) })
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())

	var mu sync.Mutex
	toolCalls := 0
	var fencedAsk []llm.Message

	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, _ []llm.Message, _ []llm.Tool, callback llm.StreamCallback) error {
		mu.Lock()
		toolCalls++
		turn := toolCalls
		mu.Unlock()
		if turn <= 2 {
			return errors.New(malformedToolCallServerError)
		}
		callback(llm.StreamChunk{Content: "The code was not run.", Done: true})
		return nil
	}
	mock.ChatStreamFunc = func(_ context.Context, _ string, messages []llm.Message, callback llm.StreamCallback) error {
		mu.Lock()
		fencedAsk = append([]llm.Message(nil), messages...)
		mu.Unlock()
		callback(llm.StreamChunk{Content: "```python\nprint(\"six\", 6*7)\n```", Done: true})
		return nil
	}

	reg := tools.NewRegistry()
	exec := tools.NewExecutor(reg)
	exec.SetWorkDir(t.TempDir())
	srv := NewServerWithConfig(0, ServerConfig{Backend: mock, ToolRegistry: reg, ToolExecutor: exec})

	// Decline the approval so the test needs no sandbox.
	go func() {
		for i := 0; i < 2000; i++ {
			if srv.toolApprovalRegistry.Deliver("call_2_1", "CodeInterpreter", approvalDecision{Approved: false}) == deliveryOK {
				return
			}
			time.Sleep(2 * time.Millisecond)
		}
	}()

	w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", malformedToolCallRequest())
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", w.Code, w.Body.String())
	}
	sseBody := w.Body.String()
	if strings.Contains(sseBody, "Chat error") {
		t.Fatalf("the fenced-code fallback must not fail the turn; got:\n%s", sseBody)
	}
	if !strings.Contains(sseBody, `"tool_name":"CodeInterpreter"`) || !strings.Contains(sseBody, `6*7`) {
		t.Errorf("the fenced code did not become a CodeInterpreter call; got:\n%s", sseBody)
	}
	if !strings.Contains(sseBody, `"outcome":"rejected"`) {
		t.Errorf("the built call must go through the approval prompt; got:\n%s", sseBody)
	}
	if strings.Contains(sseBody, "could not be read") {
		t.Errorf("the request for fenced code is for the model only and must not be streamed")
	}

	mu.Lock()
	defer mu.Unlock()
	if len(fencedAsk) == 0 || !strings.Contains(fencedAsk[len(fencedAsk)-1].Content, "fenced block") {
		t.Errorf("the model was not asked for fenced code; messages = %+v", fencedAsk)
	}
}
