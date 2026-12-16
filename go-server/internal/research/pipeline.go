// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// PIPELINE
//
// Orchestrates the multi-step research flow:
//   Phase 1: PLAN   — LLM generates research plan with sub-topics + queries
//   Phase 2: SEARCH — Parallel DuckDuckGo searches with rate limiting
//   Phase 3: DIGEST — LLM summarizes each sub-topic's results
//   Phase 4: REPORT — LLM synthesizes all digests into markdown report

// Pipeline orchestrates the multi-step research flow.
type Pipeline struct {
	OllamaURL       string       // Ollama base URL (from config.Global().Local.OllamaURL)
	PlanningModel   string       // Model for plan/gap-plan — use best available (default: "gemma4:26b")
	ReportModel     string       // Model for single-shot report fallback (default: "gemma4:26b")
	ProseModel      string       // Model for multi-pass prose generation (default: "gemma4:26b")
	DigestModel     string       // Model for digests — use fast model (default: "gemma4:e4b")
	PreferredModel  string       // User's selected model — prefer this to avoid VRAM swaps
	Search          SearchConfig // Parallel search configuration
	Wave            WaveConfig   // Multi-wave configuration
	Progress        chan<- ProgressEvent
	EnableMultiWave bool // If true, run multi-wave; otherwise legacy single-wave
	EnableMultiPass bool // If true, use section-by-section report generation

	// Chat, when set, routes every LLM call through the configured backend
	// (e.g. vLLM / llama.cpp OpenAI-compatible /v1/chat/completions) instead of
	// the legacy Ollama-native /api/chat endpoint. The server injects this so
	// research works against whatever backend is active. When nil, the pipeline
	// falls back to the legacy Ollama HTTP path rooted at OllamaURL.
	Chat ChatFunc

	// Depth is how much research the user asked for: "quick", "standard" or
	// "deep". Empty means deep, which is what this pipeline has always done.
	//
	// P3-171: there was no depth anywhere. Every request -- a one-fact lookup
	// included -- was hardcoded to "deep" at the PlanResearch call and ran the
	// full three-wave budget, which is the difference between a twenty-second
	// answer and a multi-minute one nobody asked for. Set DepthConfig rather
	// than this field directly; it sets both this and the wave budget, and the
	// two disagreeing is how you get a strategy planned for ten queries and a
	// searcher that runs ninety.
	Depth string
}

// ResearchDepth values. See Pipeline.Depth.
const (
	DepthQuick    = "quick"
	DepthStandard = "standard"
	DepthDeep     = "deep"
)

// DefaultDepth is what a request that does not choose gets (R3).
//
// Standard (two waves, 30 queries) is the proven default; Deep (three waves,
// 90 queries) remains selectable explicitly in the depth control.
const DefaultDepth = DepthStandard

// NormaliseDepth maps a caller-supplied depth onto a known value.
//
// An unrecognised depth is DefaultDepth, not an error: depth affects how long a
// search takes and how many queries it runs, never what may leave the machine,
// so refusing the request would cost a user their research over a typo. It is
// logged by the caller instead.
func NormaliseDepth(depth string) string {
	switch strings.ToLower(strings.TrimSpace(depth)) {
	case DepthQuick:
		return DepthQuick
	case DepthStandard:
		return DepthStandard
	case DepthDeep:
		return DepthDeep
	default:
		return DefaultDepth
	}
}

// SetDepth applies a depth to BOTH halves of the pipeline that care about it:
// the strategy prompt and the per-wave query budget.
//
// Keeping them in one function is the point. They were separate values with
// separate defaults -- PlanResearch was passed a literal "deep" while the wave
// budget came from DefaultWaveConfig -- so a change to either alone produces a
// plan and a searcher that disagree about how much work this is.
func (p *Pipeline) SetDepth(depth string) {
	p.Depth = NormaliseDepth(depth)
	p.Wave = WaveConfigForDepth(p.Depth)
	// A quick lookup does not need a multi-wave gap hunt or a section-by-section
	// synthesis; both are what make deep research take minutes.
	if p.Depth == DepthQuick {
		p.EnableMultiWave = false
		p.EnableMultiPass = false
	}
}

// ChatFunc is a backend-agnostic, non-streaming chat invocation. It returns the
// assistant message content. format is an optional response-format hint
// ("json" to request structured JSON output, or "" for freeform).
type ChatFunc func(ctx context.Context, model string, messages []llm.Message, opts *llm.Options, format string) (string, error)

// ErrEmptyCompletion is returned when a model answers a research prompt with
// nothing at all. P0-238: this is the root of the zero-byte report.
//
// Every LLM call in this pipeline used to treat an empty completion as a
// SUCCESS, because that is exactly what `("", nil)` means to a Go caller. The
// JSON-parsing call sites accidentally caught it -- planner.go already records
// the symptom verbatim, `strategy JSON parse failed: unexpected end of JSON
// input (response: )` -- but the two calls that produce the REPORT parse
// nothing, so an empty completion became an empty report, which `finishReport`
// stored, the handler persisted ("0 chars markdown"), and the chat message then
// invited the user to go and read.
//
// An empty completion is never a useful answer to any prompt in this file, so
// it fails here, once, at the single point every call passes through, rather
// than being re-checked (or not) at fourteen call sites.
//
// The cause is real and known: a reasoning model spends its whole NumPredict
// budget thinking and emits no visible content. The honest report of that is an
// error naming the model, not a blank page.
var ErrEmptyCompletion = errors.New("model returned an empty completion")

// nonEmptyCompletion fails closed on a blank model answer. It is applied to the
// result of every chat invocation in this package; see ErrEmptyCompletion.
func nonEmptyCompletion(model, resp string, err error) (string, error) {
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(resp) == "" {
		return "", fmt.Errorf("%w (model=%s): it produced no visible output, most likely spending its entire token budget on reasoning", ErrEmptyCompletion, model)
	}
	return resp, nil
}

// DefaultPipeline returns a pipeline with sensible defaults.
// Ollama URL is resolved from config (config.Global().Local.OllamaURL) rather
// than hardcoded. Search provider keys (BRAVE_API_KEY, SEARXNG_URL) are read
// from environment variables.
func DefaultPipeline(progress chan<- ProgressEvent) *Pipeline {
	ollamaURL := "http://127.0.0.1:11434"
	if cfg := config.Global(); cfg != nil && cfg.Local.OllamaURL != "" {
		ollamaURL = cfg.Local.OllamaURL
	}

	searchCfg := DefaultSearchConfig()
	searchCfg.BraveAPIKey = os.Getenv("BRAVE_API_KEY")
	searchCfg.SearXNGURL = os.Getenv("SEARXNG_URL")

	return &Pipeline{
		OllamaURL:       ollamaURL,
		PlanningModel:   "gemma4:26b",
		ReportModel:     "gemma4:26b",
		ProseModel:      "gemma4:26b",
		DigestModel:     "gemma4:e4b",
		Search:          searchCfg,
		Wave:            WaveConfigForDepth(DefaultDepth),
		Progress:        progress,
		EnableMultiWave: true,
		EnableMultiPass: true,
	}
}

// AdaptModelsToAvailable queries Ollama for installed models and assigns the
// best available model to each pipeline role. This is VRAM-aware: it prefers
// the user's selected model (already loaded) to avoid costly VRAM swaps.
//
// Strategy:
//  1. If PreferredModel is set and >= 4B, use it for planning/report/prose
//     (it's already in VRAM — no swap needed)
//  2. For digest, use the smallest available model to minimize VRAM pressure
//  3. If the preferred model is small (< 4B) or unset, fall back to picking
//     the best available model from installed list
//  4. Check currently loaded models via /api/ps to avoid unnecessary swaps
func (p *Pipeline) AdaptModelsToAvailable(ctx context.Context) error {
	client := llm.NewClientWithConfig(&llm.ClientConfig{
		BaseURL: p.OllamaURL,
	})
	models, err := client.ListModels(ctx)
	if err != nil {
		return fmt.Errorf("failed to list models: %w", err)
	}
	if len(models) == 0 {
		return fmt.Errorf("no models installed in Ollama")
	}

	// Score models for each role.
	type scoredModel struct {
		name  string
		size  int64
		sizeB int // parsed param count in billions
	}

	var available []scoredModel
	for _, m := range models {
		if strings.Contains(m.Name, "embedding") || strings.Contains(m.Name, "embed") {
			continue
		}
		sm := scoredModel{name: m.Name, size: m.Size}
		sm.sizeB = parseResearchModelSize(m.Name)
		available = append(available, sm)
	}

	if len(available) == 0 {
		return fmt.Errorf("no chat models available (only embedding models found)")
	}

	// Sort by size descending.
	sort.Slice(available, func(i, j int) bool {
		return available[i].size > available[j].size
	})

	// --- VRAM-aware model selection ---
	// If the user selected a model (PreferredModel), use it for all heavy roles.
	// This avoids VRAM swapping since it's already loaded.
	preferredSize := 0
	preferredFound := false
	if p.PreferredModel != "" {
		for _, m := range available {
			if m.name == p.PreferredModel {
				preferredSize = m.sizeB
				preferredFound = true
				break
			}
		}
	}

	var mainModel scoredModel
	if preferredFound && preferredSize >= 4 {
		// User's model is capable enough — use it for all heavy roles.
		mainModel = scoredModel{name: p.PreferredModel, sizeB: preferredSize}
		log.Printf("[research] using user's model %s (%dB) for planning/report/prose (already in VRAM)",
			p.PreferredModel, preferredSize)
	} else {
		// No preferred model or it's too small. Pick the best available,
		// but prefer what's currently loaded to avoid VRAM swaps.
		loaded := p.getLoadedModels(ctx)

		// First: try to find a loaded model that's >= 4B.
		for _, lm := range loaded {
			for _, am := range available {
				if am.name == lm && am.sizeB >= 4 {
					mainModel = am
					log.Printf("[research] using already-loaded model %s (%dB) for planning/report/prose",
						am.name, am.sizeB)
					break
				}
			}
			if mainModel.name != "" {
				break
			}
		}

		// Fallback: pick the largest thinking-capable model.
		if mainModel.name == "" {
			mainModel = available[0]
			for _, m := range available {
				isThinking := strings.Contains(m.name, "gemma4") || strings.Contains(m.name, "deepseek-r1")
				if isThinking && m.sizeB >= 4 {
					mainModel = m
					break
				}
			}
		}
	}

	// Digest: pick smallest model that isn't the main model.
	// Use the main model for digest too if we only have one model,
	// or if the smallest model is the same as the main model.
	bestForDigest := mainModel
	for i := len(available) - 1; i >= 0; i-- {
		m := available[i]
		if m.name != mainModel.name && (m.sizeB >= 1 || strings.Contains(m.name, "0.6b")) {
			bestForDigest = m
			break
		}
	}

	p.PlanningModel = mainModel.name
	p.ReportModel = mainModel.name
	p.ProseModel = mainModel.name
	p.DigestModel = bestForDigest.name

	// Disable multi-pass when it won't help:
	// 1. All roles use the same model (no benefit from model swaps)
	// 2. Planning model is small (<=7B) — multi-pass overhead > quality gain
	if p.PlanningModel == p.DigestModel {
		p.EnableMultiPass = false
		log.Printf("[research] single-model mode: %s (multi-pass disabled)", p.PlanningModel)
	} else if mainModel.sizeB > 0 && mainModel.sizeB <= 7 {
		p.EnableMultiPass = false
		log.Printf("[research] small-model mode: planning=%dB (multi-pass disabled)", mainModel.sizeB)
	}

	// For small models (<=4B), reduce wave count to minimize total LLM calls.
	if mainModel.sizeB > 0 && mainModel.sizeB <= 4 {
		p.Wave.MaxWaves = 2
		log.Printf("[research] small-model mode: reduced to %d waves", p.Wave.MaxWaves)
	}

	log.Printf("[research] adaptive models: planning=%s report=%s prose=%s digest=%s preferred=%s",
		p.PlanningModel, p.ReportModel, p.ProseModel, p.DigestModel, p.PreferredModel)

	return nil
}

// getLoadedModels queries Ollama /api/ps to find currently loaded (hot) models.
// Returns model names in order of VRAM usage (largest first).
func (p *Pipeline) getLoadedModels(ctx context.Context) []string {
	url := p.OllamaURL + "/api/ps"
	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return nil
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 10*1024*1024))
	if err != nil {
		return nil
	}

	var psResp struct {
		Models []struct {
			Name     string `json:"name"`
			SizeVRAM int64  `json:"size_vram"`
		} `json:"models"`
	}
	if err := json.Unmarshal(body, &psResp); err != nil {
		return nil
	}

	// Sort by VRAM usage descending.
	sort.Slice(psResp.Models, func(i, j int) bool {
		return psResp.Models[i].SizeVRAM > psResp.Models[j].SizeVRAM
	})

	var names []string
	for _, m := range psResp.Models {
		names = append(names, m.Name)
	}
	return names
}

// parseResearchModelSize extracts param count in billions from a model name.
//
// FINISH.md P0-2663. This WAS a second implementation, and it did not know
// about Gemma 4's effective-parameter tags -- `gemma4:e4b` read 0 here and 4
// in the server, and 0 is the "unknown" sentinel that made
// AdaptModelsToAvailable evict a warm 9.6 GB model to load a cold 17 GB one.
// There is now one copy, in internal/llm, and this is a delegate so the two
// halves of the product cannot disagree about a tag again.
func parseResearchModelSize(name string) int {
	return llm.ParseModelSizeB(name)
}

// researchNumCtx returns the appropriate context window size for a research model.
// Small models (<=4B) use smaller context to avoid OOM on local GPUs; large
// models (the vLLM/server path) get a generous window — the report stage feeds
// ~5-6K-token prompts and asks for ~4K output, which overflows an 8K window and
// causes truncation/failures, so 7B+ models use 24K (well under the served 32K).
func researchNumCtx(model string) int {
	sizeB := parseResearchModelSize(model)
	switch {
	case sizeB >= 1 && sizeB <= 3:
		return 4096 // Tiny models: 4K context prevents OOM
	case sizeB >= 4 && sizeB <= 4:
		return 6144 // 4B models: 6K context
	default:
		return 24576 // 7B+ / server models: 24K so report prompt + generation fit
	}
}

// researchNumPredict returns the appropriate max generation tokens for a model.
// Small models get proportionally smaller generation budgets.
// reasoningBudgetFloor is the minimum generation budget for a reasoning model.
//
// A reasoning model emits its chain of thought FIRST, from the same budget as
// the answer. Nemotron 3 Super spent ~2.9k characters thinking about a
// research-plan prompt before writing a single character of JSON, so at the
// old 768-token cap the plan was always truncated mid-object and the pipeline
// always fell back to a canned template. The floor covers the thinking pass
// plus the structured payload.
const reasoningBudgetFloor = 4096

func researchNumPredict(model string, basePredict int) int {
	// Reasoning models: raise the FLOOR before applying any small-model cap.
	// The cap below exists to stop tiny models rambling; it must not clamp a
	// reasoning model down to a budget its thinking pass alone will exhaust.
	if llm.EmitsReasoningTokens(model) {
		if basePredict < reasoningBudgetFloor {
			return reasoningBudgetFloor
		}
		return basePredict
	}

	sizeB := parseResearchModelSize(model)
	switch {
	case sizeB >= 1 && sizeB <= 3:
		if basePredict > 1024 {
			return 1024 // Cap generation for tiny models
		}
		return basePredict
	case sizeB >= 4 && sizeB <= 4:
		if basePredict > 2048 {
			return 2048
		}
		return basePredict
	default:
		return basePredict
	}
}

// Run executes the full research pipeline and returns the final report.
func (p *Pipeline) Run(ctx context.Context, userQuery string) (*Report, error) {
	startTime := time.Now()
	researchID := fmt.Sprintf("res_%d", time.Now().UnixMilli())

	// --- Phase 0: Start ---
	p.emit(ProgressEvent{
		Phase:  "start",
		Status: "Starting research...",
		Data: StartData{
			ResearchID: researchID,
			Title:      "Researching...",
			Query:      userQuery,
		},
	})

	if p.EnableMultiWave {
		return p.runMultiWave(ctx, userQuery, startTime)
	}
	return p.runSingleWave(ctx, userQuery, startTime)
}

