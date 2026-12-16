// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package routingapi provides the extracted Routing HTTP service, including
// routing decisions, analytics, health/circuit-breaker overrides, per-user
// config, and the route-explain dry-run endpoint.
//
// Handlers were originally on the monolithic *Server struct in
// routing_handlers.go.
package routingapi

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/router"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// maxRequestBodySize is the IL5 security limit for request bodies (1 MiB).
const maxRequestBodySize = 1 << 20

// STATS PROVIDER INTERFACE

// RoutingStats holds the subset of server stats needed by routing analytics.
type RoutingStats struct {
	TotalRequests  int64
	CacheHits      int64
	LocalRequests  int64
	CloudRequests  int64
	TotalCostCents float64
}

// StatsProvider abstracts access to server-level stats so that routingapi does
// not import the server package (avoiding import cycles).
type StatsProvider interface {
	GetRoutingStats() RoutingStats
}

// StatsProviderFunc adapts a plain function to the StatsProvider interface.
type StatsProviderFunc func() RoutingStats

// GetRoutingStats implements StatsProvider.
func (f StatsProviderFunc) GetRoutingStats() RoutingStats { return f() }

// SERVICE

// Service provides Routing HTTP handlers for routing decisions, analytics,
// health overrides, per-user config, and route explanation.
type Service struct {
	stats        StatsProvider
	paranoidGet  func() bool
	paranoidSet  func(bool) error
	routingState *routingState

	// engine is the live routing engine shared with the chat path. When set,
	// /routing/health reports the real circuit-breaker states and
	// /routing/config reads and writes the budget and tier settings that the
	// chat path actually routes against.
	//
	// When nil (embedded/test use with no engine), health reports "unknown"
	// rather than the hardcoded "closed" it used to invent -- claiming a
	// closed breaker for a monitor that does not exist is what P1-2 is about.
	engine          *router.Engine
	cloudConfigured func() bool
}

// NewService creates a new Routing service.
//
// Parameters:
//   - stats: provides routing analytics data (may not be nil).
//   - paranoidGet: returns the current paranoid-mode flag.
//   - paranoidSet: sets the paranoid-mode flag. P0-85: it returns an error
//     now. Engaging the air-gap posture also engages the process-wide offline
//     guard and writes the setting to ~/.rigrun/config.toml, and both of those
//     can fail. A toggle that answers 200 while the setting is not saved is
//     what made Air-gapped Mode revert on every relaunch with nothing said.
//
// Call WithEngine to attach the live routing engine.
func NewService(stats StatsProvider, paranoidGet func() bool, paranoidSet func(bool) error) *Service {
	return &Service{
		stats:       stats,
		paranoidGet: paranoidGet,
		paranoidSet: paranoidSet,
		routingState: &routingState{
			userConfigs:     make(map[string]*userRoutingConfig),
			healthOverrides: make(map[string]string),
		},
	}
}

// WithEngine attaches the live routing engine. Pass the SAME *router.Engine
// that was given to the server, or the endpoints will describe a different
// router than the one serving chat.
func (svc *Service) WithEngine(e *router.Engine) *Service {
	svc.engine = e
	return svc
}

// WithCloudConfigured attaches a live predicate reporting whether a cloud
// provider API key is configured. When set and false, paid tiers report
// "not_configured" even while Air-gapped mode is on so the UI renders a
// consistent "Cloud: not set up" summary instead of expanding unconfigured
// cloud tiers into per-tier Air-gapped rows.
func (svc *Service) WithCloudConfigured(fn func() bool) *Service {
	svc.cloudConfigured = fn
	return svc
}

// RegisterRoutes registers all Routing routes on the given mux.
func (svc *Service) RegisterRoutes(mux *http.ServeMux) {
	// /v1/ prefix routes
	mux.HandleFunc("POST /v1/routing/decide", svc.handleRoutingDecide)
	mux.HandleFunc("GET /v1/routing/analytics", svc.handleRoutingAnalytics)
	mux.HandleFunc("GET /v1/routing/config", svc.handleRoutingConfig)
	mux.HandleFunc("GET /v1/routing/health", svc.handleRoutingHealth)

	// /api/v1/ prefix routes
	mux.HandleFunc("POST /api/v1/routing/decide", svc.handleRoutingDecide)
	mux.HandleFunc("GET /api/v1/routing/analytics", svc.handleRoutingAnalytics)
	mux.HandleFunc("GET /api/v1/routing/health", svc.handleRoutingHealth)
	mux.HandleFunc("PUT /api/v1/routing/health/override", svc.handleRoutingHealthOverride)
	mux.HandleFunc("GET /api/v1/routing/config", svc.handleRoutingConfig)
	mux.HandleFunc("PUT /api/v1/routing/config", svc.handleRoutingConfigUpdate)

	// Route explain (dry-run)
	mux.HandleFunc("GET /v1/route/explain", svc.handleRouteExplain)
	mux.HandleFunc("GET /api/v1/route/explain", svc.handleRouteExplain)

	// Routing explain POST (W10: Routing Explainability)
	mux.HandleFunc("POST /v1/routing/explain", svc.handleRoutingExplain)
	mux.HandleFunc("POST /api/v1/routing/explain", svc.handleRoutingExplain)
}

// CLASSIFICATION LEVEL ENUM (AC-4: Information Flow Enforcement)

// ClassificationLevel represents a validated data classification for routing decisions.
// AC-4: Only canonical levels are accepted; invalid values are rejected at the API boundary.
type ClassificationLevel string

const (
	ClassUnclassified ClassificationLevel = "UNCLASSIFIED"
	ClassCUI          ClassificationLevel = "CUI"
	ClassFOUO         ClassificationLevel = "FOUO"
	// FINISH.md GATE-CONTRACT, closing the last half of P3-158.
	//
	// CONFIDENTIAL was the ONE marking this list did not have, and every other
	// layer of the product had it: security.ParseClassification maps it,
	// security.ValidClassificationValues accepts it on X-Classification,
	// chat.ValidClassifications persists `confidential`, storage's project
	// floors accept it, server.reclassifyDirection ranks it at 2, Go's export
	// dispositions give it CUI's handling, and 36C added it to the shared
	// TypeScript enum this wave. This endpoint alone answered a marking the
	// rest of the product stores and exports with a 400.
	//
	// Found by .github/scripts/check-contract-enums.mjs RULE 2 on its first run
	// after that TypeScript change landed -- which is the point of the gate:
	// the drift became a red build the same day it appeared, instead of the
	// ninth instance somebody trips over in the UI.
	ClassConfidential ClassificationLevel = "CONFIDENTIAL"
	ClassSecret       ClassificationLevel = "SECRET"
	ClassTopSecret    ClassificationLevel = "TOP_SECRET"
)

// ValidClassificationLevels is the canonical set of allowed classification values.
var ValidClassificationLevels = map[ClassificationLevel]bool{
	ClassUnclassified: true,
	ClassCUI:          true,
	ClassFOUO:         true,
	ClassConfidential: true,
	ClassSecret:       true,
	ClassTopSecret:    true,
}

