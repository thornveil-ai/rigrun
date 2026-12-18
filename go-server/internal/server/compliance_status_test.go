// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"crypto/tls"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// complianceResponse mirrors the wire format rather than reusing
// ComplianceStatus, so these tests assert on the JSON a federal evaluator
// actually receives. Reusing the handler's own struct would let a field that
// silently stopped being serialized still pass.
type complianceResponse struct {
	Level       string     `json:"level"`
	TargetLevel string     `json:"target_level"`
	Compliant   bool       `json:"compliant"`
	CheckedAt   time.Time  `json:"checked_at"`
	LastAudit   *time.Time `json:"last_audit"`
	Controls    []struct {
		ID       string `json:"id"`
		Name     string `json:"name"`
		Enforced bool   `json:"enforced"`
		Detail   string `json:"detail"`
	} `json:"controls"`
	Issues       []string `json:"issues"`
	Capabilities []string `json:"capabilities"`
}

// getCompliance drives GET /v1/admin/security/compliance over HTTP through the
// server's real router — including the adminScope gate — and decodes the body.
// handler is a seam so a test can put middleware in front of the router;
// mutate is a seam for altering the request (e.g. giving it a TLS state).
func getCompliance(t *testing.T, handler http.Handler, mutate func(*http.Request)) complianceResponse {
	t.Helper()

	req := httptest.NewRequest(http.MethodGet, "/v1/admin/security/compliance", nil)
	req = req.WithContext(httputil.WithClaims(req.Context(), &auth.RigRunClaims{
		Role:  "admin",
		Perms: []string{"admin"},
	}))
	if mutate != nil {
		mutate(req)
	}

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("compliance endpoint returned %d; body: %s", rec.Code, rec.Body.String())
	}

	var got complianceResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decoding compliance response: %v; body: %s", err, rec.Body.String())
	}
	return got
}

// controlNames lists what the response did report, so a failure message can
// show the gap instead of just naming what was missing.
func controlNames(resp complianceResponse) []string {
	names := make([]string, 0, len(resp.Controls))
	for _, c := range resp.Controls {
		names = append(names, c.Name)
	}
	return names
}

// control returns one control's verdict, failing if the response omits it
// entirely. An unreported control is a silent pass, which is the failure mode
// this whole endpoint exists to avoid.
func control(t *testing.T, resp complianceResponse, name string) (bool, string) {
	t.Helper()
	for _, c := range resp.Controls {
		if c.Name == name {
			return c.Enforced, c.Detail
		}
	}
	t.Fatalf("response reports no control named %q; it reported: %v", name, controlNames(resp))
	return false, ""
}

func contains(haystack []string, needle string) bool {
	for _, s := range haystack {
		if s == needle {
			return true
		}
	}
	return false
}

// issueNames the "name: detail" issue lines with their details stripped, so a
// test can check which controls were named without pinning the prose.
func issueNames(resp complianceResponse) []string {
	names := make([]string, 0, len(resp.Issues))
	for _, issue := range resp.Issues {
		name, _, found := strings.Cut(issue, ":")
		if !found {
			names = append(names, issue)
			continue
		}
		names = append(names, name)
	}
	return names
}

// unconfiguredEncryption pins the global encryption manager to one holding no
// cipher, so this suite asserts against a server where encryption at rest is
// genuinely unconfigured rather than against whichever key happens to exist on
// the machine running the tests.
//
// GlobalEncryptionManager() must be called before the Set: construction is
// guarded by a sync.Once that would otherwise fire on the next read and
// overwrite what SetGlobalEncryptionManager installed.
func unconfiguredEncryption(t *testing.T) {
	t.Helper()
	previous := security.GlobalEncryptionManager()
	security.SetGlobalEncryptionManager(&security.EncryptionManager{})
	t.Cleanup(func() { security.SetGlobalEncryptionManager(previous) })
}

// A bare server — plaintext HTTP, no encryption key, no session manager, no
// RBAC engine, no auth routes mounted — must report NON-compliant and name
// every control it cannot enforce.
//
// This is the regression for an endpoint that returned Level "IL5" with
// Compliant computed from three nil checks, and advertised RBAC, lockout
// protection and secure headers on a server enforcing none of them.
func TestComplianceStatusReportsNonCompliantOnAnUnhardenedServer(t *testing.T) {
	unconfiguredEncryption(t)

	s := NewServer(0)
	got := getCompliance(t, s.router, nil)

	if got.Compliant {
		t.Error("a server with no TLS, no encryption key, no session manager and no RBAC reported compliant")
	}

	// The level must follow the evidence. "IL5" alongside a list of
	// unenforced controls is the precise claim this endpoint used to make.
	if got.Level == "IL5" {
		t.Errorf("level reported %q while %d controls are unenforced: %v",
			got.Level, len(got.Issues), got.Issues)
	}
	if got.TargetLevel != "IL5" {
		t.Errorf("target_level = %q, want %q — the aspiration should stay visible and separate from the verdict",
			got.TargetLevel, "IL5")
	}

	if len(got.Controls) == 0 {
		t.Fatal("response carries no per-control breakdown, so no reader can tell which controls were checked")
	}

	// Each of these is unenforceable on this server and must be named as
	// such: reported in controls with enforced=false, listed in issues, and
	// absent from capabilities.
	unenforceable := []string{
		"transport-encryption",
		"encryption-at-rest",
		"session-timeout",
		"multi-factor-authentication",
		"role-based-access-control",
		"rate-limiting",
		"lockout-protection",
		"secure-headers",
	}

	named := issueNames(got)
	for _, name := range unenforceable {
		enforced, detail := control(t, got, name)
		if enforced {
			t.Errorf("control %q reported enforced on a server that does not enforce it (detail: %q)", name, detail)
		}
		if detail == "" {
			t.Errorf("control %q reported unenforced with no detail; a bare denial does not tell an evaluator what is missing", name)
		}
		if !contains(named, name) {
			t.Errorf("control %q is unenforced but is not named in issues; issues named: %v", name, named)
		}
		if contains(got.Capabilities, name) {
			t.Errorf("control %q is unenforced but is advertised as a capability", name)
		}
	}
}

