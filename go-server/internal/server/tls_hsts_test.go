// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	securefile "github.com/thornveil-ai/rigrun/internal/security/audit"
)

// P0-5. The server sent Strict-Transport-Security on every response while
// Start bound with ListenAndServe and nothing else, so the shipped default --
// plaintext on 127.0.0.1 -- announced a transport guarantee it could not make
// and that no browser would honour anyway.
//
// These tests drive the assembled middleware chain (buildHandler), not
// SecurityHeadersMiddleware in isolation, because the isolated middleware was
// never the thing in doubt.

const hstsHeader = "Strict-Transport-Security"

// chainedHandler returns the handler Start would run.
func chainedHandler(t *testing.T) http.Handler {
	t.Helper()
	s := NewServer(0)
	s.WithAuth(NoAuthConfig())
	h, err := s.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}
	return h
}

// assertSecurityHeadersRan fails if the security-headers middleware is not
// actually in the chain. Without this, "no HSTS header" would also be the
// result of the middleware having been dropped, and the test would pass
// against a server with no security headers at all.
func assertSecurityHeadersRan(t *testing.T, resp *http.Response) {
	t.Helper()
	if got := resp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want \"nosniff\" -- SecurityHeadersMiddleware is not in the chain, so any HSTS assertion here would be vacuous", got)
	}
}

// TestHSTSIsNotSentOverPlaintext is the assertion P0-5 asks for on the default
// deployment: no HSTS when the connection is not TLS.
func TestHSTSIsNotSentOverPlaintext(t *testing.T) {
	ts := httptest.NewServer(chainedHandler(t))
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/health")
	if err != nil {
		t.Fatalf("GET /health: %v", err)
	}
	defer resp.Body.Close()

	assertSecurityHeadersRan(t, resp)

	if resp.TLS != nil {
		t.Fatalf("this test must run over plaintext; got a TLS connection")
	}
	if got := resp.Header.Get(hstsHeader); got != "" {
		t.Errorf("%s = %q over plaintext http://; want it absent. HSTS on a plaintext hop is ignored by browsers and asserts a transport guarantee the listener is not providing", hstsHeader, got)
	}
}

// TestHSTSIsSentOverTLS is the other half: dropping the header on plaintext
// must not have dropped it everywhere.
func TestHSTSIsSentOverTLS(t *testing.T) {
	ts := httptest.NewTLSServer(chainedHandler(t))
	defer ts.Close()

	resp, err := ts.Client().Get(ts.URL + "/health")
	if err != nil {
		t.Fatalf("GET /health over TLS: %v", err)
	}
	defer resp.Body.Close()

	assertSecurityHeadersRan(t, resp)

	if resp.TLS == nil {
		t.Fatalf("expected a TLS connection")
	}
	if got := resp.Header.Get(hstsHeader); got != "max-age=31536000; includeSubDomains" {
		t.Errorf("%s = %q over https://; want \"max-age=31536000; includeSubDomains\"", hstsHeader, got)
	}
}

