// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// P0-6. Host code execution must respect classification.
//
// The container path refused SECRET inside CreateSandbox. The host path did
// not exist as far as classification was concerned: handleCodegenExecute
// checked mgr.IsAvailable(), and when Docker was missing it called
// executeCodegenViaHost, which never consulted the classification and never
// called sandbox.ValidateCode. On this machine `docker info` fails, so
// SANDBOX_MANAGER logs docker_available=false on every start and that host
// path is the ONLY path codegen ever takes.
//
// This test therefore refuses to call ValidateCode, AuthorizeHostExecution or
// the handler directly. It stands up the server's own middleware chain
// (buildHandler — the same one Start binds), registers the route through
// setupRoutes, and POSTs to /v1/codegen/execute over a real socket with an
// X-Classification header, which is exactly the ledger's verification.
//
// Docker unavailability is made deterministic rather than assumed: the rig
// clears PATH before constructing the real sandbox.Manager, so `docker info`
// cannot resolve on any machine, including one where Docker is running. The
// rig then asserts IsAvailable() is false, because a test that silently took
// the container path would prove nothing about the fallback.

type codegenRig struct {
	ts  *httptest.Server
	jwt string
}

// newCodegenRig builds a server with a REAL sandbox manager that genuinely
// cannot reach Docker.
func newCodegenRig(t *testing.T) *codegenRig {
	t.Helper()

	// Empty PATH: `docker` cannot be resolved, so pingDocker fails and the
	// manager reports unavailable on every machine. It also means the host
	// python executor cannot resolve an interpreter from PATH, which is a
	// second layer of assurance that this test never runs anything.
	t.Setenv("PATH", "")

	mgr := sandbox.NewManager(sandbox.DefaultManagerConfig())
	t.Cleanup(mgr.Cleanup)
	if mgr.IsAvailable() {
		t.Fatalf("rig invariant broken: the sandbox must be unavailable for this test to exercise the host path")
	}

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-codegen-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}

	fileStore, err := files.NewFileMetadataStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewFileMetadataStore: %v", err)
	}

	s := NewServerWithConfig(0, ServerConfig{
		JWTService:      jwtSvc,
		SandboxManager:  mgr,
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

	// An admin holding the tools scope: the posture of a caller who is allowed
	// through P0-9's gate, so any refusal this test sees is a classification
	// decision and not a scope decision.
	token, err := jwtSvc.GenerateAccessToken(
		"codegen-owner", "admin", []string{"read", "write", "admin", "tools"},
		"session-under-test", false, "device-under-test",
	)
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}

	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	return &codegenRig{ts: ts, jwt: token}
}

// probeCode is deliberately inert. It is never expected to run in the cases
// that matter, and if a regression let it run it would print one line.
const probeCode = `print("rigrun-p0-6-probe")`

