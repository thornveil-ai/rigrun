// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// P0-1580 — "BACKEND RETURNED AN EMPTY COMPLETION" NAMED A SYMPTOM.
//
// That sentence is what three packaged Code Mode runs reached after 87-280 s of
// spinner, and it told the user nothing they could act on. The response already
// carried the diagnosis and nobody read it: done_reason "length" means the model
// reached the end of its context window before it wrote any answer.
//
// Measured 2026-09-19 on the owner's box (Radeon RX 9070 XT / Ryzen 9 9950X,
// Ollama 0.34), real planner prompt, gemma4:12b, three runs: 3,659 generated
// tokens every time, done_reason "length", ~12,500 characters of discarded
// reasoning, content empty. 437 prompt + 3,659 generated = 4,096, which is
// Ollama's default context. The cause is fixed in llm.Client.Chat; this branch
// covers what remains -- a model served with a context too small for the job --
// and it must say what happened, not what was seen.
//
// The bar the message has to clear is the product's own: diagnose, and offer an
// in-app remedy rather than homework (WAVES.md, "RigRun does the setup itself").

// contextExhaustedPlanBackend answers the way a model does when it runs out of
// room: the generation stops for "length" and the content field is empty.
type contextExhaustedPlanBackend struct {
	doneReason string
	evalCount  int
}

func (b *contextExhaustedPlanBackend) Chat(_ context.Context, _ string, _ []llm.Message) (*llm.ChatResponse, error) {
	return &llm.ChatResponse{
		Message:    llm.Message{Role: "assistant", Content: ""},
		Done:       true,
		DoneReason: b.doneReason,
		EvalCount:  b.evalCount,
	}, nil
}

func TestP0_1580_ContextExhaustionIsDiagnosedNotJustReported(t *testing.T) {
	t.Parallel()

	c := &backendPlanClient{
		b:     &contextExhaustedPlanBackend{doneReason: "length", evalCount: 3659},
		model: "gemma4:12b",
	}

	_, err := c.GenerateCompletion(context.Background(), "plan this")
	if err == nil {
		t.Fatal("an empty completion was reported as success")
	}
	msg := err.Error()

	// The model, because which model was used is the whole difference between a
	// plan and nothing (P0-411).
	if !strings.Contains(msg, "gemma4:12b") {
		t.Errorf("the message does not name the model: %q", msg)
	}
	// The measurement, because "it produced 3,659 tokens and none was an answer"
	// is a fact and "empty completion" is a shrug.
	if !strings.Contains(msg, "3659") {
		t.Errorf("the message does not say how much was generated: %q", msg)
	}
	// The diagnosis.
	if !strings.Contains(msg, "context window") {
		t.Errorf("the message does not name the context window: %q", msg)
	}
	// The refutation the user needs, because the obvious reading is wrong and
	// waiting longer is what they would otherwise do.
	if !strings.Contains(strings.ToLower(msg), "not a timeout") {
		t.Errorf("the message does not rule out the timeout reading: %q", msg)
	}
	// The remedy, and it must be in-app.
	if !strings.Contains(msg, "model picker") {
		t.Errorf("the message offers no in-app remedy: %q", msg)
	}
	for _, homework := range []string{"terminal", "ollama pull", "http://", "https://", "command line"} {
		if strings.Contains(strings.ToLower(msg), homework) {
			t.Errorf("the message sends the user elsewhere (%q): %q", homework, msg)
		}
	}
	// It must still be recognisably a Code Mode failure.
	if !strings.HasPrefix(msg, "code mode: ") {
		t.Errorf("the message lost its subsystem prefix: %q", msg)
	}
}

// An empty completion for any OTHER reason must not be dressed up as context
// exhaustion. A diagnosis that fires on every empty answer is not a diagnosis.
func TestP0_1580_OtherEmptyCompletionsAreNotMisdiagnosed(t *testing.T) {
	t.Parallel()

	for _, reason := range []string{"stop", "", "load"} {
		c := &backendPlanClient{
			b:     &contextExhaustedPlanBackend{doneReason: reason, evalCount: 0},
			model: "gemma4:e4b",
		}
		_, err := c.GenerateCompletion(context.Background(), "plan this")
		if err == nil {
			t.Fatalf("done_reason %q: an empty completion was reported as success", reason)
		}
		if strings.Contains(err.Error(), "context window") {
			t.Errorf("done_reason %q was reported as context exhaustion: %q", reason, err.Error())
		}
	}
}
