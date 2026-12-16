// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package router

import (
	"context"
	"fmt"
	"net/http"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/config"
)

// CIRCUIT BREAKER STATE

// ProviderCircuitState represents the circuit breaker state for a provider.
// Uses a distinct name from scorer.go's CircuitState to avoid conflicts.
type ProviderCircuitState int

const (
	// ProviderCircuitUnknown means nothing has been measured for this provider.
	//
	// FINISH.md P3-166. It is FIRST, so it is the zero value, so a
	// ProviderHealth nobody filled in reports "I don't know" instead of
	// "healthy". Before this, ProviderCircuitClosed sat on the iota and
	// GetHealth returned `{State: Closed, IsAvailable: true}` for a tier it had
	// never probed -- which is how Settings -> Routing showed Haiku, Sonnet and
	// Opus "Healthy at 45ms" on a machine with no cloud key configured.
	//
	// The reasoning was already written down one layer up, in routingapi's
	// handleRoutingHealth: it says "unknown" when no monitor is attached,
	// commented "saying closed here would be an assertion nothing backs". The
	// monitor it consults then made exactly that assertion. This is the same
	// sentence, applied to the code that was violating it.
	//
	// Unknown is NOT Open. Routing still consults `State == ProviderCircuitOpen`
	// to skip a tripped tier, so an unmeasured tier stays eligible -- the point
	// is to stop CLAIMING health, not to start refusing traffic on the strength
	// of a claim that is equally unbacked in the other direction.
	ProviderCircuitUnknown ProviderCircuitState = iota
	// ProviderCircuitClosed means the provider is healthy and accepting requests.
	ProviderCircuitClosed
	// ProviderCircuitOpen means the provider is unhealthy and rejecting requests.
	ProviderCircuitOpen
	// ProviderCircuitHalfOpen means the provider is being tested with a single request.
	ProviderCircuitHalfOpen
)

// String returns the human-readable name of the circuit state.
func (s ProviderCircuitState) String() string {
	switch s {
	case ProviderCircuitUnknown:
		return "Unknown"
	case ProviderCircuitClosed:
		return "Closed"
	case ProviderCircuitOpen:
		return "Open"
	case ProviderCircuitHalfOpen:
		return "HalfOpen"
	default:
		return fmt.Sprintf("ProviderCircuitState(%d)", s)
	}
}

// PROVIDER HEALTH

// ProviderHealth tracks the health of a single provider.
type ProviderHealth struct {
	Tier             Tier
	State            ProviderCircuitState
	ConsecutiveFails int
	LastCheck        time.Time
	LastSuccess      time.Time
	LastError        string
	AvgLatency       time.Duration
	IsAvailable      bool
}

// HEALTH CHECKER INTERFACE

// HealthChecker defines the interface for checking provider health.
type HealthChecker interface {
	// Check returns (healthy, latency, error).
	Check(ctx context.Context) (bool, time.Duration, error)
}

// OLLAMA HEALTH CHECKER

// OllamaHealthChecker checks Ollama health via GET /api/tags.
type OllamaHealthChecker struct {
	BaseURL string
	Client  *http.Client
}

// NewOllamaHealthChecker creates a new Ollama health checker.
func NewOllamaHealthChecker(baseURL string) *OllamaHealthChecker {
	return &OllamaHealthChecker{
		BaseURL: baseURL,
		Client: &http.Client{
			Timeout: 5 * time.Second,
		},
	}
}

// Check pings the Ollama API and returns health status.
func (o *OllamaHealthChecker) Check(ctx context.Context) (bool, time.Duration, error) {
	start := time.Now()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, o.BaseURL+"/api/tags", nil)
	if err != nil {
		return false, 0, fmt.Errorf("creating request: %w", err)
	}
	resp, err := o.Client.Do(req)
	latency := time.Since(start)
	if err != nil {
		return false, latency, fmt.Errorf("ollama health check failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return true, latency, nil
	}
	return false, latency, fmt.Errorf("ollama returned status %d", resp.StatusCode)
}

// OPENROUTER HEALTH CHECKER

// OpenRouterHealthChecker checks OpenRouter health via GET /api/v1/models.
type OpenRouterHealthChecker struct {
	URL    string
	Client *http.Client
}

// NewOpenRouterHealthChecker creates a new OpenRouter health checker.
func NewOpenRouterHealthChecker(url string) *OpenRouterHealthChecker {
	if url == "" {
		url = config.DefaultOpenRouterURL + "/models"
	}
	return &OpenRouterHealthChecker{
		URL: url,
		Client: &http.Client{
			Timeout: 5 * time.Second,
		},
	}
}

// CloseIdleConnections drops any pooled keep-alive sockets held by the checker.
func (o *OpenRouterHealthChecker) CloseIdleConnections() {
	if o != nil && o.Client != nil {
		o.Client.CloseIdleConnections()
	}
}

