// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"errors"
	"testing"
	"time"
)

// P0-77 — the grant store's own contract.
//
// The permission this replaces was a bool in a map keyed only on the tool name.
// Its three defects were: it had no scope, it had no expiry, and nothing could
// revoke it. Each test below is one of those three, plus the refusals that stop
// a grant being minted from something that is not an approved, correlated call.

func TestGrantRequiresSessionToolAndCall(t *testing.T) {
	t.Parallel()

	r := NewRegistry()

	cases := []struct {
		name    string
		session string
		tool    string
		call    string
		want    error
	}{
		{"no session is the process-global grant", "", "Bash", "call-1", ErrGrantSessionRequired},
		{"no tool", "s", "", "call-1", ErrGrantToolRequired},
		{"no correlated call", "s", "Bash", "", ErrGrantCallRequired},
		{"unregistered tool", "s", "NoSuchTool", "call-1", ErrGrantUnknownTool},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := r.GrantAlwaysAllow(tc.session, tc.tool, tc.call, 0)
			if !errors.Is(err, tc.want) {
				t.Fatalf("want %v, got %v", tc.want, err)
			}
			if got := len(r.ActiveGrants()); got != 0 {
				t.Fatalf("a refused grant still recorded %d grants", got)
			}
		})
	}
}

func TestGrantIsScopedToItsSession(t *testing.T) {
	t.Parallel()

	r := NewRegistry()
	if _, err := r.GrantAlwaysAllow("run-a", "Bash", "call-1", 0); err != nil {
		t.Fatalf("GrantAlwaysAllow: %v", err)
	}

	if !r.IsAlwaysAllowedIn("run-a", "Bash") {
		t.Error("grant does not apply in its own session")
	}
	if r.IsAlwaysAllowedIn("run-b", "Bash") {
		t.Error("grant applies in another session")
	}
	if r.IsAlwaysAllowedIn("run-a", "Read") {
		t.Error("a Bash grant covers Read")
	}
	if r.IsAlwaysAllowedIn("", "Bash") {
		t.Error("an unscoped caller matched a grant; that is the process-global permission again")
	}

	// The unscoped permission API must be unmoved by the grant.
	if got := r.GetPermissionWithParams("Bash", map[string]interface{}{"command": "echo hi"}); got == PermissionAuto {
		t.Error("unscoped GetPermissionWithParams returned Auto for a session-scoped grant")
	}
	if got := r.GetPermissionInSession("run-a", "Bash", map[string]interface{}{"command": "echo hi"}); got != PermissionAuto {
		t.Errorf("scoped lookup should be Auto, got %v", got)
	}
}

func TestGrantExpires(t *testing.T) {
	t.Parallel()

	r := NewRegistry()

	now := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	r.setGrantClock(func() time.Time { return now })

	g, err := r.GrantAlwaysAllow("run-a", "Bash", "call-1", time.Minute)
	if err != nil {
		t.Fatalf("GrantAlwaysAllow: %v", err)
	}
	if !g.ExpiresAt.Equal(now.Add(time.Minute)) {
		t.Fatalf("expiry not set from the requested TTL: %v", g.ExpiresAt)
	}
	if !r.IsAlwaysAllowedIn("run-a", "Bash") {
		t.Fatal("grant not in force immediately after being made")
	}

	now = now.Add(61 * time.Second)
	if r.IsAlwaysAllowedIn("run-a", "Bash") {
		t.Fatal("grant survived its own expiry")
	}
	if got := len(r.ActiveGrants()); got != 0 {
		t.Fatalf("an expired grant is still listed as active: %d", got)
	}
	if got := r.GetPermissionInSession("run-a", "Bash", map[string]interface{}{"command": "echo hi"}); got == PermissionAuto {
		t.Error("an expired grant still auto-approves")
	}
}

