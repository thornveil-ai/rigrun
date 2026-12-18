// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// P0-85: AIR-GAPPED MODE PERSISTS, AND REACHES THE OFFLINE GATE.
//
// It was an atomic.Bool and nothing else. Three consequences, all reproduced
// below:
//
//  1. It reset on every launch. The packaged desktop app respawns this backend
//     on every launch, so the user turned it on, quit, relaunched, and it was
//     off -- silently, while the settings card still read "No data leaves your
//     machine."
//
//  2. It never called offline.SetOfflineMode, which is what four tool
//     providers and three research providers gate on. The runtime toggle
//     reached cloud model routing and nothing else.
//
//  3. POST /v1/config/cloud-key called OpenRouter with no posture check at
//     all, so an air-gapped install reached the internet from Settings.
//
// The toggle is driven through the endpoint the desktop actually calls,
// PUT /api/v1/routing/config, wired to the server exactly as cmd/serve wires
// it. Persistence is observed in the real ~/.rigrun/config.toml (redirected by
// internal/testhome), and read back by the CLI's own config.Load.

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/cloud"
	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/orchestrator"
	"github.com/thornveil-ai/rigrun/internal/server/routingapi"
)

// airgapHarness is a server with the routing service mounted the way
// cmd/serve/main.go mounts it -- including the paranoidGet/paranoidSet pair,
// which is the seam the whole item lives on.
type airgapHarness struct {
	ts  *httptest.Server
	srv *Server
}

func newAirgapHarness(t *testing.T) *airgapHarness {
	t.Helper()

	srv := NewServerWithConfig(0, ServerConfig{})
	srv.WithAuth(NoAuthConfig())
	routingapi.NewService(
		routingapi.StatsProviderFunc(func() routingapi.RoutingStats { return routingapi.RoutingStats{} }),
		srv.GetParanoidMode,
		srv.SetParanoidMode,
	).RegisterRoutes(srv.Mux())

	ts := httptest.NewServer(srv.router)
	t.Cleanup(ts.Close)

	// Leave the process-wide offline flag as we found it: it is a package
	// global and the rest of the suite shares it.
	before := offline.IsOfflineMode()
	t.Cleanup(func() { offline.SetOfflineMode(before) })

	return &airgapHarness{ts: ts, srv: srv}
}

func (h *airgapHarness) setAirgapped(t *testing.T, on bool) (int, string) {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"paranoid_mode": on})
	req, err := http.NewRequest(http.MethodPut, h.ts.URL+"/api/v1/routing/config", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("routing config PUT: %v", err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(out)
}

// TestAirgap_TogglePersistsAcrossRestart is the defect itself.
//
// The "restart" is real: the flag is set through the HTTP endpoint on one
// Server, that Server is discarded, and a brand new Server -- exactly what the
// desktop's respawned backend is -- is asked to load the persisted posture.
func TestAirgap_TogglePersistsAcrossRestart(t *testing.T) {
	h := newAirgapHarness(t)

	if status, body := h.setAirgapped(t, true); status != http.StatusOK {
		t.Fatalf("enabling air-gapped mode returned %d: %s", status, body)
	}
	if !h.srv.GetParanoidMode() {
		t.Fatal("air-gapped mode did not engage in the running server")
	}

	// The setting must be in the file the CLI reads. Same key, same file:
	// `rigrun chat` already honoured routing.paranoid_mode while this server
	// ignored it.
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("config.Load: %v", err)
	}
	if !cfg.Routing.ParanoidMode {
		t.Fatal("air-gapped mode was not written to ~/.rigrun/config.toml — " +
			"it lives only in process memory and the desktop respawns this process on every launch")
	}

	// The relaunch.
	relaunched := NewServerWithConfig(0, ServerConfig{})
	if !relaunched.LoadPersistedParanoidMode() {
		t.Fatal("a freshly launched server did not restore air-gapped mode from the saved setting")
	}
	if !relaunched.GetParanoidMode() {
		t.Fatal("air-gapped mode is OFF after relaunch, with no indication it ever was on")
	}
}

