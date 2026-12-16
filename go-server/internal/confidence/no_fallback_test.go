// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package confidence

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
)

// P1-5: a confidence signal that cannot be computed must be ABSENT, not
// defaulted to a plausible number.
//
// Every case below used to return (0.5, nil) -- a value fusion cannot
// distinguish from a real mid-confidence measurement. rag_grounding is the
// worst of them: it carries weight 0.25 in the factual profile, and an
// ordinary chat turn has no retrieved documents, so the single
// heaviest-weighted input to the network was a constant.

func TestRAGGroundingUnavailableWithoutDocuments(t *testing.T) {
	bs := NewBaseSignals(&MockLLMClient{})

	got, err := bs.RAGGrounding(context.Background(), "Paris is the capital of France.", nil)
	if err == nil {
		t.Fatalf("RAGGrounding with no documents returned (%v, nil); "+
			"want ErrSignalUnavailable so fusion drops the signal", got)
	}
	if !errors.Is(err, ErrSignalUnavailable) {
		t.Errorf("error = %v, want ErrSignalUnavailable", err)
	}
	if got != 0 {
		t.Errorf("value = %v, want 0 alongside the error (callers must use the error, not the value)", got)
	}
}

func TestLogprobEntropyUnavailableOnUnparseableJudgeOutput(t *testing.T) {
	bs := NewBaseSignals(&MockLLMClient{
		ChatFunc: func(ctx context.Context, model string, messages []Message) (string, error) {
			return "I am not going to answer that in JSON.", nil
		},
	})

	got, err := bs.LogprobEntropy(context.Background(), "q", "a", "m")
	if err == nil {
		t.Fatalf("LogprobEntropy with unparseable judge output returned (%v, nil); "+
			"want ErrSignalUnavailable", got)
	}
	if !errors.Is(err, ErrSignalUnavailable) {
		t.Errorf("error = %v, want ErrSignalUnavailable", err)
	}
}

// TestAnalyzeRefusesWhenEverySignalFails is the top-level guarantee: no
// signals means no score. Fuse would otherwise return 0.0, which reads as
// "certainly a hallucination" -- a confident claim about a response nothing
// was actually learned about.
func TestAnalyzeRefusesWhenEverySignalFails(t *testing.T) {
	boom := errors.New("backend down")
	mod := NewModule(&MockLLMClient{
		ChatFunc: func(ctx context.Context, model string, messages []Message) (string, error) {
			return "", boom
		},
		EmbeddingsFunc: func(ctx context.Context, model string, texts []string) ([][]float64, error) {
			return nil, boom
		},
	}, Config{BaseWeights: DefaultConfig().BaseWeights})

	score, err := mod.Analyze(context.Background(), CompletionContext{
		ConversationID: "all-signals-down",
		Query:          "What is the capital of France?",
		Response:       "Paris.",
		Model:          "test-model",
		TurnNumber:     1,
	})
	if err == nil {
		t.Fatalf("Analyze returned a score with every signal failing: overall=%v", score.Overall)
	}
	if !errors.Is(err, ErrSignalUnavailable) {
		t.Errorf("error = %v, want ErrSignalUnavailable", err)
	}
	if score != nil {
		t.Errorf("score = %+v, want nil", score)
	}
}

// TestFuseDoesNotBlendConstantWhenNoSignalIsHeavilyWeighted pins the fusion
// half of the same rule.
//
// The min-weighted blend only considers signals with weight >= 0.15. In the
// factual profile logprob_entropy is 0.10 and self_consistency is 0.12, so a
// chat turn with no retrieved documents -- the ordinary case -- clears the
// gate with nothing. Fuse used to substitute 0.5 for the missing minimum and
// blend it in at 30%, compressing every such score into [0.15, 0.85] around a
// fabricated centre. Two agreeing signals at 0.9 must fuse to 0.9, not 0.78.
func TestFuseDoesNotBlendConstantWhenNoSignalIsHeavilyWeighted(t *testing.T) {
	gf := NewGatingFusion(DefaultConfig())

	signals := []Signal{
		{Name: "logprob_entropy", Value: 0.9},
		{Name: "self_consistency", Value: 0.9},
	}
	fused, out, _ := gf.Fuse(signals, "factual", "factual")

	for _, sig := range out {
		if sig.Weight >= 0.15 {
			t.Fatalf("test premise broken: %q has weight %v, expected all below 0.15",
				sig.Name, sig.Weight)
		}
	}

	const want = 0.9
	if absFloat(fused-want) > 0.001 {
		t.Errorf("Fuse = %v, want %v. A constant 0.5 is being blended in at 30%%: "+
			"0.7*%v + 0.3*0.5 = %v", fused, want, want, 0.7*want+0.15)
	}
}

func TestAnalyzeReportsWhyASignalWasDropped(t *testing.T) {
	var calls atomic.Int64
	mod := NewModule(&MockLLMClient{
		ChatFunc: func(_ context.Context, _ string, messages []Message) (string, error) {
			last := messages[len(messages)-1].Content
			if strings.HasPrefix(last, "You are a critical fact-checker.") {
				return `{"issues": [], "reliability": 0.1}`, nil
			}
			n := calls.Add(1)
			return "Distinct sample answer " + string(rune('A'+n)), nil
		},
		EmbeddingsFunc: func(_ context.Context, _ string, _ []string) ([][]float64, error) {
			return nil, errors.New("chat model cannot embed")
		},
	}, Config{BaseWeights: DefaultConfig().BaseWeights})

	score, err := mod.Analyze(context.Background(), CompletionContext{
		ConversationID: "dropped-signal-test",
		Query:          "What was Project Bluebird?",
		Response:       "Project Bluebird began in 1950.",
		Model:          "test-model",
		TurnNumber:     1,
	})
	if err != nil {
		t.Fatalf("Analyze returned error when one signal survived: %v", err)
	}
	if score.SignalFailures["self_consistency"] == "" {
		t.Fatalf("expected SignalFailures to report self_consistency; got %+v", score.SignalFailures)
	}
	if score.SignalFailures["rag_grounding"] == "" {
		t.Fatalf("expected SignalFailures to report rag_grounding; got %+v", score.SignalFailures)
	}
}
