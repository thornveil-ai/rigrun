// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// discovery_handlers_test.go - the two behaviours the wave lead named when
// assigning this seam, plus the one that made it worth assigning.
//
//	never-run is not empty       TestDiscoveryBeforeAnySweepSaysNeverRun
//	the tailnet sweep is opt-in  TestProbeDoesNotTouchTheTailnetUnlessAsked
//	the route exists at all      TestDiscoveryRoutesAreRegisteredUnderBothPrefixes
//
// The last one is not padding. This seam was missing for a whole wave: a
// producer, a CLI and a renderer all shipped, the renderer said "this backend
// cannot report discovery yet", and nothing failed - because an unregistered
// route is a 404, and a 404 looks exactly like a feature nobody wrote.

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/discovery"
)

// TestDiscoveryRoutesAreRegisteredUnderBothPrefixes.
//
// /v1 is what an OpenAI-compatible client uses; /api/v1 is what the desktop
// app uses. s.route mounts both, and this asserts it rather than assuming it:
// a route registered under one prefix only is a feature that works in curl and
// is missing from the product.
func TestDiscoveryRoutesAreRegisteredUnderBothPrefixes(t *testing.T) {
	resetDiscoveryHistoryForTest()
	mux := http.NewServeMux()
	s := &Server{router: mux}
	s.registerDiscoveryRoutes()

	for _, path := range []string{"/v1/discovery", "/api/v1/discovery"} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code == http.StatusNotFound {
			t.Fatalf("GET %s is not registered. A 404 here is indistinguishable from "+
				"a feature nobody wrote, which is how this seam went missing for a "+
				"whole wave", path)
		}
	}
}

// TestDiscoveryBeforeAnySweepSaysNeverRun.
//
// The distinction this endpoint exists to preserve. An empty result reads as
// "swept and found nothing"; the truth is "nothing looked". Those two are the
// difference between a user trusting a 3.3 GB default and a user finding the
// 96 GB of models on the machine next to them.
func TestDiscoveryBeforeAnySweepSaysNeverRun(t *testing.T) {
	resetDiscoveryHistoryForTest()
	mux := http.NewServeMux()
	s := &Server{router: mux}
	s.registerDiscoveryRoutes()

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/discovery", nil))

	if rec.Code != http.StatusOK {
		t.Fatalf("GET /v1/discovery before any sweep returned %d. "+
			"\"Nothing has been swept\" is a described state in the body, not a "+
			"status code -- a 404 is indistinguishable from an unimplemented route",
			rec.Code)
	}

	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("body is not JSON: %v\n%s", err, rec.Body.String())
	}
	if swept, _ := body["swept"].(bool); swept {
		t.Fatalf("swept=true before any sweep ran:\n%s", rec.Body.String())
	}
	reason, _ := body["not_swept_reason"].(string)
	if reason == "" {
		t.Fatalf("swept=false with no reason is an empty ledger in a different "+
			"costume:\n%s", rec.Body.String())
	}
	if !strings.Contains(reason, "/v1/discovery/probe") {
		t.Fatalf("the never-run reason does not name the thing that would fix it: %q", reason)
	}
	if _, ok := body["generated_at"]; !ok {
		t.Fatalf("the report is undated:\n%s", rec.Body.String())
	}
	// sweeps must be present and empty, not absent: the client reads the shape
	// rather than guessing from absence.
	sweeps, ok := body["sweeps"].([]any)
	if !ok {
		t.Fatalf("sweeps is missing or not an array:\n%s", rec.Body.String())
	}
	if len(sweeps) != 0 {
		t.Fatalf("a never-run report carried %d sweep(s)", len(sweeps))
	}
}