// classificationLevelOrder is the sensitivity order the 400 message enumerates
// in. Go map iteration order is randomised, and a validation message that
// reshuffles between processes is one a caller cannot diff.
//
// It is not a second membership list: validClassificationList below refuses to
// return if it and ValidClassificationLevels describe different sets.
var classificationLevelOrder = []ClassificationLevel{
	ClassUnclassified,
	ClassFOUO,
	ClassCUI,
	ClassConfidential,
	ClassSecret,
	ClassTopSecret,
}

// validClassificationList renders the accepted levels for a 400 body.
//
// FINISH.md GATE-CONTRACT. This string used to be typed out three times as the
// literal "UNCLASSIFIED, CUI, FOUO, SECRET, TOP_SECRET" -- three more
// hand-maintained copies of a vocabulary that already had too many, and copies
// of a kind check-contract-enums.mjs RULE 5 cannot see, because prose inside a
// format string is not an enum-shaped literal. They were already the thing this
// project keeps paying for: an error message that ADVERTISES a set the server
// does not accept is worse than no message, because the caller acts on it.
// Deriving the text from the map means the advice and the check cannot
// disagree.
//
// PANICS rather than degrades when the order table and the membership map
// disagree. It runs at package init, so that failure is a process that will not
// start rather than a request that gets a subtly wrong list -- P0-88's lesson
// applied to a helper: the failure mode of "render what you can" is silence.
func validClassificationList() string {
	if len(classificationLevelOrder) != len(ValidClassificationLevels) {
		panic(fmt.Sprintf(
			"routingapi: classificationLevelOrder has %d level(s) and ValidClassificationLevels has %d",
			len(classificationLevelOrder), len(ValidClassificationLevels)))
	}
	parts := make([]string, 0, len(classificationLevelOrder))
	for _, l := range classificationLevelOrder {
		if !ValidClassificationLevels[l] {
			panic(fmt.Sprintf("routingapi: classificationLevelOrder names %q, which ValidClassificationLevels does not accept", l))
		}
		parts = append(parts, string(l))
	}
	return strings.Join(parts, ", ")
}

// validClassifications is the rendered list, computed once at init so that a
// disagreement between the two declarations above is a startup panic rather
// than a per-request one.
var validClassifications = validClassificationList()

// IsValidClassification returns true if the given string is a recognized classification level.
func IsValidClassification(s string) bool {
	return ValidClassificationLevels[ClassificationLevel(strings.ToUpper(strings.TrimSpace(s)))]
}

// REQUEST / RESPONSE TYPES

// RoutingDecideRequest is the request body for POST /api/v1/routing/decide.
type RoutingDecideRequest struct {
	Query          string              `json:"query"`
	Classification ClassificationLevel `json:"classification,omitempty"`
	SliderPosition float64             `json:"slider_position,omitempty"`
	Attachments    []string            `json:"attachments,omitempty"`
}

// RoutingExplanation provides details about why a routing decision was made.
type RoutingExplanation struct {
	Complexity string `json:"complexity"`
	QueryType  string `json:"query_type"`
	Reason     string `json:"reason"`
	// Constraints lists the gates that were active for this decision
	// (budget, latency budget, disabled tiers, open circuit breakers).
	// Populated only by the V2 engine.
	Constraints []string `json:"constraints,omitempty"`
	// Alternatives names the tiers that lost, best first, with why.
	// Populated only by the V2 engine.
	Alternatives []DecisionAlternative `json:"alternatives,omitempty"`
}

// DecisionAlternative is a tier that was scored but not chosen.
type DecisionAlternative struct {
	Tier         string  `json:"tier"`
	Score        float64 `json:"score"`
	WhyNotChosen string  `json:"why_not_chosen"`
}

// RoutingDecideResponse is the response body for POST /api/v1/routing/decide.
type RoutingDecideResponse struct {
	Tier               string             `json:"tier"`
	ModelName          string             `json:"model_name"`
	Explanation        RoutingExplanation `json:"explanation"`
	EstimatedCostCents float64            `json:"estimated_cost_cents"`
	IsAutoRouted       bool               `json:"is_auto_routed"`
	// RouterVersion says which router produced this decision: "v2" when the
	// live engine did, "v1" when it fell through to RouteQueryDetailed. It is
	// here so a reader can tell the two apart instead of guessing.
	RouterVersion string `json:"router_version"`
}

// RoutingAnalyticsResponse is the response body for GET /api/v1/routing/analytics.
type RoutingAnalyticsResponse struct {
	Period           string             `json:"period"`
	TotalDecisions   int64              `json:"total_decisions"`
	TierDistribution map[string]int64   `json:"tier_distribution"`
	TotalCostCents   float64            `json:"total_cost_cents"`
	AvgLatencyMs     map[string]float64 `json:"avg_latency_ms"`
}

// ProviderHealth represents the health status of a single routing provider.
type ProviderHealth struct {
	Tier  string `json:"tier"`
	State string `json:"state"`
	// LastCheck is when this tier was last MEASURED, and is absent when it
	// never has been.
	//
	// FINISH.md P3-188. It used to be stamped with time.Now() as the default
	// and only replaced when the monitor had a real timestamp, so a tier the
	// monitor had never touched reported "checked just now" alongside
	// state:"unknown" — the two fields of the same record contradicting each
	// other. It is currently harmless only because routing-settings.tsx parses
	// last_check into state and renders it nowhere; a zero-caller was the only
	// thing standing between the lie and a user reading it.
	//
	// A pointer rather than a zero time.Time so the key is OMITTED instead of
	// marshalling as "0001-01-01T00:00:00Z", which a client would have to know
	// to special-case. The desktop already reads it as optional.
	LastCheck        *time.Time `json:"last_check,omitempty"`
	AvgLatencyMs     float64    `json:"avg_latency_ms"`
	LatencyEstimated bool       `json:"latency_estimated"`
}

// RoutingHealthResponse is the response body for GET /api/v1/routing/health.
type RoutingHealthResponse struct {
	Providers []ProviderHealth `json:"providers"`
}

// RoutingHealthOverrideRequest is the request body for PUT /api/v1/routing/health/override.
type RoutingHealthOverrideRequest struct {
	Tier  string `json:"tier"`
	State string `json:"state"`
}

// RoutingHealthOverrideResponse is the response body for PUT /api/v1/routing/health/override.
type RoutingHealthOverrideResponse struct {
	Success bool `json:"success"`
}

