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
	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// P0-77 / P0-92 — "Always Allow" granted permanent, process-global, arbitrary
// shell execution, and it was uncorrelated with any approval.
//
// The defect was the first statement in handleToolApprove:
//
//	if req.AlwaysAllow && req.ToolName != "" {
//	    registry.SetAlwaysAllow(req.ToolName, true)
//	}
//
// It never read req.Approved, never looked for a pending call under
// req.ToolCallID, and never compared req.ToolName to the tool that call was
// raised for. So this body
//
//	{"tool_name":"Bash","always_allow":true,"approved":false}
//
// — a DENIAL, for a tool call that did not exist — permanently marked Bash
// auto-approved for every conversation on the backend until the process died.
//
// These tests drive POST /v1/tools/approve through the server's own middleware
// chain over a real socket with a real bearer token, which is the route the
// desktop's toolsStore.resolveApproval actually calls. Nothing here constructs
// a ToolApprovalRequest by hand and hands it to the handler.
//
// The assertion is made against the registry the server is holding, not against
// the HTTP status: the old handler answered 200 while granting, so a status
// check alone would not have caught it.

type approveRig struct {
	ts       *httptest.Server
	jwt      string
	server   *Server
	registry *tools.Registry
}

func newApproveRig(t *testing.T) *approveRig {
	t.Helper()

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-approve-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}

	s := NewServerWithConfig(0, ServerConfig{
		Backend:    backend.NewMockBackend(),
		JWTService: jwtSvc,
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

	// The "tools" scope is what POST /v1/tools/approve requires, so any refusal
	// these tests see is about the approval itself, not about authorization.
	token, err := jwtSvc.GenerateAccessToken(
		"approve-owner", "admin", []string{"read", "write", "admin", "tools"},
		"session-under-test", false, "device-under-test",
	)
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}

	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	s.mu.RLock()
	reg := s.toolRegistry
	s.mu.RUnlock()
	if reg == nil {
		t.Fatal("server has no tool registry; the grant under test would have nowhere to land")
	}

	return &approveRig{ts: ts, jwt: token, server: s, registry: reg}
}

func (r *approveRig) do(t *testing.T, method, path string, body any) (int, map[string]any) {
	t.Helper()

	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		reader = bytes.NewReader(raw)
	}

	req, err := http.NewRequest(method, r.ts.URL+path, reader)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+r.jwt)

	resp, err := r.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	var decoded map[string]any
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &decoded)
	}
	if decoded == nil {
		decoded = map[string]any{"_raw": string(raw)}
	}
	return resp.StatusCode, decoded
}

// pendingCall stands a real tool call up in the approval registry, exactly as
// the agentic loop does, and returns a function that waits for the loop's side
// of the decision. Without this, nothing is pending, which is itself one of the
// cases under test.
func (r *approveRig) pendingCall(t *testing.T, callID, toolName string) func() (bool, bool) {
	t.Helper()

	r.server.mu.RLock()
	reg := r.server.toolApprovalRegistry
	r.server.mu.RUnlock()
	if reg == nil {
		t.Fatal("server has no tool approval registry")
	}

	type answer struct{ approved, always bool }
	done := make(chan answer, 1)
	go func() {
		a, always := reg.RequestApproval(callID, toolName)
		done <- answer{a, always}
	}()

	// Wait for RequestApproval to register before the test answers it.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := reg.PendingToolName(callID); ok {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if _, ok := reg.PendingToolName(callID); !ok {
		t.Fatal("tool call never became pending")
	}

	return func() (bool, bool) {
		select {
		case a := <-done:
			return a.approved, a.always
		case <-time.After(5 * time.Second):
			t.Fatal("agentic side never received a decision")
			return false, false
		}
	}
}

// grantsFor reports the live always-allow grants for a tool, as the product
// would see them.
func (r *approveRig) grantsFor(toolName string) []tools.Grant {
	return r.registry.ActiveGrantsForTool(toolName)
}

