// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package confidence

import (
	"context"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"
)

// Module — Main Confidence Analyzer Orchestrator
//
// Coordinates the full 8-signal confidence pipeline:
//   1. Adversarial self-audit (logprob entropy proxy)
//   2. Self-consistency via sampling
//   3. Hybrid NLI + embedding RAG grounding
//   4. Claim dependency graph with DAG propagation
//   5. Adversarial perturbation resilience testing
//   6. Cross-model epistemic disagreement decomposition
//   7. Pre/post confidence delta (confabulation detection)
//   8. Inference-time behavioral hesitation metrics
//
// Post-signal processing:
//   - Dynamic signal exclusion (unavailable signals omitted)
//   - Cross-signal coherence suppression
//   - Non-linear min-weighted fusion with graduated veto
//   - Adaptive domain-conditioned gating
//   - Temporal trajectory update with pattern detection
//
// The pipeline runs signals concurrently where possible, then fuses them
// through the adaptive gating network. Results are recorded in the temporal
// trajectory for multi-turn drift detection.

// Module is the main confidence analyzer implementation.
type Module struct {
	cfg        Config
	client     LLMClient
	signals    *BaseSignals
	claims     *ClaimAnalyzer
	perturb    *PerturbationTester
	delta      *DeltaAnalyzer
	crossModel *CrossModelTester
	fusion     *GatingFusion
	trajectory *TrajectoryTracker

	// Pre-generation confidence cache (query hash → score)
	preConfCache   map[string]float64
	preConfCacheMu sync.RWMutex
}

// NewModule creates a fully wired confidence module.
func NewModule(client LLMClient, cfg Config) *Module {
	return &Module{
		cfg:          cfg,
		client:       client,
		signals:      NewBaseSignals(client),
		claims:       NewClaimAnalyzer(client, cfg),
		perturb:      NewPerturbationTester(client, cfg),
		delta:        NewDeltaAnalyzer(client),
		crossModel:   NewCrossModelTester(client, cfg),
		fusion:       NewGatingFusion(cfg),
		trajectory:   NewTrajectoryTracker(cfg),
		preConfCache: make(map[string]float64),
	}
}

// Analyzer interface implementation

