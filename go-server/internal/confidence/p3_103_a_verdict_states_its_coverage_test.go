// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package confidence

import (
	"context"
	"errors"
	"strings"
	"testing"
)

// FINISH.md P3-103 -- A VERDICT MUST CARRY THE DENOMINATOR ITS WARRANT WAS
// MEASURED ON.
//
// A live run rendered "No issues found - 100%" from ONE signal out of eight,
// at weight 0.10. The desktop's own header justifies showing the verdict with
// "AUROC 0.954, and the pass/flag verdict is right 90% of the time" -- a figure
// measured on the EIGHT-SIGNAL ENSEMBLE. That warrant does not transfer to a
// one-signal run, and the wire could not say so: `signals_used` alone has no
// denominator, so 1-of-1 and 1-of-8 are the same number.
//
// SignalsAttempted is that denominator. It is computed where the enable flags
// are, because nothing else in the process knows which signals were asked for
// -- the response only carries the ones that answered.
//
// The two cases below are the pair that matters. The first is the defect: a
// configuration that asks for three signals and gets one must REPORT three.
// The second is the mutation guard, and it is the one that fails if someone
// "fixes" this by returning len(Signals): attempted must not shrink to used.

func TestSignalsAttemptedCountsWhatWasAskedForNotWhatAnswered(t *testing.T) {
	// logprob_entropy parses; self_consistency and rag_grounding do not, so
	// exactly one of the three always-active signals survives -- the shape the
	// row was filed on.
	mod := NewModule(&MockLLMClient{
		ChatFunc: func(ctx context.Context, model string, messages []Message) (string, error) {
			for _, m := range messages {
				if strings.Contains(strings.ToLower(m.Content), "uncertainty") ||
					strings.Contains(strings.ToLower(m.Content), "entropy") {
					return `{"confidence": 1.0}`, nil
				}
			}
			return "not JSON, so this signal is unavailable", nil
		},
		EmbeddingsFunc: func(ctx context.Context, model string, texts []string) ([][]float64, error) {
			return nil, errors.New("no embedding backend")
		},
	}, Config{BaseWeights: DefaultConfig().BaseWeights})

	score, err := mod.Analyze(context.Background(), CompletionContext{
		ConversationID: "p3-103",
		Query:          "What is the capital of France?",
		Response:       "Paris.",
		Model:          "test-model",
		TurnNumber:     1,
	})
	if err != nil {
		t.Skipf("no signal survived this stub, so the ratio under test cannot be formed: %v", err)
	}

	if score.SignalsAttempted < 3 {
		t.Errorf("SignalsAttempted = %d, want at least the 3 always-active signals; "+
			"a denominator that counts only the survivors reports 1-of-1 for a run "+
			"that was really 1-of-3, which is the whole defect",
			score.SignalsAttempted)
	}
	if len(score.Signals) > score.SignalsAttempted {
		t.Errorf("len(Signals) = %d exceeds SignalsAttempted = %d -- a signal "+
			"reached the ensemble without being counted into its denominator",
			len(score.Signals), score.SignalsAttempted)
	}
	if len(score.Signals) == score.SignalsAttempted {
		t.Errorf("SignalsAttempted = %d equals len(Signals): the shortfall this "+
			"field exists to expose is invisible, which is what returning "+
			"len(Signals) would look like", score.SignalsAttempted)
	}
}

// TestSignalsAttemptedCountsEveryEnabledSignal pins the other direction:
// turning a signal ON raises the denominator even when that signal fails, so
// the client can tell "we only ran the cheap three" from "we asked for six and
// five died".
func TestSignalsAttemptedCountsEveryEnabledSignal(t *testing.T) {
	client := &MockLLMClient{
		ChatFunc: func(ctx context.Context, model string, messages []Message) (string, error) {
			return `{"confidence": 0.8}`, nil
		},
	}

	base := Config{BaseWeights: DefaultConfig().BaseWeights}
	wide := base
	wide.EnableClaimGraph = true
	wide.EnablePerturbation = true

	run := func(cfg Config) (*ConfidenceScore, error) {
		return NewModule(client, cfg).Analyze(context.Background(), CompletionContext{
			ConversationID: "p3-103-wide",
			Query:          "What is the capital of France?",
			Response:       "Paris.",
			Model:          "test-model",
			TurnNumber:     1,
		})
	}

	narrow, err := run(base)
	if err != nil {
		t.Fatalf("baseline Analyze: %v", err)
	}
	broad, err := run(wide)
	if err != nil {
		t.Fatalf("wide Analyze: %v", err)
	}

	if broad.SignalsAttempted <= narrow.SignalsAttempted {
		t.Errorf("enabling two more signals left SignalsAttempted at %d (baseline %d); "+
			"the denominator must follow the configuration, or a client cannot tell "+
			"a small analysis from a large one that mostly failed",
			broad.SignalsAttempted, narrow.SignalsAttempted)
	}
}
