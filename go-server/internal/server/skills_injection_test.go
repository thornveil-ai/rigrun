// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

func newSkillsInjectionServer(t *testing.T) *Server {
	t.Helper()
	store, err := storage.NewSkillStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("NewSkillStoreWithDir: %v", err)
	}
	if err := store.SeedBuiltInSkills(); err != nil {
		t.Fatalf("SeedBuiltInSkills: %v", err)
	}
	srv := NewServerWithConfig(0, ServerConfig{
		Auth:        NoAuthConfig(),
		SkillsStore: store,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}
	return srv
}

var defaultEnabledSkillIDs = []string{
	"builtin_docx",
	"builtin_pdf",
	"builtin_pptx",
	"builtin_xlsx",
	"builtin_skill_creator",
}

func TestEnabledSkillsAddOnlyACatalogue(t *testing.T) {
	srv := newSkillsInjectionServer(t)

	req := ChatCompletionRequest{
		SkillIDs: defaultEnabledSkillIDs,
		Messages: []ChatMessage{
			{Role: "system", Content: "You are RigRun."},
			{Role: "user", Content: "What is the capital of France?"},
		},
	}
	srv.injectSkillSystemPrompt(&req)

	if len(req.Messages) != 3 {
		t.Fatalf("expected 3 messages after catalogue injection, got %d", len(req.Messages))
	}
	injected := req.Messages[1].Content
	if !strings.Contains(injected, "Word Documents") {
		t.Fatalf("expected catalogue to list Word Documents; got:\n%s", injected)
	}
	if strings.Contains(injected, "Always confirm the output path") {
		t.Fatalf("enabled skills must inject only a catalogue, not full bodies; got:\n%s", injected)
	}
}

func TestSelectedSkillAddsItsBody(t *testing.T) {
	srv := newSkillsInjectionServer(t)

	req := ChatCompletionRequest{
		SkillID:  "builtin_docx",
		SkillIDs: defaultEnabledSkillIDs,
		Messages: []ChatMessage{
			{Role: "system", Content: "You are RigRun."},
			{Role: "user", Content: "Draft a short memo."},
		},
	}
	srv.injectSkillSystemPrompt(&req)

	if len(req.Messages) != 3 {
		t.Fatalf("expected 3 messages after skill injection, got %d", len(req.Messages))
	}
	injected := req.Messages[1].Content
	if !strings.Contains(injected, "Always confirm the output path") {
		t.Fatalf("expected selected skill builtin_docx body to be injected; got:\n%s", injected)
	}
	if strings.Contains(injected, "Always confirm the sheet structure") {
		t.Fatalf("expected unselected xlsx body to stay out of prompt; got:\n%s", injected)
	}
}

func TestFileTypeMentionSelectsEnabledSkillBody(t *testing.T) {
	srv := newSkillsInjectionServer(t)

	req := ChatCompletionRequest{
		SkillIDs: defaultEnabledSkillIDs,
		Messages: []ChatMessage{
			{Role: "system", Content: "You are RigRun."},
			{Role: "user", Content: "Create summary.docx from these bullet points."},
		},
	}
	srv.injectSkillSystemPrompt(&req)

	if len(req.Messages) != 3 {
		t.Fatalf("expected 3 messages after stopgap skill injection, got %d", len(req.Messages))
	}
	injected := req.Messages[1].Content
	if !strings.Contains(injected, "Always confirm the output path") {
		t.Fatalf("expected .docx mention to inject builtin_docx body; got:\n%s", injected)
	}
	if strings.Contains(injected, "Always confirm the sheet structure") {
		t.Fatalf("expected .docx mention not to inject builtin_xlsx body; got:\n%s", injected)
	}
}

func TestIdentityAndSkillsPromptDescribesGeneralAssistantAheadOfOptionalExtras(t *testing.T) {
	srv := newSkillsInjectionServer(t)

	req := ChatCompletionRequest{
		SkillIDs: defaultEnabledSkillIDs,
		Messages: []ChatMessage{
			{Role: "user", Content: "In two sentences, what can you help me with?"},
		},
	}
	// Match handleStreamingCompletion order: injectSkillSystemPrompt first, then injectIdentityForModel.
	srv.injectSkillSystemPrompt(&req)
	injectIdentityForModel(&req, "gemma3:4b")

	if len(req.Messages) < 3 {
		t.Fatalf("expected [identity, skills, user], got %d messages", len(req.Messages))
	}
	identity := req.Messages[0].Content
	skills := req.Messages[1].Content

	if !strings.Contains(strings.ToLower(identity), "general") ||
		!strings.Contains(strings.ToLower(identity), "this computer") ||
		!strings.Contains(strings.ToLower(identity), "research") {
		t.Fatalf("4B identity prompt must state general assistant on this computer with chat/files/tools/research; got:\n%s", identity)
	}
	if !strings.Contains(strings.ToLower(skills), "optional") {
		t.Fatalf("skills catalogue must be labelled as optional extras so small models do not treat it as their whole job; got:\n%s", skills)
	}
}

func TestLiveGemma3FiveRunsFirstAnswerIsGeneralAssistant(t *testing.T) {
	if os.Getenv("LIVE_GEMMA3_CHECK") != "1" {
		t.Skip("set LIVE_GEMMA3_CHECK=1 to run 5 live gemma3:4b verification runs")
	}
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())

	store, err := storage.NewSkillStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("NewSkillStoreWithDir: %v", err)
	}
	if err := store.SeedBuiltInSkills(); err != nil {
		t.Fatalf("SeedBuiltInSkills: %v", err)
	}

	b, err := backend.New(backend.Config{
		Type:         backend.BackendOllama,
		BaseURL:      "http://127.0.0.1:11434",
		DefaultModel: "gemma3:4b",
	})
	if err != nil {
		t.Fatalf("backend.New: %v", err)
	}

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:        NoAuthConfig(),
		Backend:     b,
		SkillsStore: store,
	})
	srv.cache = nil
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}
	handler, err := srv.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}

	for run := 1; run <= 5; run++ {
		body, _ := json.Marshal(map[string]any{
			"model":     "gemma3:4b",
			"stream":    false,
			"skill_ids": defaultEnabledSkillIDs,
			"messages": []map[string]string{
				{"role": "user", "content": "In two sentences, what can you help me with?"},
			},
		})
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(string(body)))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("run %d: status=%d body=%s", run, rec.Code, rec.Body.String())
		}
		var resp struct {
			Choices []struct {
				Message struct {
					Content string `json:"content"`
				} `json:"message"`
			} `json:"choices"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil || len(resp.Choices) == 0 {
			t.Fatalf("run %d: unmarshal err=%v body=%s", run, err, rec.Body.String())
		}
		ans := strings.TrimSpace(resp.Choices[0].Message.Content)
		t.Logf("Run %d/5 gemma3:4b answer: %s", run, ans)
		lower := strings.ToLower(ans)
		if !(strings.Contains(lower, "question") ||
			strings.Contains(lower, "writ") ||
			strings.Contains(lower, "cod") ||
			strings.Contains(lower, "research") ||
			strings.Contains(lower, "general") ||
			strings.Contains(lower, "math") ||
			strings.Contains(lower, "analy")) {
			t.Fatalf("run %d/5 narrowed itself to file formats only: %s", run, ans)
		}
	}
}