// Analyze runs the full confidence pipeline on a completed response.
func (m *Module) Analyze(ctx context.Context, cc CompletionContext) (*ConfidenceScore, error) {
	start := time.Now()

	// Classify domain and question type for fusion weighting.
	domain := m.fusion.ClassifyDomain(cc.Query)
	qtype := m.fusion.ClassifyQuestionType(cc.Query)

	// Collect all signals concurrently.
	type signalResult struct {
		name  string
		value float64
		meta  map[string]any
		err   error
	}

	results := make(chan signalResult, 8)
	var wg sync.WaitGroup

	// --- Signal 1: Logprob entropy proxy ---
	wg.Add(1)
	go func() {
		defer wg.Done()
		val, err := m.signals.LogprobEntropy(ctx, cc.Query, cc.Response, cc.Model)
		results <- signalResult{name: "logprob_entropy", value: val, err: err}
	}()

	// --- Signal 2: Self-consistency ---
	wg.Add(1)
	go func() {
		defer wg.Done()
		val, err := m.signals.SelfConsistency(ctx, cc.Query, cc.Model, 3)
		results <- signalResult{name: "self_consistency", value: val, err: err}
	}()

	// --- Signal 3: RAG grounding ---
	wg.Add(1)
	go func() {
		defer wg.Done()
		val, err := m.signals.RAGGrounding(ctx, cc.Response, cc.RAGDocuments)
		results <- signalResult{name: "rag_grounding", value: val, err: err}
	}()

	// --- Signal 4: Claim dependency graph ---
	var claimGraph *ClaimGraph
	if m.cfg.EnableClaimGraph {
		wg.Add(1)
		go func() {
			defer wg.Done()
			graph, err := m.claims.Analyze(ctx, cc.Response, cc.RAGDocuments)
			if err == nil && graph != nil {
				claimGraph = graph
				results <- signalResult{
					name:  "claim_graph",
					value: graph.MinLeafConf,
					meta:  map[string]any{"total_claims": len(graph.Claims)},
				}
			} else {
				if err == nil {
					err = fmt.Errorf("%w: claim graph analysis returned no graph", ErrSignalUnavailable)
				}
				results <- signalResult{name: "claim_graph", err: err}
			}
		}()
	}

	// --- Signal 5: Perturbation resilience ---
	var perturbResults []PerturbationResult
	if m.cfg.EnablePerturbation {
		wg.Add(1)
		go func() {
			defer wg.Done()
			pri, pResults, err := m.perturb.Test(ctx, cc.Query, cc.Response, cc.Model)
			perturbResults = pResults
			results <- signalResult{
				name:  "perturbation",
				value: pri,
				meta:  map[string]any{"perturbation_count": len(pResults)},
				err:   err,
			}
		}()
	}

	// --- Signal 6: Cross-model epistemic disagreement ---
	var crossModelResult *CrossModelResult
	if m.cfg.EnableCrossModel && len(m.cfg.CrossModels) > 0 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			cmr, err := m.crossModel.Test(ctx, cc.Query, cc.Response, cc.Model)
			if err == nil && cmr != nil {
				crossModelResult = cmr
				results <- signalResult{
					name:  "cross_model",
					value: cmr.ConfidenceSignal,
					meta: map[string]any{
						"agreement":          cmr.AgreementScore,
						"epistemic_fraction": cmr.EpistemicFraction,
						"models_count":       len(cmr.Models),
					},
				}
			} else {
				if err == nil {
					err = fmt.Errorf("%w: cross-model test returned no result", ErrSignalUnavailable)
				}
				results <- signalResult{name: "cross_model", err: err}
			}
		}()
	}

	// --- Signal 7: Pre/post confidence delta ---
	var preConf float64
	prePostAvailable := false
	if m.cfg.EnablePrePost {
		// Check cache first
		m.preConfCacheMu.RLock()
		cached, ok := m.preConfCache[cc.Query]
		m.preConfCacheMu.RUnlock()

		if ok {
			preConf = cached
			prePostAvailable = true
		} else {
			// Pre-confidence should ideally be called before generation.
			// If not cached, compute it now (less ideal but still useful).
			var err error
			preConf, err = m.delta.PreConfidence(ctx, cc.Query, cc.Model)
			if err == nil {
				prePostAvailable = true
			} else {
				// No pre-generation reading means there is no delta to
				// measure. Previously this wrote preConf = 0.5 and fed a
				// fabricated delta into fusion.
				preConf = 0
			}
		}
	}

	// --- Signal 7: Hesitation ---
	// Default to 1.0 (no hesitation observed = full confidence from this signal).
	// 0.0 would mean "max hesitation" which is wrong when we have no data.
	hesitationIndex := 1.0
	var hesitationMetrics *HesitationMetrics
	if m.cfg.EnableHesitation && cc.Hesitation != nil {
		hesitationMetrics = cc.Hesitation
		hesitationIndex = cc.Hesitation.Index
	}

	// Wait for all concurrent signals.
	go func() {
		wg.Wait()
		close(results)
	}()

	// Collect signal values.
	signalMap := make(map[string]signalResult)
	for sr := range results {
		signalMap[sr.name] = sr
	}

	// Build signal slice for fusion — ONLY include signals that have real
	// data. Disabled/unavailable signals are excluded entirely so they
	// don't dilute the discriminating signals with neutral 0.5 values.
	signals := make([]Signal, 0, 8)
	// P3-103. Every `attempted++` below sits beside the append it qualifies,
	// so a signal cannot be added to the ensemble without being counted into
	// its denominator -- the drift this figure exists to prevent.
	attempted := 0
	signalFailures := make(map[string]string)
	recordDropped := func(name string, sr signalResult, ok bool) {
		var reason string
		if !ok {
			reason = "signal did not report a result"
		} else if sr.err != nil {
			reason = sr.err.Error()
		}
		if reason != "" {
			signalFailures[name] = reason
			log.Printf("CONFIDENCE_SIGNAL_FAILED | signal=%s err=%s", name, reason)
		}
	}

	// Always-active LLM-backed signals (produce real results from goroutines).
	for _, name := range []string{"logprob_entropy", "self_consistency", "rag_grounding"} {
		attempted++
		sr, ok := signalMap[name]
		if ok && sr.err == nil {
			signals = append(signals, Signal{Name: name, Value: sr.value, Meta: sr.meta})
		} else {
			recordDropped(name, sr, ok)
		}
		// If errored, omit — don't pollute fusion with neutral 0.5.
	}

	// Conditionally-enabled signals — only include if enabled AND produced data.
	if m.cfg.EnableClaimGraph {
		attempted++
		if sr, ok := signalMap["claim_graph"]; ok && sr.err == nil {
			signals = append(signals, Signal{Name: "claim_graph", Value: sr.value, Meta: sr.meta})
		} else {
			recordDropped("claim_graph", sr, ok)
		}
	}
	if m.cfg.EnablePerturbation {
		attempted++
		if sr, ok := signalMap["perturbation"]; ok && sr.err == nil {
			signals = append(signals, Signal{Name: "perturbation", Value: sr.value, Meta: sr.meta})
		} else {
			recordDropped("perturbation", sr, ok)
		}
	}
	if m.cfg.EnableCrossModel && len(m.cfg.CrossModels) > 0 {
		attempted++
		if sr, ok := signalMap["cross_model"]; ok && sr.err == nil {
			signals = append(signals, Signal{Name: "cross_model", Value: sr.value, Meta: sr.meta})
		} else {
			recordDropped("cross_model", sr, ok)
		}
	}
	if m.cfg.EnablePrePost && prePostAvailable {
		attempted++
		// Placeholder — will be updated after fusion and re-fused.
		signals = append(signals, Signal{Name: "pre_post_delta", Value: 0.5})
	}
	if hesitationMetrics != nil {
		attempted++
		// Only include hesitation when we have actual streaming data.
		signals = append(signals, Signal{Name: "hesitation", Value: hesitationIndex})
	}

	// --- Fusion: compute post-generation confidence ---
	//
	// With zero usable signals there is no measurement to report. Fuse would
	// return 0.0, which reads downstream as "maximally unconfident" -- a
	// confident claim about an answer nothing was learned about. Refuse
	// instead, and let the caller omit the signal.
	if len(signals) == 0 {
		return nil, fmt.Errorf("%w: every confidence signal failed for this response", ErrSignalUnavailable)
	}

	postConf, fusedSignals, shaping := m.fusion.Fuse(signals, domain, qtype)

	// --- Pre/post delta ---
	var deltaVal float64
	var diagnosis string
	if m.cfg.EnablePrePost && prePostAvailable {
		deltaVal, diagnosis = ComputeDelta(preConf, postConf)

		// Update the pre_post_delta signal with actual value and re-fuse.
		for i := range fusedSignals {
			if fusedSignals[i].Name == "pre_post_delta" {
				// Convert delta to a confidence-like score:
				// stable (small delta) = high confidence, large delta = low confidence
				deltaConfidence := 1.0 - clamp(absFloat(deltaVal)*2.0, 0.0, 1.0)
				fusedSignals[i].Value = deltaConfidence
				fusedSignals[i].Meta = map[string]any{
					"delta":     deltaVal,
					"diagnosis": diagnosis,
				}
				break
			}
		}
		// Re-fuse with the updated delta signal.
		// The re-fuse is the one that produced the score, so its account is the
		// one that describes it.
		postConf, fusedSignals, shaping = m.fusion.Fuse(fusedSignals, domain, qtype)
	}

	// --- Trajectory update ---
	m.trajectory.Record(cc.ConversationID, postConf)
	traj := m.trajectory.Get(cc.ConversationID)

	var trajHealth float64
	var trajPattern string
	if traj != nil {
		trajHealth = traj.Health
		trajPattern = string(traj.Pattern)
	}

	// --- Action decision ---
	action := m.decideAction(postConf, trajHealth, deltaVal)

	// --- Build claim summary ---
	var claimSummary ClaimSummary
	if claimGraph != nil {
		verified := 0
		weakest := ""
		weakestConf := 1.0
		for _, c := range claimGraph.Claims {
			if c.EffConfidence > 0.7 {
				verified++
			}
			if c.EffConfidence < weakestConf {
				weakestConf = c.EffConfidence
				weakest = c.Text
			}
		}
		claimSummary = ClaimSummary{
			TotalClaims:    len(claimGraph.Claims),
			VerifiedClaims: verified,
			MinEffective:   claimGraph.MinLeafConf,
			WeakestClaim:   truncate(weakest, 120),
		}
	}

	// --- Build explanation ---
	explanation := m.buildExplanation(postConf, action, fusedSignals, diagnosis, trajPattern, perturbResults)

	// --- Hesitation index ---
	if hesitationMetrics != nil {
		hesitationIndex = hesitationMetrics.Index
	}

	score := &ConfidenceScore{
		Overall:           postConf,
		Signals:           fusedSignals,
		Shaping:           shaping,
		SignalsAttempted:  attempted,
		SignalFailures:    signalFailures,
		TrajectoryHealth:  trajHealth,
		TrajectoryPattern: trajPattern,
		PerturbationPRI:   signalMap["perturbation"].value,
		CrossModelResult:  crossModelResult,
		PreConfidence:     preConf,
		PostConfidence:    postConf,
		PrePostDelta:      deltaVal,
		ClaimSummary:      claimSummary,
		HesitationIndex:   hesitationIndex,
		Domain:            domain,
		QuestionType:      qtype,
		Action:            action,
		Explanation:       explanation,
		Timestamp:         time.Now(),
		DurationMs:        time.Since(start).Milliseconds(),
	}

	return score, nil
}

