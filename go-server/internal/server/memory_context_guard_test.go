// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/memory"
)

// The fixed "Continue" text, recalled into a later conversation, reads as an
// instruction to resume an old answer. It is removed from recalled snippets,
// in both its original and its current wording.
func TestStripContinueBoilerplate(t *testing.T) {
	cases := []struct{ name, in, want string }{
		{"original wording",
			"The gain is K. Continue your previous answer from exactly where it stopped. Do not repeat anything you already wrote and do not start over. Then P is updated.",
			"The gain is K.  Then P is updated."},
		{"current wording",
			"Continue your previous answer from exactly where it stopped. Do not repeat anything you already wrote and do not start over. If it stopped inside a fenced code block, first reopen that block with the same opening fence and language tag, then carry on from there.",
			""},
		{"prefix alone",
			"Continue your previous answer from exactly where it stopped.",
			""},
		{"ordinary text untouched",
			"Please continue the story about Kyoto.",
			"Please continue the story about Kyoto."},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := stripContinueBoilerplate(c.in); got != c.want {
				t.Fatalf("\n got:  %q\n want: %q", got, c.want)
			}
		})
	}
}

// Recalled snippets are framed as background, and a snippet that was only the
// "Continue" text is not injected at all.
func TestInjectedMemoryIsFramedAsBackground(t *testing.T) {
	vectorStore, err := memory.NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewVectorStore: %v", err)
	}
	embedSvc := memory.NewEmbeddingServiceWithGenerator(fixedEmbedder{}, nil)
	for _, text := range []string{
		"The Kalman gain is K_k = P H^T S^-1.",
		artifactContinuePromptPrefix + " Do not repeat anything you already wrote and do not start over.",
	} {
		vec, err := fixedEmbedder{}.GenerateEmbedding(context.Background(), "", text)
		if err != nil {
			t.Fatalf("GenerateEmbedding: %v", err)
		}
		if err := vectorStore.Insert(&memory.VectorRecord{
			SourceType:     memory.SourceTypeMemoryFact,
			SourceID:       "conv-old",
			ConversationID: "conv-old",
			Text:           text,
			Embedding:      vec,
			Classification: "unclassified",
		}); err != nil {
			t.Fatalf("Insert: %v", err)
		}
	}

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:             NoAuthConfig(),
		VectorStore:      vectorStore,
		EmbeddingService: embedSvc,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	req := &ChatCompletionRequest{
		ConversationID: "conv-new",
		Messages:       []ChatMessage{{Role: "user", Content: "Explain the Kalman filter."}},
	}
	if info := srv.injectMemoryContext(context.Background(), req, ""); info == nil {
		t.Fatal("nothing was injected; the framing was not checked")
	}
	injected := req.Messages[0]
	if injected.Role != "system" {
		t.Fatalf("first message role = %q, want system", injected.Role)
	}
	if !strings.Contains(injected.Content, memoryContextGuard) {
		t.Errorf("recalled snippets are not framed as background:\n%s", injected.Content)
	}
	if strings.Contains(injected.Content, artifactContinuePromptPrefix) {
		t.Errorf("the Continue text was recalled into a new conversation:\n%s", injected.Content)
	}
	if !strings.Contains(injected.Content, "Kalman gain") {
		t.Errorf("the real snippet was lost:\n%s", injected.Content)
	}
}
