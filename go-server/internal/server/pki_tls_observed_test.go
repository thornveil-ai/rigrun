// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"crypto/tls"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// P0-51. GET /v1/admin/security/pki hardcoded `TLSVersion: "TLS 1.3"` into its
// response without ever looking at the connection, on a server whose every
// constant and config default is TLS 1.2. The product REPORTED a floor it did
// not enforce.
//
// These tests drive a real TLS handshake and compare the reported string to the
// version the client observed being negotiated. The decisive property is that
// the SAME handler is exercised at two DIFFERENT negotiated versions: any
// implementation that returns a literal -- 1.2 or 1.3, honest-sounding or not
// -- fails one of the two subtests. Only reading r.TLS passes both.

// pkiOverTLS serves the PKI status handler over a real TLS listener pinned to
// the given version, performs a real handshake, and returns the decoded
// response alongside the version the CLIENT saw negotiated.
func pkiOverTLS(t *testing.T, version uint16) (PkiStatus, uint16) {
	t.Helper()

	s := NewServer(0)
	ts := httptest.NewUnstartedServer(http.HandlerFunc(s.handleGetPkiStatus))
	// Pin both ends of the range so the negotiated version is deterministic
	// rather than whatever the Go default happens to prefer this release.
	ts.TLS = &tls.Config{MinVersion: version, MaxVersion: version}
	ts.StartTLS()
	defer ts.Close()

	client := ts.Client()
	tr, ok := client.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("httptest client transport is %T, want *http.Transport", client.Transport)
	}
	tr.TLSClientConfig.MinVersion = version
	tr.TLSClientConfig.MaxVersion = version

	resp, err := client.Get(ts.URL)
	if err != nil {
		t.Fatalf("GET %s over TLS %s: %v", ts.URL, tls.VersionName(version), err)
	}
	defer resp.Body.Close()

	if resp.TLS == nil {
		t.Fatalf("the httptest TLS server served a non-TLS connection; this test would be vacuous")
	}
	if resp.TLS.Version != version {
		t.Fatalf("negotiated %s, wanted the handshake pinned to %s -- the test setup, not the handler, is wrong",
			tls.VersionName(resp.TLS.Version), tls.VersionName(version))
	}

	var got PkiStatus
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
		t.Fatalf("decoding PkiStatus: %v", err)
	}
	return got, resp.TLS.Version
}

// TestPkiStatusReportsTheNegotiatedTLSVersion is the assertion P0-51 asks for.
// Reintroducing any literal breaks it: "TLS 1.3" fails the 1.2 case, "TLS 1.2"
// fails the 1.3 case.
func TestPkiStatusReportsTheNegotiatedTLSVersion(t *testing.T) {
	for _, version := range []uint16{tls.VersionTLS12, tls.VersionTLS13} {
		t.Run(tls.VersionName(version), func(t *testing.T) {
			got, negotiated := pkiOverTLS(t, version)
			want := tls.VersionName(negotiated)
			if got.TLSVersion != want {
				t.Errorf("tls_version = %q, but the connection actually negotiated %q.\n"+
					"The handler is reporting a value it did not observe -- this is exactly the P0-51 defect.",
					got.TLSVersion, want)
			}
		})
	}
}

// TestPkiStatusDoesNotClaimTLSOverPlaintext covers the honest-on-nil half. The
// shipped default binds plaintext, so this is the response most operators
// actually receive; before P0-51 it claimed "TLS 1.3" on a connection with no
// TLS at all.
func TestPkiStatusDoesNotClaimTLSOverPlaintext(t *testing.T) {
	s := NewServer(0)
	ts := httptest.NewServer(http.HandlerFunc(s.handleGetPkiStatus))
	defer ts.Close()

	resp, err := ts.Client().Get(ts.URL)
	if err != nil {
		t.Fatalf("GET %s: %v", ts.URL, err)
	}
	defer resp.Body.Close()
	if resp.TLS != nil {
		t.Fatalf("httptest.NewServer served TLS; this test would be vacuous")
	}

	var got PkiStatus
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
		t.Fatalf("decoding PkiStatus: %v", err)
	}

	// No TLS was negotiated, so no TLS version may be named.
	for _, forbidden := range []string{"TLS 1.0", "TLS 1.1", "TLS 1.2", "TLS 1.3", "TLSv1"} {
		if strings.Contains(got.TLSVersion, forbidden) {
			t.Errorf("tls_version = %q on a plaintext connection: the response names %s "+
				"when no TLS handshake occurred at all", got.TLSVersion, forbidden)
		}
	}
	if got.TLSVersion == "" {
		t.Error("tls_version is empty; it should say plainly that the connection was not TLS")
	}
}

// TestPkiStatusMinVersionTracksTheConstant keeps the advertised floor tied to
// the constant that enforces it. A literal here would drift the same way
// TLSVersion did.
func TestPkiStatusMinVersionTracksTheConstant(t *testing.T) {
	got, _ := pkiOverTLS(t, tls.VersionTLS12)
	want := tls.VersionName(security.MinTLSVersion)
	if got.TLSMinVersion != want {
		t.Errorf("tls_min_version = %q, want %q (security.MinTLSVersion)", got.TLSMinVersion, want)
	}
	if got.TLSMinVersion == "" {
		t.Error("tls_min_version is empty; the configured floor must be published alongside the observed version")
	}
}

// TestPkiStatusSchemaMatchesTheHandler pins the published contract to the
// struct, following the P3-16 precedent in openapi_contract_test.go.
//
// P0-51. components.schemas.PkiStatus described a response this handler has
// never sent: it REQUIRED cipher_suite, certificate_expiry and
// key_rotation_due -- none of which handleGetPkiStatus emits -- while omitting
// enabled, cert_valid and cert_expiry, which it does. Its tls_version example
// was TLSv1.3, which is not a value the handler can now produce at all
// (tls.VersionName renders "TLS 1.3"). A schema nobody checks drifts into
// fiction; this makes the drift a test failure.
func TestPkiStatusSchemaMatchesTheHandler(t *testing.T) {
	t.Parallel()

	got := specSchemaProperties(t, "PkiStatus")
	want := structJSONFields(t, PkiStatus{})
	if !reflect.DeepEqual(got, want) {
		t.Errorf("components.schemas.PkiStatus does not describe PkiStatus.\n  spec:    %v\n  handler: %v", got, want)
	}
}