// runSingleWave executes the legacy single-wave pipeline (backward compat).
func (p *Pipeline) runSingleWave(ctx context.Context, userQuery string, startTime time.Time) (*Report, error) {
	// --- Phase 1: PLAN ---
	p.emit(ProgressEvent{Phase: "plan", Status: "Creating research plan..."})

	// NO FALLBACK. Planning either produces a real plan or the request fails.
	//
	// This used to drop to FallbackPlanQueries, a hardcoded six-sub-topic
	// template that appended suffixes ("overview", "key facts", "companies")
	// to the raw user text. When planning broke, the user was shown 18 queries
	// like "dont review items from earlier searchs, do some real research and
	// find out key players leaders" — presented as a research plan, with real
	// search calls spent on each one.
	//
	// A fabricated result is worse than an error in both directions: the user
	// cannot tell the feature is broken, and neither can we. The template hid
	// the actual defect (a reasoning model exhausting its token budget before
	// emitting JSON) for as long as it existed.
	plan, err := p.generatePlan(ctx, userQuery)
	if err != nil {
		return nil, fmt.Errorf("research plan generation failed: %w", err)
	}

	// FINISH.md P3-2665 -- THE DEPTH CONTROL NOW REACHES THIS PATH.
	//
	// This read `p.Search.MaxQueries` and nothing else, so the ONE user-facing
	// control over how long research takes was inert on the one depth that
	// needs it most. `SetDepth("quick")` sets `Wave.Wave1Queries = 6` AND
	// `EnableMultiWave = false`; false routes here, and the only consumer of
	// that 6 was `WaveConfig.QueryBudget`, read inside `runMultiWave`. So
	// "quick" -- documented in types.go as "one wave, one pass, no gap hunt,
	// the twenty-second answer" -- was trimmed against `Search.MaxQueries`,
	// which is 80. Driven with `research_depth: "quick"` the server logged
	// `wave1_queries=6` and then ran 25 queries over 225 sources in 222 s.
	//
	// types.go:319 warns about exactly this in prose -- "changing one without
	// the other gives you a plan for ten queries executed by a searcher
	// budgeted for ninety" -- and names SetDepth as the thing that prevents
	// it. SetDepth does set both. This path read neither.
	//
	// The two limits are not alternatives and the smaller wins: the wave
	// budget is the DEPTH the user chose, `Search.MaxQueries` is the hard
	// ceiling the searcher will not exceed whatever anyone chose. A zero or
	// negative wave budget means no depth was configured (a Pipeline built as
	// a bare struct literal rather than through NewPipeline), and then the
	// ceiling stands alone -- it must never trim a plan to nothing.
	queryLimit := p.singleWaveQueryLimit()

	totalQ := plan.TotalQueries()
	if totalQ > queryLimit {
		trimPlanToLimit(plan, queryLimit)
		totalQ = plan.TotalQueries()
	}

	p.emitPlanEvent(plan, totalQ)

	// --- Phase 2: SEARCH ---
	agentSources, searchResult, err := p.runSearch(ctx, plan, startTime)
	if err != nil {
		return nil, err
	}

	// --- Phase 3: DIGEST ---
	subTopicResults := groupBySubTopic(searchResult, plan)
	seenURLs := make(map[string]int)
	sourceIDCounter := 1
	digests := p.parallelDigestWithIDs(ctx, plan, subTopicResults, agentSources, seenURLs, &sourceIDCounter, startTime)
	allSources := collectSources(digests)

	// --- Phase 4: REPORT ---
	p.emit(ProgressEvent{Phase: "report", Status: "Writing research report..."})
	// P0-267: the `err` is the ONLY witness that what follows is a
	// concatenation rather than an analysis. It was logged and dropped.
	synthesisFallback := false
	reportContent, err := p.generateReportWithCitations(ctx, plan.Title, digests, allSources)
	if err != nil {
		log.Printf("[research] report generation failed, using digest concatenation: %v", err)
		reportContent = p.fallbackReport(plan.Title, digests)
		synthesisFallback = true
	}
	// P0-238: same guard as the multi-wave path -- a run with no report is a
	// failed run, not a successful one with an empty artefact.
	if strings.TrimSpace(reportContent) == "" {
		return nil, fmt.Errorf("research produced no report text for %d digests: %w", len(digests), ErrEmptyCompletion)
	}

	// Single-wave path runs no audit pass at all -- say so, rather than
	// letting a nil Verification imply the audit failed (P3-171).
	report := p.finishReport(plan.Title, reportContent, allSources, digests, plan.TotalQueries(), len(searchResult.EmptyQueries), startTime, nil, VerificationStatusNotAttempted, synthesisFallback, "")
	report.Plan = plan
	return report, nil
}

var (
	interWaveCooldown     = 10 * time.Second
	singleShotUnloadPause = 3 * time.Second
)

// runMultiWave executes 2-3 waves of research with gap detection.
// Enhanced with research strategy planning, credibility scoring, and follow-up generation.
func (p *Pipeline) runMultiWave(ctx context.Context, userQuery string, startTime time.Time) (*Report, error) {
	var (
		waves              []ResearchWave
		allSources         []Source
		allDigests         []Digest
		sourceIDCounter    = 1
		seenURLs           = make(map[string]int) // URL → source ID for deduplication
		totalQueries       int
		totalEmpty         int
		stopReason         string
		nextWaveGaps       []WaveGap
		prevQuestionStates = make(map[string]string)
		// P3-89: the per-wave breakdown the report panel renders. `waves`
		// above carries whole digests and sources and is discarded here;
		// this is the part a finished report has to keep.
		waveSummaries []WaveSummary
	)

	// --- Enhanced Phase 0: Strategy Planning (Feature 5) ---
	var strategy *ResearchStrategy
	strategyErr := func() error {
		p.emit(ProgressEvent{Phase: "plan", Status: "Generating research strategy..."})
		var err error
		// NO FALLBACK. FallbackStrategy fabricated research hypotheses
		// ("There are significant recent developments in X") and templated
		// questions, so a failed strategy call still produced a confident,
		// entirely synthetic research strategy. Fail the request instead.
		// P3-171: the depth the USER asked for, not a hardcoded "deep". This
		// literal was the entire depth control the product had.
		strategy, err = PlanResearch(ctx, userQuery, p.depthOrDefault(), p.invokeChat, p.PlanningModel)
		if err != nil {
			return fmt.Errorf("research strategy generation failed: %w", err)
		}

		// Emit strategy event for frontend.
		p.emit(ProgressEvent{
			Phase:  "strategy",
			Status: fmt.Sprintf("Strategy: %d questions, %d phases", len(strategy.Questions), len(strategy.SearchStrategy)),
			Data: StrategyData{
				Topic:         strategy.Topic,
				DepthLevel:    strategy.DepthLevel,
				Questions:     strategy.Questions,
				Hypotheses:    strategy.Hypotheses,
				PhaseCount:    len(strategy.SearchStrategy),
				TotalQueries:  strategy.TotalQueries(),
				EstimatedTime: strategy.EstimatedTime,
			},
		})
		return nil
	}()
	if strategyErr != nil {
		log.Printf("[research] strategy unavailable, proceeding without question gap review: %v", strategyErr)
	}

	for waveNum := 1; waveNum <= p.Wave.MaxWaves; waveNum++ {
		budget := p.Wave.QueryBudget(waveNum)
		reason := "initial"
		var openQuestionTexts []string
		if waveNum > 1 {
			reason = "gaps_detected"
			if waveNum >= 3 {
				reason = "refinement"
			}
			for _, g := range nextWaveGaps {
				if g.Kind == "question" {
					openQuestionTexts = append(openQuestionTexts, g.Text)
				}
			}
		}

		// Emit wave start.
		p.emit(ProgressEvent{
			Phase:  "wave",
			Status: fmt.Sprintf("Starting Wave %d", waveNum),
			Data: WaveStartData{
				WaveNumber:    waveNum,
				TotalWaves:    p.Wave.MaxWaves,
				Reason:        reason,
				OpenQuestions: openQuestionTexts,
			},
		})

		wave, err := p.executeWave(ctx, userQuery, waveNum, budget, strategy, nextWaveGaps, allDigests, seenURLs, &sourceIDCounter, startTime)
		if err != nil {
			if waveNum == 1 {
				return nil, fmt.Errorf("wave 1 failed: %w", err)
			}
			log.Printf("[research] wave %d failed, proceeding with existing results: %v", waveNum, err)
			stopReason = fmt.Sprintf("wave %d failed", waveNum)
			break
		}

		waves = append(waves, wave)
		allDigests = mergeDigests(allDigests, wave.Digests)
		totalQueries += wave.Plan.TotalQueries()
		totalEmpty += len(wave.EmptyQueries)

		// Collect unique sources from this wave and measure true corpus growth.
		prevSourceCount := len(allSources)
		for _, d := range wave.Digests {
			for _, s := range d.Sources {
				if _, exists := findSource(allSources, s.URL); !exists {
					allSources = append(allSources, s)
				}
			}
		}
		newUniqueSources := len(allSources) - prevSourceCount

		// Emit wave complete.
		p.emit(ProgressEvent{
			Phase:  "wave",
			Status: fmt.Sprintf("Wave %d complete: %d sources", waveNum, len(allSources)),
			Data: WaveCompleteData{
				WaveNumber:     waveNum,
				SourcesAdded:   newUniqueSources,
				TotalSources:   len(allSources),
				ElapsedSeconds: int(time.Since(startTime).Seconds()),
			},
		})
		// P3-89: same numbers the SSE event carries, kept for the persisted
		// report. A client that reloads never saw the event.
		waveSummaries = append(waveSummaries, WaveSummary{
			WaveNumber:    waveNum,
			Reason:        reason,
			SourcesAdded:  newUniqueSources,
			TotalSources:  len(allSources),
			OpenQuestions: openQuestionTexts,
		})

		// Stage 2 gap review over accumulated digests.
		var review *GapReview
		var revErr error
		questionStateChanged := false
		if strategy != nil && len(strategy.Questions) > 0 {
			review, revErr = p.reviewGaps(ctx, userQuery, strategy, allDigests)
			if revErr != nil {
				log.Printf("[research] wave %d gap review failed, falling back to digest/strategy gaps: %v", waveNum, revErr)
				p.emit(ProgressEvent{
					Phase:  "plan",
					Status: fmt.Sprintf("Wave %d gap review was incomplete; checking remaining research questions...", waveNum),
				})
			} else if review != nil {
				for _, qs := range review.Questions {
					k := strings.ToLower(strings.TrimSpace(qs.Question))
					st := strings.ToLower(strings.TrimSpace(qs.State))
					if prev, seen := prevQuestionStates[k]; !seen || prev != st {
						questionStateChanged = true
					}
					prevQuestionStates[k] = st
				}
			}
		}

		accumulated := ResearchWave{
			Digests:      allDigests,
			EmptyQueries: wave.EmptyQueries,
		}
		gaps := openGaps(review, accumulated)
		if revErr != nil && len(gaps) == 0 && waveNum < p.Wave.MaxWaves && strategy != nil {
			for _, q := range strategy.Questions {
				qText := strings.TrimSpace(q.Question)
				if qText == "" {
					continue
				}
				if prevQuestionStates[strings.ToLower(qText)] != "answered" {
					gaps = append(gaps, WaveGap{
						Kind: "question",
						Text: qText,
					})
				}
			}
		}

		// Stop rule 1: no open gap.
		if len(gaps) == 0 {
			switch {
			case strategy == nil:
				stopReason = "no strategy; all topics summarised"
			case review != nil && len(strategy.Questions) > 0:
				stopReason = fmt.Sprintf("all %d questions answered", len(strategy.Questions))
			default:
				stopReason = "all topics summarised"
			}
			log.Printf("[research] wave %d: stopping (%s)", waveNum, stopReason)
			break
		}

		// Stop rule 2: MaxWaves reached.
		if waveNum >= p.Wave.MaxWaves {
			stopReason = fmt.Sprintf("reached maximum waves (%d)", p.Wave.MaxWaves)
			log.Printf("[research] wave %d: stopping (%s)", waveNum, stopReason)
			break
		}

		// Stop rule 3: wave added under 10% new sources and no question changed state.
		if waveNum > 1 {
			addedRatio := 0.0
			if prevSourceCount > 0 {
				addedRatio = float64(newUniqueSources) / float64(prevSourceCount)
			} else if newUniqueSources > 0 {
				addedRatio = 1.0
			}
			if addedRatio < 0.10 && !questionStateChanged {
				stopReason = "the last wave added little"
				log.Printf("[research] wave %d: stopping (%s; +%d/%d sources)", waveNum, stopReason, newUniqueSources, prevSourceCount)
				break
			}
		}

		nextWaveGaps = gaps

		// Inter-wave cooldown: let SearxNG upstream engines reset rate limits.
		if interWaveCooldown > 0 {
			log.Printf("[research] wave %d complete, cooling down %s before next wave", waveNum, interWaveCooldown)
			select {
			case <-ctx.Done():
				break
			case <-time.After(interWaveCooldown):
			}
		}
	}

	// --- Synthesize final report across all waves ---
	reportTitle := userQuery
	if len(waves) > 0 && waves[0].Plan != nil && waves[0].Plan.Title != "" {
		reportTitle = waves[0].Plan.Title
	}

	log.Printf("[research] all %d waves complete, %d sources, %d digests — starting report generation (multi_pass=%v)",
		len(waves), len(allSources), len(allDigests), p.EnableMultiPass)

	var reportContent string
	var reportVerification *Verification
	// P3-171: default is the truthful one for a report that never reaches the
	// audit phase; generateReportMultiPass overwrites it with what actually
	// happened.
	reportVerificationStatus := VerificationStatusNotAttempted
	var err error

	// P0-267: the `err` below is the ONLY witness that what ships is
	// fallbackReport's concatenation of the digests rather than a written
	// analysis. It used to be logged and dropped, and the report then claimed
	// synthesis_status "complete" whenever the sections themselves were fine.
	synthesisFallback := false

	// Unload digest model — it's no longer needed for report generation.
	p.unloadModel(p.DigestModel)

	if p.EnableMultiPass {
		// Multi-pass: outline → section-by-section → exec summary → takeaways.
		// PlanningModel is loaded for outline, then swapped for ProseModel inside.
		reportContent, reportVerification, reportVerificationStatus, err = p.generateReportMultiPass(ctx, reportTitle, allDigests, allSources, startTime)
		if err != nil {
			log.Printf("[research] multi-pass report failed, falling back to single-shot: %v", err)
			// Fall through to single-shot below.
		} else {
			// Clean up ProseModel after successful multi-pass.
			p.unloadModel(p.ProseModel)
		}
	}

	if reportContent == "" {
		// Single-shot fallback (or multi-pass not enabled).
		p.unloadModel(p.PlanningModel)
		if singleShotUnloadPause > 0 {
			time.Sleep(singleShotUnloadPause)
		}

		p.emit(ProgressEvent{Phase: "report", Status: "Writing research report..."})
		reportContent, err = p.generateReportWithCitations(ctx, reportTitle, allDigests, allSources)
		if err != nil {
			log.Printf("[research] report generation failed, using fallback: %v", err)
			reportContent = p.fallbackReport(reportTitle, allDigests)
			synthesisFallback = true
		} else if strings.TrimSpace(reportContent) != "" {
			p.emit(ProgressEvent{Phase: "report", Status: "Verifying report claims..."})
			reportVerification, reportVerificationStatus = p.auditSingleShot(ctx, reportTitle, reportContent, allDigests)
		}
		p.unloadModel(p.ReportModel)
	}

	log.Printf("[research] report generation done, content length=%d", len(reportContent))

	// P0-238: the run does not "succeed" with nothing to show for it.
	//
	// Multi-pass, single-shot AND the digest-concatenation fallback have all had
	// their turn by this point. If the result is still empty then twelve minutes
	// of searching produced no report, and the ONLY honest answer is an error --
	// which the handler renders as research_error. Returning an empty Report
	// here is what put "0 chars markdown" in the persistence log under a chat
	// message inviting the user to go and read it.
	if strings.TrimSpace(reportContent) == "" {
		return nil, fmt.Errorf("research gathered %d sources across %d queries but every report-generation pass produced no text: %w",
			len(allSources), totalQueries, ErrEmptyCompletion)
	}

	// --- Enhanced Phase: Source Credibility Scoring (Feature 5) ---
	var credibilities []SourceCredibility
	if len(allSources) > 0 {
		credibilities = ScoreAllSources(allSources, userQuery)
		summary := SummarizeCredibility(credibilities)
		reportContent = appendSourceMixNote(reportContent, summary)

		p.emit(ProgressEvent{
			Phase:  "credibility",
			Status: fmt.Sprintf("Sources: %d established, %d unrated, %d low (avg %.2f)", summary.HighCount+summary.MedCount, summary.UnratedCount, summary.LowCount, summary.AvgScore),
			Data: CredibilityData{
				Sources:      credibilities,
				AvgScore:     summary.AvgScore,
				HighCount:    summary.HighCount,
				MedCount:     summary.MedCount,
				LowCount:     summary.LowCount,
				UnratedCount: summary.UnratedCount,
				TopDomains:   summary.TopDomains,
			},
		})
		log.Printf("[research] credibility scored %d sources: avg=%.2f high=%d med=%d unrated=%d low=%d",
			len(credibilities), summary.AvgScore, summary.HighCount, summary.MedCount, summary.UnratedCount, summary.LowCount)

		// Fold source quality into the trust score (architecture hole #8): a
		// report supported entirely by content farms should not read 89%
		// confident. Blend so high-credibility corpora are barely touched while a
		// low-tier corpus is penalised. avg≈0.9 → ×0.97; avg≈0.4 → ×0.82.
		if reportVerification != nil && summary.Total > 0 {
			credFactor := 0.70 + 0.30*summary.AvgScore
			before := reportVerification.Confidence
			reportVerification.Confidence = before * credFactor
			log.Printf("[research] confidence adjusted for source quality: %.2f -> %.2f (credFactor %.2f)",
				before, reportVerification.Confidence, credFactor)
		}
	}

	// --- Enhanced Phase: Follow-Up Questions (Feature 5) ---
	followUps := p.generateFollowUpQuestions(ctx, reportTitle, allDigests)
	if len(followUps) > 0 {
		p.emit(ProgressEvent{
			Phase:  "followup",
			Status: fmt.Sprintf("%d follow-up questions generated", len(followUps)),
			Data: FollowUpData{
				Questions: followUps,
			},
		})
	}

	report := p.finishReport(reportTitle, reportContent, allSources, allDigests, totalQueries, totalEmpty, startTime, reportVerification, reportVerificationStatus, synthesisFallback, stopReason)
	report.Credibilities = credibilities
	report.FollowUps = followUps
	report.Strategy = strategy
	// P3-89: everything the research panel renders now leaves this function on
	// the report, so the SERVER can persist it. Previously the plan and the
	// wave breakdown existed only as SSE events, and a client that reloaded
	// had no way to get them back.
	report.Waves = waveSummaries
	if len(waves) > 0 {
		report.Plan = waves[0].Plan
	}
	return report, nil
}