// post sends one codegen request with the given classification header.
func (rig *codegenRig) post(t *testing.T, classification string) (int, string) {
	t.Helper()

	body := `{"code":` + mustJSONString(probeCode) + `,"timeout":5}`
	req, err := http.NewRequest(http.MethodPost, rig.ts.URL+"/v1/codegen/execute", bytes.NewBufferString(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+rig.jwt)
	req.Header.Set("Content-Type", "application/json")
	if classification != "" {
		req.Header.Set("X-Classification", classification)
	}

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

func mustJSONString(s string) string {
	b, err := json.Marshal(s)
	if err != nil {
		panic(err)
	}
	return string(b)
}

// assertRefused requires an RFC 7807 refusal naming the classification reason.
func assertRefused(t *testing.T, status int, body, wantIn string) {
	t.Helper()

	if status != http.StatusForbidden {
		t.Fatalf("expected 403, got %d; body: %s", status, body)
	}

	var problem struct {
		Type   string `json:"type"`
		Status int    `json:"status"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal([]byte(body), &problem); err != nil {
		t.Fatalf("decode problem %q: %v", body, err)
	}
	if problem.Type != executionRefusalProblemType {
		t.Fatalf("expected problem type %q, got %q; body: %s",
			executionRefusalProblemType, problem.Type, body)
	}
	if !strings.Contains(problem.Detail, wantIn) {
		t.Fatalf("refusal detail should mention %q, got: %s", wantIn, problem.Detail)
	}
}

// TestCodegenRefusesClassifiedCodeWhenSandboxUnavailable is the ledger item:
// "With Docker unavailable, POST codegen with X-Classification: SECRET and
// assert refusal."
func TestCodegenRefusesClassifiedCodeWhenSandboxUnavailable(t *testing.T) {
	rig := newCodegenRig(t)

	// Explicit rather than inherited: the resolution order is env first, so
	// setting it keeps this test off the developer's real ~/.rigrun/config.toml
	// while asserting the behaviour of the DEFAULT posture, which this value is.
	t.Setenv(hostExecutionEnv, "unclassified")

	// The route must genuinely be reachable, or a 403 would prove nothing.
	if status, body := rig.post(t, "UNCLASSIFIED"); status == http.StatusNotFound || status == http.StatusMethodNotAllowed {
		t.Fatalf("route not registered (%d): this test would pass against a deleted route; body: %s", status, body)
	}

	t.Run("SECRET is refused", func(t *testing.T) {
		status, body := rig.post(t, "SECRET")
		assertRefused(t, status, body, "SECRET")
	})

	t.Run("TOP SECRET is refused", func(t *testing.T) {
		status, body := rig.post(t, "TS//SCI")
		assertRefused(t, status, body, "TOP SECRET")
	})

	t.Run("an unrecognised marking fails closed", func(t *testing.T) {
		status, body := rig.post(t, "NOFORN-ISH")
		assertRefused(t, status, body, "fail-closed")
	})

	t.Run("CUI is refused because the host cannot air-gap", func(t *testing.T) {
		status, body := rig.post(t, "CUI")
		assertRefused(t, status, body, "air gap")
	})

	// The gate must be classification-sensitive rather than a blanket refusal,
	// or "SECRET is refused" would be satisfied by breaking the endpoint.
	t.Run("UNCLASSIFIED is not refused", func(t *testing.T) {
		status, body := rig.post(t, "UNCLASSIFIED")
		if status == http.StatusForbidden && strings.Contains(body, executionRefusalProblemType) {
			t.Fatalf("UNCLASSIFIED must still be allowed to use the host fallback; got: %s", body)
		}
	})
}

// TestCodegenHostExecutionPolicyIsConfigurable proves the operator switch is
// real and that it moves in both directions.
func TestCodegenHostExecutionPolicyIsConfigurable(t *testing.T) {
	rig := newCodegenRig(t)

	t.Run("never refuses even UNCLASSIFIED", func(t *testing.T) {
		t.Setenv(hostExecutionEnv, "never")
		status, body := rig.post(t, "UNCLASSIFIED")
		assertRefused(t, status, body, "host execution is disabled")
	})

	t.Run("cui admits CUI on a host the operator declares air-gapped", func(t *testing.T) {
		t.Setenv(hostExecutionEnv, "cui")
		status, body := rig.post(t, "CUI")
		if status == http.StatusForbidden && strings.Contains(body, executionRefusalProblemType) {
			t.Fatalf("sandbox.host_execution=cui must admit CUI on the host; got: %s", body)
		}
	})

	t.Run("SECRET is refused under every setting", func(t *testing.T) {
		for _, setting := range sandbox.HostExecutionPolicyValues() {
			t.Setenv(hostExecutionEnv, setting)
			status, body := rig.post(t, "SECRET")
			assertRefused(t, status, body, "SECRET")
		}
	})

	t.Run("an unparseable setting fails closed", func(t *testing.T) {
		t.Setenv(hostExecutionEnv, "nevr")
		status, body := rig.post(t, "UNCLASSIFIED")
		assertRefused(t, status, body, "unknown host execution policy")
	})
}

// TestCodegenStreamRefusesClassifiedCodeOnHost covers the OTHER host path.
//
// processCodegenBlocks is what actually executes generated code in the product:
// the chat stream scans the model's completed response for <codegen> blocks and
// runs them. It shares the defect and now shares the gate. Driving it needs a
// completed model response, which needs a backend, so this calls the function
// the stream handler calls rather than posting to /v1/chat/completions — stated
// plainly because it is a weaker proof than the test above.
func TestCodegenStreamRefusesClassifiedCodeOnHost(t *testing.T) {
	t.Setenv("PATH", "")
	t.Setenv(hostExecutionEnv, "unclassified")

	mgr := sandbox.NewManager(sandbox.DefaultManagerConfig())
	t.Cleanup(mgr.Cleanup)
	if mgr.IsAvailable() {
		t.Fatalf("rig invariant broken: the sandbox must be unavailable")
	}

	fileStore, err := files.NewFileMetadataStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewFileMetadataStore: %v", err)
	}

	s := NewServerWithConfig(0, ServerConfig{
		SandboxManager:  mgr,
		FileStore:       fileStore,
		FileStoragePath: t.TempDir(),
	})
	if s.rateLimiter != nil {
		t.Cleanup(s.rateLimiter.Stop)
	}

	content := "Here you go:\n<codegen>\n" + probeCode + "\n</codegen>\n"

	req := httptest.NewRequest(http.MethodPost, "/api/v1/chat/completions", nil)
	req.Header.Set("X-Classification", "SECRET")

	rec := httptest.NewRecorder()
	s.processCodegenBlocks(req.Context(), rec, rec, content, req)

	out := rec.Body.String()
	if !strings.Contains(out, "codegen.error") {
		t.Fatalf("stream must emit codegen.error for SECRET, got: %q", out)
	}
	if !strings.Contains(out, executionRefusalProblemType) {
		t.Fatalf("stream refusal must carry %s, got: %q", executionRefusalProblemType, out)
	}
	if strings.Contains(out, "codegen.complete") {
		t.Fatalf("SECRET code must not have executed; got: %q", out)
	}
}