func TestGrantTTLIsClamped(t *testing.T) {
	t.Parallel()

	r := NewRegistry()
	now := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	r.setGrantClock(func() time.Time { return now })

	g, err := r.GrantAlwaysAllow("run-a", "Bash", "call-1", 30*24*time.Hour)
	if err != nil {
		t.Fatalf("GrantAlwaysAllow: %v", err)
	}
	if want := now.Add(MaxAlwaysAllowTTL); !g.ExpiresAt.Equal(want) {
		t.Fatalf("a month-long TTL was not clamped: got %v want %v", g.ExpiresAt, want)
	}

	g, err = r.GrantAlwaysAllow("run-b", "Bash", "call-2", 0)
	if err != nil {
		t.Fatalf("GrantAlwaysAllow: %v", err)
	}
	if want := now.Add(DefaultAlwaysAllowTTL); !g.ExpiresAt.Equal(want) {
		t.Fatalf("zero TTL did not take the default: got %v want %v", g.ExpiresAt, want)
	}
}

func TestGrantIsRevocable(t *testing.T) {
	t.Parallel()

	r := NewRegistry()
	for _, tool := range []string{"Bash", "Read"} {
		if _, err := r.GrantAlwaysAllow("run-a", tool, "call-1", 0); err != nil {
			t.Fatalf("GrantAlwaysAllow(%s): %v", tool, err)
		}
	}
	if _, err := r.GrantAlwaysAllow("run-b", "Bash", "call-2", 0); err != nil {
		t.Fatalf("GrantAlwaysAllow: %v", err)
	}

	if !r.RevokeAlwaysAllow("run-a", "Bash") {
		t.Error("revoking a live grant reported nothing to revoke")
	}
	if r.RevokeAlwaysAllow("run-a", "Bash") {
		t.Error("revoking twice reported a second success it did not perform")
	}
	if r.IsAlwaysAllowedIn("run-a", "Bash") {
		t.Error("grant survived revocation")
	}
	if !r.IsAlwaysAllowedIn("run-a", "Read") {
		t.Error("revoking Bash also revoked Read")
	}
	if !r.IsAlwaysAllowedIn("run-b", "Bash") {
		t.Error("revoking in run-a also revoked run-b")
	}

	if got := r.RevokeSessionGrants("run-a"); got != 1 {
		t.Errorf("expected 1 remaining grant revoked in run-a, got %d", got)
	}
	if got := r.RevokeAllGrants(); got != 1 {
		t.Errorf("expected 1 grant left to revoke globally, got %d", got)
	}
	if got := len(r.ActiveGrants()); got != 0 {
		t.Errorf("grants remain after revoking everything: %d", got)
	}
}

// The executor must honour a grant only inside its session. A ToolCall that
// carries no SessionID gets no benefit from any grant -- the fail-closed
// direction, so a caller that forgets the field can only add a prompt.
func TestExecutorHonoursGrantOnlyInItsSession(t *testing.T) {
	t.Parallel()

	r := NewRegistry()
	e := NewExecutor(r)

	// Write is PermissionAsk with no PermissionFunc, and the executor's default
	// callback denies nothing below RiskHigh -- so use the registry's own
	// answer, which is what checkPermission consults.
	if _, err := r.GrantAlwaysAllow("run-a", "Write", "call-1", 0); err != nil {
		t.Fatalf("GrantAlwaysAllow: %v", err)
	}

	params := map[string]interface{}{"file_path": "x", "content": "y"}
	if got := e.registry.GetPermissionInSession("run-a", "Write", params); got != PermissionAuto {
		t.Errorf("in-session lookup should be Auto, got %v", got)
	}
	if got := e.registry.GetPermissionInSession("run-b", "Write", params); got == PermissionAuto {
		t.Error("out-of-session lookup returned Auto")
	}
	if got := e.registry.GetPermissionInSession("", "Write", params); got == PermissionAuto {
		t.Error("an unscoped call returned Auto")
	}
}
