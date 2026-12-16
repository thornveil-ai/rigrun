// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// stubPlanBackend is a minimal backend whose Chat returns a canned answer.
type stubPlanBackend struct {
	reply string
	err   error
}

func (b *stubPlanBackend) Chat(_ context.Context, _ string, _ []llm.Message) (*llm.ChatResponse, error) {
	if b.err != nil {
		return nil, b.err
	}
	return &llm.ChatResponse{Message: llm.Message{Role: "assistant", Content: b.reply}}, nil
}

// A server that has a backend must produce a controller instead of 503. This
// is the regression: Config.CodeModeController was never populated by anything
// in the production path, so every Code Mode endpoint was dead at runtime while
// the feature appeared in the UI.
func TestCodeModeControllerIsBuiltWhenABackendExists(t *testing.T) {
	t.Parallel()

	s := NewServer(0)
	w := httptest.NewRecorder()

	ctrl := s.getCodeModeController(w)
	if ctrl == nil {
		t.Fatalf("no controller built despite a backend being present; status=%d body=%s",
			w.Code, w.Body.String())
	}
	if w.Code != 200 && w.Code != 0 {
		t.Errorf("unexpected error status %d: %s", w.Code, w.Body.String())
	}
}

// Built once and reused, so state (current plan, history) survives across
// requests instead of resetting on every call.
func TestCodeModeControllerIsMemoized(t *testing.T) {
	t.Parallel()

	s := NewServer(0)
	a := s.getCodeModeController(httptest.NewRecorder())
	b := s.getCodeModeController(httptest.NewRecorder())

	if a == nil || b == nil {
		t.Fatal("controller not built")
	}
	if a != b {
		t.Error("a new controller was built per request; plan state would reset each call")
	}
}

// The adapter must return the model's text.
func TestBackendPlanClientReturnsCompletion(t *testing.T) {
	t.Parallel()

	c := &backendPlanClient{b: &stubPlanBackend{reply: "  step one  "}, model: "m"}
	got, err := c.GenerateCompletion(context.Background(), "plan this")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != "step one" {
		t.Errorf("got %q, want %q", got, "step one")
	}
}

// An empty completion is a failure, not an empty plan. Returning "" would let
// the caller proceed with zero steps and report success.
func TestBackendPlanClientTreatsEmptyCompletionAsFailure(t *testing.T) {
	t.Parallel()

	for _, reply := range []string{"", "   ", "\n\t"} {
		c := &backendPlanClient{b: &stubPlanBackend{reply: reply}, model: "m"}
		if _, err := c.GenerateCompletion(context.Background(), "plan"); err == nil {
			t.Errorf("empty completion %q was reported as success", reply)
		}
	}
}

// A backend error must surface, not be swallowed into an empty plan.
func TestBackendPlanClientPropagatesBackendErrors(t *testing.T) {
	t.Parallel()

	c := &backendPlanClient{b: &stubPlanBackend{err: errors.New("connection refused")}, model: "m"}
	_, err := c.GenerateCompletion(context.Background(), "plan")
	if err == nil {
		t.Fatal("backend failure reported as success")
	}
	if !strings.Contains(err.Error(), "connection refused") {
		t.Errorf("underlying cause lost: %v", err)
	}
}

// No backend means no controller — the one case 503 is honest.
func TestNoBackendYieldsNoController(t *testing.T) {
	t.Parallel()

	// P0-364: the constructor now also returns the board the live tool-approval
	// question is published on. Both must be nil when there is no controller —
	// a board with no controller behind it is a question nobody can answer.
	if ctrl, board := newCodeModeControllerFor(nil, "model", nil, nil); ctrl != nil || board != nil {
		t.Error("built a controller with no backend")
	}
	if ctrl, board := newCodeModeControllerFor(&stubPlanBackend{}, "", nil, nil); ctrl != nil || board != nil {
		t.Error("built a controller with no model")
	}
}
