// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

func setupU2AttachedNotesFile(t *testing.T, srv *Server, content string) string {
	t.Helper()
	storageDir := t.TempDir()
	store, err := files.NewFileMetadataStore(t.TempDir())
	if err != nil {
		t.Fatalf("files.NewFileMetadataStore: %v", err)
	}
	fileID := "file_u2_notes"
	userID := testConvUser
	userDir := filepath.Join(storageDir, userID)
	if err := os.MkdirAll(userDir, 0o700); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	diskPath := filepath.Join(userDir, fileID+".txt")
	if err := os.WriteFile(diskPath, []byte(content), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	if err := store.Save(&files.FileMetadata{
		ID:               fileID,
		UserID:           userID,
		Filename:         "notes.txt",
		OriginalFilename: "notes.txt",
		MimeType:         "text/plain",
		SizeBytes:        int64(len(content)),
		CreatedAt:        time.Now(),
		Status:           files.FileStatusReady,
	}); err != nil {
		t.Fatalf("store.Save: %v", err)
	}
	srv.mu.Lock()
	srv.fileStore = store
	srv.fileStoragePath = storageDir
	srv.mu.Unlock()
	return fileID
}

func TestU2_ToolsOnWithAttachedFileTellsModelContentIsInlineAndAnswersCorrectly(t *testing.T) {
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())
	installR5AuditLogger(t)

	notesBody := "1. Buy coffee beans\n2. Call the dentist at 3pm\n3. Ship v0.3.0\n"

	var mu sync.Mutex
	var capturedMessages []llm.Message
	var toolResultMessages []string
	callCount := 0

	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, messages []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		mu.Lock()
		callCount++
		turn := callCount
		if turn == 1 {
			capturedMessages = append([]llm.Message(nil), messages...)
		} else {
			for _, m := range messages {
				if m.Role == "tool" {
					toolResultMessages = append(toolResultMessages, m.Content)
				}
			}
		}
		mu.Unlock()

		// Simulate the exact U2 failure mode from Re-drive 10 (p-08):
		// a 7B model reflexively calls Read("notes.txt") even though the file
		// is an uploaded chat attachment not present in the workspace directory.
		if turn == 1 {
			cb(llm.StreamChunk{
				ToolCalls: []llm.ToolCall{{
					Function: llm.ToolFunction{
						Name:      "Read",
						Arguments: map[string]interface{}{"file_path": "notes.txt"},
					},
				}},
				Done: true,
			})
			return nil
		}

		// Turn 2: model reads the tool result (which must contain the attachment
		// text, NOT a file-not-found error) and answers the user's question.
		mu.Lock()
		lastTool := ""
		if len(toolResultMessages) > 0 {
			lastTool = toolResultMessages[len(toolResultMessages)-1]
		}
		mu.Unlock()
		if strings.Contains(lastTool, "Call the dentist at 3pm") {
			cb(llm.StreamChunk{Content: "The second item in notes.txt is: Call the dentist at 3pm.", Done: true})
		} else {
			cb(llm.StreamChunk{Content: "notes.txt is not available in the current directory.", Done: true})
		}
		return nil
	}

	reg := tools.NewRegistry()
	exec := tools.NewExecutor(reg)
	exec.SetWorkDir(t.TempDir()) // Empty workspace dir — notes.txt does NOT exist here!

	srv := NewServerWithConfig(0, ServerConfig{
		Backend:      mock,
		ToolRegistry: reg,
		ToolExecutor: exec,
	})
	fileID := setupU2AttachedNotesFile(t, srv, notesBody)

	body, _ := json.Marshal(map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"file_ids":      []string{fileID},
		"messages": []map[string]string{{
			"role":    "user",
			"content": "What is the second item in this file?",
		}},
	})
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()

	srv.handleChatCompletions(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	mu.Lock()
	msgs := append([]llm.Message(nil), capturedMessages...)
	toolResults := append([]string(nil), toolResultMessages...)
	mu.Unlock()

	var systemPrompt, userPrompt string
	for _, m := range msgs {
		if m.Role == "system" {
			systemPrompt += "\n" + m.Content
		}
		if m.Role == "user" {
			userPrompt += "\n" + m.Content
		}
	}

	// 1. Attached file content must be in the user prompt.
	if !strings.Contains(userPrompt, "=== Attached file: notes.txt ===") || !strings.Contains(userPrompt, "Call the dentist at 3pm") {
		t.Fatalf("expected attached notes.txt content inline in user prompt; got:\n%s", userPrompt)
	}

	// 2. System prompt must explicitly tell the model attached contents are already
	// inline and NOT to call Read on attached filenames.
	lowerSys := strings.ToLower(systemPrompt)
	if !strings.Contains(lowerSys, "attached file") || !strings.Contains(lowerSys, "already") {
		t.Fatalf("U2: system prompt must explicitly tell model attached file contents are already inline in the prompt; got:\n%s", systemPrompt)
	}

	// 3. Even if the model still invokes Read("notes.txt"), it must receive the
	// attached content rather than a "no such file" failure.
	if len(toolResults) == 0 || !strings.Contains(toolResults[0], "Call the dentist at 3pm") {
		t.Fatalf("U2: Read(\"notes.txt\") on an attached file failed instead of returning inline attachment; toolResults=%v", toolResults)
	}

	sseBody := rec.Body.String()
	if !strings.Contains(sseBody, "Call the dentist at 3pm") {
		t.Fatalf("U2: expected final answer to contain the second item; got:\n%s", sseBody)
	}
}

func TestU2_ResolveAttachedReadFallbackRejectsTraversalPaths(t *testing.T) {
	attached := []attachedTextFile{{Name: "notes.txt", Content: "secret item"}}
	failed := tools.Result{Success: false, Error: "file not found"}

	for _, bad := range []string{"../notes.txt", "/etc/notes.txt", "sub/notes.txt", ""} {
		got := resolveAttachedReadFallback(attached, "Read", map[string]interface{}{"file_path": bad}, failed)
		if got.Success {
			t.Fatalf("expected traversal/nested path %q to remain failed, got Success=true", bad)
		}
	}

	got := resolveAttachedReadFallback(attached, "Read", map[string]interface{}{"file_path": "./notes.txt"}, failed)
	if !got.Success || !strings.Contains(got.Output, "secret item") {
		t.Fatalf("expected ./notes.txt to resolve attached file content, got %+v", got)
	}
}
