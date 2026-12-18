// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/httputil"
)

// testArtifactUser matches what getUserID returns for an unauthenticated
// test request.
const testArtifactUser = httputil.Unauthenticated

// setupArtifactVersionServer builds a server with a real chat service backed by
// a temp directory, plus an empty conversation to stream artifacts into.
func setupArtifactVersionServer(t *testing.T) (*Server, string) {
	t.Helper()

	chatDir := filepath.Join(t.TempDir(), "chat")
	chatStore, err := chat.NewChatStoreWithDir(chatDir)
	if err != nil {
		t.Fatalf("chat store: %v", err)
	}

	s := NewServer(0)
	s.chatService = chat.NewService(chatStore)

	now := time.Now()
	// Requests run as "anonymous"; the conversation must be owned by the same
	// user or every save is refused with access denied.
	conv := &chat.Conversation{
		ID:             "conv_artver1",
		UserID:         testArtifactUser,
		Title:          "Artifact versioning",
		Model:          "test-model",
		Classification: "unclassified",
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	if err := chatStore.SaveConversation(conv, nil); err != nil {
		t.Fatalf("save conversation: %v", err)
	}
	return s, conv.ID
}

// artifactBlock renders one well-formed artifact emission.
func artifactBlock(id, nonce, lang, path, title, body string) string {
	open := `<artifact v="1" id="` + id + `" nonce="` + nonce + `" type="code" language="` + lang + `"`
	if path != "" {
		open += ` path="` + path + `"`
	}
	open += ` title="` + title + `">`
	return open + "\n" + body + "\n" + `</artifact id="` + id + `">` + "\n"
}

// streamTurn runs one model turn through the artifact pipeline.
func streamTurn(t *testing.T, s *Server, convID, nonce, content string) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	r := httptest.NewRequest("POST", "/v1/chat/completions", nil)
	s.processArtifactBlocks(w, w, content, r, convID, nonce)
	return w
}

// Re-emitting the same file must produce version 2 of one artifact, not a
// second artifact. Before this, every persist called NewArtifact followed by a
// single AddVersion, so the version counter was pinned at 1 forever and asking
// for a change left two near-identical artifacts side by side.
func TestReemittingSamePathCreatesNewVersion(t *testing.T) {
	t.Parallel()

	s, convID := setupArtifactVersionServer(t)
	const nonce = "noncev1"

	streamTurn(t, s, convID, nonce, artifactBlock(
		"art_first0001", nonce, "go", "cmd/server/main.go", "Entrypoint",
		"package main\n\nfunc main() {}\n"))

	// A later turn revises the same file — a fresh model-minted id, same path.
	streamTurn(t, s, convID, nonce, artifactBlock(
		"art_second002", nonce, "go", "cmd/server/main.go", "Entrypoint",
		"package main\n\nfunc main() { serve() }\n"))

	arts, err := s.chatService.GetConversationArtifacts(testArtifactUser, convID)
	if err != nil {
		t.Fatalf("list artifacts: %v", err)
	}

	if len(arts) != 1 {
		var paths []string
		for _, a := range arts {
			paths = append(paths, a.ID+":"+a.Path)
		}
		t.Fatalf("expected 1 artifact with 2 versions, got %d: %v", len(arts), paths)
	}
	a := arts[0]
	if a.CurrentVersion != 2 {
		t.Errorf("CurrentVersion = %d, want 2", a.CurrentVersion)
	}
	if len(a.Versions) != 2 {
		t.Fatalf("len(Versions) = %d, want 2", len(a.Versions))
	}
	if !strings.Contains(a.Versions[0].Content, "func main() {}") {
		t.Errorf("v1 content wrong: %q", a.Versions[0].Content)
	}
	if !strings.Contains(a.Versions[1].Content, "serve()") {
		t.Errorf("v2 content wrong: %q", a.Versions[1].Content)
	}
}