// TestProbeDoesNotTouchTheTailnetUnlessAsked - section 9 decision 1. The sweep
// probes machines the user owns. A default that reached out would make the
// consent sentence in the UI a decoration.
func TestProbeDoesNotTouchTheTailnetUnlessAsked(t *testing.T) {
	cases := []struct {
		name          string
		sources       []string
		body          string
		wantTailscale bool
		wantLAN       bool
		wantLocal     bool
	}{
		{name: "absent body", body: "", wantLocal: true},
		{name: "empty list", body: `{"sources":[]}`, wantLocal: true},
		{name: "local only", body: `{"sources":["local"]}`, wantLocal: true},
		{name: "tailnet named", body: `{"sources":["local","tailscale"]}`, wantLocal: true, wantTailscale: true},
		{name: "lan named", body: `{"sources":["lan"]}`, wantLAN: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resetDiscoveryHistoryForTest()

			var seen discovery.SweepOptions
			restore := discovery.SetDiscoverFnForTest(func(_ context.Context, opts discovery.SweepOptions) []discovery.SweepResult {
				seen = opts
				return []discovery.SweepResult{}
			})
			defer restore()

			mux := http.NewServeMux()
			s := &Server{router: mux}
			s.registerDiscoveryRoutes()

			var reader *strings.Reader
			if tc.body != "" {
				reader = strings.NewReader(tc.body)
			} else {
				reader = strings.NewReader("")
			}
			req := httptest.NewRequest(http.MethodPost, "/v1/discovery/probe", reader)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("POST returned %d: %s", rec.Code, rec.Body.String())
			}
			if seen.Tailscale != tc.wantTailscale {
				t.Fatalf("tailscale=%t, want %t. The tailnet sweep probes machines the "+
					"user owns and is reached only when named", seen.Tailscale, tc.wantTailscale)
			}
			if seen.LAN != tc.wantLAN {
				t.Fatalf("lan=%t, want %t. A subnet sweep is a scan", seen.LAN, tc.wantLAN)
			}
			if seen.Local != tc.wantLocal {
				t.Fatalf("local=%t, want %t", seen.Local, tc.wantLocal)
			}
		})
	}
}

// TestProbeRefusesAnUnknownSource - a caller that asked for something this
// server does not know about must not get a report that looks like the source
// was swept and found nothing.
func TestProbeRefusesAnUnknownSource(t *testing.T) {
	resetDiscoveryHistoryForTest()
	restore := discovery.SetDiscoverFnForTest(func(context.Context, discovery.SweepOptions) []discovery.SweepResult {
		t.Fatal("a sweep ran for a request naming an unknown source")
		return nil
	})
	defer restore()

	mux := http.NewServeMux()
	s := &Server{router: mux}
	s.registerDiscoveryRoutes()

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/discovery/probe",
		strings.NewReader(`{"sources":["tailnet"]}`)))

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("an unknown source returned %d, want 400: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "tailnet") {
		t.Fatalf("the refusal does not name the source it rejected: %s", rec.Body.String())
	}
}

// TestProbeResultBecomesTheLatestReport - the POST and the GET are the same
// report, so a UI that sweeps and then re-reads does not see two answers.
func TestProbeResultBecomesTheLatestReport(t *testing.T) {
	resetDiscoveryHistoryForTest()
	restore := discovery.SetDiscoverFnForTest(func(context.Context, discovery.SweepOptions) []discovery.SweepResult {
		return []discovery.SweepResult{{Source: discovery.SourceLocal, EndpointsScanned: 4}}
	})
	defer restore()

	mux := http.NewServeMux()
	s := &Server{router: mux}
	s.registerDiscoveryRoutes()

	post := httptest.NewRecorder()
	mux.ServeHTTP(post, httptest.NewRequest(http.MethodPost, "/v1/discovery/probe", strings.NewReader("")))
	if post.Code != http.StatusOK {
		t.Fatalf("POST returned %d: %s", post.Code, post.Body.String())
	}

	get := httptest.NewRecorder()
	mux.ServeHTTP(get, httptest.NewRequest(http.MethodGet, "/v1/discovery", nil))

	var after map[string]any
	if err := json.Unmarshal(get.Body.Bytes(), &after); err != nil {
		t.Fatalf("GET body is not JSON: %v", err)
	}
	if swept, _ := after["swept"].(bool); !swept {
		t.Fatalf("GET after a sweep still reports swept=false:\n%s", get.Body.String())
	}
	if post.Body.String() != get.Body.String() {
		t.Fatalf("POST and GET returned different reports, so a UI that sweeps and "+
			"then re-reads sees two answers.\nPOST:\n%s\nGET:\n%s",
			post.Body.String(), get.Body.String())
	}
}

// TestReportIsTheOneShapeTheCLIPrints - there is no second assembler. The
// terminal and the screen cannot come to disagree about whether a model
// answered, because they are reading the same object.
func TestReportIsTheOneShapeTheCLIPrints(t *testing.T) {
	var _ *discovery.InferenceReport = discovery.NotRunReport("x")

	raw, err := json.Marshal(discovery.NotRunReport("x"))
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	for _, field := range []string{
		`"swept"`, `"not_swept_reason"`, `"generated_at"`, `"gpus"`,
		`"sweeps"`, `"sources_skipped"`, `"ports_probed"`, `"features"`,
	} {
		if !strings.Contains(string(raw), field) {
			t.Fatalf("the HTTP report is missing %s, so the desktop parser reads a "+
				"different shape from the one `rigrun doctor --json` prints:\n%s",
				field, raw)
		}
	}
}
