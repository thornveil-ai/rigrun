// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// finish_reason_published_test.go — P0-211.
//
// THE MEASUREMENT. An e4b run ended mid-sentence — "...then CAS attempts" —
// and the final SSE chunk said finish_reason "stop". The model had not stopped;
// num_predict had. Nothing the user or a client could see said otherwise.
//
// The handler tested `chunk.DoneReason == backend.DoneReasonTruncated` and
// nothing else, so "length" matched no branch and fell through to the "stop"
// default. A mechanical limit rendered as an intention.
//
// These tests drive the real streaming handler and read what actually goes out
// on the wire, because the wire is where the lie was.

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
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// streamingChatRequest is a plain streaming chat turn — no thinking, no tools.
func streamingChatRequest(t *testing.T, model, prompt string) *http.Request {
	t.Helper()
	body, err := json.Marshal(map[string]any{
		"model":  model,
		"stream": true,
		"messages": []map[string]string{
			{"role": "user", "content": prompt},
		},
	})
	if err != nil {
		t.Fatalf("marshalling request: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	return req
}

// backendEndingWith returns a mock whose stream emits one sentence fragment and
// then ends with the given reason — the shape of every cut-off generation.
func backendEndingWith(reason string) *backend.MockBackend {
	mock := backend.NewMockBackend()
	mock.DefaultModel = "e4b"
	emit := func(cb llm.StreamCallback) error {
		cb(llm.StreamChunk{Content: "...then CAS attempts"})
		cb(llm.StreamChunk{Done: true, DoneReason: reason, CompletionTokens: 5, PromptTokens: 3})
		return nil
	}
	mock.ChatStreamWithOptionsFunc = func(_ context.Context, _ string, _ []llm.Message,
		_ *llm.Options, cb llm.StreamCallback) error {
		return emit(cb)
	}
	mock.ChatStreamFunc = func(_ context.Context, _ string, _ []llm.Message,
		cb llm.StreamCallback) error {
		return emit(cb)
	}
	return mock
}

// publishedFinishReasons pulls every non-null finish_reason out of an SSE body.
func publishedFinishReasons(t *testing.T, body string) []string {
	t.Helper()

	var out []string
	for _, line := range strings.Split(body, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		payload := strings.TrimPrefix(line, "data: ")
		if payload == "[DONE]" {
			continue
		}
		var chunk struct {
			Choices []struct {
				FinishReason *string `json:"finish_reason"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(payload), &chunk); err != nil {
			continue
		}
		for _, c := range chunk.Choices {
			if c.FinishReason != nil && *c.FinishReason != "" {
				out = append(out, *c.FinishReason)
			}
		}
	}
	return out
}

// THE REGRESSION. A reply the budget cut off must not be published as "stop".
//
// Reverting the fix fails this test: upstreamTruncated stays false for
// DoneReason "length", finishReason keeps its "stop" default, and the client is
// told a half-sentence is a finished answer.
func TestReplyBudgetCutOffIsPublishedAsLengthNotStop(t *testing.T) {
	srv := thinkingRig(t, backendEndingWith(backend.DoneReasonLength), nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingChatRequest(t, "e4b", "how does the intercept work"))

	body := rec.Body.String()
	reasons := publishedFinishReasons(t, body)
	if len(reasons) == 0 {
		t.Fatalf("the stream published no finish_reason at all — this test observed nothing.\nbody:\n%s", body)
	}

	for _, r := range reasons {
		if r == backend.DoneReasonStop {
			t.Errorf("the stream published finish_reason %q for a generation the reply budget cut off mid-sentence.\n"+
				"A client that trusts %q will not offer to continue, will not warn, and will persist a half-answer as complete.\nbody:\n%s",
				backend.DoneReasonStop, backend.DoneReasonStop, body)
		}
	}
	if reasons[len(reasons)-1] != backend.DoneReasonLength {
		t.Errorf("final published finish_reason = %q, want %q\nbody:\n%s",
			reasons[len(reasons)-1], backend.DoneReasonLength, body)
	}
}

// The truncated case must keep working — the fix generalised a branch, and a
// generalisation that drops the case it grew out of is a regression.
func TestUnexplainedEndIsStillPublishedAsTruncated(t *testing.T) {
	srv := thinkingRig(t, backendEndingWith(backend.DoneReasonTruncated), nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingChatRequest(t, "e4b", "hi"))

	reasons := publishedFinishReasons(t, rec.Body.String())
	if len(reasons) == 0 {
		t.Fatalf("no finish_reason published.\nbody:\n%s", rec.Body.String())
	}
	if reasons[len(reasons)-1] != backend.DoneReasonTruncated {
		t.Errorf("final published finish_reason = %q, want %q",
			reasons[len(reasons)-1], backend.DoneReasonTruncated)
	}
}

// A clean finish must still say "stop". The point of the change is that "stop"
// means something; a version that never emits it would be no more truthful
// than one that always did.
func TestCleanFinishIsStillPublishedAsStop(t *testing.T) {
	srv := thinkingRig(t, backendEndingWith(backend.DoneReasonStop), nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, streamingChatRequest(t, "e4b", "hi"))

	reasons := publishedFinishReasons(t, rec.Body.String())
	if len(reasons) == 0 {
		t.Fatalf("no finish_reason published.\nbody:\n%s", rec.Body.String())
	}
	for _, r := range reasons {
		if r != backend.DoneReasonStop {
			t.Errorf("a clean stream published finish_reason %q, want %q",
				r, backend.DoneReasonStop)
		}
	}
}

// Every finish_reason this server can publish must be a member of the
// vocabulary, so the openapi contract test in internal/backend is checking the
// same set of words the handler can actually emit.
func TestPublishedFinishReasonsAreAllInTheVocabulary(t *testing.T) {
	for _, reason := range []string{
		backend.DoneReasonStop,
		backend.DoneReasonLength,
		backend.DoneReasonContentFilter,
		backend.DoneReasonTruncated,
	} {
		srv := thinkingRig(t, backendEndingWith(reason), nil)
		rec := httptest.NewRecorder()
		srv.router.ServeHTTP(rec, streamingChatRequest(t, "e4b", "hi"))

		published := publishedFinishReasons(t, rec.Body.String())
		if len(published) == 0 {
			t.Errorf("backend reason %q produced no published finish_reason", reason)
			continue
		}
		for _, p := range published {
			if !backend.IsKnownDoneReason(p) {
				t.Errorf("backend reason %q caused the server to publish %q, which no constant declares",
					reason, p)
			}
		}
	}
}
