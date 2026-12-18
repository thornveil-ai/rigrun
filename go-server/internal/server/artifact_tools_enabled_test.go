// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

var testArtifactPromptNonceRe = regexp.MustCompile(`nonce="([a-f0-9]{16,})"`)

func extractNonceFromMessages(t *testing.T, msgs []llm.Message) string {
	t.Helper()
	for _, m := range msgs {
		if m.Role != "system" {
			continue
		}
		if sub := testArtifactPromptNonceRe.FindStringSubmatch(m.Content); len(sub) == 2 {
			return sub[1]
		}
	}
	return ""
}

func setupToolsArtifactServer(t *testing.T, mock *backend.MockBackend, workDir string) (*Server, string) {
	t.Helper()

	t.Setenv("RIGRUN_DATA_DIR", filepath.Join(t.TempDir(), ".rigrun"))

	chatDir := filepath.Join(t.TempDir(), "chat")
	chatStore, err := chat.NewChatStoreWithDir(chatDir)
	if err != nil {
		t.Fatalf("chat store: %v", err)
	}
	chatSvc := chat.NewService(chatStore)

	reg := tools.NewRegistry()
	exec := tools.NewExecutor(reg)
	exec.SetWorkDir(workDir)

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:         NoAuthConfig(),
		Backend:      mock,
		ChatService:  chatSvc,
		ToolRegistry: reg,
		ToolExecutor: exec,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	now := time.Now()
	conv := &chat.Conversation{
		ID:             "conv_tools_art",
		UserID:         testArtifactUser,
		Title:          "Tools + Artifacts",
		Model:          "qwen2.5:7b",
		Classification: "unclassified",
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	if err := chatStore.SaveConversation(conv, nil); err != nil {
		t.Fatalf("save conversation: %v", err)
	}

	return srv, conv.ID
}

func TestArtifactWithToolsEnabledPureDeliverableCreatesArtifactWithoutToolPrompts(t *testing.T) {
	workDir := t.TempDir()
	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"

	var mu sync.Mutex
	withToolsCalled := false
	plainChatCalled := false
	seenNonce := ""

	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, msgs []llm.Message, offered []llm.Tool, cb llm.StreamCallback) error {
		mu.Lock()
		withToolsCalled = len(offered) > 0
		seenNonce = extractNonceFromMessages(t, msgs)
		mu.Unlock()
		cb(llm.StreamChunk{
			Content: "```html\n<!DOCTYPE html><html><body>Stopwatch</body></html>\n```",
			Done:    true,
		})
		return nil
	}

	mock.ChatStreamFunc = func(_ context.Context, _ string, msgs []llm.Message, cb llm.StreamCallback) error {
		nonce := extractNonceFromMessages(t, msgs)
		mu.Lock()
		plainChatCalled = true
		seenNonce = nonce
		mu.Unlock()
		if nonce == "" {
			cb(llm.StreamChunk{
				Content: "```html\n<!DOCTYPE html><html><body>Stopwatch</body></html>\n```",
				Done:    true,
			})
			return nil
		}
		// Verify the artifact protocol message sits immediately before the user turn.
		lastSys := -1
		firstUser := -1
		for i, m := range msgs {
			if m.Role == "system" {
				lastSys = i
			}
			if m.Role == "user" && firstUser == -1 {
				firstUser = i
			}
		}
		if lastSys == -1 || firstUser == -1 || !strings.Contains(msgs[lastSys].Content, nonce) {
			t.Errorf("expected live artifact nonce in final system message before user turn; lastSys=%d firstUser=%d", lastSys, firstUser)
		}
		cb(llm.StreamChunk{
			Content: "Here is your stopwatch:\n" +
				artifactBlock("art_stopwatch01", nonce, "html", "stopwatch.html", "Stopwatch",
					"<!DOCTYPE html><html><body><h1>00:00.0</h1></body></html>"),
			Done: true,
		})
		return nil
	}

	srv, convID := setupToolsArtifactServer(t, mock, workDir)
	logs := captureServerLog(t)

	w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", map[string]any{
		"model":           "qwen2.5:7b",
		"stream":          true,
		"tools_enabled":   true,
		"conversation_id": convID,
		"messages": []map[string]string{
			{"role": "user", "content": "Create a single-file HTML page with a stopwatch."},
		},
	})
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", w.Code, w.Body.String())
	}

	logOut := logs.String()
	if !strings.Contains(logOut, "ARTIFACT_PROMPT | injected=true") {
		t.Fatalf("expected ARTIFACT_PROMPT | injected=true in logs, got:\n%s", logOut)
	}

	sseBody := w.Body.String()
	if strings.Contains(sseBody, "tool_pending_approval") {
		t.Fatalf("pure HTML page request with Tools ON raised tool_pending_approval:\n%s", sseBody)
	}

	mu.Lock()
	gotWithTools := withToolsCalled
	gotPlain := plainChatCalled
	gotNonce := seenNonce
	mu.Unlock()

	if gotWithTools {
		t.Errorf("expected pure HTML deliverable turn not to invoke ChatStreamWithTools")
	}
	if !gotPlain {
		t.Errorf("expected pure HTML deliverable turn to invoke ChatStream")
	}
	if gotNonce == "" {
		t.Fatalf("expected non-empty artifact nonce injected into agentic prompt")
	}

	startIdx := strings.Index(sseBody, "event: artifact_start")
	stopIdx := strings.Index(sseBody, "event: artifact_stop")
	doneIdx := strings.Index(sseBody, "data: [DONE]")
	if startIdx == -1 || stopIdx == -1 {
		t.Fatalf("expected artifact_start and artifact_stop SSE events, got:\n%s", sseBody)
	}
	if doneIdx != -1 && stopIdx > doneIdx {
		t.Fatalf("artifact_stop emitted after [DONE] (stop=%d done=%d)", stopIdx, doneIdx)
	}

	arts, err := srv.chatService.GetConversationArtifacts(testArtifactUser, convID)
	if err != nil {
		t.Fatalf("GetConversationArtifacts: %v", err)
	}
	if len(arts) != 1 {
		t.Fatalf("saved artifacts = %d, want 1", len(arts))
	}
	if arts[0].Title != "Stopwatch" || arts[0].Path != "stopwatch.html" {
		t.Errorf("saved artifact = (%q, %q), want (Stopwatch, stopwatch.html)", arts[0].Title, arts[0].Path)
	}
}