// depthOrDefault is the depth this run was configured with, never empty. A
// pipeline built directly (tests, and the single-wave path) has no depth set,
// and the honest answer for those is what they have always done.
func (p *Pipeline) depthOrDefault() string {
	if p.Depth == "" {
		return DefaultDepth
	}
	return p.Depth
}

// executeWave runs one wave of research: plan → search → parallel digest.
func (p *Pipeline) executeWave(
	ctx context.Context,
	userQuery string,
	waveNum int,
	maxQueries int,
	strategy *ResearchStrategy,
	gaps []WaveGap,
	establishedDigests []Digest,
	seenURLs map[string]int,
	sourceIDCounter *int,
	startTime time.Time,
) (ResearchWave, error) {
	wave := ResearchWave{WaveNumber: waveNum}

	// --- Plan ---
	p.emit(ProgressEvent{Phase: "plan", Status: fmt.Sprintf("Wave %d: Creating plan...", waveNum)})

	var plan *ResearchPlan
	var err error

	if len(gaps) > 0 {
		plan, err = p.generateGapPlan(ctx, userQuery, gaps, establishedDigests)
	} else {
		plan, err = p.generatePlanWithStrategy(ctx, userQuery, strategy)
	}

	// NO FALLBACK — see runSingleWave. A wave that cannot plan fails the wave.
	if err != nil {
		return ResearchWave{}, fmt.Errorf("wave %d plan generation failed: %w", waveNum, err)
	}

	// Enforce wave query budget.
	totalQ := plan.TotalQueries()
	if totalQ > maxQueries {
		trimPlanToLimit(plan, maxQueries)
		totalQ = plan.TotalQueries()
	}

	wave.Plan = plan
	p.emitPlanEvent(plan, totalQ)

	// Unload planning model before search+digest phase.
	// The 14b planning model (~9.7 GB) stays loaded after plan generation,
	// blocking the 3b digest model from getting full GPU access.
	// Unloading here prevents VRAM contention during the digest phase.
	p.unloadModel(p.PlanningModel)

	// --- Search ---
	agentSources, searchResult, err := p.runSearch(ctx, plan, startTime)
	if err != nil {
		return wave, fmt.Errorf("search failed: %w", err)
	}
	wave.EmptyQueries = searchResult.EmptyQueries
	log.Printf("[research] wave %d search done: %d batches, %d total sources", waveNum, len(searchResult.Batches), searchResult.TotalSources)

	// --- Digest (with dedup + citation IDs) ---
	subTopicResults := groupBySubTopic(searchResult, plan)
	if waveNum > 1 && len(seenURLs) > 0 {
		priorSeen := make(map[string]bool, len(seenURLs))
		for u := range seenURLs {
			priorSeen[u] = true
		}
		for idx, batches := range subTopicResults {
			for bi := range batches {
				kept := batches[bi].Results[:0]
				for _, r := range batches[bi].Results {
					if !priorSeen[r.URL] {
						kept = append(kept, r)
					}
				}
				batches[bi].Results = kept
			}
			subTopicResults[idx] = batches
		}
	}
	log.Printf("[research] wave %d starting digests for %d sub-topics", waveNum, len(plan.SubTopics))
	digests := p.parallelDigestWithIDs(ctx, plan, subTopicResults, agentSources, seenURLs, sourceIDCounter, startTime)
	log.Printf("[research] wave %d digests complete: %d digests", waveNum, len(digests))

	wave.Digests = digests
	wave.TotalSources = wave.UniqueSourceCount()
	wave.CompletedAt = time.Now()

	return wave, nil
}

// generateFollowUpQuestions generates follow-up questions after research completes.
func (p *Pipeline) generateFollowUpQuestions(ctx context.Context, topic string, digests []Digest) []FollowUpQuestion {
	if ctx.Err() != nil {
		return nil
	}

	// Build findings summary from digests.
	var findingsText strings.Builder
	for _, d := range digests {
		preview := d.Summary
		if len(preview) > 400 {
			preview = preview[:400] + "..."
		}
		findingsText.WriteString(fmt.Sprintf("- %s: %s\n", d.Name, preview))
		if findingsText.Len() > 3000 {
			break
		}
	}

	prompt := fmt.Sprintf(FollowUpPrompt, topic, findingsText.String())
	messages := []llm.Message{
		{Role: "user", Content: prompt},
	}

	reqBody := llm.ChatRequest{
		Model:    p.PlanningModel,
		Messages: messages,
		Stream:   false,
		Format:   "json",
		Options: &llm.Options{
			Temperature: 0.4,
			NumPredict:  512,
			NumCtx:      researchNumCtx(p.PlanningModel),
		},
	}

	resp, err := p.ollamaChat(ctx, reqBody)
	if err != nil {
		log.Printf("[research] follow-up generation failed: %v", err)
		return nil
	}

	followUps, err := parseFollowUps(resp)
	if err != nil {
		log.Printf("[research] follow-up parse failed: %v", err)
		return nil
	}

	log.Printf("[research] generated %d follow-up questions", len(followUps))
	return followUps
}

