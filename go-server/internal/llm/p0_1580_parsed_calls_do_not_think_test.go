// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package llm

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// P0-1580 — A CALL WHOSE OUTPUT IS PARSED MUST NOT SPEND ITS BUDGET THINKING.
//
// Chat() used to send `think: true` for every thinking-capable model and then
// read only Message.Content, discarding Message.Thinking. Measured on the
// owner's box (Radeon RX 9070 XT / Ryzen 9 9950X, Ollama 0.34) with the real
// Code Mode planner prompt, three runs per model:
//
//	gemma4:12b think:true  -> 3,659 generated tokens EVERY run, done_reason
//	                          "length", content EMPTY, 3/3 failures.
//	gemma4:12b think:false ->   240-255 tokens, a parsed plan, 2/2 successes.
//	gemma4:26b think:true  -> 2,506 tokens, 148.3 s.
//	gemma4:26b think:false ->   227-232 tokens, 10.1-11.3 s.
//
// 437 prompt tokens + 3,659 generated = 4,096, Ollama's default context. The
// thinking consumed the whole window and the answer never began. That is
// exactly the "backend returned an empty completion" P0-411 filed against Code
// Mode, and it is deterministic rather than machine-dependent.
//
// Three properties are pinned here because each one was a separate way to get
// this wrong, and two of them are not visible from the response:
//
//  1. Chat sends think FALSE, not true.
//  2. ChatWithFormat sends think FALSE. Leaving it UNSET is not the same as
//     off -- Ollama 0.34 defaults gemma4 to thinking, so an unset field
//     reproduces the whole failure (measured: 2 of 3 runs empty with
//     format:"json" and no think field).
//  3. Neither sends `think` at all for a model that is not thinking-capable,
//     because Ollama rejects the parameter outright for those models. The
//     guard is the same one that was there before; only the value changed.
//
// ChatWithOptions is pinned NOT to send think: it is the human-facing
// non-streaming answer path, where thinking is an answer-quality decision
// rather than a plumbing defect.

// captureRequest runs one call against a stub Ollama and returns the decoded
// request body the client actually sent.
func captureRequest(t *testing.T, call func(c *Client) error) map[string]any {
	t.Helper()

	var body []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("stub could not read the request body: %v", err)
		}
		body = b
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"model":"stub","done":true,"done_reason":"stop","message":{"role":"assistant","content":"ok"}}`))
	}))
	t.Cleanup(srv.Close)

	c := NewClientWithConfig(&ClientConfig{BaseURL: srv.URL, Timeout: 10 * time.Second})
	if err := call(c); err != nil {
		t.Fatalf("call failed: %v", err)
	}
	if len(body) == 0 {
		t.Fatal("the stub never saw a request body")
	}

	var decoded map[string]any
	if err := json.Unmarshal(body, &decoded); err != nil {
		t.Fatalf("request body was not JSON: %v (%q)", err, string(body))
	}
	return decoded
}

func msgs() []Message {
	return []Message{{Role: "user", Content: "produce a JSON plan"}}
}

func TestP0_1580_ChatDoesNotRequestThinking(t *testing.T) {
	const model = "gemma4:12b"
	if !IsThinkingCapableModel(model) {
		t.Fatalf("%s is no longer thinking-capable, so this test measures nothing", model)
	}

	got := captureRequest(t, func(c *Client) error {
		_, err := c.Chat(context.Background(), model, msgs())
		return err
	})

	think, present := got["think"]
	if !present {
		t.Fatalf("Chat sent no `think` field for %s. Unset is NOT off: Ollama 0.34 "+
			"defaults gemma4 to thinking, which is the 3,659-token empty-completion "+
			"failure this test exists to prevent. Body: %v", model, got)
	}
	if think != false {
		t.Errorf("Chat sent think=%v for %s, want false. Thinking output has no reader on "+
			"this path -- Message.Thinking is read only by the streaming path -- and on a 12B "+
			"model it consumes the entire 4,096-token context before any answer begins.",
			think, model)
	}
}

func TestP0_1580_ChatWithFormatDoesNotRequestThinking(t *testing.T) {
	const model = "gemma4:12b"

	got := captureRequest(t, func(c *Client) error {
		_, err := c.ChatWithFormat(context.Background(), model, msgs(), nil, "json")
		return err
	})

	if got["format"] != "json" {
		t.Fatalf("ChatWithFormat did not send format=json; body: %v", got)
	}
	think, present := got["think"]
	if !present {
		t.Fatalf("ChatWithFormat sent no `think` field for %s. A format constraint does not "+
			"suppress thinking -- measured 2 of 3 runs returning done_reason=length with an "+
			"empty content field on exactly this request shape. Body: %v", model, got)
	}
	if think != false {
		t.Errorf("ChatWithFormat sent think=%v for %s, want false", think, model)
	}
}

func TestP0_1580_NonThinkingModelIsNeverSentTheThinkParameter(t *testing.T) {
	const model = "llama3:8b"
	if IsThinkingCapableModel(model) {
		t.Fatalf("%s is now thinking-capable, so this test measures nothing", model)
	}

	for name, call := range map[string]func(c *Client) error{
		"Chat": func(c *Client) error {
			_, err := c.Chat(context.Background(), model, msgs())
			return err
		},
		"ChatWithFormat": func(c *Client) error {
			_, err := c.ChatWithFormat(context.Background(), model, msgs(), nil, "json")
			return err
		},
	} {
		got := captureRequest(t, call)
		if _, present := got["think"]; present {
			t.Errorf("%s sent a `think` field for the non-thinking model %s. Ollama rejects "+
				"the parameter outright for those models, so sending think=false would turn a "+
				"working call into a 400.", name, model)
		}
	}
}

func TestP0_1580_ChatWithOptionsIsDeliberatelyUnchanged(t *testing.T) {
	const model = "gemma4:12b"

	got := captureRequest(t, func(c *Client) error {
		_, err := c.ChatWithOptions(context.Background(), model, msgs(), &Options{NumCtx: 8192})
		return err
	})

	if _, present := got["think"]; present {
		t.Errorf("ChatWithOptions now sends a `think` field. That is the human-facing "+
			"non-streaming answer path (server.executeLocalRequest); whether it should think "+
			"is an answer-quality decision, not the plumbing fix P0-1580 made. If this is "+
			"intentional, change this test and say why. Body: %v", got)
	}
}
