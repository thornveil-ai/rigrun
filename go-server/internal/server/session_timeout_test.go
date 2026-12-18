// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// P0-7. SessionTimeoutMiddleware was written, tested at the unit level, and
// applied behind `if s.sessionManager != nil` — a field nothing ever set. No
// session could expire, and /v1/admin/security/compliance still listed
// session-timeout among the enforced controls.
//
// This test therefore refuses to call the middleware, the registry, or
// installSessionManager directly. It stands up the server's own middleware
// chain (buildHandler — the same one Start binds), talks to it over a real
// socket with a real signed token, and reads the status codes that came back.
// Calling the helper would reproduce the exact defect being repaired.

// sessionComplianceView is the slice of the compliance JSON this test needs.
// Declared here rather than borrowed from compliance_status_test.go so the two
// files can be edited independently.
type sessionComplianceView struct {
	Controls []struct {
		ID       string `json:"id"`
		Name     string `json:"name"`
		Enforced bool   `json:"enforced"`
		Detail   string `json:"detail"`
	} `json:"controls"`
}

// sessionTestWindow is the idle window these tests configure. It is a real,
// accepted configuration value (the IL5 floor), NOT a test-only shortcut.
const sessionTestWindow = 15 * time.Minute

// newSessionTestServer returns a server with authentication enabled, its real
// middleware chain bound to a live listener, and a signed admin token whose
// "sid" claim is sessionID.
func newSessionTestServer(t *testing.T, sessionID string) (*Server, *httptest.Server, string) {
	t.Helper()

	// The window is injected through the documented configuration surface, so
	// what the test enforces is what an operator would get.
	t.Setenv(sessionWindowEnv, "15m")

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-session-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}

	s := NewServerWithConfig(0, ServerConfig{JWTService: jwtSvc})

	// nil is how this codebase spells "authentication is expected" — see
	// applyAuthMiddleware and TestAuthFailsClosedWithoutJWT. NewServer installs
	// NoAuthConfig(), whose Enabled:false the auth switch reads as
	// -no-auth; see the note in the report about that default.
	s.auth = nil

	handler, err := s.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}
	if s.rateLimiter != nil {
		t.Cleanup(s.rateLimiter.Stop)
	}

	token, err := jwtSvc.GenerateAccessToken("user-under-test", "admin",
		[]string{"read", "write", "admin"}, sessionID, true, "device-under-test")
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}

	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	return s, ts, token
}

// callCompliance performs one authenticated request over the wire. The
// compliance endpoint is used as the protected route because it is behind the
// admin scope gate and needs no model backend — and because its own AC-12
// verdict is part of what this test has to prove.
func callCompliance(t *testing.T, ts *httptest.Server, token string) *http.Response {
	t.Helper()

	req, err := http.NewRequest(http.MethodGet, ts.URL+"/v1/admin/security/compliance", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)

	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	return resp
}

// idleSession backdates the session's last-activity stamp, which is the input
// the AC-12 rule reads (security.SessionManager.IsExpired compares
// time.Since(LastActivity) against the configured window).
//
// This is how the test avoids sleeping. The window itself cannot be shortened
// below five minutes — security.NewSessionManager clamps it, and the
// configuration surface refuses anything under fifteen — so "wait for the
// window" is not available at test speed. Moving the clock backwards is the
// same arithmetic the enforcement path performs, with none of the waiting: it
// asserts the configured window, not a fabricated one.
func idleSession(t *testing.T, s *Server, sessionID string, idle time.Duration) {
	t.Helper()

	// Deliberately not fatal. When the wiring is absent there is no session to
	// age, and the run should carry on to the assertion that names the real
	// defect — an idle session being served — rather than stopping here.
	if s.sessions == nil {
		t.Error("no session registry on the server: AC-12 enforcement was never wired into the chain")
		return
	}

	s.sessions.mu.Lock()
	defer s.sessions.mu.Unlock()

	entry, ok := s.sessions.entries[sessionID]
	if !ok {
		t.Errorf("session %q was never registered; the middleware did not see the request", sessionID)
		return
	}
	sess := entry.mgr.GetSession()
	if sess == nil {
		t.Fatalf("session %q has no underlying session object", sessionID)
	}
	sess.LastActivity = sess.LastActivity.Add(-idle)
}