// Check pings the OpenRouter API and returns health status.
func (o *OpenRouterHealthChecker) Check(ctx context.Context) (bool, time.Duration, error) {
	start := time.Now()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, o.URL, nil)
	if err != nil {
		return false, 0, fmt.Errorf("creating request: %w", err)
	}
	resp, err := o.Client.Do(req)
	latency := time.Since(start)
	if err != nil {
		return false, latency, fmt.Errorf("openrouter health check failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return true, latency, nil
	}
	return false, latency, fmt.Errorf("openrouter returned status %d", resp.StatusCode)
}

// HEALTH MONITOR

// HealthMonitor manages health state and circuit breakers for all providers.
type HealthMonitor struct {
	mu sync.RWMutex

	health map[Tier]*ProviderHealth

	ollamaChecker     HealthChecker
	openRouterChecker HealthChecker
	ollamaEnabled     bool

	cloudProbeGate        func() bool
	ownsOpenRouterChecker bool
	cloudProbeCancel      context.CancelFunc

	failureThreshold int
	halfOpenTimeout  time.Duration
	checkInterval    time.Duration

	// nowFunc allows injecting a fake clock for testing.
	nowFunc func() time.Time

	cancel context.CancelFunc
	done   chan struct{}
}

// cloudTiers lists the tiers that share OpenRouter health state.
var cloudTiers = []Tier{TierAuto, TierCloud, TierHaiku, TierSonnet, TierOpus, TierGpt4o}

// NewHealthMonitor creates a new HealthMonitor with the given configuration.
func NewHealthMonitor(ollamaURL string, ollamaEnabled bool, checkInterval time.Duration) *HealthMonitor {
	if checkInterval <= 0 {
		checkInterval = 30 * time.Second
	}

	hm := &HealthMonitor{
		health:           make(map[Tier]*ProviderHealth),
		ollamaEnabled:    ollamaEnabled,
		failureThreshold: 3,
		halfOpenTimeout:  30 * time.Second,
		checkInterval:    checkInterval,
		nowFunc:          time.Now,
	}

	// Set up health checkers.
	if ollamaURL != "" {
		hm.ollamaChecker = NewOllamaHealthChecker(ollamaURL)
	}

	// Initialize health for all tiers.
	//
	// FINISH.md P3-188 locates the fabricated timestamp in handleRoutingHealth,
	// which stamped time.Now() as its default. That was real, and fixed — but
	// the endpoint kept reporting one anyway, because LastCheck was ALSO
	// stamped here, at construction, before a single probe had run. The
	// endpoint's `if !h.LastCheck.IsZero()` guard could therefore never fire, so
	// every tier reported "checked just now" from the moment the process
	// started, beside latency_estimated:true saying nothing had been measured.
	//
	// LastCheck now starts ZERO: a check that has not happened has no time. The
	// only consumer of the field is the open -> half-open transition below, and
	// a tier can only reach Open through RecordFailure, which sets LastCheck
	// itself — so an unprobed tier's zero value is never read there.
	//
	// The initial STATE stays Closed. That is a separate claim from a separate
	// row and changing it here would alter routing, not just reporting.

	// Cache is always healthy.
	hm.health[TierCache] = &ProviderHealth{
		Tier:        TierCache,
		State:       ProviderCircuitClosed,
		IsAvailable: true,
	}

	// Local tier depends on Ollama.
	hm.health[TierLocal] = &ProviderHealth{
		Tier:        TierLocal,
		State:       ProviderCircuitClosed,
		IsAvailable: ollamaEnabled,
	}

	// Cloud tiers all start as closed (healthy).
	for _, tier := range cloudTiers {
		hm.health[tier] = &ProviderHealth{
			Tier:        tier,
			State:       ProviderCircuitClosed,
			IsAvailable: true,
		}
	}

	return hm
}

// Start begins the background health probing goroutine.
func (hm *HealthMonitor) Start(ctx context.Context) {
	ctx, hm.cancel = context.WithCancel(ctx)
	hm.done = make(chan struct{})

	go hm.probeLoop(ctx)
}

// Stop stops the background health probing goroutine.
func (hm *HealthMonitor) Stop() {
	if hm.cancel != nil {
		hm.cancel()
	}
	if hm.done != nil {
		<-hm.done
	}
}

// probeLoop runs health checks at the configured interval.
func (hm *HealthMonitor) probeLoop(ctx context.Context) {
	defer close(hm.done)

	ticker := time.NewTicker(hm.checkInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			hm.probe(ctx)
		}
	}
}