// RoutingConfigResponse is the response body for GET/PUT /api/v1/routing/config.
type RoutingConfigResponse struct {
	SliderPosition   float64  `json:"slider_position"`
	EnabledTiers     []string `json:"enabled_tiers"`
	DailyBudgetCents float64  `json:"daily_budget_cents"`
	ParanoidMode     bool     `json:"paranoid_mode"`
	// DailySpentCents is today's cloud spend against DailyBudgetCents.
	DailySpentCents float64 `json:"daily_spent_cents"`
	// SessionBudgetCents is the per-process spending limit. 0 = unlimited.
	//
	// P1-33: this field did not exist. The Routing panel sent
	// session_budget_cents on every save and encoding/json dropped it, so the
	// input was inert: it persisted nothing, enforced nothing, and reset to 0
	// on reload.
	SessionBudgetCents float64 `json:"session_budget_cents"`
	// SessionSpentCents is spend against SessionBudgetCents since the server
	// process started.
	SessionSpentCents float64 `json:"session_spent_cents"`
	// BudgetEnforced reports whether a routing engine is attached and will
	// actually refuse requests past the limit. False means the numbers above
	// are stored preferences and nothing more; the UI should not imply
	// enforcement that is not happening.
	BudgetEnforced bool `json:"budget_enforced"`
}

// RoutingConfigUpdateRequest is the request body for PUT /api/v1/routing/config.
//
// P1-33: decoded with DisallowUnknownFields. The panel had been sending
// disabled_tiers (the backend's field is enabled_tiers) and
// session_budget_cents (which did not exist) for long enough that two whole
// controls were dead, and every save still returned 200. A settings endpoint
// that accepts a key it does not implement is indistinguishable from one that
// works, so unrecognised keys are now a 400 that names the key.
type RoutingConfigUpdateRequest struct {
	SliderPosition     *float64 `json:"slider_position,omitempty"`
	EnabledTiers       []string `json:"enabled_tiers,omitempty"`
	DailyBudgetCents   *float64 `json:"daily_budget_cents,omitempty"`
	SessionBudgetCents *float64 `json:"session_budget_cents,omitempty"`
	ParanoidMode       *bool    `json:"paranoid_mode,omitempty"`
}

// RoutingConfigUpdateResponse is the response body for PUT /api/v1/routing/config.
type RoutingConfigUpdateResponse struct {
	Success bool                  `json:"success"`
	Config  RoutingConfigResponse `json:"config"`
}

// RouteExplainResponse is the response body for GET /v1/route/explain.
type RouteExplainResponse struct {
	ChosenTier      string  `json:"chosen_tier"`
	Reasoning       string  `json:"reasoning"`
	Classification  string  `json:"classification"`
	ComplexityScore string  `json:"complexity_score"`
	LatencyBudget   int     `json:"latency_budget"`
	QueryType       string  `json:"query_type"`
	EstimatedCost   float64 `json:"estimated_cost_cents"`
}

// ROUTING EXPLAIN (POST — W10: Routing Explainability)

// RoutingExplainRequest is the request body for POST /api/v1/routing/explain.
type RoutingExplainRequest struct {
	Prompt          string `json:"prompt"`
	ModelPreference string `json:"model_preference,omitempty"`
	// Classification is the marking of the text being asked about.
	//
	// FINISH.md P3-90 residual. 34A taught this endpoint to read
	// X-Classification and to fail closed on an unreadable value, which closed
	// the hardcoded-UNCLASSIFIED half of the row. The body half stayed open:
	// this struct had no such field while its sibling RoutingDecideRequest
	// takes `classification` in exactly this place, so a caller that mirrored
	// the sibling's shape had its marking dropped by encoding/json and was
	// answered as UNCLASSIFIED -- cloud-egress advice for classified text.
	// That is the same "accepts a field and drops it" shape as P0-127.
	//
	// Supplied in both places, the MORE RESTRICTIVE of the two wins; see
	// explainClassification.
	Classification ClassificationLevel `json:"classification,omitempty"`
}

// RoutingExplainAlternative describes an alternative model that could serve the request.
type RoutingExplainAlternative struct {
	Model  string `json:"model"`
	Reason string `json:"reason"`
}

// RoutingExplainFactors describes the factors that influenced the routing decision.
type RoutingExplainFactors struct {
	PromptLength    int      `json:"prompt_length"`
	TaskType        string   `json:"task_type"`
	Complexity      string   `json:"complexity"`
	AvailableModels []string `json:"available_models"`
}

// RoutingExplainResponse is the response body for POST /api/v1/routing/explain.
type RoutingExplainResponse struct {
	SelectedModel string                      `json:"selected_model"`
	Reason        string                      `json:"reason"`
	Alternatives  []RoutingExplainAlternative `json:"alternatives"`
	Factors       RoutingExplainFactors       `json:"factors"`
}

// IN-MEMORY ROUTING STATE (per-user config + health overrides)

// userRoutingConfig holds per-user routing preferences.
type userRoutingConfig struct {
	SliderPosition     float64  `json:"slider_position"`
	EnabledTiers       []string `json:"enabled_tiers"`
	DailyBudgetCents   float64  `json:"daily_budget_cents"`
	SessionBudgetCents float64  `json:"session_budget_cents"`
}

// routingState holds in-memory routing configuration and health overrides.
// This is a simple in-memory store; a persistent backend would replace this.
type routingState struct {
	mu              sync.RWMutex
	userConfigs     map[string]*userRoutingConfig // keyed by userID
	healthOverrides map[string]string             // tier -> state override
}

func (rs *routingState) getUserConfig(userID string) userRoutingConfig {
	rs.mu.RLock()
	defer rs.mu.RUnlock()
	if cfg, ok := rs.userConfigs[userID]; ok {
		return *cfg
	}
	// Defaults — RigRun desktop is pinned to the local abliterated Gemma only.
	// No cloud/Anthropic tiers are offered.
	return userRoutingConfig{
		SliderPosition:     0.0,
		EnabledTiers:       []string{"Local"},
		DailyBudgetCents:   0.0,
		SessionBudgetCents: 0.0,
	}
}

func (rs *routingState) setUserConfig(userID string, cfg userRoutingConfig) {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	rs.userConfigs[userID] = &cfg
}

func (rs *routingState) getHealthOverride(tier string) (string, bool) {
	rs.mu.RLock()
	defer rs.mu.RUnlock()
	state, ok := rs.healthOverrides[tier]
	return state, ok
}

func (rs *routingState) setHealthOverride(tier, state string) {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	rs.healthOverrides[tier] = state
}

// VALIDATION TABLES

// validTierNames are the recognized tier names for validation.
var validTierNames = map[string]bool{
	"Cache":  true,
	"Local":  true,
	"Auto":   true,
	"Cloud":  true,
	"Haiku":  true,
	"Sonnet": true,
	"Opus":   true,
	"GPT-4o": true,
}

// validHealthStates are the recognized circuit-breaker states.
var validHealthStates = map[string]bool{
	"closed":    true,
	"open":      true,
	"half-open": true,
}

// tierFromWireName maps a tier name as used on the HTTP surface to a
// router.Tier. The second return is false for names that are not tiers, so
// callers reject them instead of quietly routing to a default.
func tierFromWireName(name string) (router.Tier, bool) {
	switch name {
	case "Cache":
		return router.TierCache, true
	case "Local":
		return router.TierLocal, true
	case "Auto":
		return router.TierAuto, true
	case "Cloud":
		return router.TierCloud, true
	case "Haiku":
		return router.TierHaiku, true
	case "Sonnet":
		return router.TierSonnet, true
	case "Opus":
		return router.TierOpus, true
	case "GPT-4o":
		return router.TierGpt4o, true
	default:
		return router.TierLocal, false
	}
}

