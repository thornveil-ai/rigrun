// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/orchestrator"
)

// A server that ADVERTISES models and cannot serve any of them.
//
// This is the pyros proxy on the reference rig, reduced to its essentials: it
// answers GET /v1/models with three ids — one of them twice — and 502s every
// completion. `/stack` and `/discover` both stop at the model list and would
// count it as three working models. That is the failure the gate exists to
// prevent, so it is the first thing asserted about it.
func advertisesButDoesNotServe(t *testing.T, ids ...string) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/v1/models") {
			var parts []string
			for _, id := range ids {
				parts = append(parts, fmt.Sprintf(`{"id":%q}`, id))
			}
			_, _ = fmt.Fprintf(w, `{"object":"list","data":[%s]}`, strings.Join(parts, ","))
			return
		}
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte("Backend unavailable."))
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

// GET /v1/orchestrator/agentic-gate refuses an endpoint that only ADVERTISES.
//
// The scan /discover performs would report this host as three models and the
// settings panel would offer to wire all three roles to it. The gate asks each
// id to say something first, so none of them count — and each is listed with
// the reason.
//
// NOT HERMETIC, and skipped under -short for exactly that reason: the handler
// always sweeps 127.0.0.1 as well, so on a developer machine with Ollama
// running the verdict legitimately includes real local models. What is asserted
// is therefore the invariant that holds either way — the dead endpoint's models
// appear under NotOffered with their upstream reason and are counted nowhere —
// rather than a total that depends on what happens to be running. The hermetic
// version of this is TestRoundTripInventoryRefusesAdvertisedButDead in
// internal/orchestrator.
func TestAgenticGateEndpointRefusesAdvertisedButDead(t *testing.T) {
	if testing.Short() {
		t.Skip("sweeps this machine's own ports; runtime and contents depend on what is running")
	}
	base := advertisesButDoesNotServe(t, "local", "llama4-maverick", "llama4-maverick")

	s := &Server{roles: backend.NewRoleRegistry()}
	_ = s.roles.Set(backend.RoleCoder, base, "llama4-maverick")

	rec := httptest.NewRecorder()
	s.handleOrchestratorAgenticGate(rec,
		httptest.NewRequest(http.MethodGet, "/v1/orchestrator/agentic-gate", nil))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	var gate orchestrator.AgenticGate
	if err := json.Unmarshal(rec.Body.Bytes(), &gate); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if gate.Required != orchestrator.GateRequiredModels {
		t.Errorf("required = %d, want %d", gate.Required, orchestrator.GateRequiredModels)
	}

	// The reason is the whole value: "0 found" and "3 found, none answered" are
	// different problems, and the second is the one that cost an hour.
	dead := 0
	for _, m := range gate.NotOffered {
		if !strings.HasPrefix(m.Endpoint, base) {
			continue
		}
		dead++
		if !strings.Contains(m.Reason, "502") {
			t.Errorf("%s was refused without naming the upstream failure: %q", m.ID, m.Reason)
		}
	}
	if dead == 0 {
		t.Fatal("the advertised-but-dead endpoint was not recorded at all; the UI cannot say what happened")
	}

	// And none of them may reach a role, whatever else the sweep found.
	for _, r := range gate.Roles {
		if strings.HasPrefix(r.BaseURL, base) {
			t.Errorf("role %s was pointed at an endpoint that answers 502 for every model", r.Role)
		}
	}
	for _, g := range gate.Have {
		for _, id := range g.Models {
			if id == "llama4-maverick" || id == "local" {
				t.Errorf("%q was counted toward the gate despite never answering", id)
			}
		}
	}
}

// A stored cloud key is not consent to spend it on build roles.
//
// P0-105 was a quality slider that silently switched Cloud on. Reading consent
// off a credential that exists for the ARCHITECT would be the same mistake:
// the gate would flip to READY and the next build would send the user's code
// to a provider they never chose for it. RIGRUN_CLOUD_BUILD_ROLES is the only
// thing that says yes.
func TestCloudPostureNeedsAnExplicitOptIn(t *testing.T) {
	s := &Server{
		roles:     backend.NewRoleRegistry(),
		architect: orchestrator.Endpoint{Model: "some/model", APIKey: "sk-live-key"},
	}

	t.Setenv("RIGRUN_CLOUD_BUILD_ROLES", "")
	got := s.cloudPosture()
	if !got.KeyConfigured {
		t.Error("a configured architect key was not reported as a key")
	}
	if got.RolesEnabled {
		t.Fatal("cloud build roles were enabled by the mere presence of a key (P0-105)")
	}

	for _, yes := range []string{"1", "true", "TRUE"} {
		t.Setenv("RIGRUN_CLOUD_BUILD_ROLES", yes)
		if !s.cloudPosture().RolesEnabled {
			t.Errorf("explicit opt-in %q was not honoured", yes)
		}
	}
	// Anything that is not an affirmative is a no. A typo must not enable it.
	for _, no := range []string{"0", "false", "yes", "on", "maybe"} {
		t.Setenv("RIGRUN_CLOUD_BUILD_ROLES", no)
		if s.cloudPosture().RolesEnabled {
			t.Errorf("%q enabled cloud build roles; only 1/true do", no)
		}
	}
}