func TestArtifactWithToolsEnabledMultiStepReadThenArtifactPersistsBoth(t *testing.T) {
	workDir := t.TempDir()
	readmePath := filepath.Join(workDir, "README.md")
	if err := os.WriteFile(readmePath, []byte("# RigRun Summary\nOffline-first desktop AI.\n"), 0600); err != nil {
		t.Fatalf("write README.md: %v", err)
	}

	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"

	step := 0
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, msgs []llm.Message, offered []llm.Tool, cb llm.StreamCallback) error {
		step++
		nonce := extractNonceFromMessages(t, msgs)
		if nonce == "" {
			t.Errorf("step %d: expected artifact nonce in system prompt", step)
		}
		if len(offered) == 0 {
			t.Errorf("step %d: expected Read tool to remain available when prompt asks to read README.md", step)
		}
		if step == 1 {
			cb(llm.StreamChunk{
				ToolCalls: []llm.ToolCall{{
					Function: llm.ToolFunction{
						Name:      tools.ReadTool.Name,
						Arguments: map[string]interface{}{"file_path": readmePath},
					},
				}},
				Done: true,
			})
			return nil
		}
		cb(llm.StreamChunk{
			Content: artifactBlock("art_readmepage", nonce, "html", "summary.html", "README Summary",
				"<!DOCTYPE html><html><body><h1>RigRun Summary</h1></body></html>"),
			Done: true,
		})
		return nil
	}

	srv, convID := setupToolsArtifactServer(t, mock, workDir)

	w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", map[string]any{
		"model":           "qwen2.5:7b",
		"stream":          true,
		"tools_enabled":   true,
		"conversation_id": convID,
		"messages": []map[string]string{
			{"role": "user", "content": "Read README.md and create a single-file HTML summary page."},
		},
	})
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", w.Code, w.Body.String())
	}

	sseBody := w.Body.String()
	for _, want := range []string{"event: tool_use", "event: tool_result", "event: artifact_start", "event: artifact_stop"} {
		if !strings.Contains(sseBody, want) {
			t.Fatalf("missing %q in SSE stream:\n%s", want, sseBody)
		}
	}

	arts, err := srv.chatService.GetConversationArtifacts(testArtifactUser, convID)
	if err != nil {
		t.Fatalf("GetConversationArtifacts: %v", err)
	}
	if len(arts) != 1 || arts[0].Title != "README Summary" {
		t.Fatalf("saved artifacts = %+v, want 1 README Summary artifact", arts)
	}
}