// parseFollowUps tolerates JSON-mode wrapper objects ({"questions":[...]} or an
// object with a single array-valued key) as well as bare JSON arrays, dropping
// entries with an empty Question.
func parseFollowUps(resp string) ([]FollowUpQuestion, error) {
	cleaned := strings.TrimSpace(extractJSON(resp))
	if cleaned == "" {
		return nil, fmt.Errorf("empty follow-up response")
	}

	var candidates []FollowUpQuestion
	parsed := false

	// 1. FollowUpData wrapper ({"questions": [...]})
	var wrapped FollowUpData
	if err := json.Unmarshal([]byte(cleaned), &wrapped); err == nil && wrapped.Questions != nil {
		candidates = wrapped.Questions
		parsed = true
	}

	// 2. Bare array ([...])
	if !parsed {
		var arr []FollowUpQuestion
		if err := json.Unmarshal([]byte(cleaned), &arr); err == nil {
			candidates = arr
			parsed = true
		}
	}

	// 3. Object with a single array-valued key (e.g. {"follow_up_questions": [...]})
	if !parsed {
		var obj map[string]json.RawMessage
		if err := json.Unmarshal([]byte(cleaned), &obj); err != nil {
			return nil, err
		}
		var arrayRaw json.RawMessage
		arrayKeys := 0
		for _, v := range obj {
			vt := strings.TrimSpace(string(v))
			if strings.HasPrefix(vt, "[") {
				arrayRaw = v
				arrayKeys++
			}
		}
		if arrayKeys != 1 {
			return nil, fmt.Errorf("follow-up JSON object has %d array-valued keys, want 1", arrayKeys)
		}
		if err := json.Unmarshal(arrayRaw, &candidates); err != nil {
			return nil, err
		}
	}

	var out []FollowUpQuestion
	for _, q := range candidates {
		q.Question = strings.TrimSpace(q.Question)
		if q.Question != "" {
			out = append(out, q)
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("no non-empty follow-up questions parsed")
	}
	return out, nil
}

// shouldContinue decides if another wave is needed based on digest statuses.
func (p *Pipeline) shouldContinue(wave ResearchWave) bool {
	return wave.Plan != nil && len(p.detectGaps(wave)) > 0
}

// detectGaps identifies sub-topics whose summarisation failed or found no sources.
func (p *Pipeline) detectGaps(wave ResearchWave) []string {
	var gaps []string
	for _, d := range wave.Digests {
		if d.Status == SectionStatusFailed || d.Status == SectionStatusNoSources {
			gaps = append(gaps, d.Name)
		}
	}
	return gaps
}

// mergeDigests merges incoming digests into existing ones by Name.
// Summarised digests concatenate when both succeeded, replace a failed stored
// digest when only the incoming one succeeded, and leave a summarised stored
// digest untouched when the incoming retry failed.
func mergeDigests(existing, incoming []Digest) []Digest {
	byName := make(map[string]int) // lowercase(Name) → index in result
	result := make([]Digest, len(existing))
	copy(result, existing)
	for i, d := range result {
		byName[strings.ToLower(strings.TrimSpace(d.Name))] = i
	}
	for _, d := range incoming {
		key := strings.ToLower(strings.TrimSpace(d.Name))
		if idx, ok := byName[key]; ok {
			storedSummarized := result[idx].Status == SectionStatusSummarized
			incomingSummarized := d.Status == SectionStatusSummarized
			switch {
			case storedSummarized && incomingSummarized:
				result[idx].Summary += "\n\n" + d.Summary
			case !storedSummarized && incomingSummarized:
				result[idx].Summary = d.Summary
				result[idx].Status = d.Status
				result[idx].FailureReason = d.FailureReason
			default:
				// Incoming was not summarised; preserve stored text and status.
			}
			for _, s := range d.Sources {
				if !hasSourceURL(result[idx].Sources, s.URL) {
					result[idx].Sources = append(result[idx].Sources, s)
				}
			}
			result[idx].SourceCount = len(result[idx].Sources)
		} else {
			byName[key] = len(result)
			result = append(result, d)
		}
	}
	return result
}

// hasSourceURL checks if a source with the given URL exists in the slice.
func hasSourceURL(sources []Source, url string) bool {
	for _, s := range sources {
		if s.URL == url {
			return true
		}
	}
	return false
}

// reviewGaps evaluates strategy questions and hypotheses against gathered digests.
func (p *Pipeline) reviewGaps(ctx context.Context, userQuery string, strategy *ResearchStrategy, digests []Digest) (*GapReview, error) {
	if strategy == nil || len(strategy.Questions) == 0 {
		return nil, nil
	}

	var stratText strings.Builder
	stratText.WriteString("Questions:\n")
	for i, q := range strategy.Questions {
		stratText.WriteString(fmt.Sprintf("%d. %s\n", i+1, q.Question))
	}
	if len(strategy.Hypotheses) > 0 {
		stratText.WriteString("\nHypotheses:\n")
		for i, h := range strategy.Hypotheses {
			stratText.WriteString(fmt.Sprintf("%d. %s\n", i+1, h))
		}
	}

	var digestText strings.Builder
	for _, d := range digests {
		if d.Status != SectionStatusSummarized {
			continue
		}
		preview := d.Summary
		if len(preview) > 600 {
			preview = preview[:600] + "..."
		}
		digestText.WriteString(fmt.Sprintf("### %s\n%s\n\n", d.Name, preview))
		if digestText.Len() > 3600 {
			break
		}
	}

	prompt := fmt.Sprintf(GapReviewPrompt, userQuery, stratText.String(), digestText.String())
	reqBody := llm.ChatRequest{
		Model:    p.PlanningModel,
		Messages: []llm.Message{{Role: "user", Content: prompt}},
		Stream:   false,
		Format:   "json",
		Options: &llm.Options{
			Temperature: 0.2,
			NumPredict:  researchNumPredict(p.PlanningModel, 2560),
			NumCtx:      researchNumCtx(p.PlanningModel),
		},
	}

	resp, err := p.ollamaChat(ctx, reqBody)
	if err != nil {
		return nil, fmt.Errorf("gap review chat failed: %w", err)
	}

	review, parseErr := parseGapReviewJSON(resp)
	if parseErr != nil {
		log.Printf("[research] gap review JSON parse failed (%v), retrying with compact schema", parseErr)
		var qOnly strings.Builder
		for i, q := range strategy.Questions {
			qOnly.WriteString(fmt.Sprintf("%d. %s\n", i+1, q.Question))
		}
		retryPrompt := fmt.Sprintf(
			"Perform a compact gap review for %q against the findings below.\nQuestions:\n%s\nFindings:\n%s\nReturn ONLY a JSON object matching this exact schema (keep each missing string under 12 words):\n{\"questions\":[{\"question\":\"exact question text\",\"state\":\"answered\",\"source_ids\":[1],\"missing\":\"\"}],\"hypotheses\":[]}",
			userQuery,
			qOnly.String(),
			digestText.String(),
		)
		retryResp, retryChatErr := p.ollamaChat(ctx, llm.ChatRequest{
			Model:    p.PlanningModel,
			Messages: []llm.Message{{Role: "user", Content: retryPrompt}},
			Stream:   false,
			Format:   "json",
			Options: &llm.Options{
				Temperature: 0.1,
				NumPredict:  researchNumPredict(p.PlanningModel, 2560),
				NumCtx:      researchNumCtx(p.PlanningModel),
			},
		})
		if retryChatErr != nil {
			return nil, fmt.Errorf("parse gap review JSON: %w", parseErr)
		}
		review, parseErr = parseGapReviewJSON(retryResp)
		if parseErr != nil {
			return nil, fmt.Errorf("parse gap review JSON: %w", parseErr)
		}
	}
	return review, nil
}

func parseGapReviewJSON(resp string) (*GapReview, error) {
	candidates := []string{
		strings.TrimSpace(resp),
		strings.TrimSpace(extractJSONObject(resp)),
		strings.TrimSpace(extractJSON(resp)),
	}

	var firstErr error
	for _, c := range candidates {
		if c == "" {
			continue
		}
		var review GapReview
		if err := json.Unmarshal([]byte(c), &review); err == nil && len(review.Questions) > 0 {
			return &review, nil
		} else if err != nil && firstErr == nil {
			firstErr = err
		}

		if strings.HasPrefix(c, "[") {
			var arr []QuestionState
			if err := json.Unmarshal([]byte(c), &arr); err == nil && len(arr) > 0 {
				return &GapReview{Questions: arr}, nil
			}
		}
	}
	if firstErr != nil {
		return nil, firstErr
	}
	return nil, fmt.Errorf("empty gap review questions")
}

// openGaps combines unanswered strategy questions, failed/empty-source topics,
// and queries that returned nothing into actionable items for the next wave.
func openGaps(review *GapReview, wave ResearchWave) []WaveGap {
	var out []WaveGap
	if review != nil {
		for _, q := range review.Questions {
			qText := strings.TrimSpace(q.Question)
			state := strings.ToLower(strings.TrimSpace(q.State))
			if qText != "" && state != "answered" {
				out = append(out, WaveGap{
					Kind:   "question",
					Text:   qText,
					Detail: strings.TrimSpace(q.Missing),
				})
			}
		}
	}
	for _, d := range wave.Digests {
		if d.Status == SectionStatusFailed || d.Status == SectionStatusNoSources {
			out = append(out, WaveGap{
				Kind:   "failed_topic",
				Text:   d.Name,
				Detail: d.FailureReason,
			})
		}
	}
	for _, eq := range wave.EmptyQueries {
		if strings.TrimSpace(eq) != "" {
			out = append(out, WaveGap{
				Kind: "empty_query",
				Text: strings.TrimSpace(eq),
			})
		}
	}
	return out
}

// generateGapPlan creates a plan targeting open questions, failed topics, and empty queries.
func (p *Pipeline) generateGapPlan(ctx context.Context, originalQuery string, gaps []WaveGap, digests []Digest) (*ResearchPlan, error) {
	var openBuf, factsBuf, emptyBuf strings.Builder
	for _, g := range gaps {
		switch g.Kind {
		case "question":
			if g.Detail != "" {
				openBuf.WriteString(fmt.Sprintf("- Question: %s (missing: %s)\n", g.Text, g.Detail))
			} else {
				openBuf.WriteString(fmt.Sprintf("- Question: %s\n", g.Text))
			}
		case "failed_topic":
			openBuf.WriteString(fmt.Sprintf("- Unresolved topic: %s\n", g.Text))
		case "empty_query":
			emptyBuf.WriteString(fmt.Sprintf("- %s\n", g.Text))
		}
	}
	if openBuf.Len() == 0 {
		openBuf.WriteString("- None\n")
	}
	if emptyBuf.Len() == 0 {
		emptyBuf.WriteString("- None\n")
	}

	for _, d := range digests {
		if d.Status != SectionStatusSummarized {
			continue
		}
		preview := d.Summary
		if len(preview) > 350 {
			preview = preview[:350] + "..."
		}
		factsBuf.WriteString(fmt.Sprintf("- %s: %s\n", d.Name, preview))
		if factsBuf.Len() > 2000 {
			break
		}
	}
	if factsBuf.Len() == 0 {
		factsBuf.WriteString("- None yet\n")
	}

	prompt := fmt.Sprintf(GapPlanPrompt, originalQuery, openBuf.String(), factsBuf.String(), emptyBuf.String())

	messages := []llm.Message{
		{Role: "user", Content: prompt},
	}

	reqBody := llm.ChatRequest{
		Model:    p.PlanningModel,
		Messages: messages,
		Stream:   false,
		Format:   "json",
		Options: &llm.Options{
			Temperature: 0.3,
			NumPredict:  researchNumPredict(p.PlanningModel, 2048),
			NumCtx:      researchNumCtx(p.PlanningModel),
		},
	}

	resp, err := p.ollamaChat(ctx, reqBody)
	if err != nil {
		return nil, err
	}

	plan, parseErr := parseResearchPlanJSON(resp, "Filling research gaps")
	if parseErr != nil {
		log.Printf("[research] gap plan JSON parse failed (%v), retrying with compact schema", parseErr)
		retryPrompt := fmt.Sprintf(
			"Create a compact follow-up research plan for %q targeting ONLY these open items:\n%s\nReturn ONLY a single-line JSON object matching this exact schema (at most 3 sub_topics, 2 concise search queries each):\n{\"title\":\"Filling research gaps\",\"sub_topics\":[{\"name\":\"short topic\",\"queries\":[\"query 1\",\"query 2\"]}]}",
			originalQuery,
			openBuf.String(),
		)
		retryResp, retryChatErr := p.ollamaChat(ctx, llm.ChatRequest{
			Model:    p.PlanningModel,
			Messages: []llm.Message{{Role: "user", Content: retryPrompt}},
			Stream:   false,
			Format:   "json",
			Options: &llm.Options{
				Temperature: 0.1,
				NumPredict:  researchNumPredict(p.PlanningModel, 2048),
				NumCtx:      researchNumCtx(p.PlanningModel),
			},
		})
		if retryChatErr != nil {
			return nil, fmt.Errorf("failed to parse gap plan: %w", parseErr)
		}
		plan, parseErr = parseResearchPlanJSON(retryResp, "Filling research gaps")
		if parseErr != nil {
			return nil, fmt.Errorf("failed to parse gap plan: %w", parseErr)
		}
	}

	return plan, nil
}

func parseResearchPlanJSON(resp string, defaultTitle string) (*ResearchPlan, error) {
	candidates := []string{
		strings.TrimSpace(resp),
		strings.TrimSpace(extractJSONObject(resp)),
		strings.TrimSpace(extractJSON(resp)),
	}

	var firstErr error
	for _, c := range candidates {
		if c == "" {
			continue
		}
		var plan ResearchPlan
		if err := json.Unmarshal([]byte(c), &plan); err == nil && len(plan.SubTopics) > 0 {
			if plan.Title == "" {
				plan.Title = defaultTitle
			}
			return &plan, nil
		} else if err != nil && firstErr == nil {
			firstErr = err
		}

		// Handle 7B models emitting "subtopics" without underscore.
		var alt struct {
			Title     string     `json:"title"`
			SubTopics []SubTopic `json:"subtopics"`
		}
		if err := json.Unmarshal([]byte(c), &alt); err == nil && len(alt.SubTopics) > 0 {
			title := alt.Title
			if title == "" {
				title = defaultTitle
			}
			return &ResearchPlan{Title: title, SubTopics: alt.SubTopics}, nil
		}

		// Handle bare array of sub-topics.
		if strings.HasPrefix(c, "[") {
			var arr []SubTopic
			if err := json.Unmarshal([]byte(c), &arr); err == nil && len(arr) > 0 {
				return &ResearchPlan{Title: defaultTitle, SubTopics: arr}, nil
			}
		}
	}

	if firstErr != nil {
		return nil, firstErr
	}
	return nil, fmt.Errorf("empty gap plan sub_topics")
}

// generateReportWithCitations synthesizes a final report with inline [^cite:N] markers.
func (p *Pipeline) generateReportWithCitations(ctx context.Context, title string, digests []Digest, sources []Source) (string, error) {
	// Truncate each digest summary to keep total prompt within context budget.
	// Scale the per-digest char limit based on report model size.
	maxDigestChars := 2000
	reportSizeB := parseResearchModelSize(p.ReportModel)
	if reportSizeB > 0 && reportSizeB <= 3 {
		maxDigestChars = 800 // Tiny models: tighter budget
	} else if reportSizeB >= 4 && reportSizeB <= 4 {
		maxDigestChars = 1200 // 4B models: moderate budget
	}
	var digestText strings.Builder
	for _, d := range digests {
		summary := d.Summary
		if len(summary) > maxDigestChars {
			summary = summary[:maxDigestChars] + "..."
		}
		digestText.WriteString(fmt.Sprintf("### %s\n%s\n\n", d.Name, summary))
	}

	// Build source index — cap sources to keep prompt compact.
	// Scale cap based on model context budget.
	maxSources := 40
	if reportSizeB > 0 && reportSizeB <= 3 {
		maxSources = 15
	} else if reportSizeB >= 4 && reportSizeB <= 4 {
		maxSources = 25
	}
	if len(sources) < maxSources {
		maxSources = len(sources)
	}
	var sourceText strings.Builder
	for _, s := range sources[:maxSources] {
		sourceText.WriteString(fmt.Sprintf("[%d] %s - %s (%s)\n", s.ID, s.Title, s.URL, s.Domain))
	}
	if len(sources) > maxSources {
		sourceText.WriteString(fmt.Sprintf("(... and %d additional sources)\n", len(sources)-maxSources))
	}

	prompt := fmt.Sprintf(ReportPromptWithCitations, title, digestText.String(), sourceText.String())
	systemPrompt := "You are a professional research report writer. Write a polished, analytical report in flowing PROSE paragraphs — NOT bullet lists or numbered fact dumps. Synthesize the raw findings into coherent narrative sections of 200-500 words each. Every factual claim must include a [^cite:N] citation. Target 2000-4000 words total. HEADING HIERARCHY: Use ## (H2) for the report title, ### (H3) for major sections, #### (H4) for sub-sections. NEVER use # (H1)."
	if reportSizeB > 0 && reportSizeB <= 7 {
		prompt = strings.ReplaceAll(prompt, "2000-4000 words", "600-1,200 words")
		systemPrompt = strings.ReplaceAll(systemPrompt, "2000-4000 words", "600-1,200 words")
	}

	messages := []llm.Message{
		{Role: "system", Content: systemPrompt},
		{Role: "user", Content: prompt},
	}

	// Use the dedicated report model with model-size-aware context budget.
	// Both digest and planning models are unloaded before this call.
	numCtx := researchNumCtx(p.ReportModel)
	numPredict := researchNumPredict(p.ReportModel, 4096)
	promptLen := len(prompt)
	log.Printf("[research] report prompt: %d chars (~%d tokens), model=%s NumCtx=%d NumPredict=%d", promptLen, promptLen/4, p.ReportModel, numCtx, numPredict)

	reqBody := llm.ChatRequest{
		Model:    p.ReportModel,
		Messages: messages,
		Stream:   false,
		Options: &llm.Options{
			Temperature: 0.6,
			NumPredict:  numPredict,
			NumCtx:      numCtx,
		},
	}

	resp, err := p.ollamaChat(ctx, reqBody)
	if err != nil {
		return "", err
	}

	report := postProcessReport(strings.TrimSpace(resp))
	// Every citation must resolve to a source that was actually gathered. An id
	// the model invented is deleted here, not silently left in the prose to
	// render as a dead "Source N" chip with no URL behind it.
	allowed := make(map[int]bool, len(sources))
	for _, src := range sources {
		allowed[src.ID] = true
	}
	report = normalizeBareNumericCitations(report, allowed)
	report, dropped := stripUnresolvableCitations(report, allowed)
	if dropped > 0 {
		log.Printf("[research] single-shot report: dropped %d unresolvable citation marker(s)", dropped)
	}
	// Append a self-contained References section (single-shot path has no
	// structured sections for a TOC, but cited sources still matter for export).
	if refs := buildReferences(report, sources); refs != "" {
		report += "\n\n" + refs
	}
	return report, nil
}

// postProcessReport fixes common LLM output issues in the generated report.
// reNestedCite matches a citation marker that was opened around one or more
// complete markers: "[^cite:26, [^cite:23]" or "[^cite:20, [^cite:12][^cite:19]]".
// The closing bracket of the outer marker is optional because the model usually
// leaves it out.
var (
	reNestedCite     = regexp.MustCompile(`\[\^cite:\s*(\d+)\s*[,;]?\s*((?:\[\^cite:\s*\d+\s*\][ \t,;]*)+)\]?`)
	reNestedCiteItem = regexp.MustCompile(`\[\^cite:\s*(\d+)\s*\]`)
)

// flattenNestedCiteMarkers rewrites a marker opened around other markers into
// adjacent single markers, keeping every id the model named and adding none.
// Whether each id resolves to a gathered source is decided later, by
// stripUnresolvableCitations.
func flattenNestedCiteMarkers(content string) string {
	return reNestedCite.ReplaceAllStringFunc(content, func(m string) string {
		sub := reNestedCite.FindStringSubmatch(m)
		if len(sub) < 3 {
			return m
		}
		var b strings.Builder
		b.WriteString("[^cite:" + sub[1] + "]")
		for _, item := range reNestedCiteItem.FindAllStringSubmatch(sub[2], -1) {
			b.WriteString("[^cite:" + item[1] + "]")
		}
		// Keep a separator the match swallowed after the last inner marker
		// when the outer bracket was never closed ("…[^cite:23], and").
		if !strings.HasSuffix(m, sub[2]+"]") {
			tail := strings.TrimRight(sub[2], " \t,;")
			b.WriteString(sub[2][len(tail):])
		}
		return b.String()
	})
}

func postProcessReport(content string) string {
	// Decode HTML entities that leak in from search-result titles/snippets and
	// the occasional model emission: "TBR &gt; 1.05", "World&#x27;s largest",
	// "Q&gt;1", "AT&amp;T". Left raw, these render literally in the panel and the
	// PDF. html.UnescapeString handles named (&amp;), decimal (&#39;) and hex
	// (&#x27;) forms in one pass.
	content = html.UnescapeString(content)

	// Normalize multi-ID citation markers the model sometimes emits, e.g.
	// "[^cite:100, 112]" or "[^cite:100,112]", into adjacent single markers
	// "[^cite:100][^cite:112]". Both the desktop chip renderer and the export
	// sanitizer only understand single-ID markers, so a combined marker would
	// otherwise render as raw literal text.
	//
	// Two further shapes were seen from a 12B local model in an executive
	// summary: a marker opened around other markers and never closed,
	// "[^cite:26, [^cite:23]", and ids that repeat the prefix inside one
	// bracket, "[^cite:26, ^cite:23]". The renderer matched only the inner
	// marker, so the outer half showed as literal text. Flatten the first shape
	// here; the pattern below accepts the second.
	content = flattenNestedCiteMarkers(content)
	reMultiCite := regexp.MustCompile(`\[\^cite:\s*\d+(?:\s*[,;]\s*(?:\^?cite:)?\s*\d+)+\s*\]`)
	reDigits := regexp.MustCompile(`\d+`)
	content = reMultiCite.ReplaceAllStringFunc(content, func(m string) string {
		var b strings.Builder
		for _, id := range reDigits.FindAllString(m, -1) {
			b.WriteString("[^cite:" + id + "]")
		}
		return b.String()
	})

	// Delete raw template tokens the model echoes from the prompt's own example,
	// e.g. "...over the next two decades [^cite:N]". These shipped verbatim into a
	// rendered report. A marker whose id is not a number cannot resolve to any
	// source, so it is removed rather than left to render as literal text or as a
	// dead chip.
	reTemplateCite := regexp.MustCompile(`\s*\[\^cite:\s*[^\d\]][^\]]*\]`)
	content = reTemplateCite.ReplaceAllString(content, "")

	// Fix dollar signs that break markdown math rendering.
	// The LLM sometimes writes "$98.96 million" despite being told not to.
	// Replace "$" followed by a digit with "USD " to avoid math mode parsing.
	reDollar := regexp.MustCompile(`\$(\d)`)
	content = reDollar.ReplaceAllString(content, "USD $1")

	// Fix broken citation markers where LLM drops the opening "[".
	// e.g., "39%^cite:175]" → "39% [^cite:175]"
	reBrokenCite := regexp.MustCompile(`([^\[])(\^cite:\d+\])`)
	content = reBrokenCite.ReplaceAllString(content, "$1[${2}")

	// Strip any non-Latin (CJK) script leakage as a defensive measure.
	// Remove runs of CJK characters (U+4E00-U+9FFF, U+3000-U+303F).
	reCJK := regexp.MustCompile(`[\x{4E00}-\x{9FFF}\x{3000}-\x{303F}\x{FF00}-\x{FFEF}]+`)
	content = reCJK.ReplaceAllString(content, "")

	// Promote inline ATX headings to their own line. The single-shot model
	// often emits "...tonnes. ### Financial Metrics ..." mid-paragraph, which
	// markdown renders as a literal "###" instead of a heading. Insert a blank
	// line before any 2-6 level heading that isn't already at line start.
	reInlineHeading := regexp.MustCompile(`([^\n])[ \t]+(#{2,6}[ \t]+\S)`)
	content = reInlineHeading.ReplaceAllString(content, "$1\n\n$2")

	// Remove citation dump lines: lines that are ONLY citation markers with no prose.
	// e.g., "[^cite:6] [^cite:12] [^cite:65] ..."
	reCiteDump := regexp.MustCompile(`(?m)^\s*(\[\^cite:\d+\]\s*)+$`)
	content = reCiteDump.ReplaceAllString(content, "")

	// Remove formulaic "In summary, ..." / "In conclusion, ..." wrap-up paragraphs.
	// These add no new information and make the report feel AI-generated.
	// Match paragraph that starts with these phrases (after optional blank line)
	// and runs until the next blank line or heading.
	reSummaryPara := regexp.MustCompile(`(?m)\n\n(?:In summary|In conclusion|To summarize|Overall|To conclude),[\s\S]*?(?:\n\n|\n#|\z)`)
	content = reSummaryPara.ReplaceAllString(content, "\n\n")

	// Strip echoed section labels. The prose prompts end with a priming suffix
	// ("Executive Summary:", "Key Takeaways:") and the model frequently repeats
	// the label as the first line of its completion, which then sits redundantly
	// under the assembled "## Executive Summary" / "## Key Takeaways" heading.
	reEchoLabel := regexp.MustCompile(`(?mi)^[ \t]*(Executive Summary|Key Takeaways|Takeaways|Summary)[ \t]*:[ \t]*$\n?`)
	content = reEchoLabel.ReplaceAllString(content, "")

	// Clean up multiple blank lines left by removals.
	reMultiBlank := regexp.MustCompile(`\n{3,}`)
	content = reMultiBlank.ReplaceAllString(content, "\n\n")

	return content
}

// MULTI-PASS REPORT GENERATION
//
// Generates reports section-by-section for dramatically higher quality:
//   1. Outline   — PlanningModel maps digests to 5-8 report sections (JSON)
//   2. Sections  — ProseModel generates each section with focused context
//   3. Summary   — ProseModel writes exec summary from actual sections
//   4. Takeaways — ProseModel writes key takeaways from actual sections
//   5. Assembly  — Concatenate all pieces into final report

// generateReportMultiPass generates a report section-by-section for higher quality.
// Falls back to single-shot generateReportWithCitations if outline fails.
// P3-171: the third return value is the audit STATUS. A nil *Verification is
// ambiguous -- it is what both "the audit failed" and "no audit ran" look like
// -- and the client rendered one generic badge for both. Anything returning
// early from here must say which of the two it is.
func (p *Pipeline) generateReportMultiPass(
	ctx context.Context,
	title string,
	digests []Digest,
	sources []Source,
	startTime time.Time,
) (string, *Verification, string, error) {
	// === Phase 4a: OUTLINE ===
	log.Printf("[research] multi-pass: generating outline from %d digests", len(digests))
	p.emit(ProgressEvent{
		Phase:  "report",
		Status: "Creating report outline...",
		Data: SectionProgressData{
			Phase:          "outline",
			ElapsedSeconds: int(time.Since(startTime).Seconds()),
		},
	})

	outline, err := p.generateOutline(ctx, title, digests)
	if err != nil {
		log.Printf("[research] outline failed, falling back to single-shot: %v", err)
		rep, e := p.generateReportWithCitations(ctx, title, digests, sources)
		// Single-shot has no audit phase; the audit was never attempted.
		return rep, nil, VerificationStatusNotAttempted, e
	}
	log.Printf("[research] outline: %d sections", len(outline.Sections))

	// Build digest lookup map.
	digestsByName := make(map[string]Digest, len(digests))
	for _, d := range digests {
		digestsByName[d.Name] = d
	}

	// COVERAGE GUARANTEE: the outline LLM routinely re-titles or omits digests,
	// which previously left sections with zero resolvable digests (→ every
	// section skipped → single-shot fallback). Resolve each section's digests,
	// then append a dedicated section for any digest no section claimed, so no
	// research is silently dropped and multi-pass actually runs.
	covered := make(map[string]bool)
	for _, sec := range outline.Sections {
		for _, name := range sec.DigestNames {
			if d, ok := resolveDigest(name, digestsByName); ok {
				covered[d.Name] = true
			}
		}
	}
	for _, d := range digests {
		if !covered[d.Name] {
			outline.Sections = append(outline.Sections, OutlineSection{
				Title:       d.Name,
				Description: fmt.Sprintf("Analysis of %s based on %d sources", d.Name, d.SourceCount),
				DigestNames: []string{d.Name},
				Priority:    3,
			})
			covered[d.Name] = true
		}
	}
	log.Printf("[research] outline coverage: %d sections after backfill (%d digests)", len(outline.Sections), len(digests))

	// === VRAM swap: PlanningModel → ProseModel ===
	p.unloadModel(p.PlanningModel)
	time.Sleep(3 * time.Second)

	// === Phase 4b: SECTION-BY-SECTION GENERATION ===
	totalSections := len(outline.Sections)
	sections := make([]GeneratedSection, totalSections)
	successCount := 0

	for i, outlineSection := range outline.Sections {
		if ctx.Err() != nil {
			break
		}

		relevantDigests, sourceIndex, _ := partitionSourcesForSection(outlineSection, digestsByName, sources)

		if len(relevantDigests) == 0 {
			log.Printf("[research] section %d %q has no matching digests, skipping", i, outlineSection.Title)
			sections[i] = GeneratedSection{
				Index: i,
				Title: outlineSection.Title,
				Error: fmt.Errorf("no matching digests"),
			}
			continue
		}

		gen, err := p.generateSection(ctx, outlineSection, relevantDigests, sourceIndex, i, totalSections, startTime)
		if err != nil {
			log.Printf("[research] section %d %q failed: %v", i, outlineSection.Title, err)
			sections[i] = *gen
			continue
		}

		sections[i] = *gen
		successCount++
		log.Printf("[research] section %d/%d %q: %d words, %d citations",
			i+1, totalSections, gen.Title, gen.WordCount, gen.SourceCount)
	}

	// If fewer than 3 sections succeeded, fall back to single-shot.
	if successCount < 3 {
		log.Printf("[research] only %d sections succeeded, falling back to single-shot", successCount)
		// Swap ProseModel → ReportModel for single-shot fallback.
		p.unloadModel(p.ProseModel)
		time.Sleep(3 * time.Second)
		rep, e := p.generateReportWithCitations(ctx, title, digests, sources)
		return rep, nil, VerificationStatusNotAttempted, e
	}

	// === Phase 4c: CITATION VALIDATION PASS ===
	// This used to be a "refinement" pass that re-prompted the model to ADD
	// citations to any section holding fewer than five, until a count was met.
	// It now only removes: a marker naming a source that was never gathered for
	// the section is deleted, and a section left attributing nothing is marked
	// unsupported so the report discloses that instead of presenting unsourced
	// prose as findings. See validateSectionCitations.
	unsupportedCount := 0
	for i := range sections {
		if sections[i].Error != nil {
			continue
		}
		_, _, sectionSources := partitionSourcesForSection(outline.Sections[i], digestsByName, sources)
		validateSectionCitations(&sections[i], sectionSources)
		if sections[i].Unsupported {
			unsupportedCount++
		}
	}
	if unsupportedCount > 0 {
		log.Printf("[research] citation validation: %d/%d section(s) had no resolvable citation and are reported as unsupported",
			unsupportedCount, len(sections))
	}

	// === Phase 4d: EXECUTIVE SUMMARY & KEY TAKEAWAYS ===
	p.emit(ProgressEvent{
		Phase:  "report",
		Status: "Writing executive summary...",
		Data: SectionProgressData{
			Phase:             "summary",
			SectionsCompleted: totalSections,
			SectionsTotal:     totalSections,
			ElapsedSeconds:    int(time.Since(startTime).Seconds()),
		},
	})

	execSummary, err := p.generateExecSummary(ctx, title, sections)
	if err != nil {
		log.Printf("[research] exec summary failed: %v", err)
		execSummary = ""
	}

	p.emit(ProgressEvent{
		Phase:  "report",
		Status: "Writing key takeaways...",
		Data: SectionProgressData{
			Phase:          "takeaways",
			ElapsedSeconds: int(time.Since(startTime).Seconds()),
		},
	})

	keyTakeaways, err := p.generateKeyTakeaways(ctx, title, sections)
	if err != nil {
		log.Printf("[research] key takeaways failed: %v", err)
		keyTakeaways = ""
	}

	// === Phase 4e: VERIFICATION & SELF-CRITIQUE ===
	p.emit(ProgressEvent{
		Phase:  "report",
		Status: "Verifying claims & auditing gaps...",
		Data: SectionProgressData{
			Phase:          "verify",
			ElapsedSeconds: int(time.Since(startTime).Seconds()),
		},
	})
	// P3-171: the audit was ATTEMPTED from here on, so a failure below is
	// reported as a failure and not as an absence.
	verificationStatus := VerificationStatusCompleted
	verification, err := p.generateVerification(ctx, title, sections, digests)
	if err != nil {
		log.Printf("[research] verification pass failed (non-fatal): %v", err)
		verification = nil
		verificationStatus = VerificationStatusFailed
	} else {
		log.Printf("[research] verification pass: confidence=%.0f%% supported=%d flagged=%d gaps=%d",
			verification.Confidence*100, verification.Supported, verification.Flagged, len(verification.Gaps))
	}

	// === Phase 4f: REVISION ===
	// If the audit flagged claims, revise the report body to correct/soften them
	// in place (rather than leaving overstatements in the prose). The flagged
	// items are then NOTED in the Verification & Limitations section, not left
	// raw in the text.
	if verification != nil && verification.Flagged > 0 {
		p.emit(ProgressEvent{
			Phase:  "report",
			Status: "Revising flagged claims...",
			Data: SectionProgressData{
				Phase:          "revise",
				ElapsedSeconds: int(time.Since(startTime).Seconds()),
			},
		})
		revised, n := p.reviseSections(ctx, sections, verification.Claims)
		if n > 0 {
			log.Printf("[research] revision pass: rewrote %d sections to fix flagged claims", n)
			sections = revised
		}
	}

	// The summary and takeaways passes are told to carry citations forward from
	// the sections, but a model that invents one there would produce exactly the
	// failure this pipeline is supposed to be incapable of: a checkable-looking
	// marker with no source behind it. Enforce it rather than trust it.
	allSourceIDs := make(map[int]bool, len(sources))
	for _, src := range sources {
		allSourceIDs[src.ID] = true
	}
	if execSummary != "" {
		var d int
		execSummary = normalizeBareNumericCitations(execSummary, allSourceIDs)
		execSummary, d = stripUnresolvableCitations(execSummary, allSourceIDs)
		if d > 0 {
			log.Printf("[research] executive summary: dropped %d unresolvable citation marker(s)", d)
		}
	}
	if keyTakeaways != "" {
		var d int
		keyTakeaways = normalizeBareNumericCitations(keyTakeaways, allSourceIDs)
		keyTakeaways, d = stripUnresolvableCitations(keyTakeaways, allSourceIDs)
		if d > 0 {
			log.Printf("[research] key takeaways: dropped %d unresolvable citation marker(s)", d)
		}
	}

	// === Phase 4g: ASSEMBLY ===
	report := assembleReport(title, execSummary, sections, keyTakeaways, verificationToMarkdown(verification), sources)

	totalWords := len(strings.Fields(report))
	totalCitations := len(extractCitationIDs(report))
	log.Printf("[research] multi-pass complete: %d words, %d citations, %d/%d sections",
		totalWords, totalCitations, successCount, totalSections)

	return postProcessReport(report), verification, verificationStatus, nil
}

// reviseSections rewrites only the sections that contain a flagged claim so the
// overstatement is corrected/hedged in the prose itself. Each affected section
// is revised independently (smaller, safer prompt than a whole-report rewrite);
// a section whose revision fails or comes back implausibly short is left as-is.
// Returns the (possibly) revised sections and the count actually rewritten.
func (p *Pipeline) reviseSections(ctx context.Context, sections []GeneratedSection, claims []ClaimVerdict) ([]GeneratedSection, int) {
	var flagged []ClaimVerdict
	for _, c := range claims {
		if c.Status == "flagged" {
			flagged = append(flagged, c)
		}
	}
	if len(flagged) == 0 {
		return sections, 0
	}

	out := make([]GeneratedSection, len(sections))
	copy(out, sections)
	revisedCount := 0
	for i := range out {
		if out[i].Error != nil || out[i].Unsupported || out[i].Content == "" {
			continue
		}
		// Which flagged claims plausibly live in this section? Use containment
		// (fraction of the claim's tokens present in the section), NOT symmetric
		// jaccard — a short claim inside a long section scores near-zero under
		// jaccard (union dominated by section size) so it never matched. A claim
		// is "in" a section when most of its significant tokens appear there.
		secTokens := tokenSet(out[i].Content)
		var relevant []ClaimVerdict
		for _, c := range flagged {
			if containment(tokenSet(c.Text), secTokens) >= 0.5 {
				relevant = append(relevant, c)
			}
		}
		if len(relevant) == 0 {
			continue
		}

		var fl strings.Builder
		for j, c := range relevant {
			note := c.Note
			if note == "" {
				note = "not directly supported by the gathered evidence"
			}
			fl.WriteString(fmt.Sprintf("%d. \"%s\" — %s\n", j+1, c.Text, note))
		}
		prompt := fmt.Sprintf(`Below is one section of a research report. A strict audit flagged these claims as overstating or not directly supported by the evidence:

%s
Revise the section to FIX ONLY those claims — soften them to match the evidence ("reportedly", "according to <source>", remove an unsupported specific figure), or cut the unsupported part. Preserve every other sentence, all section structure, and every [^cite:N] citation marker EXACTLY. Output ONLY the revised section prose (no heading, no preamble).

SECTION:
%s`, fl.String(), out[i].Content)

		resp, err := p.ollamaChat(ctx, llm.ChatRequest{
			Model:    p.ProseModel,
			Messages: []llm.Message{{Role: "user", Content: prompt}},
			Stream:   false,
			Options: &llm.Options{
				Temperature: 0.3,
				NumPredict:  researchNumPredict(p.ProseModel, 4096),
				NumCtx:      researchNumCtx(p.ProseModel),
			},
		})
		if err != nil {
			log.Printf("[research] revise section %d failed (keeping original): %v", i, err)
			continue
		}
		revised := postProcessReport(strings.TrimSpace(resp))
		// Guard: a good revision is a similar length; discard catastrophic truncation.
		if len(revised) < len(out[i].Content)*6/10 {
			log.Printf("[research] revise section %d too short (%d<%d*0.6), keeping original",
				i, len(revised), len(out[i].Content))
			continue
		}
		out[i].Content = revised
		revisedCount++
	}
	return out, revisedCount
}

// generateOutline creates a structured report outline mapping digests to sections.
func (p *Pipeline) generateOutline(ctx context.Context, title string, digests []Digest) (*ReportOutline, error) {
	var digestInfo strings.Builder
	for _, d := range digests {
		preview := d.Summary
		if len(preview) > 300 {
			preview = preview[:300] + "..."
		}
		digestInfo.WriteString(fmt.Sprintf("- **%s** (%d sources): %s\n", d.Name, d.SourceCount, preview))
	}

	prompt := fmt.Sprintf(OutlinePrompt, title, digestInfo.String())

	messages := []llm.Message{
		{Role: "user", Content: prompt},
	}

	reqBody := llm.ChatRequest{
		Model:    p.PlanningModel,
		Messages: messages,
		Stream:   false,
		Format:   "json",
		Options: &llm.Options{
			Temperature: 0.3,
			NumPredict:  researchNumPredict(p.PlanningModel, 1024),
			NumCtx:      researchNumCtx(p.PlanningModel),
		},
	}

	resp, err := p.ollamaChat(ctx, reqBody)
	if err != nil {
		return nil, fmt.Errorf("outline generation failed: %w", err)
	}

	var outline ReportOutline
	if err := json.Unmarshal([]byte(resp), &outline); err != nil {
		log.Printf("[research] outline JSON parse failed, trying fallback: %v", err)
		return fallbackOutline(digests), nil
	}

	if len(outline.Sections) == 0 {
		return fallbackOutline(digests), nil
	}

	return &outline, nil
}

// fallbackOutline creates a simple 1:1 mapping of digests to sections.
func fallbackOutline(digests []Digest) *ReportOutline {
	var sections []OutlineSection
	for _, d := range digests {
		sections = append(sections, OutlineSection{
			Title:       d.Name,
			Description: fmt.Sprintf("Analysis of %s based on %d sources", d.Name, d.SourceCount),
			DigestNames: []string{d.Name},
			Priority:    2,
		})
	}
	return &ReportOutline{Sections: sections}
}

// researchStopwords are ignored when token-matching outline section names to
// digest names, so shared filler words don't create spurious matches.
var researchStopwords = map[string]bool{
	"and": true, "the": true, "of": true, "to": true, "in": true, "for": true,
	"a": true, "an": true, "on": true, "with": true, "&": true, "or": true,
	"analysis": true, "overview": true, "section": true,
}

// tokenSet splits a name into a set of lowercased, stopword-filtered tokens.
func tokenSet(name string) map[string]bool {
	out := make(map[string]bool)
	for _, tok := range strings.FieldsFunc(strings.ToLower(name), func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsNumber(r)
	}) {
		if len(tok) < 3 || researchStopwords[tok] {
			continue
		}
		out[tok] = true
	}
	return out
}