// TestAirgap_ToggleReachesTheOfflineGate covers the widest hole: everything
// gated on offline.CheckWebFetchAllowed ignored the UI toggle entirely.
func TestAirgap_ToggleReachesTheOfflineGate(t *testing.T) {
	h := newAirgapHarness(t)
	offline.SetOfflineMode(false)

	if err := offline.CheckWebFetchAllowed(); err != nil {
		t.Fatalf("precondition: web fetch already blocked: %v", err)
	}

	if status, body := h.setAirgapped(t, true); status != http.StatusOK {
		t.Fatalf("enabling air-gapped mode returned %d: %s", status, body)
	}

	if err := offline.CheckWebFetchAllowed(); err == nil {
		t.Error("offline.CheckWebFetchAllowed still permits egress after air-gapped mode was turned on — " +
			"the four tool providers and three research providers that gate on it never hear about the toggle")
	}
	if err := offline.CheckCloudAllowed(); err == nil {
		t.Error("offline.CheckCloudAllowed still permits cloud after air-gapped mode was turned on")
	}
	if err := offline.ValidateURLForOfflineMode("https://api.brave.com/res/v1/web/search"); err == nil {
		t.Error("a non-localhost URL still validates in air-gapped mode")
	}

	// And back off again: the posture the user set is theirs to unset.
	if status, body := h.setAirgapped(t, false); status != http.StatusOK {
		t.Fatalf("disabling air-gapped mode returned %d: %s", status, body)
	}
	if err := offline.CheckWebFetchAllowed(); err != nil {
		t.Errorf("web fetch still blocked after air-gapped mode was turned off: %v", err)
	}
}

// TestAirgap_CloudKeyVerificationIsRefused covers POST /v1/config/cloud-key,
// which called out to OpenRouter with no paranoid or offline check.
func TestAirgap_CloudKeyVerificationIsRefused(t *testing.T) {
	h := newAirgapHarness(t)

	if status, body := h.setAirgapped(t, true); status != http.StatusOK {
		t.Fatalf("enabling air-gapped mode returned %d: %s", status, body)
	}

	body, _ := json.Marshal(map[string]string{"api_key": "sk-or-v1-not-a-real-key"})
	resp, err := http.Post(h.ts.URL+"/v1/config/cloud-key", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("cloud-key POST: %v", err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)

	if resp.StatusCode != http.StatusForbidden {
		t.Errorf("cloud-key verification returned %d in air-gapped mode, want 403 — "+
			"verification is an outbound call to OpenRouter. body: %s", resp.StatusCode, out)
	}
}

// TestAirgap_EnvironmentPinnedPostureCannotBeTurnedOff: an operator's command
// line is not something a PUT body may undo, and the refusal is out loud.
func TestAirgap_EnvironmentPinnedPostureCannotBeTurnedOff(t *testing.T) {
	h := newAirgapHarness(t)
	h.srv.PinParanoidMode()

	status, body := h.setAirgapped(t, false)
	if status != http.StatusConflict {
		t.Errorf("turning off an environment-pinned posture returned %d, want 409. body: %s", status, body)
	}
	if !h.srv.GetParanoidMode() {
		t.Error("an environment-pinned air-gap posture was turned off by a request")
	}
	if err := offline.CheckWebFetchAllowed(); err == nil {
		t.Error("the offline gate was released despite the posture being pinned")
	}
}

func TestAirgap_ToggleStopsAndRestoresTheCloudProbe(t *testing.T) {
	h := newAirgapHarness(t)
	eng := newEngineForTest(t)
	h.srv.SetRoutingEngine(eng)

	if eng.Health().CloudProbeActive() {
		t.Fatal("CloudProbeActive() = true before a cloud key is configured")
	}

	h.srv.mu.Lock()
	h.srv.cloud = cloud.NewOpenRouterClient("sk-or-test-key")
	h.srv.mu.Unlock()
	h.srv.refreshCloudProbe()

	if !eng.Health().CloudProbeActive() {
		t.Fatal("CloudProbeActive() = false with cloud key configured and air-gapped off")
	}

	if status, body := h.setAirgapped(t, true); status != http.StatusOK {
		t.Fatalf("enabling air-gapped mode returned %d: %s", status, body)
	}
	if eng.Health().CloudProbeActive() {
		t.Fatal("CloudProbeActive() = true while air-gapped mode is on")
	}

	if status, body := h.setAirgapped(t, false); status != http.StatusOK {
		t.Fatalf("disabling air-gapped mode returned %d: %s", status, body)
	}
	if !eng.Health().CloudProbeActive() {
		t.Fatal("CloudProbeActive() = false after air-gapped mode was turned back off")
	}

	clearBody, _ := json.Marshal(map[string]string{"api_key": ""})
	resp, err := http.Post(h.ts.URL+"/v1/config/cloud-key", "application/json", bytes.NewReader(clearBody))
	if err != nil {
		t.Fatalf("clearing cloud key: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("clearing cloud key returned %d, want 200", resp.StatusCode)
	}
	if eng.Health().CloudProbeActive() {
		t.Fatal("CloudProbeActive() = true after clearing the cloud API key")
	}
}

func TestAirgap_ListCloudModelsDoesNotCallOpenRouter(t *testing.T) {
	h := newAirgapHarness(t)

	var cloudHits int
	fakeOR := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cloudHits++
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"anthropic/claude-3.5-haiku","name":"Haiku"}]}`))
	}))
	defer fakeOR.Close()

	h.srv.mu.Lock()
	h.srv.cloud = cloud.NewOpenRouterClient("sk-or-v1-test").
		WithBaseURL(fakeOR.URL).
		WithCertValidation(false)
	h.srv.mu.Unlock()

	if status, body := h.setAirgapped(t, true); status != http.StatusOK {
		t.Fatalf("enabling air-gapped mode returned %d: %s", status, body)
	}

	resp, err := http.Get(h.ts.URL + "/v1/models/cloud")
	if err != nil {
		t.Fatalf("GET /v1/models/cloud: %v", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/models/cloud status = %d, want 200; body=%s", resp.StatusCode, raw)
	}

	var parsed struct {
		Models  []any  `json:"models"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("decode response: %v (body=%s)", err, raw)
	}
	if len(parsed.Models) != 0 {
		t.Errorf("GET /v1/models/cloud returned %d models while Air-gapped, want 0", len(parsed.Models))
	}
	if cloudHits != 0 {
		t.Fatalf("OpenRouter fake received %d requests while Air-gapped, want 0", cloudHits)
	}
}

