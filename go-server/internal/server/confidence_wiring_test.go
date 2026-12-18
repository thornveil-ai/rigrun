// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"hash/fnv"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/memory"
)

// P1-5.
//
// internal/confidence -- eight signals, a fusion network and a trajectory
// tracker -- was imported by exactly one thing in the whole
// module: cmd/confidence-eval, an offline benchmark harness. No server
// handler, no route, no UI. These tests drive the real route on a real
// Server, so a confidence value provably reaches an HTTP response.
//
// They also pin the two things that make the number trustworthy rather than
// decorative: signals that cannot be computed are absent (not defaulted to a
// plausible 0.5), and a failed analysis is an error (not a neutral score).

// confidenceJudgeBackend is a stand-in for the local model that plays judge.
//
// Chat answers the adversarial self-audit prompt with real JSON; embeddings
// are a deterministic bag of words, so self-consistency measures actual
// similarity rather than a constant.
type confidenceJudgeBackend struct {
	*backend.MockBackend
	reliability float64
	chatErr     error
	embedErr    error
}

func newConfidenceJudgeBackend(reliability float64) *confidenceJudgeBackend {
	j := &confidenceJudgeBackend{MockBackend: backend.NewMockBackend(), reliability: reliability}
	j.ChatFunc = func(ctx context.Context, model string, messages []llm.Message) (*llm.ChatResponse, error) {
		if j.chatErr != nil {
			return nil, j.chatErr
		}
		last := messages[len(messages)-1].Content
		var body string
		switch {
		case strings.HasPrefix(last, "You are a critical fact-checker."):
			body = `{"issues": [], "reliability": ` + formatFloat(j.reliability) + `}`
		default:
			// A self-consistency sample: vary it a little so the embeddings
			// are not byte-identical and the fast path is not taken.
			body = "Paris is the capital city of France."
		}
		return &llm.ChatResponse{Message: llm.Message{Role: "assistant", Content: body}}, nil
	}
	j.GenerateEmbeddingFunc = func(ctx context.Context, model string, text string) ([]float64, error) {
		if j.embedErr != nil {
			return nil, j.embedErr
		}
		return bagOfWordsVector(text), nil
	}
	return j
}

func formatFloat(f float64) string {
	b, _ := json.Marshal(f)
	return string(b)
}

func bagOfWordsVector(text string) []float64 {
	const dims = 256
	v := make([]float64, dims)
	for _, word := range strings.Fields(strings.ToLower(text)) {
		word = strings.Trim(word, ".,?!;:\"'()[]")
		if word == "" {
			continue
		}
		h := fnv.New64a()
		_, _ = h.Write([]byte(word))
		v[h.Sum64()%dims]++
	}
	var mag float64
	for _, x := range v {
		mag += x * x
	}
	if mag > 0 {
		mag = math.Sqrt(mag)
		for i := range v {
			v[i] /= mag
		}
	}
	return v
}

func confidenceRig(t *testing.T, b backend.FullBackend) *Server {
	t.Helper()
	return NewServerWithConfig(0, ServerConfig{
		Auth:    NoAuthConfig(),
		Backend: b,
	})
}

func postConfidence(t *testing.T, srv *Server, body ConfidenceRequest) *httptest.ResponseRecorder {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshalling request: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/confidence", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	// Through the real mux: if the route is not registered this 404s.
	srv.router.ServeHTTP(rec, req)
	return rec
}