// jaccard returns the overlap ratio (|A∩B| / |A∪B|) of two token sets.
func jaccard(a, b map[string]bool) float64 {
	if len(a) == 0 || len(b) == 0 {
		return 0
	}
	inter := 0
	for t := range a {
		if b[t] {
			inter++
		}
	}
	union := len(a) + len(b) - inter
	if union == 0 {
		return 0
	}
	return float64(inter) / float64(union)
}

// containment returns |a∩b| / |a| — the fraction of set a's tokens present in b.
// Unlike jaccard, this is NOT diluted by b's size, so it correctly measures
// whether a short claim (a) lives inside a long section (b): a 20-token claim
// fully present in a 300-token section scores 1.0 here but only ~0.066 under
// symmetric jaccard. Used to map flagged claims to the section that contains them.
func containment(a, b map[string]bool) float64 {
	if len(a) == 0 {
		return 0
	}
	inter := 0
	for t := range a {
		if b[t] {
			inter++
		}
	}
	return float64(inter) / float64(len(a))
}

// resolveDigest maps an outline-supplied name to a real digest. The LLM that
// writes the outline frequently paraphrases or re-titles digests, so exact
// matching alone drops every section. We try exact, then case-insensitive,
// then best token-overlap so near-misses ("Financial Metrics" → "Costs &
// Financing") still resolve instead of silently producing an empty section.
func resolveDigest(name string, digestsByName map[string]Digest) (Digest, bool) {
	if d, ok := digestsByName[name]; ok {
		return d, true
	}
	lname := strings.ToLower(strings.TrimSpace(name))
	for dn, d := range digestsByName {
		if strings.ToLower(strings.TrimSpace(dn)) == lname {
			return d, true
		}
	}
	nameTokens := tokenSet(name)
	if len(nameTokens) == 0 {
		return Digest{}, false
	}
	var best Digest
	bestScore := 0.0
	for dn, d := range digestsByName {
		if score := jaccard(nameTokens, tokenSet(dn)); score > bestScore {
			bestScore, best = score, d
		}
	}
	if bestScore >= 0.3 {
		return best, true
	}
	return Digest{}, false
}

// partitionSourcesForSection returns the digests and source index relevant to a section.
func partitionSourcesForSection(
	section OutlineSection,
	digestsByName map[string]Digest,
	allSources []Source,
) ([]Digest, string, []Source) {
	var relevant []Digest
	seen := make(map[string]bool)
	sourceIDs := make(map[int]bool)

	for _, name := range section.DigestNames {
		d, ok := resolveDigest(name, digestsByName)
		if !ok || seen[d.Name] {
			continue
		}
		seen[d.Name] = true
		relevant = append(relevant, d)
		for _, s := range d.Sources {
			sourceIDs[s.ID] = true
		}
	}

	// Build source index from relevant sources only (no artificial cap).
	var sourceText strings.Builder
	var sectionSources []Source
	for _, s := range allSources {
		if sourceIDs[s.ID] {
			sourceText.WriteString(fmt.Sprintf("[%d] %s (%s)\n", s.ID, s.Title, s.Domain))
			sectionSources = append(sectionSources, s)
		}
	}

	return relevant, sourceText.String(), sectionSources
}

// generateSection generates one section of the report from its mapped digests.
func (p *Pipeline) generateSection(
	ctx context.Context,
	section OutlineSection,
	relevantDigests []Digest,
	sourceIndex string,
	sectionIdx int,
	totalSections int,
	startTime time.Time,
) (*GeneratedSection, error) {
	// Build full digest text for this section (no truncation — each section
	// only gets 1-3 digests, well within 4K prompt budget).
	var digestText strings.Builder
	for _, d := range relevantDigests {
		digestText.WriteString(fmt.Sprintf("### %s\n%s\n\n", d.Name, d.Summary))
	}

	prompt := fmt.Sprintf(SectionPrompt, section.Title, section.Description, digestText.String(), sourceIndex)

	messages := []llm.Message{
		{Role: "system", Content: "You are a professional research report writer. Write polished analytical prose. Every claim must cite sources using [^cite:N] format."},
		{Role: "user", Content: prompt},
	}

	promptLen := len(prompt)
	log.Printf("[research] section %d/%d %q: prompt %d chars (~%d tokens), model=%s",
		sectionIdx+1, totalSections, section.Title, promptLen, promptLen/4, p.ProseModel)

	// Emit progress.
	p.emit(ProgressEvent{
		Phase:  "report",
		Status: fmt.Sprintf("Writing section %d/%d: %s", sectionIdx+1, totalSections, section.Title),
		Data: SectionProgressData{
			Phase:             "section",
			SectionIndex:      sectionIdx,
			SectionTitle:      section.Title,
			SectionsCompleted: sectionIdx,
			SectionsTotal:     totalSections,
			ElapsedSeconds:    int(time.Since(startTime).Seconds()),
		},
	})

	reqBody := llm.ChatRequest{
		Model:    p.ProseModel,
		Messages: messages,
		Stream:   false,
		Options: &llm.Options{
			Temperature: 0.6,
			NumPredict:  researchNumPredict(p.ProseModel, 4096),
			NumCtx:      researchNumCtx(p.ProseModel),
		},
	}

	resp, err := p.ollamaChat(ctx, reqBody)
	if err != nil {
		return &GeneratedSection{
			Index: sectionIdx,
			Title: section.Title,
			Error: err,
		}, err
	}

	content := postProcessReport(strings.TrimSpace(resp))
	wordCount := len(strings.Fields(content))
	citationIDs := extractCitationIDs(content)

	return &GeneratedSection{
		Index:       sectionIdx,
		Title:       section.Title,
		Content:     content,
		CitationIDs: citationIDs,
		WordCount:   wordCount,
		SourceCount: len(citationIDs),
	}, nil
}

// extractCitationIDs parses all [^cite:N] markers from content.
func extractCitationIDs(content string) []int {
	re := regexp.MustCompile(`\[\^cite:(\d+)\]`)
	matches := re.FindAllStringSubmatch(content, -1)
	seen := make(map[int]bool)
	var ids []int
	for _, m := range matches {
		if len(m) >= 2 {
			var id int
			fmt.Sscanf(m[1], "%d", &id)
			if !seen[id] {
				seen[id] = true
				ids = append(ids, id)
			}
		}
	}
	return ids
}

var reBareNumericBracket = regexp.MustCompile(`\[\s*\d+(?:\s*,\s*\d+)*\s*\]`)

