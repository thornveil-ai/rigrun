// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/plan"
)

// P3-65 — A SLASH COMMAND IS GATED, OR IT IS NOT INTERCEPTED.
//
// `POST /v1/conversations/{id}/messages` used to sniff the message text for
// `/code ...` and, on a match, drive the process-wide CodeModeController
// instead of storing the message. The row's stated resolution is "either a
// real command with ownership and gating, or it is not intercepted at all".
//
// This file pins the half that was taken, and the reason it was taken, in a
// way that fails if the intercept ever comes back:
//
//  1. THE SCOPE BYPASS. `POST /v1/code/mode` is registered behind
//     `toolScope` = `RequireScopeOrAdmin("tools")`. The messages route is
//     registered with a bare `s.route(...)`. An intercept on the messages
//     route therefore reaches Toggle / SubmitTask / HandleAction without the
//     scope gate that the code-mode route exists to enforce. Asserted by
//     reading setupRoutes' own registration lines, so the claim expires
//     loudly if either registration changes.
//  2. THE BEHAVIOUR. A `/code ...` message is stored verbatim and returned as
//     a Message, and the controller is untouched.
//
// WHAT THIS TEST CANNOT ASSERT, stated rather than implied: it does not prove
// the scope middleware would have rejected any particular token, because
// `s.route` installs no middleware to run. That is exactly the point — there
// was nothing there to reject anything.

func setupP365Server(t *testing.T) (*Server, string) {
	t.Helper()

	chatDir := filepath.Join(t.TempDir(), "chat")
	chatStore, err := chat.NewChatStoreWithDir(chatDir)
	if err != nil {
		t.Fatalf("chat store: %v", err)
	}

	s := NewServer(0)
	s.chatService = chat.NewService(chatStore)

	// A real, idle controller. If the intercept returns, it has something to
	// drive — without one the handler would answer "controller not configured"
	// and this test would pass for the wrong reason.
	s.mu.Lock()
	s.codeModeController = plan.NewCodeModeController(plan.NewGenerator(nil))
	s.mu.Unlock()

	now := time.Now()
	conv := &chat.Conversation{
		ID:             "conv_p365",
		UserID:         httputil.Unauthenticated, // what getUserID returns here
		Title:          "P3-65",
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

func postP365Message(t *testing.T, s *Server, convID, text string) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(map[string]any{
		"content": map[string]any{"type": "text", "text": text},
		"role":    "user",
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	r := httptest.NewRequest(http.MethodPost,
		"/api/v1/conversations/"+convID+"/messages", bytes.NewReader(body))
	r.SetPathValue("id", convID)
	w := httptest.NewRecorder()
	s.handleChatAddMessage(w, r)
	return w
}

func TestP365_CodeCommandIsStoredAsAMessage(t *testing.T) {
	t.Parallel()

	for _, text := range []string{
		"/code",
		"/code on",
		"/code approve",
		"/code write me a parser", // the 60-second blocking-LLM path
	} {
		t.Run(text, func(t *testing.T) {
			s, convID := setupP365Server(t)
			before := s.codeModeController.State()

			w := postP365Message(t, s, convID, text)

			// It is a MESSAGE, not a code-mode status object. The client's
			// contract says 201 + Message; the intercept answered 200 with a
			// CodeModeStatusResponse, which is what rendered as
			// "undefined, undefined NaN, NaN" (P3-96).
			if w.Code != http.StatusCreated {
				t.Fatalf("status = %d, want %d; body = %s",
					w.Code, http.StatusCreated, w.Body.String())
			}

			var msg chat.Message
			if err := json.Unmarshal(w.Body.Bytes(), &msg); err != nil {
				t.Fatalf("response is not a Message: %v; body = %s", err, w.Body.String())
			}
			if msg.ID == "" {
				t.Fatalf("stored message has no id; body = %s", w.Body.String())
			}
			if msg.Content.Text != text {
				t.Errorf("stored text = %q, want %q", msg.Content.Text, text)
			}

			// And the controller was not touched by an unscoped route.
			if after := s.codeModeController.State(); after != before {
				t.Errorf("a chat message drove the Code Mode controller: %s -> %s",
					before, after)
			}
		})
	}
}

func TestP365_TheMessagesRouteHasNoScopeGateToBypass(t *testing.T) {
	t.Parallel()

	// Cross-module pin, in the style of P3-361: the argument for removing the
	// intercept rests on a property of ANOTHER file's route table, so that
	// property is read rather than assumed. If either registration changes,
	// this fails and says the reasoning needs revisiting — instead of leaving
	// a stale justification in a comment.
	src := readP365Source(t, "server.go")

	const gated = `s.routeHandler("POST /v1/code/mode", toolScope(http.HandlerFunc(s.handleCodeModeCommand)))`
	if !bytes.Contains(src, []byte(gated)) {
		t.Fatalf("POST /v1/code/mode is no longer registered behind toolScope; "+
			"P3-65's argument (the intercept was an unscoped door to a scoped "+
			"capability) needs re-deriving. Looked for:\n  %s", gated)
	}

	const ungated = `s.route("POST /v1/conversations/{id}/messages", s.handleChatAddMessage)`
	if !bytes.Contains(src, []byte(ungated)) {
		t.Fatalf("the messages route registration changed; P3-65 assumed it is "+
			"registered with a bare s.route() and therefore carries no scope "+
			"middleware. Looked for:\n  %s", ungated)
	}

	// The intercept itself must stay gone.
	handlers := readP365Source(t, "chat_message_handlers.go")
	for _, forbidden := range []string{
		"IsCodeModeCommand",
		"handleCodeCommandInChat",
		"dispatchChatCodeAction",
	} {
		if bytes.Contains(handlers, []byte(forbidden)) {
			t.Errorf("chat_message_handlers.go references %q again — the /code "+
				"intercept is back on an unscoped route", forbidden)
		}
	}
}

// readP365Source reads one file from this package's own directory. Named
// uniquely because internal/server is one package shared by many test files.
func readP365Source(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(name)
	if err != nil {
		t.Fatalf("read %s: %v", name, err)
	}
	return b
}