// circuitStateFromWire maps a validated wire state string onto the monitor's
// circuit state. Callers must have checked validHealthStates first.
func circuitStateFromWire(state string) router.ProviderCircuitState {
	switch state {
	case "open":
		return router.ProviderCircuitOpen
	case "half-open":
		return router.ProviderCircuitHalfOpen
	default:
		return router.ProviderCircuitClosed
	}
}

// tierModelName returns a model name string for a given tier.
func tierModelName(tier string) string {
	switch tier {
	case "Cache":
		return "cache"
	case "Local":
		return "ollama-local"
	case "Auto", "Cloud":
		return "openrouter-auto"
	case "Haiku":
		return "claude-3-5-haiku"
	case "Sonnet":
		return "claude-3-5-sonnet"
	case "Opus":
		return "claude-opus-4-5"
	case "GPT-4o":
		return "gpt-4o"
	default:
		return "unknown"
	}
}

// HANDLERS

// handleRoutingDecide handles POST /api/v1/routing/decide.
// Routes a query to the appropriate model tier based on complexity, classification,
// and the user's slider position.
func (svc *Service) handleRoutingDecide(w http.ResponseWriter, r *http.Request) {
	userID := httputil.GetUserID(r)

	// Limit request body size to prevent DoS.
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodySize)

	var req RoutingDecideRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	if req.Query == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("query", "query is required and must not be empty"))
		return
	}

	// AC-4: Validate classification level at the API boundary.
	// Invalid values are rejected before any routing decision is made.
	if req.Classification != "" && !IsValidClassification(string(req.Classification)) {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("classification",
			fmt.Sprintf("invalid classification level %q; valid levels: "+validClassifications,
				req.Classification)))
		return
	}

	// Parse classification (default: Unclassified).
	classLevel := security.ClassificationUnclassified
	if req.Classification != "" {
		parsed, err := security.ParseClassification(string(req.Classification))
		if err != nil {
			// Fail CLOSED (AC-4): an unparseable classification must never be
			// silently treated as Unclassified/cloud-eligible. Force the most
			// restrictive posture so the returned tier cannot advise egress.
			classLevel = security.ClassificationTopSecret
		} else {
			classLevel = parsed.Level
		}
	}

	// P1-1: when the live engine is attached this endpoint returns the SAME
	// V2 decision the chat path would make -- same scoring, same budget, same
	// breakers -- so the preview and the real route cannot drift.
	//
	// FINISH.md P3-188: via Engine.Explain, not Engine.Route. This endpoint is
	// a PREVIEW -- the comment two lines up has always said so -- but Route
	// records an AnalyticsDecision and emits a ROUTE_V2 line, so every visit to
	// the routing panel inflated the decision counts the user then reads at GET
	// /routing/analytics as a history of what actually ran. The more someone
	// explored their own routing, the less true their own history became.
	//
	// Explain shares decide() with Route, so the preview is still the SAME
	// decision -- same scoring, same budget gate, same breakers -- with none of
	// Route's consequences. 34A built it for this and left the swap to a peer
	// who could confirm nothing depended on the recording. Nothing does: the
	// only production reader of the analytics ring is handleRoutingAnalytics,
	// whose entire job is to report real traffic.
	var resp RoutingDecideResponse
	var complexityStr string

	if svc.engine != nil {
		decision, err := svc.engine.Explain(req.Query, classLevel, svc.paranoidGet())
		if err != nil {
			// Refuse, do not invent a tier. The caller asked what would
			// happen; what would happen is a refusal.
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:   "urn:rigrun:error:routing:no_eligible_tier",
				Title:  "No Eligible Model Tier",
				Status: http.StatusServiceUnavailable,
				Detail: err.Error(),
			})
			return
		}
		complexityStr = decision.QueryMeta.Complexity
		alts := make([]DecisionAlternative, 0, len(decision.Explanation.Alternatives))
		for _, a := range decision.Explanation.Alternatives {
			alts = append(alts, DecisionAlternative{
				Tier:         a.TierName,
				Score:        a.Score,
				WhyNotChosen: a.WhyNotChosen,
			})
		}
		resp = RoutingDecideResponse{
			Tier:      decision.TierName,
			ModelName: tierModelName(decision.TierName),
			Explanation: RoutingExplanation{
				Complexity:   decision.QueryMeta.Complexity,
				QueryType:    decision.QueryMeta.QueryType,
				Reason:       decision.Explanation.PrimaryReason,
				Constraints:  decision.Explanation.Constraints,
				Alternatives: alts,
			},
			EstimatedCostCents: decision.EstimatedCostCents,
			IsAutoRouted:       decision.Tier == router.TierAuto,
			RouterVersion:      "v2",
		}
	} else {
		decision := router.RouteQueryDetailed(req.Query, classLevel, nil)
		tierName := decision.Tier.String()
		complexityStr = decision.Complexity.String()
		resp = RoutingDecideResponse{
			Tier:      tierName,
			ModelName: tierModelName(tierName),
			Explanation: RoutingExplanation{
				Complexity: decision.Complexity.String(),
				QueryType:  decision.QueryType.String(),
				Reason:     decision.Reason,
			},
			EstimatedCostCents: decision.EstimatedCostCents,
			IsAutoRouted:       decision.IsAutoRouted,
			RouterVersion:      "v1",
		}
	}

	log.Printf("[AUDIT] routing_decide | user=%s tier=%s complexity=%s query_len=%d router=%s",
		httputil.SanitizeLogValue(userID), resp.Tier, complexityStr, len(req.Query), resp.RouterVersion)

	httputil.WriteJSON(w, http.StatusOK, resp)
}

// handleRoutingAnalytics handles GET /api/v1/routing/analytics.
// Returns routing analytics for the specified period.
func (svc *Service) handleRoutingAnalytics(w http.ResponseWriter, r *http.Request) {
	period := r.URL.Query().Get("period")
	if period == "" {
		period = "24h"
	}

	// Validate period format (accept common durations).
	validPeriods := map[string]bool{
		"1h": true, "6h": true, "12h": true, "24h": true, "7d": true, "30d": true,
	}
	if !validPeriods[period] {
		period = "24h" // fall back to default for unrecognized periods
	}

	stats := svc.stats.GetRoutingStats()

	tierDist := map[string]int64{
		"Cache": stats.CacheHits,
		"Local": stats.LocalRequests,
		"Cloud": stats.CloudRequests,
	}

	resp := RoutingAnalyticsResponse{
		Period:           period,
		TotalDecisions:   stats.TotalRequests,
		TierDistribution: tierDist,
		TotalCostCents:   stats.TotalCostCents,
		AvgLatencyMs: map[string]float64{
			"Cache": float64(router.TierCache.TypicalLatencyMs()),
			"Local": float64(router.TierLocal.TypicalLatencyMs()),
			"Cloud": float64(router.TierCloud.TypicalLatencyMs()),
		},
	}

	httputil.WriteJSON(w, http.StatusOK, resp)
}