// normalizeBareNumericCitations rewrites academic-style numeric bracket
// citations emitted by local models (e.g. "[39, 41, 42]" or "[42]") into
// canonical "[^cite:39][^cite:41][^cite:42]" markers when at least one ID in
// the bracket resolves to allowed (V2). Markdown links "[1](url)", reference
// links "[1][ref]", fenced code blocks, and non-source numbers like "[2026]"
// are left untouched.
func normalizeBareNumericCitations(content string, allowed map[int]bool) string {
	if content == "" || len(allowed) == 0 {
		return content
	}
	lines := strings.Split(content, "\n")
	inFence := false
	reDigits := regexp.MustCompile(`\d+`)

	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}
		matches := reBareNumericBracket.FindAllStringIndex(line, -1)
		if len(matches) == 0 {
			continue
		}
		var out strings.Builder
		last := 0
		for _, loc := range matches {
			start, end := loc[0], loc[1]
			// Skip image/nested brackets ("![1]", "[[1]]") and markdown links ("[1](url)", "[1][ref]").
			if start > 0 && (line[start-1] == '!' || line[start-1] == '[') {
				continue
			}
			if end < len(line) && (line[end] == '(' || line[end] == '[') {
				continue
			}
			raw := line[start:end]
			var kept []string
			for _, tok := range reDigits.FindAllString(raw, -1) {
				var id int
				if _, err := fmt.Sscanf(tok, "%d", &id); err == nil && allowed[id] {
					kept = append(kept, fmt.Sprintf("[^cite:%d]", id))
				}
			}
			if len(kept) == 0 {
				// None of the numbers in this bracket is a gathered source ID
				// (e.g. a year like "[2026]"); preserve literal text.
				continue
			}
			out.WriteString(line[last:start])
			out.WriteString(strings.Join(kept, ""))
			last = end
		}
		if last > 0 {
			out.WriteString(line[last:])
			lines[i] = out.String()
		}
	}
	return strings.Join(lines, "\n")
}

// stripUnresolvableCitations removes every [^cite:N] marker from content whose
// N is not in allowed, and reports how many it removed. This is the whole of the
// "verify a citation" contract on the server side: a marker survives only if the
// source it names was actually gathered. A marker that cannot be resolved is
// deleted — it is never rewritten, re-pointed at a nearby source, or replaced
// with a placeholder, because a citation the user cannot follow is worse than no
// citation at all (it looks checkable and is not).
func stripUnresolvableCitations(content string, allowed map[int]bool) (string, int) {
	dropped := 0
	out := reCiteMarker.ReplaceAllStringFunc(content, func(m string) string {
		sub := reCiteMarker.FindStringSubmatch(m)
		if len(sub) < 2 {
			return m
		}
		var id int
		if _, err := fmt.Sscanf(sub[1], "%d", &id); err != nil {
			dropped++
			return ""
		}
		if allowed[id] {
			return m
		}
		dropped++
		return ""
	})
	if dropped > 0 {
		// Tidy the punctuation/whitespace the removal leaves behind, e.g.
		// "grew 23%  ." -> "grew 23%." and "a [^cite:9] [^cite:4] b" -> "a b".
		out = reSpaceBeforePunct.ReplaceAllString(out, "$1")
		out = reRunOfSpaces.ReplaceAllString(out, " ")
		out = reTrailingLineSpace.ReplaceAllString(out, "")
	}
	return out, dropped
}

var (
	reCiteMarker        = regexp.MustCompile(`\[\^cite:([^\]]*)\]`)
	reSpaceBeforePunct  = regexp.MustCompile(`[ 	]+([,.;:!?\)])`)
	reRunOfSpaces       = regexp.MustCompile(`[ 	]{2,}`)
	reTrailingLineSpace = regexp.MustCompile(`(?m)[ 	]+$`)
)

// validateSectionCitations replaces the old refineSectionIfNeeded quota loop.
//
// What it replaces and why: the previous pass compared a section's citation
// count against a constant (minCitations = 5) and, when the section fell short,
// re-prompted the prose model with the ALREADY-WRITTEN text plus the section's
// whole source index and the instruction "add citations to every sentence with a
// factual claim ... Target: 8-15 citations minimum ... do NOT change the
// content". The refined text was then accepted on one condition — that the
// citation COUNT had gone up. That is a machine for manufacturing attribution:
// prose composed with no sources in hand had source IDs attached to it after the
// fact, purely to satisfy a number, and the result rendered to the user as
// inline domain chips and an "N sources cited" header with nothing disclosing
// that the attribution was retro-fitted.
//
// The replacement makes no model call and cannot add a citation. It only ever
// removes: any marker naming a source that was not gathered for this section is
// deleted. If nothing survives, the section attributed nothing to anything, and
// it is marked Unsupported so the report SAYS so rather than presenting unsourced
// prose (or the model's own refusal text) as findings.
func validateSectionCitations(section *GeneratedSection, sectionSources []Source) {
	if section == nil || section.Error != nil {
		return
	}

	allowed := make(map[int]bool, len(sectionSources))
	for _, s := range sectionSources {
		allowed[s.ID] = true
	}

	normalized := normalizeBareNumericCitations(section.Content, allowed)
	cleaned, dropped := stripUnresolvableCitations(normalized, allowed)
	if dropped > 0 {
		log.Printf("[research] section %q: dropped %d citation marker(s) that did not resolve to a gathered source",
			section.Title, dropped)
	}
	section.Content = cleaned
	section.DroppedCitations = dropped
	section.CitationIDs = extractCitationIDs(cleaned)
	section.SourceCount = len(section.CitationIDs)
	section.WordCount = len(strings.Fields(cleaned))

	if len(section.CitationIDs) > 0 {
		section.Unsupported = false
		section.UnsupportedReason = ""
		return
	}

	// Nothing in this section is attributed to a source that was gathered.
	section.Unsupported = true
	switch {
	case len(sectionSources) == 0:
		section.UnsupportedReason = "No sources were gathered for this section, so no findings are reported under it."
	case dropped > 0:
		section.UnsupportedReason = fmt.Sprintf(
			"No findings are reported under this section. %d source reference(s) drafted for it did not resolve to any of the %d sources gathered, and unattributed text is not presented as a finding.",
			dropped, len(sectionSources))
	default:
		section.UnsupportedReason = fmt.Sprintf(
			"No findings are reported under this section. %d source(s) were gathered for it, but none were cited, and unattributed text is not presented as a finding.",
			len(sectionSources))
	}
	log.Printf("[research] section %q marked unsupported: %s", section.Title, section.UnsupportedReason)
}

// generateExecSummary generates the executive summary from completed sections.
func (p *Pipeline) generateExecSummary(ctx context.Context, title string, sections []GeneratedSection) (string, error) {
	var sectionText strings.Builder
	for _, s := range sections {
		if s.Error != nil || s.Unsupported {
			continue
		}
		preview := s.Content
		if len(preview) > 600 {
			preview = preview[:600] + "..."
		}
		sectionText.WriteString(fmt.Sprintf("## %s\n%s\n\n", s.Title, preview))
	}

	prompt := fmt.Sprintf(ExecSummaryPrompt, title, sectionText.String())
	messages := []llm.Message{
		{Role: "user", Content: prompt},
	}

	reqBody := llm.ChatRequest{
		Model:    p.ProseModel,
		Messages: messages,
		Stream:   false,
		Options: &llm.Options{
			Temperature: 0.5,
			NumPredict:  researchNumPredict(p.ProseModel, 1024),
			NumCtx:      researchNumCtx(p.ProseModel),
		},
	}

	resp, err := p.ollamaChat(ctx, reqBody)
	if err != nil {
		return "", err
	}
	return postProcessReport(strings.TrimSpace(resp)), nil
}

// generateKeyTakeaways generates key takeaways from completed sections.
func (p *Pipeline) generateKeyTakeaways(ctx context.Context, title string, sections []GeneratedSection) (string, error) {
	var sectionText strings.Builder
	for _, s := range sections {
		if s.Error != nil || s.Unsupported {
			continue
		}
		preview := s.Content
		if len(preview) > 500 {
			preview = preview[:500] + "..."
		}
		sectionText.WriteString(fmt.Sprintf("## %s\n%s\n\n", s.Title, preview))
	}

	prompt := fmt.Sprintf(KeyTakeawaysPrompt, title, sectionText.String())
	messages := []llm.Message{
		{Role: "user", Content: prompt},
	}

	reqBody := llm.ChatRequest{
		Model:    p.ProseModel,
		Messages: messages,
		Stream:   false,
		Options: &llm.Options{
			Temperature: 0.5,
			NumPredict:  researchNumPredict(p.ProseModel, 1024),
			NumCtx:      researchNumCtx(p.ProseModel),
		},
	}

	resp, err := p.ollamaChat(ctx, reqBody)
	if err != nil {
		return "", err
	}
	return postProcessReport(strings.TrimSpace(resp)), nil
}

// assembleReport concatenates all generated pieces into the final markdown report.
func assembleReport(title string, execSummary string, sections []GeneratedSection, keyTakeaways string, verification string, sources []Source) string {
	var b strings.Builder

	b.WriteString(fmt.Sprintf("# %s\n\n", title))

	// Table of contents — a quick outline + in-page jump links. Anchors follow
	// the common GitHub slug convention; renderers without heading ids simply
	// show the list as plain bullets (graceful degradation).
	var toc []string
	if execSummary != "" {
		toc = append(toc, "- [Executive Summary](#executive-summary)")
	}
	for _, s := range sections {
		if s.Error != nil {
			continue
		}
		toc = append(toc, fmt.Sprintf("- [%s](#%s)", s.Title, slugifyHeading(s.Title)))
	}
	if keyTakeaways != "" {
		toc = append(toc, "- [Key Takeaways](#key-takeaways)")
	}
	if verification != "" {
		toc = append(toc, "- [Verification & Limitations](#verification--limitations)")
	}
	if len(toc) >= 3 {
		b.WriteString("## Contents\n\n")
		b.WriteString(strings.Join(toc, "\n"))
		b.WriteString("\n\n")
	}

	if execSummary != "" {
		b.WriteString("## Executive Summary\n\n")
		b.WriteString(execSummary)
		b.WriteString("\n\n")
	}

	for _, s := range sections {
		if s.Error != nil {
			continue
		}
		b.WriteString(fmt.Sprintf("## %s\n\n", s.Title))
		if s.Unsupported {
			// A section that attributes nothing says so, in the report body, under
			// its own heading. Its drafted prose is deliberately NOT rendered:
			// unsourced text under a research heading reads as a finding, and the
			// user has no way to tell that it is not one.
			reason := s.UnsupportedReason
			if reason == "" {
				reason = "No sources support this section."
			}
			b.WriteString(fmt.Sprintf("> **No sources.** %s\n\n", reason))
			continue
		}
		b.WriteString(s.Content)
		b.WriteString("\n\n")
	}

	if keyTakeaways != "" {
		b.WriteString("## Key Takeaways\n\n")
		b.WriteString(keyTakeaways)
		b.WriteString("\n\n")
	}

	if verification != "" {
		b.WriteString("## Verification & Limitations\n\n")
		b.WriteString(verification)
		b.WriteString("\n\n")
	}

	b.WriteString(buildReferences(b.String(), sources))

	return b.String()
}

// generateVerification runs a final QA pass over the report against the evidence
// (digests). It performs claim verification (flagging statements not supported
// by the gathered sources) and self-critique (gaps, missing perspectives,
// caveats) — the discipline Claude/ChatGPT/Grok research modes apply. Grounded
// in the digests so the critique is evidence-based, not invented.
func (p *Pipeline) generateVerification(ctx context.Context, title string, sections []GeneratedSection, digests []Digest) (*Verification, error) {
	var evidence strings.Builder
	for _, d := range digests {
		summary := d.Summary
		if len(summary) > 900 {
			summary = summary[:900] + "..."
		}
		evidence.WriteString(fmt.Sprintf("### %s (%d sources)\n%s\n\n", d.Name, d.SourceCount, summary))
	}
	var reportText strings.Builder
	for _, s := range sections {
		if s.Error != nil || s.Unsupported {
			continue
		}
		// Give the auditor the FULL section text (large cap) — a short preview
		// hides exactly the errors that hide deep in a section: off-topic drift,
		// a botched currency conversion, a figure that contradicts another section.
		preview := s.Content
		if len(preview) > 4000 {
			preview = preview[:4000] + "..."
		}
		reportText.WriteString(fmt.Sprintf("## %s\n%s\n\n", s.Title, preview))
	}

	prompt := fmt.Sprintf(`You are a skeptical research auditor reviewing a draft report titled "%s".

EVIDENCE GATHERED (source digests):
%s
DRAFT REPORT (section text):
%s
Audit the report STRICTLY against the evidence above and return ONLY a JSON object (no prose, no markdown fences) with this exact shape:
{
  "claims": [
    {"text": "<a specific factual claim from the report, quoted briefly>", "support": "full" | "partial" | "none", "issue": "unsupported" | "number" | "unit" | "contradiction" | "offtopic" | "", "note": "<one line: exactly what is wrong or what the evidence does/does not show>"}
  ],
  "gaps": ["<3-5 short bullets: missing perspectives, data that would strengthen conclusions, recency/source-quality caveats, open questions>"]
}
You are a STRICT, skeptical auditor. Grade how well the EVIDENCE supports each claim AND actively hunt for these specific FACTUAL defects — they matter more than wording:
- NUMBER/UNIT errors ("issue":"number" or "unit"): a figure that is implausible, internally inconsistent, or wrongly converted. Watch currency conversions especially — e.g. "¥9.3 billion" is roughly USD 60 million, NOT "USD 9.3 billion"; a valuation lower than total funds raised; a unit that does not match the quantity. Grade these "none".
- CONTRADICTIONS ("issue":"contradiction"): a claim that conflicts with another statement in the report (e.g. one section says a reactor set a plasma record while another says it has never operated). Grade "none" and name both sides in the note.
- OFF-TOPIC content ("issue":"offtopic"): a claim that is not about "%s" and was likely pulled in by a name collision (e.g. a video game, an unrelated company, general history). Grade "none".
- UNSUPPORTED ("issue":"unsupported"): the evidence does not establish the claim.
Grading rules:
- Include 8-14 of the report's most important or most suspicious factual claims. Prioritise the suspicious ones.
- "full" = evidence DIRECTLY and explicitly states the claim incl. any exact figure/date/ranking; set "issue":"".
- "partial" = related/suggestive but specifics unconfirmed.
- "none" = unsupported, wrong, contradictory, or off-topic (set "issue" accordingly).
- Specific numbers, dollar figures, dates, rankings, superlatives ("first","largest"), and predictions ("will","by 2026") are almost NEVER "full" unless the exact value appears verbatim in the evidence.
- Grade honestly across the full scale; do NOT mark everything "full". Provide a "note" for EVERY claim. Do not invent facts.`,
		title, evidence.String(), reportText.String(), title)

	reqBody := llm.ChatRequest{
		Model:    p.ProseModel,
		Messages: []llm.Message{{Role: "user", Content: prompt}},
		Stream:   false,
		Format:   "json",
		Options: &llm.Options{
			Temperature: 0.2,
			NumPredict:  researchNumPredict(p.ProseModel, 1536),
			NumCtx:      researchNumCtx(p.ProseModel),
		},
	}
	resp, err := p.ollamaChat(ctx, reqBody)
	if err != nil {
		return nil, err
	}

	var parsed struct {
		Claims []struct {
			Text    string `json:"text"`
			Support string `json:"support"`
			Status  string `json:"status"` // tolerate the older shape
			Issue   string `json:"issue"`  // unsupported|number|unit|contradiction|offtopic
			Note    string `json:"note"`
		} `json:"claims"`
		Gaps []string `json:"gaps"`
	}
	clean := stripJSONFences(strings.TrimSpace(resp))
	if err := json.Unmarshal([]byte(clean), &parsed); err != nil {
		return nil, fmt.Errorf("parse verification JSON: %w", err)
	}

	v := &Verification{Gaps: parsed.Gaps}
	var fullN, partialN, noneN int
	for _, c := range parsed.Claims {
		if strings.TrimSpace(c.Text) == "" {
			continue
		}
		sup := strings.ToLower(strings.TrimSpace(c.Support))
		// Map graded support → audit status. Anything short of "full" (or an
		// explicit legacy "flagged") surfaces as a flagged claim to review.
		status := "supported"
		switch {
		case sup == "none" || c.Status == "flagged":
			status, noneN = "flagged", noneN+1
		case sup == "partial":
			status, partialN = "flagged", partialN+1
		default: // "full" (or unspecified) → supported
			fullN++
		}
		// Prefix the note with the defect category so number/unit/contradiction/
		// off-topic problems are legible at a glance in the audit card and PDF.
		note := c.Note
		if iss := strings.ToLower(strings.TrimSpace(c.Issue)); iss != "" && iss != "unsupported" && status == "flagged" {
			label := map[string]string{
				"number":        "Number",
				"unit":          "Unit/conversion",
				"contradiction": "Contradiction",
				"offtopic":      "Off-topic",
			}[iss]
			if label != "" {
				note = strings.TrimSpace(label + ": " + note)
			}
		}
		v.Claims = append(v.Claims, ClaimVerdict{Text: c.Text, Status: status, Note: note})
		if status == "flagged" {
			v.Flagged++
		} else {
			v.Supported++
		}
	}
	v.Confidence = computeConfidence(fullN, partialN, noneN, len(digests))
	return v, nil
}

// computeConfidence blends a graded support score (full=1, partial=0.5, none=0)
// with evidence breadth. Grading rather than a binary keeps confidence
// informative — partials pull it down without zeroing it. Returns 0..1.
func computeConfidence(full, partial, none, digestCount int) float64 {
	total := full + partial + none
	if total == 0 {
		return 0
	}
	ratio := (float64(full) + 0.5*float64(partial)) / float64(total)
	// Breadth factor: saturates at ~6 digests; thin evidence caps confidence.
	breadth := float64(digestCount) / 6.0
	if breadth > 1 {
		breadth = 1
	}
	// Weight the support score heavily so partials/flags move the needle, and
	// cap below 1.0 so even a clean report reads as "high, not certain".
	conf := ratio*0.75 + breadth*0.2
	if conf > 0.97 {
		conf = 0.97
	}
	return conf
}

