// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/thornveil-ai/rigrun/internal/confidence"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/memory"
)

// P1-5: hallucination confidence scoring, reachable from the app.
//
// internal/confidence was imported by exactly one thing -- cmd/confidence-eval,
// an offline benchmark harness. This file is the production entry point.
//
// WHY ON DEMAND, NOT AUTOMATIC.
//
// A full analysis costs four to five extra LLM round trips (an adversarial
// self-audit, three self-consistency samples, embeddings) and measured 15-90
// seconds per response against a local gemma4:e4b. Running that inline on
// every chat turn would multiply latency and token spend roughly 5x for a
// signal most turns do not need. So the user asks for it on the answer they
// doubt, and pays the cost knowingly.
//
// WHAT IS NOT HERE: no cached "last known" score, no neutral default. If the
// analysis cannot run, this endpoint returns an error and the client shows
// nothing. A confidence number is a measurement or it is absent.

// ConfidenceRequest is the body of POST /v1/chat/confidence.
type ConfidenceRequest struct {
	// ConversationID scopes the multi-turn trajectory tracker. Optional.
	ConversationID string `json:"conversation_id,omitempty"`
	// Query is the user turn that produced Response.
	Query string `json:"query"`
	// Response is the assistant answer being evaluated.
	Response string `json:"response"`
	// Model that produced Response. Also used as the judge model unless
	// RIGRUN_CONFIDENCE_MODEL is set.
	Model string `json:"model,omitempty"`
	// TurnNumber is the 1-based turn index, for trajectory tracking.
	TurnNumber int `json:"turn_number,omitempty"`
	// RAGDocuments are the passages that were actually retrieved for this
	// turn. Supplying them enables the rag_grounding signal, which is the
	// strongest discriminator the module has: it checks the answer against
	// real references rather than against the model's own memory.
	//
	// Omit them and rag_grounding is absent from the result -- it is NOT
	// approximated. Do not pass a known-correct answer here; that measures
	// nothing except your own labelling.
	RAGDocuments []confidence.RAGDocument `json:"rag_documents,omitempty"`
}

// ConfidenceSignalView is one contributing signal, exposed so a user can see
// WHY a score is what it is rather than being handed a bare number.
type ConfidenceSignalView struct {
	Name   string  `json:"name"`
	Value  float64 `json:"value"`
	Weight float64 `json:"weight"`
}

// ConfidenceResponse is the body of a successful confidence check.
type ConfidenceResponse struct {
	// Overall is the fused score in [0,1]. Present only when it was measured.
	Overall float64 `json:"overall"`
	// Action is the recommended handling: pass, caveat, verify, refuse.
	Action string `json:"action"`
	// Explanation is human-readable reasoning for the score.
	Explanation string `json:"explanation"`
	// Signals lists every signal that actually contributed. Signals that
	// could not be computed are omitted entirely rather than reported as a
	// neutral value.
	Signals []ConfidenceSignalView `json:"signals"`
	// SignalsUsed is len(Signals), surfaced so a client can tell a score
	// backed by four signals from one backed by one.
	SignalsUsed int `json:"signals_used"`
	// SignalsAttempted is how many signals this configuration asked for.
	//
	// FINISH.md P3-103. `SignalsUsed` on its own has no denominator, so a
	// client cannot tell a verdict backed by the whole ensemble -- the thing
	// the published 0.954 AUROC was measured on -- from one backed by a single
	// signal at weight 0.10 because the other seven failed. Both read "1".
	// With the denominator the client can degrade its language instead of
	// restating a warrant that does not cover the run.
	SignalsAttempted int    `json:"signals_attempted"`
	Domain           string `json:"domain,omitempty"`

	// Shaping says which of the fusion's mechanisms moved this score, and
	// carries the thresholds it decided by.
	//
	// PARITY 9.2. The client's "Why?" panel listed every signal's value and
	// weight and left the reader to work out which one mattered. They cannot:
	// the fusion is not a weighted average. The lowest significant signal is
	// blended in at a fixed share and one scoring below the veto threshold
	// caps the result outright, and neither is visible in a column of
	// percentages. The module that applies those rules is the only thing that
	// can say which one fired, so it says so rather than the client guessing.
	Shaping confidence.WhatShapedTheScore `json:"shaping"`
	// Model is the judge model that produced the assessment.
	Model      string `json:"model,omitempty"`
	DurationMs int64  `json:"duration_ms"`
}

