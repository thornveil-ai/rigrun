// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// P0-9. Gate POST /v1/codegen/execute.
//
// The route was registered with a bare s.router.HandleFunc, so it inherited
// authentication from the middleware chain and nothing else. Any authenticated
// principal could execute arbitrary Python — including an API key minted with
// scopes ["read"], since JWTAuthMiddleware turns a key's scopes into the
// claims' Perms and role "user". The adjacent POST /v1/tools/{name}/execute
// route, which reaches the SAME capability through the code_interpreter
// builtin, was already behind RequireScopeOrAdmin("tools").
//
// This test goes through the real router and the real middleware chain over a
// real socket. Asserting on RequireScopeOrAdmin directly would prove the
// middleware works, which was never in doubt; the defect was that it was not
// attached to this route.

type codegenScopeRig struct {
	ts *httptest.Server

	// unscoped is a non-admin session with no "tools" scope: an ordinary user,
	// or an API key minted with read/write only.
	unscoped string
	// scoped is the same non-admin user holding "tools".
	scoped string
	// admin is the posture of the auto-provisioned local-owner the desktop
	// signs in as: role admin, perms read/write/admin, no "tools".
	admin string
}

func newCodegenScopeRig(t *testing.T) *codegenScopeRig {
	t.Helper()

	// Keeps the host executor from resolving an interpreter out of PATH; the
	// only code any of these requests carries is an inert print.
	t.Setenv("PATH", "")

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-codegen-scope-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}

	fileStore, err := files.NewFileMetadataStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewFileMetadataStore: %v", err)
	}

	sandboxMgr := sandbox.NewManager(sandbox.DefaultManagerConfig())
	t.Cleanup(sandboxMgr.Cleanup)

	s := NewServerWithConfig(0, ServerConfig{
		JWTService:      jwtSvc,
		SandboxManager:  sandboxMgr,
		FileStore:       fileStore,
		FileStoragePath: t.TempDir(),
	})

	handler, err := s.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}
	if s.rateLimiter != nil {
		t.Cleanup(s.rateLimiter.Stop)
	}
	if s.authMode() != authModeJWT {
		t.Fatalf("rig must run with JWT auth enabled, got auth_mode=%d", s.authMode())
	}

	mint := func(role string, perms []string) string {
		tok, err := jwtSvc.GenerateAccessToken(
			"codegen-scope-subject", role, perms, "session-under-test", false, "device-under-test")
		if err != nil {
			t.Fatalf("GenerateAccessToken: %v", err)
		}
		return tok
	}

	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	return &codegenScopeRig{
		ts:       ts,
		unscoped: mint("user", []string{"read", "write"}),
		scoped:   mint("user", []string{"read", "write", "tools"}),
		admin:    mint("admin", []string{"read", "write", "admin"}),
	}
}

func (rig *codegenScopeRig) post(t *testing.T, bearer string) (int, string) {
	t.Helper()

	body := `{"code":` + mustJSONString(probeCode) + `,"timeout":5}`
	req, err := http.NewRequest(http.MethodPost, rig.ts.URL+"/v1/codegen/execute", bytes.NewBufferString(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Classification", "UNCLASSIFIED")

	client := rig.ts.Client()
	client.Timeout = 30 * time.Second
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/codegen/execute: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return resp.StatusCode, string(raw)
}

// TestCodegenExecuteRequiresToolsScope is the ledger item: a caller without the
// scope is refused, one with it succeeds.
func TestCodegenExecuteRequiresToolsScope(t *testing.T) {
	rig := newCodegenScopeRig(t)
	t.Setenv(hostExecutionEnv, "unclassified")

	t.Run("unauthenticated is 401", func(t *testing.T) {
		// Establishes that "403 for the unscoped caller" is a scope decision
		// and not the whole route being unreachable.
		if status, body := rig.post(t, ""); status != http.StatusUnauthorized {
			t.Fatalf("expected 401 without credentials, got %d; body: %s", status, body)
		}
	})

	t.Run("authenticated without the tools scope is 403", func(t *testing.T) {
		status, body := rig.post(t, rig.unscoped)
		if status != http.StatusForbidden {
			t.Fatalf("a caller holding only read/write executed arbitrary code: status %d, body %s", status, body)
		}

		var problem struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal([]byte(body), &problem); err != nil {
			t.Fatalf("decode problem %q: %v", body, err)
		}
		// Must be the SCOPE refusal, not P0-6's classification refusal — those
		// are different controls and a test that accepted either would pass
		// with the route ungated.
		if problem.Type != "urn:rigrun:error:authorization:insufficient_scope" {
			t.Fatalf("expected an insufficient_scope problem, got %q; body: %s", problem.Type, body)
		}
	})

	t.Run("the tools scope succeeds", func(t *testing.T) {
		status, body := rig.post(t, rig.scoped)
		if status != http.StatusOK {
			t.Fatalf("a caller holding the tools scope was refused: status %d, body %s", status, body)
		}
	})

	// The shipping desktop signs in as an admin with perms read/write/admin and
	// no "tools" scope. RequireScopeOrAdmin lets it through, matching the
	// adjacent tool-execute route. Asserted so the choice is visible rather
	// than accidental: if this route is ever tightened to a strict
	// RequireScope, this test says out loud what breaks.
	t.Run("admin passes without holding the scope", func(t *testing.T) {
		status, body := rig.post(t, rig.admin)
		if status != http.StatusOK {
			t.Fatalf("the local-owner posture must keep working: status %d, body %s", status, body)
		}
	})
}