// stripJSONFences removes ```json ... ``` fences a model may wrap output in.
func stripJSONFences(s string) string {
	s = strings.TrimSpace(s)
	if strings.HasPrefix(s, "```") {
		if i := strings.IndexByte(s, '\n'); i >= 0 {
			s = s[i+1:]
		}
		s = strings.TrimSuffix(strings.TrimSpace(s), "```")
	}
	return strings.TrimSpace(s)
}

// verificationToMarkdown renders the structured verification as the
// "Verification & Limitations" body for the report (PDF / exports / fallback UI).
func verificationToMarkdown(v *Verification) string {
	if v == nil {
		return ""
	}
	var b strings.Builder
	b.WriteString(fmt.Sprintf("**Confidence: %d%%** — audited against the gathered evidence (%d claims supported).\n\n",
		int(v.Confidence*100+0.5), v.Supported))
	if v.Flagged > 0 {
		b.WriteString("### Items identified & revised\n\n")
		b.WriteString("The audit flagged the following claims as overstating the evidence; they have been corrected or hedged in the report above:\n\n")
		for _, c := range v.Claims {
			if c.Status == "flagged" {
				note := c.Note
				if note != "" {
					note = " — " + note
				}
				b.WriteString(fmt.Sprintf("- %s%s\n", c.Text, note))
			}
		}
	} else {
		b.WriteString("### Claim Confidence\n\n- No unsupported claims identified in the gathered evidence.\n")
	}
	if len(v.Gaps) > 0 {
		b.WriteString("\n### Gaps & Limitations\n\n")
		for _, g := range v.Gaps {
			b.WriteString(fmt.Sprintf("- %s\n", g))
		}
	}
	return b.String()
}

// slugifyHeading converts a heading to a GitHub-style anchor slug: lowercased,
// spaces to hyphens, punctuation stripped.
func slugifyHeading(title string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(title) {
		switch {
		case unicode.IsLetter(r) || unicode.IsNumber(r):
			b.WriteRune(r)
		case r == ' ' || r == '-':
			b.WriteRune('-')
		}
	}
	return b.String()
}

// buildReferences appends a numbered "## References" section listing only the
// sources actually cited in the report body (by [^cite:N] marker), so the
// report stands alone in PDF / copy-to-clipboard exports.
func buildReferences(reportBody string, sources []Source) string {
	cited := extractCitationIDs(reportBody)
	if len(cited) == 0 || len(sources) == 0 {
		return ""
	}
	byID := make(map[int]Source, len(sources))
	for _, s := range sources {
		byID[s.ID] = s
	}
	sort.Ints(cited)
	var b strings.Builder
	b.WriteString("## References\n\n")
	n := 0
	// P3-171: an unresolvable id is COUNTED, not silently skipped.
	//
	// Nothing unresolvable should reach here — stripUnresolvableCitations is
	// removal-only and runs over every section, the executive summary and the
	// takeaways before this point. That is precisely the argument for the
	// counter rather than against it: a silent `continue` is the shape of a
	// bug that ships a report body citing [^cite:12] with no "12." in the
	// reference list, and neither the reader nor the next regression report
	// has any way to notice. If the upstream invariant ever breaks, this names
	// the ids in the log instead of producing a report that looks complete.
	var unresolved []int
	for _, id := range cited {
		s, ok := byID[id]
		if !ok {
			unresolved = append(unresolved, id)
			continue
		}
		title := strings.TrimSpace(s.Title)
		if title == "" {
			title = s.Domain
		}
		if s.URL != "" {
			b.WriteString(fmt.Sprintf("%d. [%s](%s) — %s\n", id, title, s.URL, s.Domain))
		} else {
			b.WriteString(fmt.Sprintf("%d. %s — %s\n", id, title, s.Domain))
		}
		n++
	}
	if len(unresolved) > 0 {
		log.Printf("[research] REFERENCES_UNRESOLVED | %d cited id(s) resolve to no gathered source and are absent from the reference list: %v — the citation validator should have removed these upstream",
			len(unresolved), unresolved)
	}
	if n == 0 {
		return ""
	}
	return b.String()
}

// parallelDigestWithIDs runs digests in parallel with URL dedup and citation ID assignment.
func (p *Pipeline) parallelDigestWithIDs(
	ctx context.Context,
	plan *ResearchPlan,
	subTopicResults map[int][]SearchBatch,
	agentSources []AgentSourceInfo,
	seenURLs map[string]int,
	sourceIDCounter *int,
	startTime time.Time,
) []Digest {
	var (
		digests  []Digest
		mu       sync.Mutex
		wg       sync.WaitGroup
		sem      = make(chan struct{}, 3)
		complete int32
	)

	for i, st := range plan.SubTopics {
		wg.Add(1)
		idx := i
		subTopic := st

		go func() {
			defer wg.Done()

			// Check context before acquiring semaphore — if the research
			// was cancelled (client disconnect / timeout), skip work.
			select {
			case <-ctx.Done():
				return
			case sem <- struct{}{}:
			}
			defer func() { <-sem }()

			mu.Lock()
			agentSources[idx].Status = "digesting"
			elapsed := int(time.Since(startTime).Seconds())
			p.emit(ProgressEvent{
				Phase:  "digest",
				Status: fmt.Sprintf("Summarizing: %s", subTopic.Name),
				Data: DigestProgressData{
					Phase:            "digest",
					DigestsCompleted: int(complete),
					DigestsTotal:     len(plan.SubTopics),
					AgentSources:     copyAgentSources(agentSources),
					ElapsedSeconds:   elapsed,
				},
			})
			mu.Unlock()

			batches := subTopicResults[idx]
			log.Printf("[research] digest starting for %q (%d batches)", subTopic.Name, len(batches))
			outcome := p.digestSubTopicWithIDs(ctx, subTopic.Name, batches, seenURLs, sourceIDCounter, &mu)
			log.Printf("[research] digest %s for %q (%d sources, %d chars)", outcome.Status, subTopic.Name, len(outcome.Sources), len(outcome.Summary))

			mu.Lock()
			// P0-470. This was an unconditional "complete", which the handler
			// then serialised to the client for EVERY section including the
			// ones whose summariser call errored -- so a run where six of six
			// summaries failed reported six complete sub-agents.
			agentSources[idx].Status = agentStatusFor(outcome.Status)
			agentSources[idx].SourceCount = len(outcome.Sources)
			complete++
			digests = append(digests, Digest{
				SubTopicIndex: idx,
				Name:          subTopic.Name,
				Summary:       outcome.Summary,
				SourceCount:   len(outcome.Sources),
				Sources:       outcome.Sources,
				Status:        outcome.Status,
				FailureReason: outcome.FailureReason,
			})
			mu.Unlock()
		}()
	}

	wg.Wait()

	sort.Slice(digests, func(i, j int) bool {
		return digests[i].SubTopicIndex < digests[j].SubTopicIndex
	})

	elapsed := int(time.Since(startTime).Seconds())
	p.emit(ProgressEvent{
		Phase:  "digest",
		Status: "All sub-topics summarized",
		Data: DigestProgressData{
			Phase:            "digest",
			DigestsCompleted: len(digests),
			DigestsTotal:     len(plan.SubTopics),
			AgentSources:     copyAgentSources(agentSources),
			ElapsedSeconds:   elapsed,
		},
	})

	return digests
}

// agentStatusFor maps a section outcome onto the AgentSourceInfo.Status
// vocabulary the progress events and the sub-agent cards already speak.
//
// P0-470. "complete" is reserved for a section that actually produced a
// summary. A section whose summariser errored is "failed"; a section the search
// phase found nothing for is "no_sources". The client's status union carries
// both, so an unmapped value here would be a silent render gap rather than a
// compile error -- which is why this is a function with a default rather than a
// map literal.
func agentStatusFor(sectionStatus string) string {
	switch sectionStatus {
	case SectionStatusSummarized:
		return "complete"
	case SectionStatusFailed:
		return "failed"
	case SectionStatusNoSources:
		return "no_sources"
	default:
		// An outcome with no status is a bug in the producer, not a section
		// that went well. Say so rather than promoting it.
		return "failed"
	}
}

// digestSubTopicWithIDs is the dedup-aware version of digestSubTopic.
// Uses enhanced token budget (1536) for richer, more detailed digests.
// sectionOutcome is what one section's summarisation actually produced.
//
// P0-470. The two digest functions below used to return (string, []Source) and
// signal failure by returning the literal summary "Summary generation failed."
// -- a failure encoded as content. Every consumer then had to either match that
// English sentence or, as all of them did, treat it as prose. This struct is
// the alternative: the err is carried, not stringified into the payload.
type sectionOutcome struct {
	Summary       string
	Sources       []Source
	Status        string
	FailureReason string
}

// maxDigestSourcesPerSubTopic bounds how many search results are passed into a
// single sub-topic digest prompt. Without a cap, a 2-wave Standard run after U3
// fed 32-37 sources (~28 KB of snippets) into each of 7 digests (184 sources
// total), overflowing 4B context windows (6K tokens) and pushing wall-clock
// duration past 16 minutes on local 4B-7B models (V4).
func maxDigestSourcesPerSubTopic(depth, model string) int {
	var capN int
	switch strings.ToLower(strings.TrimSpace(depth)) {
	case DepthQuick:
		capN = 8
	case DepthDeep:
		capN = 18
	default: // DepthStandard
		capN = 12
	}
	sizeB := parseResearchModelSize(model)
	if sizeB > 0 && sizeB <= 3 && capN > 8 {
		capN = 8
	} else if sizeB == 4 && capN > 10 {
		if strings.ToLower(strings.TrimSpace(depth)) == DepthDeep {
			capN = 12
		} else {
			capN = 10
		}
	}
	return capN
}

func (p *Pipeline) digestSubTopicWithIDs(
	ctx context.Context,
	topicName string,
	batches []SearchBatch,
	seenURLs map[string]int,
	sourceIDCounter *int,
	mu *sync.Mutex,
) sectionOutcome {
	var resultText strings.Builder
	var sources []Source
	topicSeen := make(map[int]bool)
	maxSources := maxDigestSourcesPerSubTopic(p.depthOrDefault(), p.DigestModel)

	// V4: Select round-robin by rank across each query batch for this sub-topic
	// up to maxSources so every query contributes its top-ranked hits without
	// dumping 30-40 snippets into a single digest prompt or reserving unused IDs.
	for rank := 0; len(sources) < maxSources; rank++ {
		anyAtRank := false
		for _, batch := range batches {
			if rank >= len(batch.Results) {
				continue
			}
			anyAtRank = true
			r := batch.Results[rank]

			// Assign citation ID (deduplicated).
			mu.Lock()
			id, exists := seenURLs[r.URL]
			if !exists {
				id = *sourceIDCounter
				seenURLs[r.URL] = id
				*sourceIDCounter++
			}
			mu.Unlock()

			if topicSeen[id] {
				continue
			}
			topicSeen[id] = true

			resultText.WriteString(fmt.Sprintf("- [%d] %s (%s)\n  %s\n", id, r.Title, r.Domain, truncate(r.Snippet, 800)))
			sources = append(sources, Source{
				ID:     id,
				Title:  r.Title,
				URL:    r.URL,
				Domain: r.Domain,
			})
			if len(sources) >= maxSources {
				break
			}
		}
		if !anyAtRank {
			break
		}
	}

	if resultText.Len() == 0 {
		return sectionOutcome{
			Summary: "No search results found for this sub-topic.",
			Sources: sources,
			Status:  SectionStatusNoSources,
		}
	}

	prompt := fmt.Sprintf(DigestPrompt, topicName, resultText.String())

	messages := []llm.Message{
		{Role: "user", Content: prompt},
	}

	reqBody := llm.ChatRequest{
		Model:    p.DigestModel,
		Messages: messages,
		Stream:   false,
		Options: &llm.Options{
			Temperature: 0.3,
			NumPredict:  researchNumPredict(p.DigestModel, 1536),
			NumCtx:      researchNumCtx(p.DigestModel),
		},
	}

	resp, err := p.ollamaChat(ctx, reqBody)
	if err != nil {
		log.Printf("[research] digest failed for %q: %v", topicName, err)
		return sectionOutcome{
			Summary:       "Summary generation failed.",
			Sources:       sources,
			Status:        SectionStatusFailed,
			FailureReason: err.Error(),
		}
	}

	return sectionOutcome{
		Summary: stripDigestPreamble(resp),
		Sources: sources,
		Status:  SectionStatusSummarized,
	}
}

var digestSourceMarkerRe = regexp.MustCompile(`\[\d+\]`)

// stripDigestPreamble drops a model lead-in line when the first non-empty line
// ends with a colon and contains no [n] source marker.
func stripDigestPreamble(s string) string {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return ""
	}
	lines := strings.SplitN(trimmed, "\n", 2)
	first := strings.TrimSpace(lines[0])
	if strings.HasSuffix(first, ":") && !digestSourceMarkerRe.MatchString(first) {
		if len(lines) == 1 {
			return ""
		}
		return strings.TrimSpace(lines[1])
	}
	return trimmed
}

// auditSingleShot splits a single-shot report on its ### headings and runs the
// claim-verification pass against the digests.
func (p *Pipeline) auditSingleShot(ctx context.Context, title, report string, digests []Digest) (*Verification, string) {
	body := report
	if refIdx := strings.Index(body, "\n## References"); refIdx >= 0 {
		body = body[:refIdx]
	}
	var sections []GeneratedSection
	chunks := strings.Split("\n"+body, "\n### ")
	for _, chunk := range chunks[1:] {
		lines := strings.SplitN(chunk, "\n", 2)
		secTitle := strings.TrimSpace(lines[0])
		secBody := ""
		if len(lines) > 1 {
			secBody = strings.TrimSpace(lines[1])
		}
		if secTitle == "" && secBody == "" {
			continue
		}
		sections = append(sections, GeneratedSection{
			Index:   len(sections),
			Title:   secTitle,
			Content: secBody,
		})
	}
	if len(sections) == 0 && strings.TrimSpace(body) != "" {
		sections = []GeneratedSection{
			{
				Index:   0,
				Title:   title,
				Content: strings.TrimSpace(body),
			},
		}
	}

	origProse := p.ProseModel
	if origProse == "" && p.ReportModel != "" {
		p.ProseModel = p.ReportModel
		defer func() { p.ProseModel = origProse }()
	}

	v, err := p.generateVerification(ctx, title, sections, digests)
	if err != nil {
		log.Printf("[research] single-shot verification pass failed (non-fatal): %v", err)
		return nil, VerificationStatusFailed
	}
	log.Printf("[research] single-shot verification pass: confidence=%.0f%% supported=%d flagged=%d gaps=%d",
		v.Confidence*100, v.Supported, v.Flagged, len(v.Gaps))
	return v, VerificationStatusCompleted
}

// PHASE 1: PLAN GENERATION

func (p *Pipeline) generatePlan(ctx context.Context, userQuery string) (*ResearchPlan, error) {
	return p.generatePlanWithStrategy(ctx, userQuery, nil)
}

func (p *Pipeline) generatePlanWithStrategy(ctx context.Context, userQuery string, strategy *ResearchStrategy) (*ResearchPlan, error) {
	prompt := fmt.Sprintf(PlanPrompt, userQuery)
	if strategy != nil && len(strategy.Questions) > 0 {
		var qBuf strings.Builder
		qBuf.WriteString("\n\nStrategy questions (include at least one search query per question):\n")
		for i, q := range strategy.Questions {
			qBuf.WriteString(fmt.Sprintf("%d. %s\n", i+1, q.Question))
		}
		prompt += qBuf.String()
	}

	messages := []llm.Message{
		{Role: "user", Content: prompt},
	}

	// Use JSON format mode for structured output.
	reqBody := llm.ChatRequest{
		Model:    p.PlanningModel,
		Messages: messages,
		Stream:   false,
		Format:   "json",
		Options: &llm.Options{
			Temperature: 0.3,
			NumPredict:  researchNumPredict(p.PlanningModel, 768),
			NumCtx:      researchNumCtx(p.PlanningModel),
		},
	}

	resp, err := p.ollamaChat(ctx, reqBody)
	if err != nil {
		return nil, fmt.Errorf("ollama chat failed: %w", err)
	}

	// Parse JSON response.
	//
	// Retry through extractJSON on failure, matching what planner.go already
	// does for the strategy call. A model can wrap JSON in markdown fences or
	// prefix it with prose even under response_format:json_object, and this
	// call site was the one that parsed strictly and gave up — which routed
	// straight to the canned fallback plan.
	var plan ResearchPlan
	if err := json.Unmarshal([]byte(resp), &plan); err != nil {
		log.Printf("[research] plan JSON parse failed, trying extraction: %v", err)
		if cleanErr := json.Unmarshal([]byte(extractJSON(resp)), &plan); cleanErr != nil {
			return nil, fmt.Errorf("failed to parse plan JSON: %w (response: %s)", err, truncate(resp, 200))
		}
	}

	// Validate plan has content.
	if plan.Title == "" || len(plan.SubTopics) == 0 {
		return nil, fmt.Errorf("empty research plan from LLM")
	}

	return &plan, nil
}

// PHASE 4: REPORT GENERATION