// confidenceEnabled reports whether the confidence endpoint will serve.
//
// Default: ON. Set RIGRUN_CONFIDENCE_ENABLED=0 to turn it off.
//
// WHAT THE SIGNAL IS WORTH, measured rather than assumed.
//
// 40 stratified cases from cmd/confidence-eval/benchmark_100.json (20 correct,
// 20 hallucinated), judge model gemma4:e4b, signals = adversarial self-audit +
// self-consistency (+ pre/post in the harness only):
//
//	                                with ground truth   WITHOUT (production)
//	AUROC                                 1.000               0.954
//	action accuracy (action == pass)      92.5%               90.0%
//	  correct answers passed              17/20               18/20
//	  hallucinations flagged              20/20               18/20
//	  hallucinations wrongly passed         0                   2
//
// TWO MEASUREMENT TRAPS, both real, both found here:
//
//  1. The harness fed each case's ground_truth in as a retrieved document.
//     ground_truth is the LABEL. rag_grounding then compares the answer
//     against the correct answer -- at the heaviest weight in the factual
//     profile -- and scores a perfect AUROC of 1.000. Production has no
//     ground truth, so that number predicts nothing. The right-hand column
//     is the honest one. Reproduce with -no-ground-truth.
//
//  2. The harness's headline "accuracy" scored score >= 0.50, which is not a
//     boundary the module uses; decideAction's pass boundary is 0.80. That
//     understated the module by 17.5 points (72.5% vs 90.0%).
//
// WHAT IS TRUSTWORTHY, AND WHAT IS NOT.
//
// The ordering is trustworthy: AUROC 0.954 means a correct answer outscores a
// hallucination ~95% of the time, and the pass/flag verdict is right 90% of
// the time. The absolute percentage is NOT calibrated as a probability of
// correctness -- hallucinations average 0.53 and correct answers 0.89, so a
// bare "53%" reads to a user as "even odds" when it actually means "probably
// wrong". Clients should lead with the verdict and treat Overall as
// supporting detail.
//
// Scope: one benchmark, one judge model. Generalisation is unmeasured.
func confidenceEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("RIGRUN_CONFIDENCE_ENABLED"))) {
	case "0", "false", "no", "off":
		return false
	}
	return true
}

// confidenceJudgeModel returns the model used to run the analysis.
func confidenceJudgeModel(requested string) string {
	if m := strings.TrimSpace(os.Getenv("RIGRUN_CONFIDENCE_MODEL")); m != "" {
		return m
	}
	return strings.TrimSpace(requested)
}

// confidenceModuleConfig builds the analyzer configuration.
//
// Perturbation testing and cross-model disagreement are left off: each adds
// several more round trips on top of an already expensive call.
func confidenceModuleConfig() confidence.Config {
	cfg := confidence.DefaultConfig()
	cfg.EnablePerturbation = false
	cfg.EnableCrossModel = false
	cfg.EnableClaimGraph = envBoolDefault("RIGRUN_CONFIDENCE_CLAIM_GRAPH", false)
	cfg.EnablePrePost = false // requires a pre-generation call we do not make
	return cfg
}

func envBoolDefault(key string, def bool) bool {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return def
	}
	v, err := strconv.ParseBool(raw)
	if err != nil {
		return def
	}
	return v
}

// backendConfidenceClient adapts the server's inference backend to the
// confidence module's LLMClient interface.
type backendConfidenceClient struct {
	s *Server
}

func (c *backendConfidenceClient) Chat(ctx context.Context, model string, messages []confidence.Message) (string, error) {
	if c.s.backend == nil {
		return "", errors.New("no inference backend configured")
	}
	msgs := make([]llm.Message, 0, len(messages))
	for _, m := range messages {
		msgs = append(msgs, llm.Message{Role: m.Role, Content: m.Content})
	}
	resp, err := c.s.backend.Chat(ctx, model, msgs)
	if err != nil {
		return "", err
	}
	if resp == nil {
		return "", errors.New("backend returned no response")
	}
	return resp.Message.Content, nil
}

