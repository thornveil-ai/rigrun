// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/memory"
)

func TestMemorySearchEnrichesResultsWithConversationTitles(t *testing.T) {
	vectorStore, err := memory.NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewVectorStore: %v", err)
	}

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:             NoAuthConfig(),
		VectorStore:      vectorStore,
		EmbeddingService: memory.NewEmbeddingServiceWithGenerator(p3_88Embedder{}, nil),
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	chatStore, err := chat.NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("NewChatStoreWithDir: %v", err)
	}
	srv.chatService = chat.NewService(chatStore)

	createConv := func(title string) string {
		t.Helper()
		b, _ := json.Marshal(map[string]any{"summary": title, "model": "local"})
		req := httptest.NewRequest(http.MethodPost, "/v1/conversations", bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		srv.router.ServeHTTP(w, req)
		if w.Code != http.StatusOK && w.Code != http.StatusCreated {
			t.Fatalf("POST /v1/conversations = %d: %s", w.Code, w.Body.String())
		}
		var out struct {
			ID string `json:"id"`
		}
		if err := json.NewDecoder(w.Body).Decode(&out); err != nil {
			t.Fatalf("decode conversation: %v", err)
		}
		return out.ID
	}

	convA := createConv("Mount Fuji Height Measurement")
	convB := createConv("Volcanic Peaks of Honshu")

	now := time.Date(2026, 11, 16, 18, 0, 0, 0, time.UTC)
	for i, rec := range []*memory.VectorRecord{
		{
			ID:             "fact-fuji-1",
			SourceType:     memory.SourceTypeMemoryFact,
			SourceID:       convA,
			ConversationID: convA,
			Text:           "Mount Fuji stands 3,776.24 meters tall.",
			Embedding:      p3_88Vector(),
			Classification: "unclassified",
			CreatedAt:      now,
			Metadata:       map[string]string{"source": "write_back"},
		},
		{
			ID:             "fact-fuji-2",
			SourceType:     memory.SourceTypeMemoryFact,
			SourceID:       convB,
			ConversationID: convB,
			Text:           "Honshu's highest summit is Mount Fuji.",
			Embedding:      p3_88Vector(),
			Classification: "unclassified",
			CreatedAt:      now.Add(time.Minute),
			Metadata:       map[string]string{"source": "write_back"},
		},
	} {
		if err := vectorStore.Insert(rec); err != nil {
			t.Fatalf("Insert %d: %v", i, err)
		}
	}

	body, err := json.Marshal(MemorySearchRequest{
		Query:          "tallest mountain in Japan",
		Classification: "UNCLASSIFIED",
		MinSimilarity:  0.1,
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/api/v1/memory/search", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/memory/search = %d, want 200; body: %s", w.Code, w.Body.String())
	}

	var resp MemorySearchResponse
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(resp.Results) != 2 {
		t.Fatalf("got %d results, want 2", len(resp.Results))
	}

	wantTitles := map[string]string{
		convA: "Mount Fuji Height Measurement",
		convB: "Volcanic Peaks of Honshu",
	}
	for _, r := range resp.Results {
		want := wantTitles[r.ConversationID]
		if r.Metadata["title"] != want || r.Metadata["conversationTitle"] != want {
			t.Errorf("result %s (conv=%s) metadata=%v; want title & conversationTitle = %q",
				r.ID, r.ConversationID, r.Metadata, want)
		}
	}
}