// THE ROW'S CLAIM, EXACTLY.
//
// A denial that carries always_allow must grant nothing. Against the old
// handler this body granted Bash permanently.
func TestDenialWithAlwaysAllowGrantsNothing(t *testing.T) {
	rig := newApproveRig(t)
	wait := rig.pendingCall(t, "call-denied", "Bash")

	status, body := rig.do(t, http.MethodPost, "/v1/tools/approve", map[string]any{
		"tool_call_id": "call-denied",
		"tool_name":    "Bash",
		"approved":     false,
		"always_allow": true,
	})
	if status != http.StatusOK {
		t.Fatalf("expected the denial to be delivered (200), got %d body %v", status, body)
	}
	if got := body["status"]; got != "rejected" {
		t.Errorf("expected status=rejected, got %v", got)
	}

	approved, always := wait()
	if approved {
		t.Fatal("the agentic loop was told the call was approved; it was denied")
	}
	if !always {
		t.Fatal("the always_allow flag should still reach the loop; it is the loop that refuses to act on it")
	}

	if grants := rig.grantsFor("Bash"); len(grants) != 0 {
		t.Fatalf("a DENIAL granted always-allow on Bash: %+v", grants)
	}
	if rig.registry.IsAlwaysAllowedIn("session-under-test", "Bash") {
		t.Fatal("Bash is always-allowed after a denial")
	}

	// The other half of the same claim, at the server's only minting site: the
	// agentic loop hands the answer straight to grantAlwaysAllow, so a denial
	// carrying always_allow must be refused there too. Removing the !approved
	// guard in grantAlwaysAllow fails exactly this assertion.
	if _, granted := grantAlwaysAllow(rig.registry, "run-1", "Bash", "call-denied", false, true); granted {
		t.Fatal("grantAlwaysAllow minted a grant from a DENIAL")
	}
	if rig.registry.IsAlwaysAllowedIn("run-1", "Bash") {
		t.Fatal("a denied call left Bash always-allowed in its run")
	}
}

// A request naming a tool call that never existed must grant nothing and must
// not answer 200. This is the "with no pending tool call in existence" half of
// the row: the old handler granted before it ever looked for the call, and the
// lookup's failure was a message string appended to a 200.
func TestApprovalWithNoPendingCallGrantsNothing(t *testing.T) {
	rig := newApproveRig(t)

	status, body := rig.do(t, http.MethodPost, "/v1/tools/approve", map[string]any{
		"tool_call_id": "no-such-call",
		"tool_name":    "Bash",
		"approved":     true,
		"always_allow": true,
	})
	if status != http.StatusConflict {
		t.Fatalf("expected 409 for an answer to a call that is not pending, got %d body %v", status, body)
	}
	if grants := rig.grantsFor("Bash"); len(grants) != 0 {
		t.Fatalf("an uncorrelated approval granted always-allow on Bash: %+v", grants)
	}
}

// An answer that names a different tool than the pending call must be refused
// rather than applied to whatever is pending. The old handler acted on the
// caller-supplied tool_name without ever comparing it.
func TestApprovalWithMismatchedToolNameGrantsNothing(t *testing.T) {
	rig := newApproveRig(t)
	wait := rig.pendingCall(t, "call-read", "Read")

	status, body := rig.do(t, http.MethodPost, "/v1/tools/approve", map[string]any{
		"tool_call_id": "call-read",
		"tool_name":    "Bash",
		"approved":     true,
		"always_allow": true,
	})
	if status != http.StatusConflict {
		t.Fatalf("expected 409 for a tool-name mismatch, got %d body %v", status, body)
	}
	if grants := rig.grantsFor("Bash"); len(grants) != 0 {
		t.Fatalf("a Read dialog answered with Bash granted always-allow on Bash: %+v", grants)
	}

	// The pending Read call must still be pending — the mismatched answer must
	// not have consumed it either.
	rig.server.mu.RLock()
	reg := rig.server.toolApprovalRegistry
	rig.server.mu.RUnlock()
	if _, ok := reg.PendingToolName("call-read"); !ok {
		t.Fatal("the mismatched answer consumed the pending Read call")
	}

	// Answer it properly so the rig's goroutine finishes.
	if s, b := rig.do(t, http.MethodPost, "/v1/tools/approve", map[string]any{
		"tool_call_id": "call-read",
		"tool_name":    "Read",
		"approved":     false,
	}); s != http.StatusOK {
		t.Fatalf("cleanup denial: status %d body %v", s, b)
	}
	wait()
}

