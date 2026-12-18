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
	"github.com/thornveil-ai/rigrun/internal/memory"
)

func TestStreamSaysWhenMemoryWasInjected(t *testing.T) {
	vectorStore, err := memory.NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewVectorStore: %v", err)
	}
	embedSvc := memory.NewEmbeddingServiceWithGenerator(fixedEmbedder{}, nil)

	vec, err := fixedEmbedder{}.GenerateEmbedding(context.Background(), "", "I prefer metric units.")
	if err != nil {
		t.Fatalf("GenerateEmbedding: %v", err)
	}
	if err := vectorStore.Insert(&memory.VectorRecord{
		SourceType:     memory.SourceTypeMemoryFact,
		SourceID:       "conv-source-a",
		ConversationID: "conv-source-a",
		Text:           "I prefer metric units.",
		Embedding:      vec,
		Classification: "unclassified",
	}); err != nil {
		t.Fatalf("Insert: %v", err)
	}

	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:             NoAuthConfig(),
		Backend:          mock,
		VectorStore:      vectorStore,
		EmbeddingService: embedSvc,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	streamBody, _ := json.Marshal(map[string]any{
		"model":           "qwen2.5:7b",
		"stream":          true,
		"conversation_id": "conv-current-b",
		"messages": []map[string]string{
			{"role": "user", "content": "What units should we use for height?"},
		},
	})
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(streamBody))
	req.Header.Set("Content-Type", "application/json")
	srv.router.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("POST /v1/chat/completions (stream) returned %d: %s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	if !strings.Contains(body, "event: memory_used") {
		t.Fatalf("expected SSE body to contain event: memory_used; got:\n%s", body)
	}
	if !strings.Contains(body, "conv-source-a") {
		t.Fatalf("expected memory_used event to carry source conversation id conv-source-a; got:\n%s", body)
	}

	nonStreamBody, _ := json.Marshal(map[string]any{
		"model":           "qwen2.5:7b",
		"stream":          false,
		"conversation_id": "conv-current-b",
		"messages": []map[string]string{
			{"role": "user", "content": "What units should we use for height?"},
		},
	})
	nonStreamRec := httptest.NewRecorder()
	nonStreamReq := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(nonStreamBody))
	nonStreamReq.Header.Set("Content-Type", "application/json")
	srv.router.ServeHTTP(nonStreamRec, nonStreamReq)

	if nonStreamRec.Code != http.StatusOK {
		t.Fatalf("POST /v1/chat/completions (non-stream) returned %d: %s", nonStreamRec.Code, nonStreamRec.Body.String())
	}
	var parsed map[string]any
	if err := json.Unmarshal(nonStreamRec.Body.Bytes(), &parsed); err != nil {
		t.Fatalf("unmarshal non-stream response: %v", err)
	}
	memUsed, ok := parsed["memory_used"].(map[string]any)
	if !ok {
		t.Fatalf("expected non-stream response to carry memory_used object; got: %s", nonStreamRec.Body.String())
	}
	rawIDs, _ := json.Marshal(memUsed["conversation_ids"])
	if !strings.Contains(string(rawIDs), "conv-source-a") {
		t.Fatalf("expected non-stream memory_used.conversation_ids to include conv-source-a; got: %s", string(rawIDs))
	}
}

func TestInjectMemoryExcludesSameConversation(t *testing.T) {
	vectorStore, err := memory.NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewVectorStore: %v", err)
	}
	embedSvc := memory.NewEmbeddingServiceWithGenerator(fixedEmbedder{}, nil)

	vec, err := fixedEmbedder{}.GenerateEmbedding(context.Background(), "", "I live in Kyoto.")
	if err != nil {
		t.Fatalf("GenerateEmbedding: %v", err)
	}
	if err := vectorStore.Insert(&memory.VectorRecord{
		SourceType:     memory.SourceTypeMemoryFact,
		SourceID:       "conv-same",
		ConversationID: "conv-same",
		Text:           "I live in Kyoto.",
		Embedding:      vec,
		Classification: "unclassified",
	}); err != nil {
		t.Fatalf("Insert: %v", err)
	}

	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:             NoAuthConfig(),
		Backend:          mock,
		VectorStore:      vectorStore,
		EmbeddingService: embedSvc,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	reqBody, _ := json.Marshal(map[string]any{
		"model":           "qwen2.5:7b",
		"stream":          false,
		"conversation_id": "conv-same",
		"messages": []map[string]string{
			{"role": "user", "content": "Where do I live?"},
		},
	})
	rec := httptest.NewRecorder()
	httpReq := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(reqBody))
	httpReq.Header.Set("Content-Type", "application/json")
	srv.router.ServeHTTP(rec, httpReq)

	if rec.Code != http.StatusOK {
		t.Fatalf("POST /v1/chat/completions returned %d: %s", rec.Code, rec.Body.String())
	}
	var parsed map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &parsed); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if memUsed, present := parsed["memory_used"]; present && memUsed != nil {
		t.Errorf("same-conversation memory was injected (%v), want omitted", memUsed)
	}
}