func TestAirgap_BuildRunRefusesRemoteRoleBeforeStarting(t *testing.T) {
	h := newAirgapHarness(t)
	h.srv.SetArchitect(orchestrator.Endpoint{
		BaseURL: "https://openrouter.ai/api",
		Model:   "anthropic/claude-3.5-sonnet",
		APIKey:  "sk-or-v1-test",
	})

	if status, body := h.setAirgapped(t, true); status != http.StatusOK {
		t.Fatalf("enabling air-gapped mode returned %d: %s", status, body)
	}

	_, err := h.srv.newOrchestratorRunner(orchestrator.Config{})
	if err == nil {
		t.Fatal("newOrchestratorRunner succeeded with cloud architect while Air-gapped is on")
	}
	want := "Air-gapped is on, and the architect is set to a cloud service. Choose a model on this PC for it, or turn Air-gapped off."
	if err.Error() != want {
		t.Errorf("newOrchestratorRunner error = %q, want %q", err.Error(), want)
	}
}

func TestAirgap_HealthReportsThePosture(t *testing.T) {
	h := newAirgapHarness(t)

	readHealth := func() map[string]any {
		t.Helper()
		resp, err := http.Get(h.ts.URL + "/health")
		if err != nil {
			t.Fatalf("GET /health: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /health status = %d, want 200", resp.StatusCode)
		}
		var m map[string]any
		if err := json.NewDecoder(resp.Body).Decode(&m); err != nil {
			t.Fatalf("decode /health: %v", err)
		}
		return m
	}

	first := readHealth()
	val, ok := first["air_gapped"]
	if !ok {
		t.Fatalf("/health response omitted air_gapped field: %v", first)
	}
	if val != false {
		t.Fatalf("/health air_gapped = %v before SetParanoidMode(true), want false", val)
	}

	h.srv.SetParanoidMode(true)
	second := readHealth()
	if second["air_gapped"] != true {
		t.Fatalf("/health air_gapped = %v after SetParanoidMode(true), want true", second["air_gapped"])
	}
}

func TestAirgap_PullModelRefusedWhileAirGapped(t *testing.T) {
	h := newAirgapHarness(t)
	pulls := 0
	h.srv.mu.Lock()
	h.srv.backend = &pullingBackend{
		MockBackend: backend.NewMockBackend(),
		pull: func(ctx context.Context, name string, cb func(llm.PullProgress)) error {
			pulls++
			return nil
		},
	}
	h.srv.mu.Unlock()

	if status, body := h.setAirgapped(t, true); status != http.StatusOK {
		t.Fatalf("enabling air-gapped mode returned %d: %s", status, body)
	}

	reqBody := bytes.NewBufferString(`{"name":"gemma3:4b"}`)
	resp, err := http.Post(h.ts.URL+"/v1/models/local/pull", "application/json", reqBody)
	if err != nil {
		t.Fatalf("POST /v1/models/local/pull: %v", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)

	if resp.StatusCode == http.StatusOK {
		t.Fatalf("POST /v1/models/local/pull succeeded (200) while Air-gapped; body=%s", raw)
	}
	var errResp struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &errResp); err != nil {
		t.Fatalf("decode error body: %v (raw=%s)", err, raw)
	}
	wantMsg := "Air-gapped is on, so RigRun will not download models. Turn it off in Settings > Routing to download."
	if errResp.Error.Message != wantMsg {
		t.Errorf("error message = %q, want %q", errResp.Error.Message, wantMsg)
	}
	if pulls != 0 {
		t.Fatalf("PullModel called %d times while Air-gapped, want 0", pulls)
	}
}