// The TLS verdict must follow the connection the request actually arrived on.
// A control that is hardcoded false is as untrustworthy as one hardcoded true,
// so this pins both directions.
func TestComplianceStatusTLSControlFollowsTheConnection(t *testing.T) {
	s := NewServer(0)

	plain := getCompliance(t, s.router, nil)
	if enforced, detail := control(t, plain, "transport-encryption"); enforced {
		t.Errorf("transport-encryption reported enforced on a plaintext request (detail: %q)", detail)
	}

	overTLS := getCompliance(t, s.router, func(r *http.Request) {
		r.TLS = &tls.ConnectionState{
			Version:     tls.VersionTLS13,
			CipherSuite: tls.TLS_AES_128_GCM_SHA256,
		}
	})
	enforced, detail := control(t, overTLS, "transport-encryption")
	if !enforced {
		t.Errorf("transport-encryption reported unenforced on a TLS request; the check is not reading the connection (detail: %q)", detail)
	}
	if !strings.Contains(detail, "TLS 1.3") {
		t.Errorf("transport-encryption detail = %q, want it to name the negotiated version", detail)
	}
}

// The secure-headers verdict must follow whether the middleware actually ran
// for this request, which is what the prior version asserted unconditionally.
func TestComplianceStatusSecureHeadersControlFollowsTheMiddleware(t *testing.T) {
	s := NewServer(0)

	bare := getCompliance(t, s.router, nil)
	if enforced, detail := control(t, bare, "secure-headers"); enforced {
		t.Errorf("secure-headers reported enforced with no header middleware in front of the router (detail: %q)", detail)
	}

	wrapped := getCompliance(t, SecurityHeadersMiddleware()(s.router), nil)
	if enforced, detail := control(t, wrapped, "secure-headers"); !enforced {
		t.Errorf("secure-headers reported unenforced behind SecurityHeadersMiddleware (detail: %q)", detail)
	}
}

// The AC-12 verdict must follow the session manager, not the session store.
// The prior version tested sessionStore and called that a session timeout; a
// store persists sessions, it does not expire idle ones.
func TestComplianceStatusSessionTimeoutControlFollowsTheManager(t *testing.T) {
	s := NewServer(0)

	before := getCompliance(t, s.router, nil)
	if enforced, detail := control(t, before, "session-timeout"); enforced {
		t.Errorf("session-timeout reported enforced with no session manager installed (detail: %q)", detail)
	}

	s.SetSessionManager(security.NewSessionManager(15 * time.Minute))

	after := getCompliance(t, s.router, nil)
	if enforced, detail := control(t, after, "session-timeout"); !enforced {
		t.Errorf("session-timeout reported unenforced after a session manager was installed (detail: %q)", detail)
	}
}

// last_audit must be an observed fact, not a timestamp minted per request.
// The prior version returned time.Now() and so reported a freshly-completed
// audit on every poll, of an audit that had never been performed.
func TestComplianceStatusLastAuditIsNotMintedPerRequest(t *testing.T) {
	s := NewServer(0)

	first := getCompliance(t, s.router, nil)

	// The two calls must straddle a clock tick. Without this the check is
	// unsound on Windows, whose timer granularity is coarse enough (~15.6ms)
	// that two back-to-back time.Now() calls return the identical instant —
	// a fabricated timestamp then looks perfectly stable. Measured: the
	// unfixed handler returned byte-identical last_audit values on
	// consecutive calls, and this test passed against the very bug it exists
	// to catch until the sleep was added.
	time.Sleep(50 * time.Millisecond)

	second := getCompliance(t, s.router, nil)

	// checked_at is where "now" legitimately belongs, and it must be
	// populated — that separation is what keeps last_audit honest.
	if first.CheckedAt.IsZero() {
		t.Error("checked_at is absent, so a reader cannot tell when the assessment ran or distinguish it from last_audit")
	}

	switch {
	case first.LastAudit == nil && second.LastAudit == nil:
		// No readable audit log: omitting the field is the honest answer.
	case first.LastAudit == nil || second.LastAudit == nil:
		t.Errorf("last_audit appeared or vanished between two consecutive calls: %v then %v",
			first.LastAudit, second.LastAudit)
	case !first.LastAudit.Equal(*second.LastAudit):
		t.Errorf("last_audit advanced from %v to %v across two calls with no audit activity between them; it is being generated per request, not observed",
			first.LastAudit, second.LastAudit)
	}
}