// TestConfidenceScoreReachesHTTPResponse is the P1-5 acceptance criterion.
func TestConfidenceScoreReachesHTTPResponse(t *testing.T) {
	t.Setenv("RIGRUN_CONFIDENCE_ENABLED", "1")
	srv := confidenceRig(t, newConfidenceJudgeBackend(0.86))

	rec := postConfidence(t, srv, ConfidenceRequest{
		ConversationID: "conf-wiring",
		Query:          "What is the capital of France?",
		Response:       "The capital of France is Paris.",
		Model:          "judge-model",
		TurnNumber:     1,
	})

	if rec.Code == http.StatusNotFound {
		t.Fatal("POST /v1/chat/confidence = 404: the route is not registered on the real mux")
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200. body: %s", rec.Code, rec.Body.String())
	}

	var got ConfidenceResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decoding %q: %v", rec.Body.String(), err)
	}
	if got.Overall <= 0 || got.Overall > 1 {
		t.Errorf("overall = %v, want a real score in (0,1]", got.Overall)
	}
	if got.SignalsUsed == 0 || len(got.Signals) == 0 {
		t.Fatal("no signals contributed; a score with zero inputs is not a measurement")
	}
	if got.Action == "" {
		t.Error("action is empty; the user is shown a bare number with no recommended handling")
	}
	if got.Explanation == "" {
		t.Error("explanation is empty; a confidence number with no reasoning is not inspectable")
	}
	// Every reported signal must carry the weight it was fused at, so a
	// client can show what drove the score.
	for _, sig := range got.Signals {
		if sig.Weight <= 0 {
			t.Errorf("signal %q has weight %v; want > 0", sig.Name, sig.Weight)
		}
	}
}

// TestConfidenceOmitsUncomputableSignals: an ordinary chat turn has no
// retrieved documents, so rag_grounding -- the heaviest weight in the factual
// profile -- has nothing to measure. It must be absent, not a constant 0.5
// wearing the costume of a measurement.
func TestConfidenceOmitsUncomputableSignals(t *testing.T) {
	t.Setenv("RIGRUN_CONFIDENCE_ENABLED", "1")
	srv := confidenceRig(t, newConfidenceJudgeBackend(0.9))

	rec := postConfidence(t, srv, ConfidenceRequest{
		Query:    "What is the capital of France?",
		Response: "The capital of France is Paris.",
		Model:    "judge-model",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200. body: %s", rec.Code, rec.Body.String())
	}
	var got ConfidenceResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	for _, sig := range got.Signals {
		if sig.Name == "rag_grounding" {
			t.Errorf("rag_grounding reported value %v with no reference documents supplied; "+
				"an uncomputable signal must be omitted, not defaulted", sig.Value)
		}
	}
}

// TestConfidenceRefusesRatherThanGuessing: when the judge backend is down
// there is no measurement, so there must be no number.
func TestConfidenceRefusesRatherThanGuessing(t *testing.T) {
	t.Setenv("RIGRUN_CONFIDENCE_ENABLED", "1")
	j := newConfidenceJudgeBackend(0.9)
	j.chatErr = errors.New("judge backend unreachable")
	j.embedErr = errors.New("judge backend unreachable")
	srv := confidenceRig(t, j)

	rec := postConfidence(t, srv, ConfidenceRequest{
		Query:    "What is the capital of France?",
		Response: "The capital of France is Paris.",
		Model:    "judge-model",
	})

	if rec.Code == http.StatusOK {
		t.Fatalf("status = 200 with every signal failing; body: %s", rec.Body.String())
	}
	var got ConfidenceResponse
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	if got.Overall != 0 {
		t.Errorf("overall = %v on a failed analysis; want no score at all", got.Overall)
	}
}

// TestConfidenceEnabledByDefault: the measured signal is good enough to
// serve without an operator opt-in (AUROC 0.954, 90% action accuracy with no
// ground-truth reference -- see confidence_handlers.go). The cost is paid per
// explicit request, so the click is the opt-in.
func TestConfidenceEnabledByDefault(t *testing.T) {
	t.Setenv("RIGRUN_CONFIDENCE_ENABLED", "")
	srv := confidenceRig(t, newConfidenceJudgeBackend(0.9))

	rec := postConfidence(t, srv, ConfidenceRequest{
		Query:    "What is the capital of France?",
		Response: "The capital of France is Paris.",
		Model:    "judge-model",
	})
	if rec.Code == http.StatusNotImplemented {
		t.Fatal("confidence scoring is off by default; a user cannot see it without configuration")
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200. body: %s", rec.Code, rec.Body.String())
	}
}

// TestConfidenceCanBeDisabled: an operator who does not want the extra model
// calls gets a clear refusal, not a fabricated score.
func TestConfidenceCanBeDisabled(t *testing.T) {
	t.Setenv("RIGRUN_CONFIDENCE_ENABLED", "0")
	srv := confidenceRig(t, newConfidenceJudgeBackend(0.9))

	rec := postConfidence(t, srv, ConfidenceRequest{
		Query:    "What is the capital of France?",
		Response: "The capital of France is Paris.",
		Model:    "judge-model",
	})
	if rec.Code == http.StatusNotFound {
		t.Fatal("route not registered; disabled must mean 'refuses', not 'absent'")
	}
	if rec.Code != http.StatusNotImplemented {
		t.Errorf("status = %d, want 501 when RIGRUN_CONFIDENCE_ENABLED=0", rec.Code)
	}
	if strings.Contains(strings.ToLower(rec.Body.String()), "\"overall\"") {
		t.Error("a score was returned while confidence scoring is disabled")
	}
}

func TestConfidenceGivesNoVerdictOnOneSignal(t *testing.T) {
	t.Setenv("RIGRUN_CONFIDENCE_ENABLED", "1")
	j := newConfidenceJudgeBackend(0.1)
	var sampleSeq atomic.Int64
	j.ChatFunc = func(_ context.Context, _ string, messages []llm.Message) (*llm.ChatResponse, error) {
		last := messages[len(messages)-1].Content
		if strings.HasPrefix(last, "You are a critical fact-checker.") {
			return &llm.ChatResponse{
				Message: llm.Message{Role: "assistant", Content: `{"issues": [], "reliability": 0.1}`},
			}, nil
		}
		n := sampleSeq.Add(1)
		return &llm.ChatResponse{
			Message: llm.Message{Role: "assistant", Content: "Sample answer variant " + formatFloat(float64(n))},
		}, nil
	}
	j.embedErr = errors.New("chat model does not support embeddings")

	srv := confidenceRig(t, j)
	rec := postConfidence(t, srv, ConfidenceRequest{
		Query:    "What was Project Bluebird?",
		Response: "Project Bluebird began in 1950.",
		Model:    "judge-model",
	})

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 when only one signal completed; body: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), `"action"`) {
		t.Fatalf("expected no verdict action in body when fewer than two signals completed; got: %s", rec.Body.String())
	}
}