func TestIdleSessionIsRejectedThroughTheHTTPPath(t *testing.T) {
	const sessionID = "sid-under-test"
	s, ts, token := newSessionTestServer(t, sessionID)

	// 1. A fresh session is admitted, and the response describes it.
	resp := callCompliance(t, ts, token)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("first request on a fresh session = %d, want 200", resp.StatusCode)
	}
	if got := resp.Header.Get("X-Session-Id"); got != sessionID {
		t.Errorf("X-Session-Id = %q, want %q", got, sessionID)
	}
	if got := resp.Header.Get("X-Session-State"); got != security.SessionActive.String() {
		t.Errorf("X-Session-State = %q, want ACTIVE", got)
	}
	if got, want := resp.Header.Get("X-Session-Timeout-Max"), strconv.Itoa(int(sessionTestWindow.Seconds())); got != want {
		t.Errorf("X-Session-Timeout-Max = %q, want %q — the enforced window is not the configured one", got, want)
	}

	// The same response proves AC-12 now computes as enforced, on the endpoint
	// a federal evaluator reads.
	var view sessionComplianceView
	if err := json.NewDecoder(resp.Body).Decode(&view); err != nil {
		t.Fatalf("decoding compliance response: %v", err)
	}
	var found bool
	for _, c := range view.Controls {
		if c.Name != "session-timeout" {
			continue
		}
		found = true
		if !c.Enforced {
			t.Errorf("AC-12 reports unenforced while the middleware is in the chain (detail: %q)", c.Detail)
		}
		if c.Detail == "" {
			t.Error("AC-12 reports enforced with no evidence")
		}
	}
	if !found {
		t.Fatal("no session-timeout control in the compliance response")
	}

	// 2. Activity inside the window keeps the session alive — otherwise a test
	// that only ever sees 401 would pass against a server that rejects
	// everything.
	idleSession(t, s, sessionID, sessionTestWindow/2)
	if resp := callCompliance(t, ts, token); resp.StatusCode != http.StatusOK {
		t.Fatalf("request after %s of idleness = %d, want 200 (still inside the %s window)",
			sessionTestWindow/2, resp.StatusCode, sessionTestWindow)
	}

	// 3. Past the window, the request is rejected.
	idleSession(t, s, sessionID, sessionTestWindow+time.Second)
	expired := callCompliance(t, ts, token)
	if expired.StatusCode != http.StatusUnauthorized {
		t.Fatalf("request after %s of idleness = %d, want 401 — the idle session was served",
			sessionTestWindow+time.Second, expired.StatusCode)
	}
	if got := expired.Header.Get("X-Session-State"); got != security.SessionExpired.String() {
		t.Errorf("X-Session-State on the rejection = %q, want EXPIRED", got)
	}

	// 4. Termination is permanent for that session id. A single 401 followed by
	// business as usual would make the timeout a speed bump rather than a
	// termination: the client must authenticate again, which mints a new sid.
	if again := callCompliance(t, ts, token); again.StatusCode != http.StatusUnauthorized {
		t.Errorf("the same token was readmitted after termination: %d — AC-12 is not being enforced, only delayed",
			again.StatusCode)
	}
}

