// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/cli"
	"github.com/thornveil-ai/rigrun/internal/config"
)

// FINISH.md P3-194.
//
// GET /v1/desktop/config returned `ConsentRequired: true` as a Go literal. The
// operator-facing switch it claims to report -- `cfg.Consent.Required`, written
// by `rigrun consent required|not-required` and read by
// cli.CheckConsentRequired -- was never consulted, so the endpoint gave every
// desktop client the same answer on every install.
//
// The shape is P3-166's (GetHealth asserting Closed for a tier nothing
// measured) and P3-192's (a service-layer default defeating a gate): a value
// the caller is told is configuration, decided one layer down where the
// configuration cannot reach it.
//
// It is also why the AC-8 banner is behind a build flag rather than behind this
// endpoint. 35G's note in src/app/onboarding.tsx is the finding: "sourcing the
// banner from there would relocate the defect, not fix it." These tests exist
// so that a future consumer does not have to make that judgement again.
//
// Every case drives the REAL route through s.router and writes the config with
// the REAL writer (config.Save, which is what handleConsentNotRequired calls),
// so a change to either the TOML shape or the route registration fails here.

// hermeticConfigHome points config.Load/config.Save at a temp directory for the
// duration of one test. Not parallel-safe: t.Setenv forbids it.
func hermeticConfigHome(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("USERPROFILE", dir)
}

// desktopConfig drives GET /v1/desktop/config and decodes the response.
func desktopConfig(t *testing.T, s *Server) DesktopConfigResponse {
	t.Helper()
	w := serve(s, httptest.NewRequest(http.MethodGet, "/v1/desktop/config", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("GET /v1/desktop/config = %d, want 200 (body: %s)", w.Code, w.Body.String())
	}
	var resp DesktopConfigResponse
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return resp
}

// writeConsentRequired persists the operator's choice exactly as the CLI does.
func writeConsentRequired(t *testing.T, required bool) {
	t.Helper()
	cfg, err := config.Load()
	if err != nil || cfg == nil {
		cfg = config.Default()
	}
	cfg.Consent.Required = required
	if err := config.Save(cfg); err != nil {
		t.Fatalf("config.Save: %v", err)
	}
}

func TestDesktopConfigReportsConfiguredConsentPosture(t *testing.T) {
	for _, tc := range []struct {
		name     string
		required bool
	}{
		{"rigrun consent required", true},
		{"rigrun consent not-required", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			hermeticConfigHome(t)
			writeConsentRequired(t, tc.required)

			got := desktopConfig(t, NewServer(0)).ConsentRequired
			if got != tc.required {
				t.Errorf("consent_required = %v, want %v — the endpoint is not reading "+
					"cfg.Consent.Required, so the operator's choice never reaches the client",
					got, tc.required)
			}
		})
	}
}

func TestDesktopConfigConsentPostureIsNotAConstant(t *testing.T) {
	// The single assertion the hardcoded literal could never satisfy: two
	// different configurations must produce two different answers. A test that
	// only ever checked `true` passed against the defect for its whole life.
	hermeticConfigHome(t)

	writeConsentRequired(t, true)
	on := desktopConfig(t, NewServer(0)).ConsentRequired

	writeConsentRequired(t, false)
	off := desktopConfig(t, NewServer(0)).ConsentRequired

	if on == off {
		t.Fatalf("consent_required = %v for BOTH `consent required` and `consent not-required`; "+
			"the endpoint reports a constant, not configuration", on)
	}
}

func TestDesktopConfigConsentFailsClosedWhenConfigIsUnreadable(t *testing.T) {
	// A config that cannot be parsed is not evidence that consent was waived.
	// AC-8 is a control: the unknown answer has to be the strongest one, which
	// is the opposite direction from the onboarding build flag (where the
	// unknown answer must make NO claim, because showing a false government
	// banner to a civilian user is itself the harm).
	hermeticConfigHome(t)
	writeConsentRequired(t, false)
	if got := desktopConfig(t, NewServer(0)).ConsentRequired; got {
		t.Fatalf("precondition: consent_required = true with a readable not-required config")
	}

	path, err := config.ConfigPathTOML()
	if err != nil {
		t.Fatalf("ConfigPathTOML: %v", err)
	}
	if err := os.WriteFile(path, []byte("this is not valid toml = = ["), 0o600); err != nil {
		t.Fatalf("corrupt config: %v", err)
	}

	if got := desktopConfig(t, NewServer(0)).ConsentRequired; !got {
		t.Error("consent_required = false when the config could not be read; " +
			"an unreadable config must not silently disable an AC-8 control")
	}
}

func TestDesktopConfigBannerVersionComesFromTheBannerItself(t *testing.T) {
	// The version the client is told to acknowledge has to be the version of
	// the text `rigrun consent show` prints and `consent accept` records
	// (cli.ConsentBannerVersion). A second literal here is a second source of
	// truth that drifts the first time the banner text changes.
	hermeticConfigHome(t)
	writeConsentRequired(t, true)

	got := desktopConfig(t, NewServer(0)).ConsentBannerVersion
	if got != cli.ConsentBannerVersion {
		t.Errorf("consent_banner_version = %q, want cli.ConsentBannerVersion (%q)",
			got, cli.ConsentBannerVersion)
	}
}
