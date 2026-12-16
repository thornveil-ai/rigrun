// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

func TestT5_AttachedFileQuestionDoesNotTriggerArtifactProtocol(t *testing.T) {
	// 1. Direct gate checks on user prompts accompanied by an attached text file.
	attachedQAPrompts := []string{
		"What are the codeword and venue?",
		"What are the codeword and venue in the attached file?",
		"What is the codeword in notes.txt?",
		"Read the attached file and tell me the codeword and venue.",
	}
	for _, prompt := range attachedQAPrompts {
		if want, reason := artifactTurnWantsProtocolForQuery(prompt, false, true); want {
			t.Errorf("artifactTurnWantsProtocolForQuery(%q, hasFiles=true) = true (%s), want false for plain file-reading Q&A", prompt, reason)
		}
	}

	// Positive control: asking to produce a deliverable from an attached file
	// must STILL inject the artifact protocol.
	if want, reason := artifactTurnWantsProtocolForQuery("Turn the attached notes into a single-page HTML summary", false, true); !want {
		t.Errorf("deliverable request with attached file returned false (%s), want true", reason)
	}

	// 2. End-to-end streaming check: prepended "=== Attached file: notes.txt ==="
	// header inside req.Messages must NEVER cause handleStreamingCompletion to
	// inject the artifact protocol on a plain question.
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())

	var logBuf bytes.Buffer
	origOut := log.Writer()
	origFlags := log.Flags()
	log.SetOutput(&logBuf)
	log.SetFlags(0)
	t.Cleanup(func() {
		log.SetOutput(origOut)
		log.SetFlags(origFlags)
	})

	var mu sync.Mutex
	var seenMessages []llm.Message
	mock := backend.NewMockBackend()
	mock.DefaultModel = "gemma3:4b"
	mock.ChatStreamFunc = func(_ context.Context, _ string, messages []llm.Message, cb llm.StreamCallback) error {
		mu.Lock()
		seenMessages = append([]llm.Message(nil), messages...)
		mu.Unlock()
		cb(llm.StreamChunk{Content: "Codeword: Falcon. Venue: Pier 7.", Done: true})
		return nil
	}

	srv := NewServerWithConfig(0, ServerConfig{Backend: mock})

	// Simulate the post-attachment message shape if an upstream caller already
	// prepended "=== Attached file: notes.txt ===" directly.
	body := map[string]any{
		"model":           "auto",
		"conversation_id": "conv_t5_notes",
		"stream":          true,
		"messages": []map[string]string{
			{
				"role":    "user",
				"content": "=== Attached file: notes.txt ===\nCodeword: Falcon\nVenue: Pier 7\n\nWhat are the codeword and venue?",
			},
		},
	}
	raw, _ := json.Marshal(body)
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.handleChatCompletions(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	if strings.Contains(logBuf.String(), "ARTIFACT_PROMPT | injected=true") {
		t.Fatalf("attached-file question unexpectedly injected artifact prompt:\n%s", logBuf.String())
	}
	mu.Lock()
	defer mu.Unlock()
	for _, m := range seenMessages {
		if m.Role == "system" && strings.Contains(m.Content, `<artifact v="1"`) {
			t.Fatalf("system prompt unexpectedly carried artifact protocol on attached-file Q&A turn")
		}
	}
}

func TestT5_AttachedFileDeliverableRequestTriggersArtifactProtocol(t *testing.T) {
	want, reason := artifactTurnWantsProtocolForQuery(
		"Turn the attached notes into a single-page HTML summary",
		false,
		true,
	)
	if !want {
		t.Fatalf("deliverable request with attached file returned false (%s), want true", reason)
	}
}