// With -no-auth there is no login event, so there is no session to terminate.
// The honest report is "unenforced" — the failure this ledger exists to stop is
// a control that claims more than the deployment does.
func TestNoAuthReportsSessionTimeoutUnenforced(t *testing.T) {
	t.Setenv(sessionWindowEnv, "15m")

	s := NewServerWithConfig(0, ServerConfig{Auth: &AuthConfig{Enabled: false}})
	handler, err := s.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}
	if s.rateLimiter != nil {
		t.Cleanup(s.rateLimiter.Stop)
	}
	if s.sessionManager != nil {
		t.Error("a session manager was installed in -no-auth mode, where nothing can start a session")
	}

	if s.sessions != nil {
		t.Error("a session registry was built in -no-auth mode, where the synthetic dev claims carry no session id")
	}

	// AC-12 reads s.sessionManager, so a nil manager is what makes the control
	// report unenforced — the enforced direction is proven over HTTP by
	// TestIdleSessionIsRejectedThroughTheHTTPPath.
	//
	// The HTTP assertion here is the other half: -no-auth requests must not be
	// session-gated. A 401 with session headers would mean the gate went in
	// anyway and bricked the dev posture.
	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	// The probe is GET /v1/models, not an admin route. It used to be
	// /v1/admin/security/compliance, which worked only while a -no-auth
	// request carried Role: "admin" and its scope gate therefore never fired.
	// Now that -no-auth means unauthenticated (P0-76), that route answers 401
	// from the SCOPE gate, and "not 401" would stop being evidence about the
	// SESSION gate — the test would fail for a reason it is not about. An
	// ungated route keeps the assertion pointed at the thing it is asserting.
	req, err := http.NewRequest(http.MethodGet, ts.URL+"/v1/models", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode == http.StatusUnauthorized {
		t.Errorf("a -no-auth request was rejected with 401 (session state %q); session enforcement must not engage without a login",
			resp.Header.Get("X-Session-State"))
	}
	if got := resp.Header.Get("X-Session-State"); got != "" {
		t.Errorf("X-Session-State = %q in -no-auth mode, want no session headers at all", got)
	}
}

// The window is configuration, not a constant compiled into the binary.
func TestSessionWindowComesFromConfiguration(t *testing.T) {
	t.Run("env override accepts a duration", func(t *testing.T) {
		t.Setenv(sessionWindowEnv, "20m")
		window, source, err := resolveSessionWindow()
		if err != nil {
			t.Fatalf("resolveSessionWindow: %v", err)
		}
		if window != 20*time.Minute {
			t.Errorf("window = %s, want 20m", window)
		}
		if source != sessionWindowEnv {
			t.Errorf("source = %q, want %q", source, sessionWindowEnv)
		}
	})

	t.Run("env override accepts bare seconds, matching the TOML key", func(t *testing.T) {
		t.Setenv(sessionWindowEnv, "900")
		window, _, err := resolveSessionWindow()
		if err != nil {
			t.Fatalf("resolveSessionWindow: %v", err)
		}
		if window != 15*time.Minute {
			t.Errorf("window = %s, want 15m", window)
		}
	})

	// Out of range is refused, never clamped: silently enforcing 30 minutes for
	// an operator who asked for 2 hours is the same class of dishonesty as
	// reporting a control that is not on.
	for _, raw := range []string{"2h", "60", "0", "nonsense"} {
		t.Run("refuses "+raw, func(t *testing.T) {
			t.Setenv(sessionWindowEnv, raw)
			if window, _, err := resolveSessionWindow(); err == nil {
				t.Errorf("%s=%q was accepted as %s, want an error", sessionWindowEnv, raw, window)
			}
		})
	}

	t.Run("zero configuration yields the shipped default", func(t *testing.T) {
		t.Setenv(sessionWindowEnv, "")
		// Point the config loader at an empty home so no developer's own
		// ~/.rigrun/config.toml decides the outcome.
		home := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("USERPROFILE", home)

		window, source, err := resolveSessionWindow()
		if err != nil {
			t.Fatalf("a server with no configuration file must still have a session window: %v", err)
		}
		if err := validateSessionWindow(window); err != nil {
			t.Errorf("default window %s is not a valid one: %v", window, err)
		}
		if source != "security.session_timeout_secs" {
			t.Errorf("source = %q, want the TOML key", source)
		}
	})
}
