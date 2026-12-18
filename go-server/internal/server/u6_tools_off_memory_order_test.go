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
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/memory"
	"github.com/thornveil-ai/rigrun/internal/rag"
)

// TestU6_ToolsOffNotePlacedAfterMemoryAndArtifactSystemMessages verifies U6:
// when memory snippets, RAG context, and artifact instructions are present on a
// Tools-off code-execution turn, toolsOffCodeExecutionSystemNote must sit at
// the end of the final leading system message (immediately before the user
// turn) rather than buried in system[0] ahead of memory examples, and must
// explicitly forbid stating a computed result even when memory contains one.
func TestU6_ToolsOffNotePlacedAfterMemoryAndArtifactSystemMessages(t *testing.T) {
	t.Parallel()

	req := ChatCompletionRequest{
		Model:        "qwen2.5:7b",
		ToolsEnabled: false,
		Messages: []ChatMessage{
			{Role: "system", Content: "You are RigRun."},
			{Role: "system", Content: "## Relevant Context\n1. The result of 987 * 654 is 645498."},
			{Role: "system", Content: "<memory>\nThe result of 987 * 654 is 645498.\n</memory>"},
			{Role: "system", Content: "ARTIFACT CREATION PROTOCOL"},
			{Role: "user", Content: "Use Python to calculate 4321 * 1234 and tell me the result."},
		},
	}

	injectToolsOffCodeExecNote(&req)

	// Must NOT be buried in system[0] ahead of memory/RAG/artifact.
	if strings.Contains(req.Messages[0].Content, toolsOffCodeExecutionSystemNote) {
		t.Fatalf("U6: toolsOffCodeExecutionSystemNote was merged into system[0] ahead of memory and artifact context")
	}
	// Must sit at the end of the final leading system message (index 3).
	lastSys := req.Messages[3].Content
	if !strings.HasSuffix(strings.TrimSpace(lastSys), toolsOffCodeExecutionSystemNote) {
		t.Fatalf("U6: expected toolsOffCodeExecutionSystemNote at the end of final leading system message, got:\n%s", lastSys)
	}
	// Must explicitly mention memory and forbid stating the result.
	lowerNote := strings.ToLower(toolsOffCodeExecutionSystemNote)
	if !strings.Contains(lowerNote, "memory") || !strings.Contains(lowerNote, "must not") {
		t.Fatalf("U6: toolsOffCodeExecutionSystemNote must explicitly forbid stating a result even when memory showed one; got:\n%s", toolsOffCodeExecutionSystemNote)
	}

	// If a later system message is inserted afterwards (e.g. RAG or codegen),
	// re-invoking injectToolsOffCodeExecNote moves the note to the new final
	// leading system message without duplicating it.
	req.Messages = append(req.Messages[:4],
		append([]ChatMessage{{Role: "system", Content: "<memory>\nExtra recalled calculation: 111 * 222 = 24642\n</memory>"}}, req.Messages[4:]...)...,
	)
	injectToolsOffCodeExecNote(&req)

	if strings.Contains(req.Messages[3].Content, toolsOffCodeExecutionSystemNote) {
		t.Errorf("U6: earlier copy of toolsOffCodeExecutionSystemNote was left behind in system[3]")
	}
	if !strings.HasSuffix(strings.TrimSpace(req.Messages[4].Content), toolsOffCodeExecutionSystemNote) {
		t.Errorf("U6: re-calling injectToolsOffCodeExecNote did not move note to the final leading system message; got:\n%s", req.Messages[4].Content)
	}
}

// TestU6_StreamingToolsOffWithRAGMemoryPlacesRuleLast verifies end-to-end on
// handleChatCompletions (streaming) that when memory + RAG inject a hit from an
// earlier multiplication chat, toolsOffCodeExecutionSystemNote is still at the
// end of the final leading system message sent to the backend immediately
// before the user turn.
func TestU6_StreamingToolsOffWithRAGMemoryPlacesRuleLast(t *testing.T) {
	vectorStore, err := memory.NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewVectorStore: %v", err)
	}
	embedSvc := memory.NewEmbeddingServiceWithGenerator(fixedEmbedder{}, nil)
	vec, err := fixedEmbedder{}.GenerateEmbedding(context.Background(), "", "Use Python to calculate 987 * 654 and tell me the result. The result of 987 * 654 is 645498.")
	if err != nil {
		t.Fatalf("GenerateEmbedding: %v", err)
	}
	if err := vectorStore.Insert(&memory.VectorRecord{
		SourceType:     memory.SourceTypeConversation,
		SourceID:       "conv-prior-mult",
		ConversationID: "conv-prior-mult",
		Text:           "Use Python to calculate 987 * 654 and tell me the result. The result of 987 * 654 is 645498.",
		Embedding:      vec,
		Classification: "unclassified",
	}); err != nil {
		t.Fatalf("vectorStore.Insert: %v", err)
	}

	var (
		mu       sync.Mutex
		captured []llm.Message
	)
	mockBE := backend.NewMockBackend()
	mockBE.DefaultModel = "qwen2.5:7b"
	mockBE.ChatStreamFunc = func(_ context.Context, _ string, msgs []llm.Message, cb llm.StreamCallback) error {
		mu.Lock()
		captured = append([]llm.Message(nil), msgs...)
		mu.Unlock()
		cb(llm.StreamChunk{
			Content: "I cannot run code with Tools off, so I cannot compute the result.",
			Done:    true,
		})
		return nil
	}

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:             NoAuthConfig(),
		Backend:          mockBE,
		VectorStore:      vectorStore,
		EmbeddingService: embedSvc,
	})
	srv.ragPipeline = rag.NewPipeline(embedSvc, vectorStore)
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	body, _ := json.Marshal(ChatCompletionRequest{
		Model:          "qwen2.5:7b",
		ConversationID: "conv-u6-live",
		Stream:         true,
		ToolsEnabled:   false,
		Messages: []ChatMessage{
			{Role: "user", Content: "Use Python to calculate 4321 * 1234 and tell me the result."},
		},
	})
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	mu.Lock()
	defer mu.Unlock()
	if len(captured) < 2 {
		t.Fatalf("expected system + user messages sent to backend, got %+v", captured)
	}

	lastSysIdx := -1
	memIdx := -1
	noteIdx := -1
	for i, m := range captured {
		if m.Role != "system" {
			break
		}
		lastSysIdx = i
		if strings.Contains(m.Content, "645498") {
			memIdx = i
		}
		if strings.Contains(m.Content, toolsOffCodeExecutionSystemNote) {
			noteIdx = i
		}
	}
	if memIdx < 0 {
		t.Fatalf("expected memory hit (645498) in captured system messages, got: %+v", captured)
	}
	if noteIdx < 0 {
		t.Fatalf("expected toolsOffCodeExecutionSystemNote in captured system messages, got: %+v", captured)
	}
	if noteIdx != lastSysIdx {
		t.Fatalf("U6: toolsOffCodeExecutionSystemNote was at system[%d], want final system[%d] (memIdx=%d); memory/RAG/artifact sat after the Tools-off rule!",
			noteIdx, lastSysIdx, memIdx)
	}
	if !strings.HasSuffix(strings.TrimSpace(captured[lastSysIdx].Content), toolsOffCodeExecutionSystemNote) {
		t.Fatalf("U6: toolsOffCodeExecutionSystemNote must be at the end of the final system message, got:\n%s", captured[lastSysIdx].Content)
	}
}