func (c *backendConfidenceClient) Embeddings(ctx context.Context, model string, texts []string) ([][]float64, error) {
	c.s.mu.RLock()
	embedSvc := c.s.embeddingService
	b := c.s.backend
	c.s.mu.RUnlock()

	if embedSvc == nil && b == nil {
		return nil, errors.New("no inference backend configured")
	}
	out := make([][]float64, len(texts))
	errs := make([]error, len(texts))

	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for i, text := range texts {
		wg.Add(1)
		go func(i int, text string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			if embedSvc != nil {
				vec, err := embedSvc.Embed(ctx, memory.PrepareForEmbedding(text, 2048))
				if err == nil {
					out[i] = vec
					return
				}
				if b == nil {
					errs[i] = err
					return
				}
			}
			vec, err := b.GenerateEmbedding(ctx, model, text)
			out[i], errs[i] = vec, err
		}(i, text)
	}
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			return nil, fmt.Errorf("embedding %d of %d: %w", i+1, len(texts), err)
		}
	}
	return out, nil
}

// handleChatConfidence handles POST /v1/chat/confidence.
func (s *Server) handleChatConfidence(w http.ResponseWriter, r *http.Request) {
	if !confidenceEnabled() {
		s.writeError(w, http.StatusNotImplemented,
			"confidence scoring is disabled (RIGRUN_CONFIDENCE_ENABLED=0)")
		return
	}

	var req ConfidenceRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		s.writeErrorFrom(w, http.StatusBadRequest, "invalid request body", err)
		return
	}
	if strings.TrimSpace(req.Response) == "" {
		s.writeError(w, http.StatusBadRequest, "response is required")
		return
	}
	if strings.TrimSpace(req.Query) == "" {
		s.writeError(w, http.StatusBadRequest, "query is required")
		return
	}

	model := confidenceJudgeModel(req.Model)
	if model == "" {
		s.writeError(w, http.StatusBadRequest,
			"model is required (or set RIGRUN_CONFIDENCE_MODEL)")
		return
	}
	if s.backend == nil {
		s.writeError(w, http.StatusServiceUnavailable,
			"confidence scoring unavailable: no inference backend configured")
		return
	}

	mod := confidence.NewModule(&backendConfidenceClient{s: s}, confidenceModuleConfig())

	score, err := mod.Analyze(r.Context(), confidence.CompletionContext{
		ConversationID: req.ConversationID,
		Query:          req.Query,
		Response:       req.Response,
		Model:          model,
		TurnNumber:     req.TurnNumber,
		RAGDocuments:   req.RAGDocuments,
	})
	if err != nil {
		// No fallback score. The caller learns that nothing was measured.
		status := http.StatusBadGateway
		if errors.Is(err, confidence.ErrSignalUnavailable) {
			status = http.StatusServiceUnavailable
		}
		s.writeErrorFrom(w, status, "confidence scoring failed", err)
		return
	}

	if len(score.Signals) < 2 {
		summary := summarizeFailedConfidenceSignals(score.SignalFailures)
		insufficientMsg := httputil.Messagef(
			"could not check: %d of %d checks completed (%s)",
			len(score.Signals),
			score.SignalsAttempted,
			summary,
		)
		s.writeError(w, http.StatusServiceUnavailable, insufficientMsg)
		return
	}

	views := make([]ConfidenceSignalView, 0, len(score.Signals))
	for _, sig := range score.Signals {
		views = append(views, ConfidenceSignalView{
			Name:   sig.Name,
			Value:  sig.Value,
			Weight: sig.Weight,
		})
	}

	s.writeJSON(w, http.StatusOK, ConfidenceResponse{
		Overall:          score.Overall,
		Action:           string(score.Action),
		Explanation:      score.Explanation,
		Signals:          views,
		SignalsUsed:      len(views),
		SignalsAttempted: score.SignalsAttempted,
		Domain:           score.Domain,
		Shaping:          score.Shaping,
		Model:            model,
		DurationMs:       score.DurationMs,
	})
}

func summarizeFailedConfidenceSignals(failures map[string]string) string {
	if len(failures) == 0 {
		return "fewer than two checks produced a result"
	}
	names := make([]string, 0, len(failures))
	for name := range failures {
		names = append(names, name)
	}
	sort.Strings(names)
	parts := make([]string, 0, len(names))
	for _, name := range names {
		raw := strings.ToLower(failures[name])
		var reason string
		switch {
		case strings.Contains(raw, "reference documents"):
			reason = "no reference documents"
		case strings.Contains(raw, "embedding") || strings.Contains(raw, "embed"):
			reason = "embedding unavailable"
		case strings.Contains(raw, "parse") || strings.Contains(raw, "json"):
			reason = "unparseable model output"
		default:
			reason = "check failed"
		}
		parts = append(parts, name+": "+reason)
	}
	return strings.Join(parts, "; ")
}
