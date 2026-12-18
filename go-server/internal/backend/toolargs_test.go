// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

import (
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// Tool-call arguments must survive every conversion between the OpenAI wire
// format (arguments as a JSON string) and llm.ToolFunction (arguments as a
// map).
//
// All three conversions previously copied Name only. That silently broke the
// agentic tool loop, which is the one path in RigRun that writes files to
// disk: agentic_handlers.go passes tc.Function.Arguments through as ToolInput,
// as the params for NeedsPermissionWithParams, and as Params on execution.
// Every one received nil, so Write(path, content) wrote nothing and the
// params-sensitive permission gate evaluated an empty map.
func TestToolCallArgumentsSurviveRoundTrip(t *testing.T) {
	t.Parallel()

	args := map[string]interface{}{
		"file_path": "cmd/server/main.go",
		"content":   "package main\n\nfunc main() {}\n",
	}

	// llm -> wire
	wire := convertToolCalls([]llm.ToolCall{{Function: llm.ToolFunction{Name: "Write", Arguments: args}}})
	if len(wire) != 1 {
		t.Fatalf("expected 1 tool call, got %d", len(wire))
	}
	if wire[0].Function.Arguments == "" || wire[0].Function.Arguments == "{}" {
		t.Fatalf("arguments dropped on the way out: %q", wire[0].Function.Arguments)
	}

	// wire -> llm
	back := toolArgsFromJSON(wire[0].Function.Arguments)
	if back["file_path"] != "cmd/server/main.go" {
		t.Errorf("file_path lost: %#v", back)
	}
	if back["content"] != args["content"] {
		t.Errorf("content lost: %#v", back)
	}
}

// A call with no parameters must still produce valid JSON — an OpenAI-
// compatible server rejects a missing or non-JSON arguments field.
func TestToolArgsEmptyIsValidJSON(t *testing.T) {
	t.Parallel()

	if got := toolArgsToJSON(nil); got != "{}" {
		t.Errorf("nil args -> %q, want %q", got, "{}")
	}
	if got := toolArgsToJSON(map[string]interface{}{}); got != "{}" {
		t.Errorf("empty args -> %q, want %q", got, "{}")
	}
}

// Unparseable arguments are preserved under _raw rather than discarded. A
// check that gates on arguments must be able to tell "something arrived and
// could not be parsed" from "no parameters were sent" — an empty map conflates
// the two.
func TestToolArgsMalformedPreserved(t *testing.T) {
	t.Parallel()

	got := toolArgsFromJSON(`{"file_path": "x.go"`) // truncated
	if got["_raw"] == nil {
		t.Errorf("malformed arguments discarded instead of preserved: %#v", got)
	}

	// A JSON scalar is not an arguments object either.
	if got := toolArgsFromJSON(`"just a string"`); got["_raw"] == nil {
		t.Errorf("non-object payload discarded: %#v", got)
	}

	// Genuinely empty stays empty — no phantom _raw.
	if got := toolArgsFromJSON(""); len(got) != 0 {
		t.Errorf("empty string -> %#v, want empty map", got)
	}
}

// A reasoning-only non-streaming response must not come back as empty content.
//
// vLLM emits `reasoning`; this path read `reasoning_content` directly while
// only the streaming path was updated, so the field never unmarshalled and the
// caller received a 200 with an empty assistant message that was then cached
// and written back to memory as a successful turn.
func TestNonStreamingReasoningIsNotLost(t *testing.T) {
	t.Parallel()

	resp := openAIChatResponse{
		Choices: []openAIChoice{{
			Message:      openAIChatMsg{Role: "assistant", Content: "", Reasoning: "let me think..."},
			FinishReason: "stop",
		}},
	}

	got := openAIResponseToOllamaChat(resp)
	if got.Message.Content == "" {
		t.Fatal("reasoning-only response produced empty content — the exact silent-success bug")
	}
	if want := "<think>let me think...</think>"; got.Message.Content != want {
		t.Errorf("content = %q, want %q", got.Message.Content, want)
	}
}

// The normal case — a complete answer alongside reasoning — must NOT have the
// reasoning pasted onto the front of it.
//
// This is the regression for /v1/chat/completions answering "what is 2+2" with
// "<think>We need to answer with just the number...</think>\n\n4". The first
// fix for reasoning-only responses merged reasoning into content
// unconditionally, so every consumer that did not happen to strip think tags
// — the plain HTTP API, plan generation, anything parsing JSON out of a
// completion — got the model's internal monologue prepended to its answer.
func TestNonStreamingReasoningDoesNotLeakIntoContent(t *testing.T) {
	t.Parallel()

	resp := openAIChatResponse{
		Choices: []openAIChoice{{
			Message: openAIChatMsg{
				Role:      "assistant",
				Content:   "\n\n4",
				Reasoning: "We need to answer with just the number.",
			},
			FinishReason: "stop",
		}},
	}

	got := openAIResponseToOllamaChat(resp)

	if strings.Contains(got.Message.Content, "<think>") {
		t.Errorf("reasoning leaked into content: %q", got.Message.Content)
	}
	if got.Message.Content != "\n\n4" {
		t.Errorf("content = %q, want %q", got.Message.Content, "\n\n4")
	}
	// Separate, not discarded — the UI renders it as a thinking block.
	if got.Message.Thinking != "We need to answer with just the number." {
		t.Errorf("reasoning was lost instead of separated: %q", got.Message.Thinking)
	}
}

// Reasoning must reach Message.Thinking on the reasoning-only path too, so the
// degenerate case stays inspectable rather than only being readable by
// unwrapping think tags out of content.
func TestReasoningOnlyResponseStillPopulatesThinking(t *testing.T) {
	t.Parallel()

	resp := openAIChatResponse{
		Choices: []openAIChoice{{
			Message: openAIChatMsg{Role: "assistant", Content: "", Reasoning: "thinking hard"},
		}},
	}

	got := openAIResponseToOllamaChat(resp)
	if got.Message.Thinking != "thinking hard" {
		t.Errorf("Thinking = %q, want %q", got.Message.Thinking, "thinking hard")
	}
}

// A plain response with no reasoning must be untouched.
func TestNonReasoningResponsePassesThrough(t *testing.T) {
	t.Parallel()

	resp := openAIChatResponse{
		Choices: []openAIChoice{{
			Message: openAIChatMsg{Role: "assistant", Content: "plain answer"},
		}},
	}

	got := openAIResponseToOllamaChat(resp)
	if got.Message.Content != "plain answer" {
		t.Errorf("content = %q", got.Message.Content)
	}
	if got.Message.Thinking != "" {
		t.Errorf("invented reasoning: %q", got.Message.Thinking)
	}
}