// probe performs a single round of health checks.
func (hm *HealthMonitor) probe(ctx context.Context) {
	hm.RefreshCloudProbe()

	// Check Ollama if enabled.
	if hm.ollamaEnabled && hm.ollamaChecker != nil {
		healthy, latency, err := hm.ollamaChecker.Check(ctx)
		errStr := ""
		if err != nil {
			errStr = err.Error()
		}
		hm.recordResultInternal(TierLocal, healthy, latency, errStr)
	}

	// Check OpenRouter for cloud tiers.
	hm.mu.Lock()
	checker := hm.openRouterChecker
	if checker == nil {
		hm.mu.Unlock()
		return
	}
	cloudCtx, cloudCancel := context.WithCancel(ctx)
	hm.cloudProbeCancel = cloudCancel
	hm.mu.Unlock()

	defer func() {
		cloudCancel()
		hm.mu.Lock()
		if hm.cloudProbeCancel != nil {
			hm.cloudProbeCancel = nil
		}
		hm.mu.Unlock()
	}()

	healthy, latency, err := checker.Check(cloudCtx)
	if cloudCtx.Err() != nil {
		return
	}

	hm.mu.RLock()
	stillSame := hm.openRouterChecker == checker
	hm.mu.RUnlock()
	if !stillSame {
		return
	}

	errStr := ""
	if err != nil {
		errStr = err.Error()
	}
	// Record for all cloud tiers simultaneously.
	for _, tier := range cloudTiers {
		hm.recordResultInternal(tier, healthy, latency, errStr)
	}
}

// RecordResult updates the health state for a tier based on a request outcome.
func (hm *HealthMonitor) RecordResult(tier Tier, success bool, latency time.Duration) {
	errStr := ""
	if !success {
		errStr = "request failed"
	}
	hm.recordResultInternal(tier, success, latency, errStr)
}

// recordResultInternal updates health state with circuit breaker logic.
func (hm *HealthMonitor) recordResultInternal(tier Tier, success bool, latency time.Duration, errStr string) {
	// Cache is always healthy; never update it.
	if tier == TierCache {
		return
	}

	hm.mu.Lock()
	defer hm.mu.Unlock()

	h, ok := hm.health[tier]
	if !ok {
		return
	}

	now := hm.nowFunc()
	h.LastCheck = now

	if success {
		h.LastSuccess = now
		h.LastError = ""

		// Update average latency with exponential moving average.
		if h.AvgLatency == 0 {
			h.AvgLatency = latency
		} else {
			h.AvgLatency = (h.AvgLatency*7 + latency) / 8
		}

		switch h.State {
		case ProviderCircuitClosed:
			h.ConsecutiveFails = 0
			h.IsAvailable = true
		case ProviderCircuitHalfOpen:
			// Success in half-open transitions to closed.
			h.State = ProviderCircuitClosed
			h.ConsecutiveFails = 0
			h.IsAvailable = true
		case ProviderCircuitOpen:
			// Should not normally get success results when open,
			// but if we do, treat it as a recovery.
			h.State = ProviderCircuitClosed
			h.ConsecutiveFails = 0
			h.IsAvailable = true
		}
	} else {
		h.LastError = errStr
		h.ConsecutiveFails++

		switch h.State {
		case ProviderCircuitClosed:
			if h.ConsecutiveFails >= hm.failureThreshold {
				h.State = ProviderCircuitOpen
				h.IsAvailable = false
			}
		case ProviderCircuitHalfOpen:
			// Failure in half-open goes back to open.
			h.State = ProviderCircuitOpen
			h.IsAvailable = false
		case ProviderCircuitOpen:
			// Already open, stay open.
			h.IsAvailable = false
		}
	}
}

// GetHealth returns the current health for a tier.
// Handles Open -> HalfOpen transition when halfOpenTimeout has elapsed.
func (hm *HealthMonitor) GetHealth(tier Tier) ProviderHealth {
	hm.mu.Lock()
	defer hm.mu.Unlock()

	h, ok := hm.health[tier]
	if !ok {
		// P3-166: a tier this monitor has never heard of has never been
		// measured, so it gets the state that says so. This used to return
		// Closed/available -- a health assertion manufactured by a map miss,
		// which then rendered as a green "Healthy" badge with a latency figure
		// beside it that was a hardcoded typical, not a measurement.
		//
		// IsAvailable is false for the same reason the state is Unknown: it is
		// a claim, and there is nothing behind it. No routing decision reads
		// this field (engine.go gates on State == ProviderCircuitOpen), so this
		// changes what the product SAYS, not where it sends anything.
		return ProviderHealth{Tier: tier, State: ProviderCircuitUnknown, IsAvailable: false}
	}

	// Check if open circuit should transition to half-open.
	if h.State == ProviderCircuitOpen {
		now := hm.nowFunc()
		if now.Sub(h.LastCheck) >= hm.halfOpenTimeout {
			h.State = ProviderCircuitHalfOpen
			h.IsAvailable = true
		}
	}

	return *h
}