// PreGenerationConfidence estimates confidence before the LLM generates.
// Call this before inference and cache the result for the post-generation delta.
func (m *Module) PreGenerationConfidence(ctx context.Context, query string, model string) (float64, error) {
	if !m.cfg.EnablePrePost {
		return 0, fmt.Errorf("%w: pre/post delta is disabled", ErrSignalUnavailable)
	}

	conf, err := m.delta.PreConfidence(ctx, query, model)
	if err != nil {
		return 0, err
	}

	// Cache for later use in Analyze.
	m.preConfCacheMu.Lock()
	m.preConfCache[query] = conf
	m.preConfCacheMu.Unlock()

	return conf, nil
}

// UpdateTrajectory records a new confidence point.
func (m *Module) UpdateTrajectory(conversationID string, score float64) {
	m.trajectory.Record(conversationID, score)
}

// GetTrajectory returns the trajectory for a conversation.
func (m *Module) GetTrajectory(conversationID string) *Trajectory {
	return m.trajectory.Get(conversationID)
}

// Internal helpers

// decideAction determines what the system should do based on confidence signals.
func (m *Module) decideAction(overall float64, trajHealth float64, delta float64) ActionDecision {
	// Trajectory degradation overrides raw score.
	if trajHealth > 0 && trajHealth < 0.3 {
		// Trajectory is in decay or cliff — be cautious regardless of point score.
		if overall > m.cfg.ThresholdCaveat {
			return ActionCaveat
		}
		return ActionVerify
	}

	// Large pre/post delta is a red flag.
	if absFloat(delta) > 0.3 {
		if overall > m.cfg.ThresholdPass {
			return ActionCaveat // Downgrade from pass
		}
		if overall > m.cfg.ThresholdVerify {
			return ActionVerify // Downgrade from caveat
		}
		return ActionRefuse
	}

	// Standard thresholds.
	switch {
	case overall >= m.cfg.ThresholdPass:
		return ActionPass
	case overall >= m.cfg.ThresholdCaveat:
		return ActionCaveat
	case overall >= m.cfg.ThresholdVerify:
		return ActionVerify
	default:
		return ActionRefuse
	}
}