// Distinct files must stay distinct. Path-based identity must not collapse a
// multi-file project into one artifact.
func TestDifferentPathsStayDistinctArtifacts(t *testing.T) {
	t.Parallel()

	s, convID := setupArtifactVersionServer(t)
	const nonce = "noncev1"

	turn := artifactBlock("art_maingo001", nonce, "go", "cmd/server/main.go", "Entrypoint", "package main\n") +
		"Some prose between the files.\n" +
		artifactBlock("art_storego01", nonce, "go", "internal/store/user.go", "Store", "package store\n") +
		artifactBlock("art_gomod0001", nonce, "", "go.mod", "Manifest", "module example.com/app\n")

	streamTurn(t, s, convID, nonce, turn)

	arts, err := s.chatService.GetConversationArtifacts(testArtifactUser, convID)
	if err != nil {
		t.Fatalf("list artifacts: %v", err)
	}
	if len(arts) != 3 {
		t.Fatalf("expected 3 artifacts, got %d", len(arts))
	}

	seen := map[string]bool{}
	for _, a := range arts {
		seen[a.Path] = true
		if a.CurrentVersion != 1 {
			t.Errorf("%s: CurrentVersion = %d, want 1", a.Path, a.CurrentVersion)
		}
	}
	for _, want := range []string{"cmd/server/main.go", "internal/store/user.go", "go.mod"} {
		if !seen[want] {
			t.Errorf("missing artifact for path %q", want)
		}
	}
}

// A revision must reuse the existing artifact's id in its SSE events, so the
// UI updates the artifact already on screen instead of opening a second copy.
func TestRevisionReusesTheExistingArtifactIDOverSSE(t *testing.T) {
	t.Parallel()

	s, convID := setupArtifactVersionServer(t)
	const nonce = "noncev1"

	streamTurn(t, s, convID, nonce, artifactBlock(
		"art_orig00001", nonce, "go", "main.go", "Main", "package main\n"))

	w := streamTurn(t, s, convID, nonce, artifactBlock(
		"art_brandnew1", nonce, "go", "main.go", "Main", "package main // v2\n"))

	body := w.Body.String()
	if !strings.Contains(body, "art_orig00001") {
		t.Errorf("SSE did not reuse the original artifact id; body:\n%s", body)
	}
	if strings.Contains(body, "art_brandnew1") {
		t.Errorf("SSE leaked the model's fresh id for a revision; body:\n%s", body)
	}
	// The stop event must carry the real version, not a hardcoded 1.
	if !strings.Contains(body, `"version":2`) {
		t.Errorf("artifact_stop did not report version 2; body:\n%s", body)
	}
}

// A pathless snippet has no cross-turn identity and must not be merged into
// whatever came before it.
func TestPathlessSnippetsDoNotMerge(t *testing.T) {
	t.Parallel()

	s, convID := setupArtifactVersionServer(t)
	const nonce = "noncev1"

	streamTurn(t, s, convID, nonce, artifactBlock(
		"art_snip00001", nonce, "python", "", "Snippet", "x = 1\n"))
	streamTurn(t, s, convID, nonce, artifactBlock(
		"art_snip00002", nonce, "python", "", "Snippet", "y = 2\n"))

	arts, err := s.chatService.GetConversationArtifacts(testArtifactUser, convID)
	if err != nil {
		t.Fatalf("list artifacts: %v", err)
	}
	if len(arts) != 2 {
		t.Fatalf("pathless snippets merged: expected 2 artifacts, got %d", len(arts))
	}
}

// Explicit id reuse is a stronger statement of intent than a matching path and
// must also version.
func TestExplicitIDReuseCreatesNewVersion(t *testing.T) {
	t.Parallel()

	s, convID := setupArtifactVersionServer(t)
	const nonce = "noncev1"

	streamTurn(t, s, convID, nonce, artifactBlock(
		"art_stable001", nonce, "python", "", "Thing", "x = 1\n"))
	streamTurn(t, s, convID, nonce, artifactBlock(
		"art_stable001", nonce, "python", "", "Thing", "x = 2\n"))

	arts, err := s.chatService.GetConversationArtifacts(testArtifactUser, convID)
	if err != nil {
		t.Fatalf("list artifacts: %v", err)
	}
	if len(arts) != 1 {
		t.Fatalf("expected 1 artifact, got %d", len(arts))
	}
	if arts[0].CurrentVersion != 2 {
		t.Errorf("CurrentVersion = %d, want 2", arts[0].CurrentVersion)
	}
}

// The system prompt must tell the model how to revise, or nothing above ever
// triggers: a model that invents "main_v2.go" produces two files, not two
// versions.
func TestArtifactSystemPromptExplainsRevision(t *testing.T) {
	t.Parallel()

	prompt := buildArtifactSystemPrompt("abc123")
	for _, want := range []string{"SAME path", "next version"} {
		if !strings.Contains(prompt, want) {
			t.Errorf("system prompt no longer explains revision (missing %q)", want)
		}
	}
}