// GetAllHealth returns health state for all tiers.
func (hm *HealthMonitor) GetAllHealth() map[Tier]ProviderHealth {
	hm.mu.RLock()
	defer hm.mu.RUnlock()

	result := make(map[Tier]ProviderHealth, len(hm.health))
	for tier, h := range hm.health {
		result[tier] = *h
	}
	return result
}

// OverrideHealth allows an admin to override the circuit state for a tier.
func (hm *HealthMonitor) OverrideHealth(tier Tier, state ProviderCircuitState) {
	hm.mu.Lock()
	defer hm.mu.Unlock()

	h, ok := hm.health[tier]
	if !ok {
		return
	}

	// Restart the half-open timer from the moment of the override.
	//
	// Without this, GetHealth's Open -> HalfOpen transition keys on a
	// LastCheck that may be minutes old, so an admin override to "open"
	// decayed to HalfOpen on the very next read and the tier stayed
	// routable. Found by tripping the breaker over HTTP against a running
	// server: the endpoint said "open" (from its own stored copy of the
	// override) while the monitor had already flipped back.
	h.LastCheck = hm.nowFunc()

	h.State = state
	switch state {
	case ProviderCircuitClosed:
		h.IsAvailable = true
		h.ConsecutiveFails = 0
	case ProviderCircuitOpen:
		h.IsAvailable = false
	case ProviderCircuitHalfOpen:
		h.IsAvailable = true
	}
}

// SetFailureThreshold sets the number of consecutive failures before opening the circuit.
func (hm *HealthMonitor) SetFailureThreshold(n int) {
	hm.mu.Lock()
	defer hm.mu.Unlock()
	hm.failureThreshold = n
}

// SetHalfOpenTimeout sets the duration after which an open circuit transitions to half-open.
func (hm *HealthMonitor) SetHalfOpenTimeout(d time.Duration) {
	hm.mu.Lock()
	defer hm.mu.Unlock()
	hm.halfOpenTimeout = d
}

// SetNowFunc sets the time function for testing.
func (hm *HealthMonitor) SetNowFunc(fn func() time.Time) {
	hm.mu.Lock()
	defer hm.mu.Unlock()
	hm.nowFunc = fn
}

// SetOllamaChecker replaces the Ollama health checker (for testing).
func (hm *HealthMonitor) SetOllamaChecker(checker HealthChecker) {
	hm.mu.Lock()
	defer hm.mu.Unlock()
	hm.ollamaChecker = checker
}

// SetOpenRouterChecker replaces the OpenRouter health checker (for testing).
func (hm *HealthMonitor) SetOpenRouterChecker(checker HealthChecker) {
	hm.mu.Lock()
	defer hm.mu.Unlock()
	if checker == nil && hm.cloudProbeCancel != nil {
		hm.cloudProbeCancel()
		hm.cloudProbeCancel = nil
	}
	hm.openRouterChecker = checker
	hm.ownsOpenRouterChecker = false
	if checker != nil && hm.cloudProbeGate == nil {
		hm.cloudProbeGate = func() bool { return true }
	}
}

// SetCloudProbeGate installs the predicate that decides whether OpenRouter may
// be probed for cloud provider health, and immediately refreshes the checker.
func (hm *HealthMonitor) SetCloudProbeGate(gate func() bool) {
	hm.mu.Lock()
	hm.cloudProbeGate = gate
	hm.mu.Unlock()
	hm.RefreshCloudProbe()
}

// CloudProbeActive reports whether the OpenRouter health probe is currently active.
func (hm *HealthMonitor) CloudProbeActive() bool {
	hm.mu.RLock()
	defer hm.mu.RUnlock()
	return hm.openRouterChecker != nil
}

// RefreshCloudProbe evaluates the cloud probe gate outside hm.mu (because the
// gate acquires server and engine locks) and builds or tears down the checker.
func (hm *HealthMonitor) RefreshCloudProbe() {
	hm.mu.RLock()
	gate := hm.cloudProbeGate
	hm.mu.RUnlock()

	allowed := gate != nil && gate()

	hm.mu.Lock()
	if allowed {
		if hm.openRouterChecker == nil {
			hm.openRouterChecker = NewOpenRouterHealthChecker("")
			hm.ownsOpenRouterChecker = true
		}
		hm.mu.Unlock()
		return
	}

	if hm.cloudProbeCancel != nil {
		hm.cloudProbeCancel()
		hm.cloudProbeCancel = nil
	}
	old := hm.openRouterChecker
	hm.openRouterChecker = nil
	hm.ownsOpenRouterChecker = false
	hm.mu.Unlock()

	if closer, ok := old.(interface{ CloseIdleConnections() }); ok {
		closer.CloseIdleConnections()
	}
}