// handleRoutingHealth handles GET /api/v1/routing/health.
// Returns the health status of all routing providers.
func (svc *Service) handleRoutingHealth(w http.ResponseWriter, r *http.Request) {
	// P1-2. This used to return the literal string "closed" for every tier on
	// every call: a circuit breaker that could not report being tripped
	// because nothing was measuring it. It now reads the live HealthMonitor.
	reported := []router.Tier{router.TierLocal, router.TierHaiku, router.TierSonnet, router.TierOpus}
	providers := make([]ProviderHealth, 0, len(reported))

	engine := svc.engine
	for _, tier := range reported {
		// P3-188: LastCheck starts ABSENT. It used to start at time.Now(), so a
		// tier the monitor had never measured claimed it had just been checked
		// while the very next field said its state was unknown. A timestamp is
		// evidence that something happened; inventing one is the same defect as
		// the "closed"-for-everything string P1-2 removed one line up.
		p := ProviderHealth{
			Tier:             tier.String(),
			AvgLatencyMs:     float64(tier.TypicalLatencyMs()),
			LatencyEstimated: true,
		}
		if engine != nil {
			if tier.IsPaid() && svc.cloudConfigured != nil && !svc.cloudConfigured() {
				p.State = "not_configured"
				p.AvgLatencyMs = 0
				p.LatencyEstimated = false
				providers = append(providers, p)
				continue
			}
			if tier.IsPaid() && svc.paranoidGet != nil && svc.paranoidGet() {
				p.State = "air_gapped"
				p.AvgLatencyMs = 0
				p.LatencyEstimated = false
				providers = append(providers, p)
				continue
			}
			if tier.IsPaid() && !engine.Health().CloudProbeActive() {
				p.State = "not_configured"
				p.AvgLatencyMs = 0
				p.LatencyEstimated = false
				providers = append(providers, p)
				continue
			}
			h := engine.Health().GetHealth(tier)
			// A SEEDED STATE IS NOT AN OBSERVATION.
			//
			// NewHealthMonitor seeds every cloud tier Closed, and in
			// offline posture cmd/serve never starts the probe loop --
			// deliberately, because reaching OpenRouter to ask whether it is
			// up would be the egress SC-7 forbids. The monitor is then fed
			// by real request outcomes alone, and a disabled cloud tier
			// produces none. So Haiku, Sonnet and Opus reported `closed`
			// for the life of the process and the panel drew a green
			// "Healthy" badge beside each -- on a machine in air-gapped
			// mode with no API key, under a heading promising real-time
			// status. The same response carried latency_estimated:true and
			// no last_check, so it said "this is healthy" and "I have
			// never checked" at once.
			//
			// LastCheck is the fact that settles it: recordResultInternal
			// sets it on every real outcome, OverrideHealth sets it on an
			// operator override, so zero means nothing has ever been
			// observed OR asserted. It was already being consulted to decide
			// whether to emit a timestamp, and ignored when emitting state.
			//
			// NOT fixed in the monitor, where the seed lives: engine.go
			// gates on GetHealth(t).State == ProviderCircuitOpen, so the seed
			// is load-bearing for ROUTING and its own comment says changing
			// it "would alter routing, not just reporting". This endpoint's
			// only consumer is Settings -> Routing; nothing routes on it.
			if h.LastCheck.IsZero() {
				p.State = "unknown"
			} else {
				p.State = circuitStateWire(h.State)
				measured := h.LastCheck
				p.LastCheck = &measured
			}
			if h.AvgLatency > 0 {
				// A measured latency is not an estimate.
				p.AvgLatencyMs = float64(h.AvgLatency.Milliseconds())
				p.LatencyEstimated = false
			}
		} else {
			// No monitor is attached, so no state has been observed. Saying
			// "closed" here would be an assertion nothing backs.
			p.State = "unknown"
		}
		providers = append(providers, p)
	}

	// With an engine attached the override has already been applied to the
	// monitor, so the loop above already has the truth. Re-applying the
	// stored copy here would let this endpoint report "open" after the
	// monitor had aged the breaker into half-open -- a second source of
	// truth that disagrees with the one routing actually consults. Only the
	// engine-less path needs the stored copy.
	if engine == nil {
		for i := range providers {
			if override, ok := svc.routingState.getHealthOverride(providers[i].Tier); ok {
				providers[i].State = override
			}
		}
	}

	httputil.WriteJSON(w, http.StatusOK, RoutingHealthResponse{Providers: providers})
}

// circuitStateWire maps the monitor's circuit state onto the wire strings the
// desktop Settings -> Routing page understands (closed / open / half-open).
func circuitStateWire(s router.ProviderCircuitState) string {
	switch s {
	case router.ProviderCircuitUnknown:
		// P3-166. Named explicitly rather than left to the default arm: this is
		// now a state the monitor deliberately returns for a never-measured
		// tier, not just the catch-all for a value nobody recognises. Both
		// still render as "unknown" on the wire, which is what the Settings ->
		// Routing panel already knows how to display.
		return "unknown"
	case router.ProviderCircuitClosed:
		return "closed"
	case router.ProviderCircuitOpen:
		return "open"
	case router.ProviderCircuitHalfOpen:
		return "half-open"
	default:
		return "unknown"
	}
}

// handleRoutingHealthOverride handles PUT /api/v1/routing/health/override.
// Allows manual override of a provider's circuit-breaker state.
func (svc *Service) handleRoutingHealthOverride(w http.ResponseWriter, r *http.Request) {
	userID := httputil.GetUserID(r)

	// Limit request body size to prevent DoS.
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodySize)

	var req RoutingHealthOverrideRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	if !validTierNames[req.Tier] {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("tier",
			fmt.Sprintf("unrecognized tier %q; valid tiers: Local, Haiku, Sonnet, Opus, Cloud, Cache, Auto, GPT-4o", req.Tier)))
		return
	}

	if !validHealthStates[req.State] {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("state",
			fmt.Sprintf("unrecognized state %q; valid states: closed, open, half-open", req.State)))
		return
	}

	svc.routingState.setHealthOverride(req.Tier, req.State)

	// Push the override into the live monitor so it changes ROUTING, not just
	// the number on the settings page. An override that only the GET handler
	// honours is the same shape of defect as the hardcoded "closed".
	if svc.engine != nil {
		if tier, ok := tierFromWireName(req.Tier); ok {
			svc.engine.Health().OverrideHealth(tier, circuitStateFromWire(req.State))
		}
	}

	log.Printf("[AUDIT] routing_health_override | user=%s tier=%s state=%s", userID, req.Tier, req.State)

	httputil.WriteJSON(w, http.StatusOK, RoutingHealthOverrideResponse{Success: true})
}