// buildExplanation generates a human-readable explanation of the confidence score.
func (m *Module) buildExplanation(
	overall float64,
	action ActionDecision,
	signals []Signal,
	diagnosis string,
	trajPattern string,
	perturbResults []PerturbationResult,
) string {
	var b strings.Builder

	_ = action
	fmt.Fprintf(&b, "Confidence: %.0f%%. ", overall*100)

	// Dominant signal.
	var strongest, weakest Signal
	strongest.Value = -1
	weakest.Value = 2
	for _, s := range signals {
		if s.Value > strongest.Value {
			strongest = s
		}
		if s.Value < weakest.Value {
			weakest = s
		}
	}

	if strongest.Name != "" {
		fmt.Fprintf(&b, "Strongest signal: %s (%.0f%%). ", formatSignalName(strongest.Name), strongest.Value*100)
	}
	if weakest.Name != "" && weakest.Value < 0.5 {
		fmt.Fprintf(&b, "Weakest: %s (%.0f%%). ", formatSignalName(weakest.Name), weakest.Value*100)
	}

	// Delta diagnosis.
	if diagnosis != "" && diagnosis != "stable" {
		switch diagnosis {
		case "possible_confabulation":
			b.WriteString("Warning: model was initially unsure but produced a confident-sounding answer. ")
		case "factual_error":
			b.WriteString("Warning: model expected to know the answer but produced inconsistent results. ")
		case "mild_overconfidence":
			b.WriteString("Note: slight overconfidence detected. ")
		case "mild_underperformance":
			b.WriteString("Note: answer slightly below model's self-assessed capability. ")
		}
	}

	// Trajectory.
	if trajPattern != "" && trajPattern != "stable" {
		switch trajPattern {
		case "decay":
			b.WriteString("Trajectory: confidence has been declining across recent turns. ")
		case "cliff":
			b.WriteString("Trajectory: sudden confidence drop detected. ")
		case "oscillate":
			b.WriteString("Trajectory: confidence is oscillating — model may be uncertain about the topic. ")
		}
	}

	// Perturbation divergence.
	if len(perturbResults) > 0 {
		diverged := 0
		for _, pr := range perturbResults {
			if pr.Diverged {
				diverged++
			}
		}
		if diverged > 0 {
			fmt.Fprintf(&b, "Perturbation: %d/%d reformulations produced different answers. ", diverged, len(perturbResults))
		}
	}

	return strings.TrimSpace(b.String())
}

func formatSignalName(name string) string {
	replacer := strings.NewReplacer("_", " ")
	return replacer.Replace(name)
}

// truncate is defined in claims.go
// clamp is defined in perturbation.go

func absFloat(x float64) float64 {
	if x < 0 {
		return -x
	}
	return x
}
