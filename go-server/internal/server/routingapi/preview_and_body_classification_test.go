// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package routingapi

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// FINISH.md P3-188 — POST /api/v1/routing/decide is a PREVIEW. Its own comment
// calls it a dry run. It called Engine.Route, which records an
// AnalyticsDecision and emits a ROUTE_V2 line, so the routing counts a user
// reads as a history of what actually ran were inflated by every preview.
//
// 34A built Engine.Explain for exactly this and deliberately did not swap it
// in, in case a peer depended on the current behaviour. Nothing does: the only
// production reader of the analytics ring is GET /routing/analytics, whose job
// is to report real traffic.
func TestDecideEndpointRecordsNoAnalytics(t *testing.T) {
	mux, engine := newEngineRoutingMux(t, 500)

	before := engine.Analytics().Count()

	body, err := json.Marshal(RoutingDecideRequest{Query: "summarise this paragraph"})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	req := httptest.NewRequest("POST", "/api/v1/routing/decide", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/routing/decide = %d, want 200: %s", rec.Code, rec.Body.String())
	}

	after := engine.Analytics().Count()
	if after != before {
		t.Fatalf("a routing PREVIEW recorded %d analytics decision(s); the history a user reads as fact "+
			"is inflated by every visit to the routing panel", after-before)
	}
}

// The preview still has to be a real preview. If it recorded nothing because it
// stopped answering, the test above would pass for the wrong reason.
func TestDecideEndpointStillAnswersWithTheV2Decision(t *testing.T) {
	mux, _ := newEngineRoutingMux(t, 500)

	body, err := json.Marshal(RoutingDecideRequest{Query: "summarise this paragraph"})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	req := httptest.NewRequest("POST", "/api/v1/routing/decide", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/routing/decide = %d, want 200: %s", rec.Code, rec.Body.String())
	}

	var resp RoutingDecideResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	if resp.RouterVersion != "v2" {
		t.Fatalf("router_version = %q, want \"v2\" — the preview stopped using the live engine", resp.RouterVersion)
	}
	if resp.Tier == "" {
		t.Fatal("the preview named no tier")
	}
}

// FINISH.md P3-90 residual. 34A taught POST /api/v1/routing/explain to read
// X-Classification and to fail closed on an unparseable value. What it did not
// close is the BODY: RoutingExplainRequest still had no classification field,
// while its sibling POST /api/v1/routing/decide takes exactly that field in
// exactly that place. A caller that mirrors the sibling's shape has its marking
// dropped by encoding/json and is answered as UNCLASSIFIED — cloud-egress
// advice for classified text, which is the whole of the row.
//
// This is the P0-127 shape: a route that accepts a field and drops it.
func TestExplainHonoursClassificationInTheBody(t *testing.T) {
	mux, _ := newEngineRoutingMux(t, 500)

	// Long enough that complexity alone routes it to cloud — the unclassified
	// control below proves it — so a local/refused answer can only come from
	// the marking being read.
	prompt := "Draft a comprehensive migration plan comparing microservice and " +
		"monolith architectures for the payroll system, including a staged " +
		"rollout, rollback criteria, and a risk register."

	resp := explainWithBody(t, mux, map[string]any{
		"prompt":         prompt,
		"classification": "SECRET",
	})

	for _, cloud := range []string{"haiku", "sonnet", "opus", "gpt-4o", "openrouter"} {
		if strings.Contains(strings.ToLower(resp.SelectedModel), cloud) {
			t.Fatalf("a body classification of SECRET produced the CLOUD recommendation %q; "+
				"the marking was dropped and the endpoint advised egress for classified text",
				resp.SelectedModel)
		}
	}
}

// The control. Without it the assertion above would pass for a prompt that
// stays local on complexity alone.
func TestExplainStillRoutesTheSamePromptToCloudWhenUnclassified(t *testing.T) {
	mux, _ := newEngineRoutingMux(t, 500)

	prompt := "Draft a comprehensive migration plan comparing microservice and " +
		"monolith architectures for the payroll system, including a staged " +
		"rollout, rollback criteria, and a risk register."

	resp := explainWithBody(t, mux, map[string]any{"prompt": prompt})

	low := strings.ToLower(resp.SelectedModel)
	cloud := false
	for _, c := range []string{"haiku", "sonnet", "opus", "gpt-4o", "openrouter"} {
		if strings.Contains(low, c) {
			cloud = true
		}
	}
	if !cloud {
		t.Fatalf("the control prompt did not reach cloud even UNCLASSIFIED (selected %q); "+
			"TestExplainHonoursClassificationInTheBody would pass without testing anything", resp.SelectedModel)
	}
}

