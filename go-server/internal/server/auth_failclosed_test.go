package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// P0-3: a server that cannot authenticate must serve nothing, not everything.
//
// The auth middleware selection used to be:
//
//	if s.jwtService != nil && (s.auth == nil || s.auth.Enabled) { JWT } else { NoAuthDev }
//
// and NoAuthDevMiddleware injects Role: "admin" into every request. A nil
// jwtService is not only what -no-auth produces — it is also what you get when
// RSA key generation fails, because cmd/serve logged a warning and continued.
// So a key-generation error silently turned the server into an unauthenticated
// admin API, on whatever address it was bound to, and the -no-auth loopback
// guardrail did not fire because that guard is tied to the FLAG rather than to
// the outcome.
//
// "Broken" and "unrestricted" were the same state. They must not be.
func TestAuthFailsClosedWithoutJWT(t *testing.T) {
	// Auth expected (s.auth nil means enabled), JWT unavailable — the exact
	// state a key-generation failure produces.
	s := &Server{}
	inner := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("reached the application"))
	})

	handler := s.applyAuthMiddleware(inner)

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/anything", nil))

	if rec.Code == http.StatusOK {
		t.Fatalf("an unauthenticated request reached the application with no JWT service: %d %s",
			rec.Code, rec.Body.String())
	}
	if rec.Code != http.StatusServiceUnavailable {
		t.Errorf("status = %d, want 503 (the client is not at fault; authentication is)", rec.Code)
	}
	if body := rec.Body.String(); body == "" {
		t.Error("refused with no explanation")
	}
}

// The deliberate case still works: -no-auth is a choice an operator can make,
// and cmd/serve already refuses it on a non-loopback bind.
func TestNoAuthFlagStillPermitted(t *testing.T) {
	s := &Server{auth: &AuthConfig{Enabled: false}}
	inner := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	rec := httptest.NewRecorder()
	s.applyAuthMiddleware(inner).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/anything", nil))
	if rec.Code != http.StatusOK {
		t.Errorf("-no-auth was refused: %d — the flag must keep working", rec.Code)
	}
}