// fallbackReport concatenates digests when LLM report generation fails.
// Converts bracket [N] citations to [^cite:N] format for the frontend citation plugin.
func (p *Pipeline) fallbackReport(title string, digests []Digest) string {
	var b strings.Builder
	b.WriteString(fmt.Sprintf("## %s\n\n", title))

	// P0-470. This used to splice EVERY digest into the executive summary and
	// the body, including the ones whose summariser had errored -- so a run
	// with six failed sections produced a document whose executive summary was
	// six copies of "Summary generation failed" and whose body was six more.
	// That artefact is non-empty, so P0-238's empty-report refusal does not
	// catch it, and it shipped under "read the full analysis".
	//
	// A failed section is now named as a failed section, in the body, where a
	// reader of the report itself can see it. It is excluded from the executive
	// summary entirely: a summary of nothing is not a summary.
	summarized := make([]Digest, 0, len(digests))
	for _, d := range digests {
		if d.Status == SectionStatusFailed || d.Status == SectionStatusNoSources {
			continue
		}
		summarized = append(summarized, d)
	}

	if len(summarized) > 0 {
		b.WriteString("### Executive Summary\n\n")
		// Take first 2-3 sentences from each digest for summary.
		for _, d := range summarized {
			sentences := strings.SplitN(d.Summary, ". ", 3)
			if len(sentences) > 0 {
				summary := sentences[0]
				if len(sentences) > 1 {
					summary += ". " + sentences[1]
				}
				b.WriteString(convertBracketCitations(summary) + ". ")
			}
		}
		b.WriteString("\n\n")
	}

	for _, d := range digests {
		switch d.Status {
		case SectionStatusFailed:
			b.WriteString(fmt.Sprintf(
				"### %s\n\n*This section was not summarised: the summarisation model did not answer. Its sources were still collected and are listed below.*\n\n",
				d.Name))
		case SectionStatusNoSources:
			b.WriteString(fmt.Sprintf(
				"### %s\n\n*No search results were found for this section, so there was nothing to summarise.*\n\n",
				d.Name))
		default:
			b.WriteString(fmt.Sprintf("### %s\n\n%s\n\n", d.Name, convertBracketCitations(d.Summary)))
		}
	}

	b.WriteString("### Sources\n\n")
	seen := make(map[string]bool)
	for _, d := range digests {
		for _, s := range d.Sources {
			if !seen[s.URL] {
				seen[s.URL] = true
				b.WriteString(fmt.Sprintf("- [%s](%s)\n", s.Title, s.URL))
			}
		}
	}
	return b.String()
}

// convertBracketCitations converts [N] style citations to [^cite:N] format
// for the frontend's remark-rigrun-citations plugin.
func convertBracketCitations(text string) string {
	// Match [N] where N is 1-3 digits, but not markdown links [text](url).
	result := strings.Builder{}
	i := 0
	for i < len(text) {
		if text[i] == '[' && i+1 < len(text) {
			// Check if this is a simple [N] citation (not a markdown link).
			j := i + 1
			for j < len(text) && text[j] >= '0' && text[j] <= '9' {
				j++
			}
			if j > i+1 && j < len(text) && text[j] == ']' {
				// Check it's not followed by ( which would make it a markdown link.
				if j+1 >= len(text) || text[j+1] != '(' {
					num := text[i+1 : j]
					result.WriteString("[^cite:" + num + "]")
					i = j + 1
					continue
				}
			}
		}
		result.WriteByte(text[i])
		i++
	}
	return result.String()
}

// LLM CLIENT

// invokeChat runs a single non-streaming LLM call through the injected backend
// (p.Chat) when available, falling back to the legacy Ollama /api/chat path at
// p.OllamaURL. This is the single entry point used by both the Pipeline methods
// and the package-level planner functions so the whole research flow honors the
// active backend (vLLM, llama.cpp, or Ollama).
func (p *Pipeline) invokeChat(ctx context.Context, model string, messages []llm.Message, opts *llm.Options, format string) (string, error) {
	if p.Chat != nil {
		resp, err := p.Chat(ctx, model, messages, opts, format)
		return nonEmptyCompletion(model, resp, err)
	}
	resp, err := ollamaChatDirect(ctx, p.OllamaURL, llm.ChatRequest{
		Model:    model,
		Messages: messages,
		Stream:   false,
		Format:   format,
		Options:  opts,
	})
	return nonEmptyCompletion(model, resp, err)
}

func (p *Pipeline) ollamaChat(ctx context.Context, req llm.ChatRequest) (string, error) {
	// Prefer the injected backend (OpenAI-compatible vLLM/llama.cpp, etc.).
	if p.Chat != nil {
		resp, err := p.Chat(ctx, req.Model, req.Messages, req.Options, req.Format)
		return nonEmptyCompletion(req.Model, resp, err)
	}

	// Legacy Ollama-native /api/chat path.
	body, err := json.Marshal(req)
	if err != nil {
		return "", fmt.Errorf("marshal request: %w", err)
	}

	url := p.OllamaURL + "/api/chat"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return "", fmt.Errorf("create request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")

	client := &http.Client{Timeout: 900 * time.Second}
	resp, err := client.Do(httpReq)
	if err != nil {
		return "", fmt.Errorf("ollama request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		respBody, err := io.ReadAll(io.LimitReader(resp.Body, 1024))
		if err != nil {
			return "", fmt.Errorf("ollama returned %d (failed to read body: %v)", resp.StatusCode, err)
		}
		return "", fmt.Errorf("ollama returned %d: %s", resp.StatusCode, string(respBody))
	}

	var chatResp llm.ChatResponse
	if err := json.NewDecoder(resp.Body).Decode(&chatResp); err != nil {
		return "", fmt.Errorf("decode response: %w", err)
	}

	return nonEmptyCompletion(req.Model, chatResp.Message.Content, nil)
}

// unloadModel tells Ollama to immediately unload a model from VRAM.
// This frees GPU memory before loading a larger context for report generation.
func (p *Pipeline) unloadModel(model string) {
	// Model unload is Ollama-specific VRAM management. When an external backend
	// is injected (vLLM / llama.cpp), there is no /api/generate to call and the
	// backend manages its own memory, so this is a no-op.
	if p.Chat != nil {
		return
	}

	reqBody := map[string]interface{}{
		"model":      model,
		"keep_alive": 0,
	}
	body, err := json.Marshal(reqBody)
	if err != nil {
		log.Printf("[research] failed to marshal unload request: %v", err)
		return
	}

	url := p.OllamaURL + "/api/generate"
	req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		log.Printf("[research] failed to create unload request: %v", err)
		return
	}
	req.Header.Set("Content-Type", "application/json")

	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		log.Printf("[research] failed to unload model %s: %v", model, err)
		return
	}
	resp.Body.Close()
	log.Printf("[research] unloaded model %s from VRAM", model)
}

// HELPERS

func (p *Pipeline) emitPlanEvent(plan *ResearchPlan, totalQ int) {
	subTopicInfos := make([]SubTopicInfo, len(plan.SubTopics))
	for i, st := range plan.SubTopics {
		subTopicInfos[i] = SubTopicInfo{
			Name:       st.Name,
			Queries:    st.Queries,
			AgentIndex: i,
		}
	}
	p.emit(ProgressEvent{
		Phase:  "plan",
		Status: fmt.Sprintf("Research plan: %d sub-topics, %d queries", len(plan.SubTopics), totalQ),
		Data: PlanData{
			Title:        plan.Title,
			SubTopics:    subTopicInfos,
			TotalQueries: totalQ,
		},
	})
}

// searchStatusLine describes search progress without letting an empty result
// pass as coverage: a query that returned nothing is counted and named.
func searchStatusLine(completed, total, empty, results int) string {
	if empty > 0 {
		return fmt.Sprintf("Searching... %d/%d queries (%d returned nothing), %d results",
			completed, total, empty, results)
	}
	return fmt.Sprintf("Searching... %d/%d queries, %d results", completed, total, results)
}

func (p *Pipeline) runSearch(ctx context.Context, plan *ResearchPlan, startTime time.Time) ([]AgentSourceInfo, *SearchAllResult, error) {
	agentSources := make([]AgentSourceInfo, len(plan.SubTopics))
	for i, st := range plan.SubTopics {
		agentSources[i] = AgentSourceInfo{
			AgentIndex: i,
			Name:       st.Name,
			Status:     "searching",
		}
	}

	totalQ := plan.TotalQueries()
	queriesCompleted := 0
	queriesEmpty := 0
	totalSources := 0

	searchResult, err := SearchAll(ctx, plan, p.Search, func(query string, subTopicIdx int, resultCount int) {
		queriesCompleted++
		if resultCount == 0 {
			// A query that returned nothing still ticks the completed counter.
			// Report it separately so the UI does not present an empty search as
			// coverage.
			queriesEmpty++
		}
		totalSources += resultCount
		agentSources[subTopicIdx].SourceCount += resultCount

		elapsed := int(time.Since(startTime).Seconds())
		p.emit(ProgressEvent{
			Phase:  "search",
			Status: searchStatusLine(queriesCompleted, totalQ, queriesEmpty, totalSources),
			Data: SearchProgressData{
				Phase:            "search",
				QueriesCompleted: queriesCompleted,
				QueriesTotal:     totalQ,
				SourcesFound:     totalSources,
				QueriesEmpty:     queriesEmpty,
				CurrentQuery:     query,
				AgentSources:     copyAgentSources(agentSources),
				ElapsedSeconds:   elapsed,
			},
		})
	})
	if err != nil {
		return nil, nil, fmt.Errorf("search phase failed: %w", err)
	}

	return agentSources, searchResult, nil
}

func groupBySubTopic(result *SearchAllResult, plan *ResearchPlan) map[int][]SearchBatch {
	m := make(map[int][]SearchBatch)
	dropped := 0
	for _, batch := range result.Batches {
		// Relevance gate: drop results with ZERO topical overlap before they can
		// be digested/cited. Search engines keyword-match, so a query like
		// "first light fusion" pulls in the "007 First Light" video game; a topic
		// touching "Tesla" (the unit) pulls in LED/streetlamp history. We anchor
		// on the report topic ∪ this sub-topic ∪ the retrieving query, and drop a
		// result only when its title+snippet shares NO significant token with that
		// anchor — conservative enough to never strip a borderline-relevant source.
		anchor := tokenSet(plan.Title)
		if batch.SubTopicIndex >= 0 && batch.SubTopicIndex < len(plan.SubTopics) {
			for t := range tokenSet(plan.SubTopics[batch.SubTopicIndex].Name) {
				anchor[t] = true
			}
		}
		for t := range tokenSet(batch.Query) {
			anchor[t] = true
		}
		kept := batch.Results[:0]
		for _, r := range batch.Results {
			rt := tokenSet(r.Title + " " + r.Snippet)
			// Too little text to judge — keep it (can't fairly call it off-topic).
			if len(rt) < 4 {
				kept = append(kept, r)
				continue
			}
			shared := 0
			for t := range rt {
				if anchor[t] {
					shared++
				}
			}
			if shared == 0 {
				dropped++
				continue
			}
			kept = append(kept, r)
		}
		batch.Results = kept
		// Sort results by credibility score before digest (T12-3).
		SortResultsByCredibility(batch.Results)
		m[batch.SubTopicIndex] = append(m[batch.SubTopicIndex], batch)
	}
	if dropped > 0 {
		log.Printf("[research] relevance gate: dropped %d off-topic results", dropped)
	}
	return m
}

// synthesisFallback: FINISH.md P0-267. True when generateReport errored and
// `content` is fallbackReport's concatenation of the digests rather than a
// written analysis. It is a PARAMETER and not something finishReport can work
// out, because the only witness to it is the `err` the caller swallowed.
func (p *Pipeline) finishReport(title, content string, sources []Source, digests []Digest, totalQueries, queriesEmpty int, startTime time.Time, verification *Verification, verificationStatus string, synthesisFallback bool, stopReason string) *Report {
	totalTime := time.Since(startTime)

	digestInfos := make([]DigestInfo, len(digests))
	for i, d := range digests {
		digestInfos[i] = DigestInfo{
			AgentIndex:    d.SubTopicIndex,
			Name:          d.Name,
			Summary:       d.Summary,
			SourceCount:   d.SourceCount,
			Status:        d.Status,
			FailureReason: d.FailureReason,
		}
	}

	// P0-470. The section outcome is computed HERE, off the same Digests the
	// report was built from, and travels on the completion event beside the
	// source count -- so a client learns "296 sources" and "0 of 6 sections
	// summarised" in the same message rather than the first without the second.
	outcomeProbe := &Report{Digests: digests, SynthesisFallback: synthesisFallback}
	sectionsTotal, sectionsFailed := outcomeProbe.SectionOutcome()
	synthesis := outcomeProbe.SynthesisStatus()
	if sectionsFailed > 0 {
		log.Printf("RESEARCH_SECTION_OUTCOME | total=%d failed=%d synthesis=%s | the report below was built over %d unsummarised section(s)",
			sectionsTotal, sectionsFailed, synthesis, sectionsFailed)
	}

	// P3-89/P3-171: the status is never left blank on a returned report. An
	// empty string would read downstream as "audit n/a" -- the very ambiguity
	// this field exists to remove -- so an unset one is normalised to the
	// honest answer rather than the convenient one. Normalised BEFORE emitting
	// CompleteData so the live SSE stream and persisted report agree.
	if verificationStatus == "" {
		if verification != nil {
			verificationStatus = VerificationStatusCompleted
		} else {
			verificationStatus = VerificationStatusNotAttempted
		}
	}

	p.emit(ProgressEvent{
		Phase:  "complete",
		Status: fmt.Sprintf("Research complete: %d sources, %s", len(sources), formatDuration(totalTime)),
		Data: CompleteData{
			Title:              title,
			TotalSources:       len(sources),
			TotalQueries:       totalQueries,
			QueriesEmpty:       queriesEmpty,
			ElapsedSeconds:     int(totalTime.Seconds()),
			Digests:            digestInfos,
			Sources:            sources,
			SectionsTotal:      sectionsTotal,
			SectionsFailed:     sectionsFailed,
			SynthesisStatus:    synthesis,
			StopReason:         stopReason,
			Verification:       verification,
			VerificationStatus: verificationStatus,
		},
	})

	return &Report{
		Title:              title,
		Content:            content,
		Sources:            sources,
		TotalTime:          totalTime,
		QueryCount:         totalQueries,
		QueriesEmpty:       queriesEmpty,
		SourceCount:        len(sources),
		Digests:            digests,
		Verification:       verification,
		VerificationStatus: verificationStatus,
		SynthesisFallback:  synthesisFallback,
		StopReason:         stopReason,
	}
}

func findSource(sources []Source, url string) (*Source, bool) {
	for i := range sources {
		if sources[i].URL == url {
			return &sources[i], true
		}
	}
	return nil, false
}

// trimPlanToLimit caps total queries across sub-topics using round-robin
// allocation (U3) so every sub-topic retains at least one query before earlier
// sub-topics keep extras, rather than starving and dropping trailing sub-topics.
func trimPlanToLimit(plan *ResearchPlan, limit int) {
	if limit <= 0 || len(plan.SubTopics) == 0 {
		plan.SubTopics = nil
		return
	}
	counts := make([]int, len(plan.SubTopics))
	total := 0
	for round := 0; total < limit; round++ {
		progressed := false
		for i := range plan.SubTopics {
			if round < len(plan.SubTopics[i].Queries) {
				counts[i]++
				total++
				progressed = true
				if total >= limit {
					break
				}
			}
		}
		if !progressed {
			break
		}
	}
	kept := plan.SubTopics[:0]
	for i, st := range plan.SubTopics {
		if counts[i] == 0 {
			continue
		}
		st.Queries = st.Queries[:counts[i]]
		kept = append(kept, st)
	}
	plan.SubTopics = kept
}

func (p *Pipeline) emit(event ProgressEvent) {
	if p.Progress != nil {
		if event.Phase == "complete" {
			// Complete event is critical — block until delivered.
			p.Progress <- event
			return
		}
		select {
		case p.Progress <- event:
		default:
			log.Printf("[research] emit: dropping event phase=%s (channel full)", event.Phase)
		}
	}
}

// P3-2665: `trimPlan` lived here. It was `trimPlanToLimit` with the limit
// hardcoded to the searcher's own cap, which is precisely why the single-wave
// path could not read the depth budget, and after the fix it had no callers.
// Deleted rather than left: two trimmers with one behaviour is how the two
// paths came to disagree in the first place.

// singleWaveQueryLimit is how many queries the single-wave path may plan.
//
// FINISH.md P3-2665. The two limits are not alternatives and the smaller wins:
// the wave budget is the DEPTH the user chose, and the searcher's cap is the
// ceiling nothing may exceed whatever anyone chose. A zero or negative wave
// budget means no depth was configured -- a Pipeline built as a bare struct
// literal rather than through NewPipeline -- and then the ceiling stands
// alone, because a limit of zero would trim every plan to nothing.
func (p *Pipeline) singleWaveQueryLimit() int {
	limit := p.Search.MaxQueries
	if b := p.Wave.QueryBudget(1); b > 0 && b < limit {
		limit = b
	}
	return limit
}

func copyAgentSources(src []AgentSourceInfo) []AgentSourceInfo {
	dst := make([]AgentSourceInfo, len(src))
	copy(dst, src)
	return dst
}

func collectSources(digests []Digest) []Source {
	seen := make(map[string]bool)
	var sources []Source
	for _, d := range digests {
		for _, s := range d.Sources {
			if !seen[s.URL] {
				seen[s.URL] = true
				sources = append(sources, s)
			}
		}
	}
	return sources
}

func truncate(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "..."
}

func formatDuration(d time.Duration) string {
	if d < time.Minute {
		return fmt.Sprintf("%ds", int(d.Seconds()))
	}
	mins := int(d.Minutes())
	secs := int(d.Seconds()) % 60
	return fmt.Sprintf("%dm %ds", mins, secs)
}
