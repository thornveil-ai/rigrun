// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

// P3-191 — the pre-flight validates the endpoint actually being dialled.
//
// ValidateCertificate built `host + ":443"` unconditionally, so a caller that
// passed an address with a port had it silently discarded. There was no live
// defect, because OpenRouter is 443; there was a test that could never pass.
// 34B's P0-88 positive control pointed the SC-17 pre-flight at an httptest TLS
// server on an ephemeral port, the pre-flight dialled :443, and the AC-4 harness
// now disables SC-17 with the reason written down.
//
// A TLS httptest server IS an endpoint on a non-443 port, which makes it exactly
// the case. Its certificate is self-signed, so validation fails either way —
// what changes is HOW. Reaching the right port produces a certificate-
// verification failure, which only happens after a handshake; dialling :443
// produces a connection error, which is a report about an endpoint nobody asked
// about. Revert normalizeHostPort and this fails with the second.
func TestValidateCertificateHandshakesOnTheGivenPort(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	if u.Port() == "" || u.Port() == "443" {
		t.Fatalf("the fixture must serve on a non-443 port; got %s", srv.URL)
	}

	pm := NewPKIManager()
	_, err = pm.ValidateCertificate(u.Host)
	if err == nil {
		t.Fatal("a self-signed fixture certificate verified against the system roots")
	}
	got := err.Error()
	if !strings.Contains(got, "x509") && !strings.Contains(got, "certificate") {
		t.Fatalf("no TLS handshake reached %s — the pre-flight went somewhere else: %v", u.Host, err)
	}
	if strings.Contains(got, ":443") {
		t.Fatalf("the pre-flight dialled :443 for an endpoint on %s: %v", u.Port(), err)
	}
}

// The address it dials and the name it matches pins against are separate things.
//
// Both were the same string before, which is why the port could be dropped
// without anything noticing: there was only one value and :443 was welded to it.
func TestNormalizeHostPort(t *testing.T) {
	for _, tc := range []struct {
		in       string
		wantName string
		wantAddr string
	}{
		// A bare host still defaults to 443 — that default is right, and making
		// it a default rather than an override is the entire fix.
		{"openrouter.ai", "openrouter.ai", "openrouter.ai:443"},
		{"  OpenRouter.AI  ", "openrouter.ai", "openrouter.ai:443"},
		{"example.test:8443", "example.test", "example.test:8443"},
		{"127.0.0.1:64123", "127.0.0.1", "127.0.0.1:64123"},
	} {
		name, addr := normalizeHostPort(tc.in)
		if name != tc.wantName || addr != tc.wantAddr {
			t.Errorf("normalizeHostPort(%q) = (%q, %q), want (%q, %q)",
				tc.in, name, addr, tc.wantName, tc.wantAddr)
		}
	}
	// Two ports on one machine must not share a cache key, or the second
	// endpoint is served the first one's certificate without a packet leaving.
	_, a := normalizeHostPort(net.JoinHostPort("127.0.0.1", "8443"))
	_, b := normalizeHostPort(net.JoinHostPort("127.0.0.1", "9443"))
	if a == b {
		t.Fatalf("two endpoints collapsed to one cache key: %s", a)
	}
}