// handleRoutingConfig handles GET /api/v1/routing/config.
// Returns the current user's routing preferences.
func (svc *Service) handleRoutingConfig(w http.ResponseWriter, r *http.Request) {
	userID := httputil.GetUserID(r)
	cfg := svc.routingState.getUserConfig(userID)

	resp := RoutingConfigResponse{
		SliderPosition:     cfg.SliderPosition,
		EnabledTiers:       cfg.EnabledTiers,
		DailyBudgetCents:   cfg.DailyBudgetCents,
		SessionBudgetCents: cfg.SessionBudgetCents,
		ParanoidMode:       svc.paranoidGet(),
	}

	// The enforced budget lives on the engine, so report the engine's numbers
	// when one is attached -- including today's spend, which is what makes
	// the limit legible instead of a number the user has to trust.
	if svc.engine != nil {
		resp.DailyBudgetCents = svc.engine.Budget().LimitCents()
		resp.DailySpentCents = svc.engine.Budget().SpentTodayCents()
		resp.SessionBudgetCents = svc.engine.Budget().SessionLimitCents()
		resp.SessionSpentCents = svc.engine.Budget().SpentSessionCents()
		resp.BudgetEnforced = true
	}

	httputil.WriteJSON(w, http.StatusOK, resp)
}

// unknownFieldPrefix is what encoding/json prepends when DisallowUnknownFields
// rejects a key. There is no typed error for it, so the string is the contract.
const unknownFieldPrefix = `json: unknown field `

// unknownFieldName extracts the offending key from a DisallowUnknownFields
// decode error, or reports false for any other decode failure.
func unknownFieldName(err error) (string, bool) {
	msg := err.Error()
	if !strings.HasPrefix(msg, unknownFieldPrefix) {
		return "", false
	}
	return strings.Trim(strings.TrimPrefix(msg, unknownFieldPrefix), `"`), true
}

// handleRoutingConfigUpdate handles PUT /api/v1/routing/config.
// Updates the current user's routing preferences.
func (svc *Service) handleRoutingConfigUpdate(w http.ResponseWriter, r *http.Request) {
	userID := httputil.GetUserID(r)

	// Limit request body size to prevent DoS.
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodySize)

	// P1-33: DisallowUnknownFields. The Routing panel sent disabled_tiers and
	// session_budget_cents against a decoder that accepted neither, and
	// encoding/json discarded both without a word -- so two controls in that
	// panel did nothing at all and every save still answered 200. Silence is
	// what made it survive; a key this endpoint does not implement is now a
	// 400 that names the key.
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()

	var req RoutingConfigUpdateRequest
	if err := dec.Decode(&req); err != nil {
		// Name the key. The generic invalid-body problem says only "malformed
		// or invalid JSON", which is the same unhelpful silence one step
		// louder -- a client sending a key this endpoint does not implement
		// needs to be told WHICH key, or it cannot tell a typo from a feature
		// that was never built. encoding/json's message quotes only the field
		// name the caller sent, so nothing about the server leaks.
		if name, ok := unknownFieldName(err); ok {
			httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter(name,
				"not a setting this endpoint implements; see enabled_tiers, slider_position, daily_budget_cents, session_budget_cents, paranoid_mode"))
			return
		}
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	// Load existing config as base.
	cfg := svc.routingState.getUserConfig(userID)

	// Apply updates with validation.
	if req.SliderPosition != nil {
		sp := *req.SliderPosition
		if sp < 0.0 || sp > 1.0 {
			httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("slider_position",
				"must be between 0.0 and 1.0"))
			return
		}
		cfg.SliderPosition = sp
	}

	if req.EnabledTiers != nil {
		for _, t := range req.EnabledTiers {
			if !validTierNames[t] {
				httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("enabled_tiers",
					fmt.Sprintf("unrecognized tier %q", t)))
				return
			}
		}
		cfg.EnabledTiers = req.EnabledTiers
	}

	if req.DailyBudgetCents != nil {
		if *req.DailyBudgetCents < 0 {
			httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("daily_budget_cents",
				"must be >= 0"))
			return
		}
		cfg.DailyBudgetCents = *req.DailyBudgetCents
	}

	if req.SessionBudgetCents != nil {
		if *req.SessionBudgetCents < 0 {
			httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("session_budget_cents",
				"must be >= 0"))
			return
		}
		cfg.SessionBudgetCents = *req.SessionBudgetCents
	}

	svc.routingState.setUserConfig(userID, cfg)

	// P1-3: push the settings into the live engine. Until this line existed,
	// DailyBudgetCents went into a map that only the GET handler read -- the
	// user could type a limit into Settings -> Routing and nothing anywhere
	// consulted it before spending money.
	if svc.engine != nil {
		if req.DailyBudgetCents != nil {
			svc.engine.Budget().SetLimitCents(cfg.DailyBudgetCents)
		}
		// P1-33: same treatment for the session limit, which had no backend
		// field at all until now.
		if req.SessionBudgetCents != nil {
			svc.engine.Budget().SetSessionLimitCents(cfg.SessionBudgetCents)
		}
		ecfg := svc.engine.Config()
		if req.SliderPosition != nil {
			ecfg.SliderPosition = cfg.SliderPosition
		}
		if req.EnabledTiers != nil {
			tiers := make([]router.Tier, 0, len(cfg.EnabledTiers))
			for _, name := range cfg.EnabledTiers {
				if t, ok := tierFromWireName(name); ok {
					tiers = append(tiers, t)
				}
			}
			ecfg.EnabledTiers = tiers
		}
		svc.engine.SetConfig(ecfg)
		svc.engine.Health().RefreshCloudProbe()
	}

	// Handle paranoid mode toggle (not an admin-only operation).
	//
	// P0-85: THIS IS THE ENDPOINT THE AIR-GAPPED MODE SWITCH CALLS.
	//
	// It used to discard the setter's outcome, because the setter had none:
	// it was one atomic.Store. The switch therefore reported success for a
	// posture that reached neither the offline gate nor the disk. Both are
	// now the setter's job, both can fail, and a failure is reported rather
	// than answered 200 -- the card says "no data leaves your machine", and a
	// switch that cannot keep that promise must not look like it did.
	if req.ParanoidMode != nil {
		if err := svc.paranoidSet(*req.ParanoidMode); err != nil {
			log.Printf("[AUDIT] paranoid_mode_toggle_failed | user=%s paranoid=%v err=%v",
				userID, *req.ParanoidMode, err)
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:     "urn:rigrun:error:routing:paranoid_mode",
				Title:    "Air-Gapped Mode Could Not Be Set",
				Status:   http.StatusConflict,
				Detail:   err.Error(),
				Instance: r.URL.Path,
			})
			return
		}
		log.Printf("[AUDIT] paranoid_mode_toggle | user=%s paranoid=%v", userID, *req.ParanoidMode)
	}

	paranoidMode := svc.paranoidGet()

	log.Printf("[AUDIT] routing_config_update | user=%s slider=%.2f tiers=%v daily_budget=%.2f session_budget=%.2f paranoid=%v",
		userID, cfg.SliderPosition, cfg.EnabledTiers, cfg.DailyBudgetCents, cfg.SessionBudgetCents, paranoidMode)

	out := RoutingConfigResponse{
		SliderPosition:     cfg.SliderPosition,
		EnabledTiers:       cfg.EnabledTiers,
		DailyBudgetCents:   cfg.DailyBudgetCents,
		SessionBudgetCents: cfg.SessionBudgetCents,
		ParanoidMode:       paranoidMode,
	}
	if svc.engine != nil {
		out.DailyBudgetCents = svc.engine.Budget().LimitCents()
		out.DailySpentCents = svc.engine.Budget().SpentTodayCents()
		out.SessionBudgetCents = svc.engine.Budget().SessionLimitCents()
		out.SessionSpentCents = svc.engine.Budget().SpentSessionCents()
		out.BudgetEnforced = true
	}

	httputil.WriteJSON(w, http.StatusOK, RoutingConfigUpdateResponse{
		Success: true,
		Config:  out,
	})
}