// An unrecognised level in the body is refused with 400, the same way both
// sibling endpoints refuse it. Three routing-advice endpoints that disagree
// about what a valid marking is are three different answers to one question.
func TestExplainRefusesAnInvalidBodyClassification(t *testing.T) {
	mux, _ := newEngineRoutingMux(t, 500)

	body, err := json.Marshal(map[string]any{
		"prompt":         "Summarise this.",
		"classification": "ULTRA_SECRET",
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	req := httptest.NewRequest("POST", "/api/v1/routing/explain", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("POST /api/v1/routing/explain with classification=ULTRA_SECRET = %d, want 400\nbody: %s",
			rec.Code, rec.Body.String())
	}
}

// When the header and the body disagree, the more restrictive marking wins.
// Picking either one by position would mean a caller could downgrade a marking
// the other half of the request already asserted.
func TestExplainTakesTheMoreRestrictiveOfHeaderAndBody(t *testing.T) {
	mux, _ := newEngineRoutingMux(t, 500)

	prompt := "Draft a comprehensive migration plan comparing microservice and " +
		"monolith architectures for the payroll system, including a staged " +
		"rollout, rollback criteria, and a risk register."

	// Body says SECRET, header says UNCLASSIFIED. The answer must be the
	// SECRET one; the reverse would let a header downgrade the body.
	body, err := json.Marshal(map[string]any{
		"prompt":         prompt,
		"classification": "SECRET",
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	req := httptest.NewRequest("POST", "/api/v1/routing/explain", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Classification", "UNCLASSIFIED")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/routing/explain = %d, want 200\nbody: %s", rec.Code, rec.Body.String())
	}
	var resp RoutingExplainResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}

	for _, cloud := range []string{"haiku", "sonnet", "opus", "gpt-4o", "openrouter"} {
		if strings.Contains(strings.ToLower(resp.SelectedModel), cloud) {
			t.Fatalf("an UNCLASSIFIED header downgraded a SECRET body and produced the cloud recommendation %q",
				resp.SelectedModel)
		}
	}
}

// explainWithBody posts a raw body so a field the request struct may not yet
// declare still reaches the handler — which is the point of the row.
func explainWithBody(t *testing.T, mux *http.ServeMux, payload map[string]any) RoutingExplainResponse {
	t.Helper()
	body, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	req := httptest.NewRequest("POST", "/api/v1/routing/explain", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/routing/explain = %d, want 200\nbody: %s", rec.Code, rec.Body.String())
	}
	var resp RoutingExplainResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid JSON: %v\nbody: %s", err, rec.Body.String())
	}
	return resp
}

// FINISH.md P3-188, grouped: handleRoutingHealth stamped LastCheck with
// time.Now() as its DEFAULT and only replaced it when the monitor had a real
// timestamp — so every tier reported "checked just now" on a monitor that had
// measured nothing. The engine-attached path made it worse, not better: it
// reports state:"closed" (an initialisation default, not an observation) beside
// a fabricated last_check and latency_estimated:true, so all three fields
// describe a check that never happened.
//
// It was harmless only because routing-settings.tsx parses last_check into
// state and renders it nowhere: a zero-caller was all that stood between the
// lie and a user reading it.
//
// A freshly built monitor has measured nothing, so NO provider may carry a
// last_check — whatever state it reports.
func TestHealthOmitsLastCheckWhenNothingWasMeasured(t *testing.T) {
	cases := []struct {
		name  string
		build func(t *testing.T) *http.ServeMux
	}{
		{"engine attached", func(t *testing.T) *http.ServeMux { m, _ := newEngineRoutingMux(t, 500); return m }},
		{"no engine", newRoutingMuxWithoutEngine},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest("GET", "/api/v1/routing/health", nil)
			rec := httptest.NewRecorder()
			tc.build(t).ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("GET /api/v1/routing/health = %d, want 200", rec.Code)
			}

			// Decode raw so an ABSENT key is distinguishable from a zero value.
			var raw struct {
				Providers []map[string]any `json:"providers"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
				t.Fatalf("invalid JSON: %v\nbody: %s", err, rec.Body.String())
			}
			if len(raw.Providers) == 0 {
				t.Fatal("the health endpoint reported no providers")
			}

			for _, p := range raw.Providers {
				if lastCheck, present := p["last_check"]; present {
					t.Errorf("tier %v carries last_check=%v on a monitor that has measured nothing "+
						"(state=%v, latency_estimated=%v) — a timestamp for a check that never happened",
						p["tier"], lastCheck, p["state"], p["latency_estimated"])
				}
			}
		})
	}
}

// newRoutingMuxWithoutEngine is the embedded/test wiring: no engine, so nothing
// has ever measured a tier.
func newRoutingMuxWithoutEngine(t *testing.T) *http.ServeMux {
	t.Helper()
	ps := &paranoidState{}
	svc := NewService(newMockStatsProvider(), ps.get, ps.set)
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)
	return mux
}