func TestConfidenceUsesEmbeddingServiceWhenConfigured(t *testing.T) {
	t.Setenv("RIGRUN_CONFIDENCE_ENABLED", "1")
	j := newConfidenceJudgeBackend(0.85)
	var sampleSeq atomic.Int64
	j.ChatFunc = func(_ context.Context, _ string, messages []llm.Message) (*llm.ChatResponse, error) {
		last := messages[len(messages)-1].Content
		if strings.HasPrefix(last, "You are a critical fact-checker.") {
			return &llm.ChatResponse{
				Message: llm.Message{Role: "assistant", Content: `{"issues": [], "reliability": 0.85}`},
			}, nil
		}
		n := sampleSeq.Add(1)
		return &llm.ChatResponse{
			Message: llm.Message{Role: "assistant", Content: "Project Bluebird started in 1950 variant " + formatFloat(float64(n))},
		}, nil
	}
	j.embedErr = errors.New("chat model does not support embeddings")

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:             NoAuthConfig(),
		Backend:          j,
		EmbeddingService: memory.NewEmbeddingServiceWithGenerator(fixedEmbedder{}, nil),
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	rec := postConfidence(t, srv, ConfidenceRequest{
		Query:    "What was Project Bluebird?",
		Response: "Project Bluebird began in 1950.",
		Model:    "judge-model",
	})

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 when EmbeddingService provides self-consistency embeddings; body: %s", rec.Code, rec.Body.String())
	}
	var got ConfidenceResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.SignalsUsed < 2 {
		t.Fatalf("SignalsUsed = %d, want >= 2", got.SignalsUsed)
	}
	if strings.Contains(got.Explanation, "(pass)") || strings.Contains(got.Explanation, "(refuse)") {
		t.Fatalf("Explanation still prints raw action word: %q", got.Explanation)
	}
}
