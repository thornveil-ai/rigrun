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
	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

func TestStoredSystemPromptReachesTheModel(t *testing.T) {
	store, err := chat.NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("NewChatStoreWithDir: %v", err)
	}

	var mu sync.Mutex
	var received []llm.Message
	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatFunc = func(_ context.Context, _ string, msgs []llm.Message) (*llm.ChatResponse, error) {
		mu.Lock()
		received = append([]llm.Message(nil), msgs...)
		mu.Unlock()
		return &llm.ChatResponse{Message: llm.Message{Role: "assistant", Content: "Edited."}}, nil
	}

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:    NoAuthConfig(),
		Backend: mock,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}
	srv.chatService = chat.NewService(store)

	createBody, _ := json.Marshal(map[string]any{
		"title":         "Writing editor",
		"model":         "qwen2.5:7b",
		"system_prompt": "You are an editor.",
	})
	createRec := httptest.NewRecorder()
	createReq := httptest.NewRequest(http.MethodPost, "/api/v1/conversations", bytes.NewReader(createBody))
	createReq.Header.Set("Content-Type", "application/json")
	srv.router.ServeHTTP(createRec, createReq)
	if createRec.Code != http.StatusCreated {
		t.Fatalf("POST /api/v1/conversations returned %d: %s", createRec.Code, createRec.Body.String())
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(createRec.Body.Bytes(), &created); err != nil {
		t.Fatalf("unmarshal conversation: %v", err)
	}

	chatBody, _ := json.Marshal(map[string]any{
		"model":           "qwen2.5:7b",
		"stream":          false,
		"conversation_id": created.ID,
		"messages": []map[string]string{
			{"role": "user", "content": "Fix grammar: She go to store."},
		},
	})
	chatRec := httptest.NewRecorder()
	chatReq := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(chatBody))
	chatReq.Header.Set("Content-Type", "application/json")
	srv.router.ServeHTTP(chatRec, chatReq)
	if chatRec.Code != http.StatusOK {
		t.Fatalf("POST /v1/chat/completions returned %d: %s", chatRec.Code, chatRec.Body.String())
	}

	mu.Lock()
	got := append([]llm.Message(nil), received...)
	mu.Unlock()

	found := 0
	for _, m := range got {
		if m.Role == "system" && strings.Contains(m.Content, "You are an editor.") {
			found++
		}
	}
	if found != 1 {
		t.Fatalf("expected stored system prompt to reach backend once, got %d in %+v", found, got)
	}
}

func TestStoredSystemPromptIsNotSentTwice(t *testing.T) {
	store, err := chat.NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("NewChatStoreWithDir: %v", err)
	}

	var mu sync.Mutex
	var received []llm.Message
	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatFunc = func(_ context.Context, _ string, msgs []llm.Message) (*llm.ChatResponse, error) {
		mu.Lock()
		received = append([]llm.Message(nil), msgs...)
		mu.Unlock()
		return &llm.ChatResponse{Message: llm.Message{Role: "assistant", Content: "Edited."}}, nil
	}

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:    NoAuthConfig(),
		Backend: mock,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}
	srv.chatService = chat.NewService(store)

	createBody, _ := json.Marshal(map[string]any{
		"title":         "Writing editor",
		"model":         "qwen2.5:7b",
		"system_prompt": "You are an editor.",
	})
	createRec := httptest.NewRecorder()
	createReq := httptest.NewRequest(http.MethodPost, "/api/v1/conversations", bytes.NewReader(createBody))
	createReq.Header.Set("Content-Type", "application/json")
	srv.router.ServeHTTP(createRec, createReq)
	if createRec.Code != http.StatusCreated {
		t.Fatalf("POST /api/v1/conversations returned %d: %s", createRec.Code, createRec.Body.String())
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(createRec.Body.Bytes(), &created); err != nil {
		t.Fatalf("unmarshal conversation: %v", err)
	}

	chatBody, _ := json.Marshal(map[string]any{
		"model":           "qwen2.5:7b",
		"stream":          false,
		"conversation_id": created.ID,
		"messages": []map[string]string{
			{"role": "system", "content": "You are an editor."},
			{"role": "user", "content": "Fix grammar: She go to store."},
		},
	})
	chatRec := httptest.NewRecorder()
	chatReq := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(chatBody))
	chatReq.Header.Set("Content-Type", "application/json")
	srv.router.ServeHTTP(chatRec, chatReq)
	if chatRec.Code != http.StatusOK {
		t.Fatalf("POST /v1/chat/completions returned %d: %s", chatRec.Code, chatRec.Body.String())
	}

	mu.Lock()
	got := append([]llm.Message(nil), received...)
	mu.Unlock()

	total := 0
	for _, m := range got {
		total += strings.Count(m.Content, "You are an editor.")
	}
	if total != 1 {
		t.Fatalf("expected stored system prompt to appear once, got %d occurrences in %+v", total, got)
	}
}