// The honest path: an approval on a real pending call produces a grant, and
// the grant is scoped, bounded and visible.
func TestApprovedAlwaysAllowIsScopedBoundedAndVisible(t *testing.T) {
	rig := newApproveRig(t)

	// grantAlwaysAllow is the server's single minting site; the agentic loop
	// calls it with its own run ID. Drive it the same way.
	ev, granted := grantAlwaysAllow(rig.registry, "run-1", "Bash", "call-approved", true, true)
	if !granted {
		t.Fatal("an approved always-allow on a real call was refused")
	}
	if ev.SessionID != "run-1" || ev.ToolName != "Bash" || ev.ToolCallID != "call-approved" {
		t.Fatalf("grant event does not describe the grant: %+v", ev)
	}
	if ev.ExpiresAt == "" || ev.Scope == "" || ev.Summary == "" {
		t.Fatalf("grant event states no scope or duration: %+v", ev)
	}

	// Scoped: it applies in run-1 and nowhere else.
	if !rig.registry.IsAlwaysAllowedIn("run-1", "Bash") {
		t.Error("grant does not apply in the run it was made in")
	}
	if rig.registry.IsAlwaysAllowedIn("run-2", "Bash") {
		t.Error("grant leaked into another run")
	}
	if rig.registry.NeedsPermissionWithParams("Bash", map[string]any{"command": "echo hi"}) == false {
		t.Error("an unscoped caller stopped being asked about Bash")
	}

	// Visible: GET /v1/tools reports it against the tool.
	status, _ := rig.do(t, http.MethodGet, "/v1/tools", nil)
	if status != http.StatusOK {
		t.Fatalf("GET /v1/tools: %d", status)
	}
	if !toolListShowsGrant(t, rig, "Bash", "run-1") {
		t.Error("GET /v1/tools does not show the active grant")
	}

	// Visible: and on its own endpoint, with the bounds stated.
	status, body := rig.do(t, http.MethodGet, "/v1/tools/grants", nil)
	if status != http.StatusOK {
		t.Fatalf("GET /v1/tools/grants: %d body %v", status, body)
	}
	if n, _ := body["default_ttl_seconds"].(float64); int(n) != int(tools.DefaultAlwaysAllowTTL.Seconds()) {
		t.Errorf("grants endpoint does not state the default duration: %v", body["default_ttl_seconds"])
	}
	listed, _ := body["grants"].([]any)
	if len(listed) != 1 {
		t.Fatalf("expected 1 listed grant, got %d: %v", len(listed), body["grants"])
	}

	// Revocable: over HTTP, without restarting the process.
	status, body = rig.do(t, http.MethodDelete, "/v1/tools/grants", map[string]any{
		"session_id": "run-1",
		"tool_name":  "Bash",
	})
	if status != http.StatusOK {
		t.Fatalf("DELETE /v1/tools/grants: %d body %v", status, body)
	}
	if n, _ := body["revoked"].(float64); int(n) != 1 {
		t.Fatalf("expected 1 revoked, got %v", body["revoked"])
	}
	if rig.registry.IsAlwaysAllowedIn("run-1", "Bash") {
		t.Fatal("grant survived revocation")
	}
}

// toolListShowsGrant reports whether GET /v1/tools lists a grant for toolName
// in sessionID.
func toolListShowsGrant(t *testing.T, rig *approveRig, toolName, sessionID string) bool {
	t.Helper()

	req, err := http.NewRequest(http.MethodGet, rig.ts.URL+"/v1/tools", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+rig.jwt)
	resp, err := rig.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("GET /v1/tools: %v", err)
	}
	defer resp.Body.Close()

	var listed []ToolSchemaResponse
	if err := json.NewDecoder(resp.Body).Decode(&listed); err != nil {
		t.Fatalf("decode /v1/tools: %v", err)
	}
	for _, tool := range listed {
		if tool.Name != toolName {
			continue
		}
		for _, g := range tool.AlwaysAllowGrants {
			if g.SessionID == sessionID {
				return true
			}
		}
	}
	return false
}