// ROUTE EXPLAIN (dry-run)

// handleRouteExplain handles GET /v1/route/explain.
// Accepts the same params as a chat request via query string and returns a
// dry-run routing explanation. No actual routing or model invocation occurs.
func (svc *Service) handleRouteExplain(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query().Get("query")
	if query == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("query", "query parameter is required"))
		return
	}

	classificationStr := r.URL.Query().Get("classification")
	if classificationStr != "" && !IsValidClassification(classificationStr) {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("classification",
			fmt.Sprintf("invalid classification level %q; valid levels: "+validClassifications,
				classificationStr)))
		return
	}

	// Parse classification (default: Unclassified).
	classLevel := security.ClassificationUnclassified
	if classificationStr != "" {
		parsed, err := security.ParseClassification(classificationStr)
		if err != nil {
			// Fail CLOSED (AC-4): an unparseable classification must never be
			// silently treated as Unclassified/cloud-eligible. Force the most
			// restrictive posture so the returned tier cannot advise egress.
			classLevel = security.ClassificationTopSecret
		} else {
			classLevel = parsed.Level
		}
	}

	// Parse optional latency budget.
	latencyBudget := 0
	if lb := r.URL.Query().Get("latency_budget_ms"); lb != "" {
		if _, err := fmt.Sscanf(lb, "%d", &latencyBudget); err != nil {
			httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("latency_budget_ms", "must be an integer"))
			return
		}
	}

	// Make the routing decision (dry-run only).
	decision := router.RouteQueryDetailed(query, classLevel, nil)

	// If latency budget is set and the chosen tier exceeds it, note in reasoning.
	reasoning := decision.Reason
	if latencyBudget > 0 {
		tierLatency := int(decision.Tier.TypicalLatencyMs())
		if tierLatency > latencyBudget {
			reasoning += fmt.Sprintf(" (WARNING: tier latency %dms exceeds budget %dms)", tierLatency, latencyBudget)
		}
	}

	resp := RouteExplainResponse{
		ChosenTier:      decision.Tier.String(),
		Reasoning:       reasoning,
		Classification:  classLevel.String(),
		ComplexityScore: decision.Complexity.String(),
		LatencyBudget:   latencyBudget,
		QueryType:       decision.QueryType.String(),
		EstimatedCost:   decision.EstimatedCostCents,
	}

	httputil.WriteJSON(w, http.StatusOK, resp)
}

// ROUTING EXPLAIN (POST — W10: Routing Explainability)

// allTiers is the ordered list of available tiers for the explain endpoint.
var allTiers = []router.Tier{
	router.TierCache,
	router.TierLocal,
	router.TierHaiku,
	router.TierSonnet,
	router.TierOpus,
	router.TierGpt4o,
}

// handleRoutingExplain handles POST /api/v1/routing/explain.
// Accepts a prompt and optional model_preference, runs the routing decision
// engine in dry-run mode, and returns a structured explanation of why a
// particular model was selected, along with alternatives and decision factors.
func (svc *Service) handleRoutingExplain(w http.ResponseWriter, r *http.Request) {
	userID := httputil.GetUserID(r)

	// Limit request body size to prevent DoS.
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodySize)

	var req RoutingExplainRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	if strings.TrimSpace(req.Prompt) == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("prompt",
			"prompt is required and must not be empty"))
		return
	}

	// P3-90: a body marking is validated exactly as handleRoutingDecide and
	// handleRouteExplain validate theirs, with the same message. Three
	// routing-advice endpoints that disagree about what a valid marking is are
	// three different answers to one question.
	if req.Classification != "" && !IsValidClassification(string(req.Classification)) {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("classification",
			fmt.Sprintf("invalid classification level %q; valid levels: "+validClassifications,
				req.Classification)))
		return
	}

	// FINISH.md P3-133. Two things used to be wrong on this line, and both were
	// the same mistake: the endpoint answered from something other than the
	// thing that decides.
	//
	// (1) The classification was HARDCODED to Unclassified. So a prompt
	// carrying an SSN and CUI markings was explained as "Simple complexity ->
	// Local tier": true about the complexity, and not why it stayed local. A
	// user who asks "why did this stay local?" was told something that was not
	// the reason. It now reads X-Classification -- the same header the stream
	// path acts on -- and fails CLOSED on an unparseable value, exactly as the
	// GET /v1/route/explain handler above already did.
	//
	// (2) The decision came from the package-level RouteQueryDetailed with nil
	// options, which knows nothing about the user's enabled tiers, budget,
	// paranoid mode or circuit breakers. That is how it named a cloud tier to
	// a user who had enabled_tiers: ["Local"]. When an engine is attached it
	// now uses Engine.Explain, which shares its decision function with
	// Engine.Route -- the one production actually calls.
	classLevel := explainClassification(r, req.Classification)

	decision := router.RouteQueryDetailed(req.Prompt, classLevel, nil)
	selectedTier := decision.Tier
	reasonFromEngine := ""
	eligibleTiers := allTiers

	if svc.engine != nil {
		cfg := svc.engine.Config()
		eligibleTiers = enabledTiersOrAll(cfg.EnabledTiers)
		v2, err := svc.engine.Explain(req.Prompt, classLevel, svc.paranoidGet())
		switch {
		case err != nil && v2 != nil && v2.Refused:
			// A refusal is an answer. Naming a tier anyway would be the same
			// defect one layer over: promising a model that will not run.
			selectedTier = v2.Tier
			reasonFromEngine = "Refused: " + v2.RefusalReason
		case err != nil:
			// The engine could not decide. Say so rather than substituting the
			// engine-less guess and presenting it as the live answer.
			reasonFromEngine = "No routing decision available: " + err.Error()
		default:
			selectedTier = v2.Tier
			reasonFromEngine = v2.Explanation.PrimaryReason
		}
	}

	selectedModel := tierModelName(selectedTier.String())

	// If the user expressed a model preference, check if it matches a known tier.
	preferenceApplied := false
	if req.ModelPreference != "" {
		for tier, model := range tierToModelMap() {
			if model == req.ModelPreference || tier == req.ModelPreference {
				selectedModel = model
				selectedTier = tierFromName(tier)
				preferenceApplied = true
				break
			}
		}
	}

	// Build reason string. The engine's own words win when there is an engine:
	// an explanation written by a different function than the decision is a
	// guess about your own program.
	reason := decision.Reason
	if reasonFromEngine != "" {
		reason = reasonFromEngine
	}
	if preferenceApplied {
		reason = fmt.Sprintf("User preference applied: %s. Original routing: %s",
			req.ModelPreference, reason)
		// P3-133: the preference is honoured in the answer, but a preference
		// for a tier the user has switched OFF still names a model the product
		// will not use. Saying so is the difference between answering the
		// question asked and making a promise -- the endpoint's version of the
		// composer pill naming a model Auto would never fire.
		if !tierIsEligible(selectedTier, eligibleTiers) {
			reason += fmt.Sprintf(" (NOTE: the %s tier is disabled in this user's routing settings, so this model would not be used)",
				selectedTier.String())
		}
	}

	// Build alternatives from the tiers the user has ENABLED, not from every
	// tier that exists. P3-133: offering Opus as an alternative to someone who
	// has switched off every cloud tier is the endpoint promising a model the
	// product will not use.
	var alternatives []RoutingExplainAlternative
	for _, tier := range eligibleTiers {
		if tier == selectedTier {
			continue
		}
		model := tierModelName(tier.String())
		altReason := buildAlternativeReason(tier, selectedTier)
		alternatives = append(alternatives, RoutingExplainAlternative{
			Model:  model,
			Reason: altReason,
		})
	}

	// Build available model list — same rule.
	availableModels := make([]string, 0, len(eligibleTiers))
	for _, tier := range eligibleTiers {
		availableModels = append(availableModels, tierModelName(tier.String()))
	}

	resp := RoutingExplainResponse{
		SelectedModel: selectedModel,
		Reason:        reason,
		Alternatives:  alternatives,
		Factors: RoutingExplainFactors{
			PromptLength:    len(req.Prompt),
			TaskType:        decision.QueryType.String(),
			Complexity:      decision.Complexity.String(),
			AvailableModels: availableModels,
		},
	}

	log.Printf("[AUDIT] routing_explain | user=%s selected=%s complexity=%s type=%s prompt_len=%d",
		httputil.SanitizeLogValue(userID), selectedModel,
		decision.Complexity.String(), decision.QueryType.String(), len(req.Prompt))

	httputil.WriteJSON(w, http.StatusOK, resp)
}

