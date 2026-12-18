// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cloud

import (
	"context"
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// P0-229: THE CLOUD EGRESS -- THE HIGHEST-RISK PATH IN THE PRODUCT -- COULD NOT
// BE SEEN BY THE SC-7 ENFORCEMENT POINT AT ALL.
//
// BoundaryProtection enforces by replacing http.DefaultTransport, and
// http.Client falls back to http.DefaultTransport only when its own Transport
// field is nil. All four clients in this file set Transport explicitly, for the
// FIPS cipher suites and the pinned PKI config. So enforcement would have
// failed CLOSED on the local model server and stayed fail-OPEN here.
//
// These tests fail if the composition is removed, and -- the half that matters
// more -- they fail if the composition is done by REPLACING the transport
// rather than wrapping it, which would silently drop the cipher suites and the
// pinning.

func assertComposedForCloud(t *testing.T, name string, rt http.RoundTripper) http.RoundTripper {
	t.Helper()
	caller, base, ok := security.EgressComposed(rt)
	if !ok {
		t.Fatalf("%s: Transport is %T, not a composed egress transport. This client is "+
			"invisible to SC-7 enforcement (P0-229)", name, rt)
	}
	if caller != security.EgressCallerCloud {
		t.Errorf("%s: composed for caller %q, want %q", name, caller, security.EgressCallerCloud)
	}
	if base == nil {
		t.Fatalf("%s: composition wrapped nothing; the FIPS/pinned transport is gone", name)
	}
	return base
}

func tlsConfigOf(t *testing.T, name string, rt http.RoundTripper) *tls.Config {
	t.Helper()
	inner, ok := rt.(*http.Transport)
	if !ok {
		t.Fatalf("%s: wrapped transport is %T, not *http.Transport", name, rt)
	}
	if inner.TLSClientConfig == nil {
		t.Fatalf("%s: the wrapped transport has no TLS config; composition lost it", name)
	}
	return inner.TLSClientConfig
}

func TestSharedClientsComposeTheBoundaryWithoutLosingFIPS(t *testing.T) {
	for _, tc := range []struct {
		name   string
		client *http.Client
	}{
		{"sharedHTTPClient", sharedHTTPClient},
		{"sharedStreamingClient", sharedStreamingClient},
	} {
		base := assertComposedForCloud(t, tc.name, tc.client.Transport)
		cfg := tlsConfigOf(t, tc.name, base)

		if cfg.MinVersion != tls.VersionTLS12 {
			t.Errorf("%s: MinVersion = %x, want TLS1.2", tc.name, cfg.MinVersion)
		}
		if cfg.InsecureSkipVerify {
			t.Errorf("%s: InsecureSkipVerify is set", tc.name)
		}
		want := security.GetApprovedCipherSuites()
		if len(cfg.CipherSuites) != len(want) {
			t.Errorf("%s: %d cipher suites survived composition, want the %d approved ones",
				tc.name, len(cfg.CipherSuites), len(want))
		}
	}
}

func TestPinnedPKIClientsComposeTheBoundaryWithoutLosingPinning(t *testing.T) {
	pki := security.GlobalPKIManager()
	reference := pki.GetTLSConfig()

	for _, tc := range []struct {
		name   string
		client *OpenRouterClient
	}{
		{"NewOpenRouterClient", NewOpenRouterClient("k")},
		{"NewOpenRouterClientWithPKI", NewOpenRouterClientWithPKI("k", pki)},
	} {
		base := assertComposedForCloud(t, tc.name, tc.client.httpClient.Transport)
		cfg := tlsConfigOf(t, tc.name, base)

		// The pinned config is what PKIManager produced, not a fresh one: a
		// composition that rebuilt the TLS config would drop SC-17 pinning
		// while looking correct.
		if cfg.MinVersion != reference.MinVersion {
			t.Errorf("%s: MinVersion %x != PKI manager's %x", tc.name, cfg.MinVersion, reference.MinVersion)
		}
		if cfg.InsecureSkipVerify != reference.InsecureSkipVerify {
			t.Errorf("%s: InsecureSkipVerify %v != PKI manager's %v",
				tc.name, cfg.InsecureSkipVerify, reference.InsecureSkipVerify)
		}
		if (cfg.VerifyPeerCertificate == nil) != (reference.VerifyPeerCertificate == nil) {
			t.Errorf("%s: the pinning callback did not survive composition "+
				"(have=%v want=%v)", tc.name,
				cfg.VerifyPeerCertificate != nil, reference.VerifyPeerCertificate != nil)
		}
		if len(cfg.CipherSuites) != len(reference.CipherSuites) {
			t.Errorf("%s: %d cipher suites, PKI manager supplies %d",
				tc.name, len(cfg.CipherSuites), len(reference.CipherSuites))
		}
	}
}

// TestComposedCloudClientStillRejectsAnUntrustedCertificate is the FUNCTIONAL
// proof, not the structural one. A wrapper that accidentally routed around the
// pinned transport would pass every field check above and still talk to an
// untrusted server.
func TestComposedCloudClientStillRejectsAnUntrustedCertificate(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"data":[]}`))
	}))
	defer srv.Close()

	c := NewOpenRouterClient("k").WithBaseURL(srv.URL)
	_, err := c.ListModels(context.Background())
	if err == nil {
		t.Fatal("the composed cloud client accepted an httptest self-signed certificate; " +
			"TLS verification did not survive composition")
	}
	if !strings.Contains(strings.ToLower(err.Error()), "certificate") &&
		!strings.Contains(strings.ToLower(err.Error()), "x509") &&
		!strings.Contains(strings.ToLower(err.Error()), "tls") {
		t.Errorf("the request failed, but not for a certificate reason, so this test "+
			"is not proving what it claims: %v", err)
	}
}

// TestComposedCloudClientStillReachesAnAllowedEndpoint pins the other
// direction: composition must not break the product while enforcement is off,
// which is the state it ships in.
func TestComposedCloudClientStillReachesAnAllowedEndpoint(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[]}`))
	}))
	defer srv.Close()

	c := NewOpenRouterClient("k").WithBaseURL(srv.URL)
	if _, err := c.ListModels(context.Background()); err != nil {
		t.Fatalf("composition broke ordinary cloud egress with enforcement off: %v", err)
	}
}
