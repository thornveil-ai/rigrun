// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/server/fileapi"
)

// P0-76: -no-auth must mean "nobody authenticated", not "everybody is admin".
//
// NoAuthDevMiddleware used to construct &auth.RigRunClaims{Role: "admin"} and
// put it in every request's context. httputil.RequireScopeOrAdmin
// short-circuits on claims.Role == "admin", so every scope gate in the product
// passed unconditionally whenever the server ran with -no-auth. The desktop app
// passes -no-auth unconditionally (electron/main/backend-process.ts:566), which
// made every one of those gates an ornament in the shipped product.
//
// These tests drive the real router assembled by setupRoutes() wrapped in the
// real applyAuthMiddleware(), in the exact auth mode -no-auth produces
// (AuthConfig.Enabled == false). No claims are constructed by the test; the
// only claims involved are the ones the product injects for itself.

// noAuthHandler returns the production handler chain for a -no-auth server:
// the real route table (with its real scope middleware) behind the real auth
// middleware selection.
func noAuthHandler(t *testing.T) http.Handler {
	t.Helper()
	s := NewServer(0)
	s.auth = NoAuthConfig() // exactly what cmd/serve does for -no-auth
	if s.authMode() != authModeNone {
		t.Fatalf("auth mode = %d, want authModeNone — test is not exercising the -no-auth path", s.authMode())
	}
	return s.applyAuthMiddleware(s.router)
}

// scopeGatedRoutes are routes the product declares as scope-gated. Every one of
// them must refuse a request that carried no credential.
func TestNoAuthDoesNotConferAdminOnScopedRoutes(t *testing.T) {
	handler := noAuthHandler(t)

	cases := []struct {
		method string
		path   string
		gate   string
	}{
		{http.MethodPost, "/v1/tools/read/execute", `toolScope RequireScopeOrAdmin("tools")`},
		{http.MethodPost, "/v1/tools/approve", `toolScope RequireScopeOrAdmin("tools")`},
		{http.MethodDelete, "/v1/tools/grants", `toolScope RequireScopeOrAdmin("tools") (Wave 30 / 30B)`},
		{http.MethodPost, "/v1/codegen/execute", `toolScope RequireScopeOrAdmin("tools")`},
		{http.MethodPost, "/v1/code/mode", `toolScope RequireScopeOrAdmin("tools")`},
		{http.MethodGet, "/v1/admin/config", `adminScope RequireScope("admin")`},
		{http.MethodGet, "/v1/admin/security/audit", `adminScope RequireScope("admin")`},
		{http.MethodGet, "/stats", `adminScope RequireScope("admin")`},
		{http.MethodGet, "/cache/stats", `adminScope RequireScope("admin")`},
	}

	for _, tc := range cases {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader("{}"))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			if rec.Code == http.StatusUnauthorized || rec.Code == http.StatusForbidden {
				return // the gate refused, which is the point
			}
			t.Fatalf("unauthenticated request reached past %s: status %d\nbody: %s",
				tc.gate, rec.Code, truncateForTest(rec.Body.String()))
		})
	}
}

// The injected identity itself must not claim to be an administrator. This is
// the root cause, checked directly rather than through a route, so it cannot be
// re-introduced by a route change.
func TestNoAuthInjectedClaimsAreNotAdmin(t *testing.T) {
	var gotRole, gotSubject string
	var gotPerms []string
	var sawClaims bool

	inner := http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		if c := ClaimsFromContext(r.Context()); c != nil {
			sawClaims = true
			gotRole = c.Role
			gotPerms = c.Perms
			gotSubject = c.Subject
		}
	})

	s := &Server{auth: NoAuthConfig()}
	s.applyAuthMiddleware(inner).ServeHTTP(
		httptest.NewRecorder(),
		httptest.NewRequest(http.MethodGet, "/v1/anything", nil),
	)

	if sawClaims && gotRole == "admin" {
		t.Fatalf("-no-auth injected Role=%q (subject=%q perms=%v): an unauthenticated request is carrying administrator authority",
			gotRole, gotSubject, gotPerms)
	}
	if len(gotPerms) != 0 {
		t.Errorf("-no-auth injected perms %v: an unauthenticated request must carry no scopes", gotPerms)
	}
}

func truncateForTest(s string) string {
	if len(s) > 300 {
		return s[:300] + "..."
	}
	return s
}

// POST /v1/files is the route the original NoAuthDevMiddleware comment named as
// its justification: "paste-as-attachment uploads hit that 401 and the chat send
// is blocked". It is registered on the same mux from cmd/serve, so it is
// registered the same way here rather than being reasoned about.
//
// It must now refuse under -no-auth. That is the deliberate cost of the fix and
// the reason the desktop has to authenticate instead of passing the flag.
func TestNoAuthCannotUploadFiles(t *testing.T) {
	s := NewServer(0)
	s.auth = NoAuthConfig()
	fileapi.NewServiceWithUploadPolicy(nil, t.TempDir(), fileapi.UploadPolicy{}).RegisterRoutes(s.Mux())

	handler := s.applyAuthMiddleware(s.router)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/v1/files", strings.NewReader("{}"))
	req.Header.Set("Content-Type", "application/json")
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("POST /v1/files under -no-auth = %d, want 401\nbody: %s",
			rec.Code, truncateForTest(rec.Body.String()))
	}
}