// tierToModelMap returns a map of tier name -> model name for preference matching.
func tierToModelMap() map[string]string {
	m := make(map[string]string, len(allTiers))
	for _, tier := range allTiers {
		m[tier.String()] = tierModelName(tier.String())
	}
	return m
}

// tierFromName converts a tier name string back to a Tier value.
func tierFromName(name string) router.Tier {
	switch name {
	case "Cache":
		return router.TierCache
	case "Local":
		return router.TierLocal
	case "Auto", "Cloud":
		return router.TierCloud
	case "Haiku":
		return router.TierHaiku
	case "Sonnet":
		return router.TierSonnet
	case "Opus":
		return router.TierOpus
	case "GPT-4o":
		return router.TierGpt4o
	default:
		return router.TierLocal
	}
}

// explainClassification reads the marking a /routing/explain caller is asking
// about, from the same X-Classification header the chat stream path acts on.
//
// FINISH.md P3-133. The handler used to hardcode Unclassified, so the endpoint
// could not mention the one factor that most often decides the answer. The
// three outcomes here are deliberate and different:
//
//   - no header at all: Unclassified. The caller made no claim, and inventing a
//     marking is P0-99's defect by another route (see P3-164's warning against
//     a `?? 'UNCLASSIFIED'` fallback on the SENDING side -- this is the
//     receiving side of the same rule, where absent legitimately means
//     unmarked).
//   - a header that parses: that level.
//   - a header that does NOT parse: TopSecret. Fail closed. An unreadable
//     marking treated as Unclassified is an endpoint advising egress for
//     content it could not read the caveat on. Mirrors handleRouteExplain.
//
// P3-90: the caller may also assert the marking in the request BODY, which is
// where its sibling POST /routing/decide takes it. `body` is that value, already
// validated by the handler. When both are present the MORE RESTRICTIVE wins.
// Letting either one win by position would mean a request could downgrade a
// marking its own other half asserted — and a header is the half an intermediary
// is most able to drop.
func explainClassification(r *http.Request, body ClassificationLevel) security.ClassificationLevel {
	level := headerClassification(r)

	if body != "" {
		// Already rejected by the handler if unparseable, so an error here
		// cannot be a caller's typo. Fail closed anyway rather than discard.
		parsed, err := security.ParseClassification(string(body))
		switch {
		case err != nil:
			log.Printf("[routing-explain] unparseable body classification %q; failing closed to TOP SECRET", body)
			return security.ClassificationTopSecret
		case parsed.Level > level:
			return parsed.Level
		}
	}
	return level
}

// headerClassification reads the X-Classification header alone.
func headerClassification(r *http.Request) security.ClassificationLevel {
	header := strings.TrimSpace(r.Header.Get("X-Classification"))
	if header == "" {
		return security.ClassificationUnclassified
	}
	parsed, err := security.ParseClassification(header)
	if err != nil {
		log.Printf("[routing-explain] unparseable X-Classification %q; failing closed to TOP SECRET", header)
		return security.ClassificationTopSecret
	}
	return parsed.Level
}

// tierIsEligible reports whether a tier is in the caller's eligible set.
func tierIsEligible(tier router.Tier, eligible []router.Tier) bool {
	for _, t := range eligible {
		if t == tier {
			return true
		}
	}
	return false
}

// enabledTiersOrAll returns the tiers a user has switched on, in allTiers'
// order, or every tier when the allow-list is empty.
//
// P3-133. An empty EnabledTiers means "all" throughout the router
// (disabledFromEnabled says so), so an empty list must not be read as "none" --
// that would swing the endpoint from naming too many models to naming none.
func enabledTiersOrAll(enabled []router.Tier) []router.Tier {
	if len(enabled) == 0 {
		return allTiers
	}
	allow := make(map[router.Tier]bool, len(enabled))
	for _, t := range enabled {
		allow[t] = true
	}
	out := make([]router.Tier, 0, len(enabled))
	for _, t := range allTiers {
		if allow[t] {
			out = append(out, t)
		}
	}
	// A tier the user enabled that allTiers does not list would otherwise
	// vanish silently; there is no such tier today, and if one appears the
	// endpoint should over-report rather than under-report.
	if len(out) == 0 {
		return allTiers
	}
	return out
}

// buildAlternativeReason explains why an alternative tier was not chosen relative
// to the selected tier.
func buildAlternativeReason(alt, selected router.Tier) string {
	if alt.Order() < selected.Order() {
		// Alternative is cheaper/faster but less capable
		return fmt.Sprintf("Faster and cheaper (%dms, %.2f\u00a2/1K input) but may lack capability for this query",
			alt.TypicalLatencyMs(), alt.InputCostPer1K())
	}
	// Alternative is more capable but slower/costlier
	return fmt.Sprintf("Higher quality (%dms, %.2f\u00a2/1K input) but slower and more expensive",
		alt.TypicalLatencyMs(), alt.InputCostPer1K())
}