// TestServerStartServesHTTPSWithZeroConfiguration is the other branch of the
// P0-5 verification -- "either the server serves HTTPS" -- driven through the
// real Server.Start, on a real socket, with nothing configured but RIGRUN_TLS=1.
//
// It verifies the certificate properly (no InsecureSkipVerify) against the
// generated server.crt, which is the claim that matters for the zero-config
// path: the file RigRun writes is one a client can actually trust, not one
// every caller has to be told to ignore.
func TestServerStartServesHTTPSWithZeroConfiguration(t *testing.T) {
	home := t.TempDir()
	// Hermetic home (P1-26): the generated key lands under the temp tree, not
	// the developer's real ~/.rigrun.
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_TLS", "1")
	t.Setenv("RIGRUN_BIND_ADDR", "127.0.0.1")
	t.Setenv("RIGRUN_ROLLING_MEMORY_DISABLE", "1")

	port := freeTCPPort(t)
	s := NewServer(port)
	s.WithAuth(NoAuthConfig())

	started := make(chan error, 1)
	go func() { started <- s.Start() }()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = s.Shutdown(ctx)
		<-started
	})

	certPath := filepath.Join(home, ".rigrun", "tls", "server.crt")
	keyPath := filepath.Join(home, ".rigrun", "tls", "server.key")
	waitForFile(t, certPath)

	// The private key is a secret and must be owner-only, same bar as the
	// audit HMAC key (P0-14/P0-19).
	if err := securefile.VerifyFileSecurity(keyPath); err != nil {
		t.Errorf("generated TLS private key is not owner-only: %v", err)
	}

	pem, err := os.ReadFile(certPath)
	if err != nil {
		t.Fatalf("reading the generated certificate: %v", err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(pem) {
		t.Fatalf("the generated certificate at %s is not parseable PEM", certPath)
	}
	client := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12},
		},
	}

	url := fmt.Sprintf("https://127.0.0.1:%d/health", port)
	resp := getWithRetry(t, client, url)
	defer resp.Body.Close()

	if resp.TLS == nil {
		t.Fatalf("GET %s returned a non-TLS connection", url)
	}
	if resp.TLS.Version < tls.VersionTLS12 {
		t.Errorf("negotiated TLS version %s, want at least 1.2", tls.VersionName(resp.TLS.Version))
	}
	if got := resp.Header.Get(hstsHeader); got != "max-age=31536000; includeSubDomains" {
		t.Errorf("%s = %q on the real TLS listener; want it present", hstsHeader, got)
	}

	// A plaintext client must not be served by the TLS listener.
	plain := &http.Client{Timeout: 5 * time.Second}
	if presp, err := plain.Get(fmt.Sprintf("http://127.0.0.1:%d/health", port)); err == nil {
		body := presp.StatusCode
		presp.Body.Close()
		if body < 400 {
			t.Errorf("plaintext GET against the TLS listener returned %d; want a failure", body)
		}
	}
}

// TestResolveTLSPostureRefusesHalfConfiguredPair guards the fail-closed edge:
// a cert with no key must stop the server rather than silently bind plaintext.
func TestResolveTLSPostureRefusesHalfConfiguredPair(t *testing.T) {
	t.Setenv("RIGRUN_TLS_CERT", filepath.Join(t.TempDir(), "server.crt"))
	t.Setenv("RIGRUN_TLS_KEY", "")
	if _, err := resolveTLSPosture("127.0.0.1"); err == nil {
		t.Fatal("resolveTLSPosture accepted RIGRUN_TLS_CERT with no RIGRUN_TLS_KEY; a half-configured pair must refuse to start, not fall back to plaintext")
	}
}

// TestResolveTLSPostureDefaultsToPlaintext pins the default: nothing set means
// no TLS, which is what makes the HSTS suppression above the honest answer
// rather than a shortcut.
func TestResolveTLSPostureDefaultsToPlaintext(t *testing.T) {
	t.Setenv("RIGRUN_TLS", "")
	t.Setenv("RIGRUN_TLS_CERT", "")
	t.Setenv("RIGRUN_TLS_KEY", "")
	p, err := resolveTLSPosture("127.0.0.1")
	if err != nil {
		t.Fatalf("resolveTLSPosture: %v", err)
	}
	if p.enabled {
		t.Errorf("TLS reported enabled with no configuration: %+v", p)
	}
}

// freeTCPPort returns a loopback port that was free a moment ago.
func freeTCPPort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserving a port: %v", err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	if err := l.Close(); err != nil {
		t.Fatalf("releasing the reserved port: %v", err)
	}
	return port
}

func waitForFile(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("%s never appeared; the server did not provision a certificate", path)
}

func getWithRetry(t *testing.T, client *http.Client, url string) *http.Response {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	var lastErr error
	for time.Now().Before(deadline) {
		resp, err := client.Get(url)
		if err == nil {
			return resp
		}
		lastErr = err
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("GET %s never succeeded: %v", url, lastErr)
	return nil
}
