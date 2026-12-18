// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-2710 -- THE REFUSAL NAMED THE LAYER, NOT THE CONDITION.
//
// With the engine UP and the requested model simply absent from the machine,
// POST /v1/chat/completions answered 502 urn:rigrun:error:inference:tier_failed
// with
//
//	"llama3.2:3b" routes to the Local tier, which failed to answer this
//	request. No other model was substituted. Retry, or choose a different
//	model.
//
// Every word of that clears the bar the other refusal rows set -- plain
// English, no terminal command, an explicit statement that nothing was
// silently swapped, two controls. What it does not do is say the ACTUAL
// limit. The model is not on this machine, the server knew it (Ollama answers
// 404 and llm.ErrModelNotFound is what that classifies to), and the sentence
// sends the reader after a dead engine that is in fact healthy. It also cannot
// offer the control that would fix it, because it does not know what is wrong.
//
// Distinct from P0-1631 only in degree: there the capability was claimed and
// absent; here the refusal is honest and MIS-ATTRIBUTED.
//
// WHAT THIS FILE DOES NOT COVER: the handler path that reaches this
// constructor. That is exercised by the chat-completions suites; this file is
// about which sentence comes out of the classifier, which is where the
// information was being discarded.
package server

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/cloud"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/router"
)

func TestP32710RefusalNamesTheConditionTheServerObserved(t *testing.T) {
	t.Run("a missing model is named as a missing model", func(t *testing.T) {
		p := inferenceFailureProblem("llama3.2:3b", router.TierLocal, llm.ErrModelNotFound)

		if p.Type != "urn:rigrun:error:inference:model_not_installed" {
			t.Fatalf("type = %q, want the model-not-installed urn. The engine answered and "+
				"does not have the model; reporting that as a tier failure is the row.", p.Type)
		}
		if !strings.Contains(p.Detail, "llama3.2:3b") {
			t.Errorf("detail does not name the model the caller asked for: %q", p.Detail)
		}
		if strings.Contains(p.Detail, "failed to answer") {
			t.Errorf("detail still blames the tier for a model that is simply absent: %q", p.Detail)
		}
		// The owner's standing rule: RigRun does its own setup. A refusal that
		// diagnoses correctly and then hands over a homework assignment is not
		// done, so the sentence names an in-app destination and no command.
		if !strings.Contains(p.Detail, "Settings -> Models") {
			t.Errorf("detail names no in-app control that fixes this: %q", p.Detail)
		}
		for _, homework := range []string{"ollama pull", "ollama run", "terminal", "command line"} {
			if strings.Contains(strings.ToLower(p.Detail), homework) {
				t.Errorf("detail sends the user out of the product (%q): %q", homework, p.Detail)
			}
		}
		// P1-32's guarantee is not weakened by saying more.
		if !strings.Contains(p.Detail, "No other model was substituted") {
			t.Errorf("detail dropped the no-substitution statement: %q", p.Detail)
		}
		if p.Status != http.StatusBadGateway {
			t.Errorf("status = %d, want %d -- moving an existing urn to a new status "+
				"changes the contract for every caller", p.Status, http.StatusBadGateway)
		}
	})

	t.Run("the cloud twin of the same condition takes the same branch", func(t *testing.T) {
		p := inferenceFailureProblem("some/model", router.TierCloud,
			fmt.Errorf("upstream said: %w", cloud.ErrModelNotFound))
		if p.Type != "urn:rigrun:error:inference:model_not_installed" {
			t.Fatalf("a WRAPPED cloud.ErrModelNotFound did not classify: type = %q. "+
				"errors.Is is the whole point of reading the cause for class.", p.Type)
		}
	})

	t.Run("CALIBRATION: a tier that really failed still says so", func(t *testing.T) {
		// Without this arm the fix could be "always say model_not_installed",
		// which would pass every assertion above and be a worse product: a
		// crashed engine reported as a missing model sends the user to install
		// something they already have.
		p := inferenceFailureProblem("llama3.2:3b", router.TierLocal,
			errors.New("connection reset by peer"))
		if p.Type != "urn:rigrun:error:inference:tier_failed" {
			t.Fatalf("type = %q, want the tier_failed urn for a genuine tier failure", p.Type)
		}
		if !strings.Contains(p.Detail, "failed to answer this request") {
			t.Errorf("the general refusal lost its own sentence: %q", p.Detail)
		}
	})

	t.Run("a nil cause is a tier failure, not a missing model", func(t *testing.T) {
		p := inferenceFailureProblem("", router.TierLocal, nil)
		if p.Type != "urn:rigrun:error:inference:tier_failed" {
			t.Fatalf("type = %q for a nil cause, want tier_failed", p.Type)
		}
		if !strings.Contains(p.Detail, `"auto"`) {
			t.Errorf("an empty model string stopped rendering as auto: %q", p.Detail)
		}
	})

	t.Run("the provider's own error text never reaches the body (IL5)", func(t *testing.T) {
		// The cause is read for CLASS only. A regression that formatted it into
		// the detail would leak configuration, which is why P1-32 kept it in
		// the log in the first place.
		secret := "dial tcp 10.1.2.3:11434: connect: connection refused"
		for _, cause := range []error{
			errors.New(secret),
			fmt.Errorf("%s: %w", secret, llm.ErrModelNotFound),
		} {
			p := inferenceFailureProblem("m", router.TierLocal, cause)
			if strings.Contains(p.Detail, "10.1.2.3") {
				t.Fatalf("the provider's error text reached the response body: %q", p.Detail)
			}
		}
	})
}
