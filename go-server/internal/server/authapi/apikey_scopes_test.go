// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package authapi

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/auth"
)

// The escalation: a credential holding only "apikeys" mints an admin key.
//
// The create route is gated by RequireScopeOrAdmin("apikeys"), which an API key
// carrying that scope satisfies. req.Scopes then went straight to CreateKey,
// and JWTAuthMiddleware maps a key scope of "admin" onto role "admin". So a
// limited machine credential could hand itself administrator, using nothing but
// the feature's own happy path.
func claimsWith(role string, perms ...string) *auth.RigRunClaims {
	c := &auth.RigRunClaims{Role: role, Perms: perms}
	c.Subject = "caller-under-test"
	return c
}

func TestLimitedKeyCannotMintAnAdminKey(t *testing.T) {
	caller := claimsWith("user", "read", "write", "apikeys")

	for _, scope := range []string{"admin", "admin:*"} {
		granted, err := authorizeRequestedScopes(caller, []string{scope})
		if err == nil {
			t.Errorf("a caller holding only %v was allowed to mint a key with %q (granted %v)",
				caller.Perms, scope, granted)
		}
	}
}

// Every spelling the middleware turns into role "admin" must be guarded. If
// someone adds a third to auth_middleware.go and not to adminScopes, the
// escalation reopens quietly -- this is the tripwire for that.
func TestEveryAdminScopeSpellingIsGuarded(t *testing.T) {
	caller := claimsWith("user", "apikeys")
	for scope := range adminScopes {
		if _, err := authorizeRequestedScopes(caller, []string{scope}); err == nil {
			t.Errorf("admin scope %q is not guarded against delegation", scope)
		}
	}
}

// The check must not be so broad that the feature stops working: a caller may
// still delegate what they actually hold.
func TestCallerMayDelegateScopesTheyHold(t *testing.T) {
	caller := claimsWith("user", "read", "write", "apikeys")

	granted, err := authorizeRequestedScopes(caller, []string{"read", "write"})
	if err != nil {
		t.Fatalf("a caller was refused scopes they hold: %v", err)
	}
	if len(granted) != 2 {
		t.Errorf("granted %v, want read and write", granted)
	}
}

// An administrator legitimately holds admin, so they may mint an admin key --
// they could simply act as admin directly, and refusing would be theatre.
func TestAdminMayMintAnAdminKey(t *testing.T) {
	granted, err := authorizeRequestedScopes(claimsWith("admin", "read", "write"), []string{"admin"})
	if err != nil {
		t.Fatalf("an administrator was refused an admin key: %v", err)
	}
	if len(granted) != 1 || granted[0] != "admin" {
		t.Errorf("granted %v, want [admin]", granted)
	}
}

// Requesting nothing must not quietly produce an admin-equivalent key. This is
// the same escalation by a quieter route: an administrator who leaves the field
// blank would otherwise mint a key that outlives their session and skips MFA on
// every later request.
func TestBlankRequestNeverInheritsAdmin(t *testing.T) {
	granted, err := authorizeRequestedScopes(claimsWith("admin", "read", "write", "admin"), nil)
	if err != nil {
		t.Fatalf("blank request refused: %v", err)
	}
	for _, s := range granted {
		if adminScopes[s] {
			t.Errorf("a key created with no scopes requested inherited %q; granted %v", s, granted)
		}
	}
	if len(granted) != 2 {
		t.Errorf("granted %v, want the caller's two non-admin scopes", granted)
	}
}

// P1-28, and the ONE test that states the intent.
//
// The question the ledger left open was whether a credential holding only the
// "apikeys" provisioning scope may mint a key carrying a RESOURCE scope it does
// not itself hold. It may not. The reasoning is in the doc comment on
// authorizeRequestedScopes; the short form is that JWTAuthMiddleware sets
// Perms: apiKey.Scopes and RequireScope reads that same field, so the route's
// scope gate does not constrain such a key -- the key answers it.
//
// Driven through the real mux rather than the function, because the function
// agreeing with itself proves nothing about what the endpoint does: the route
// is what an attacker has. It replaces
// TestResourceScopesAreNotRestrictedToHeldScopes, which pinned the opposite,
// and TestAPIKey_CreateV2WithClaims -- which depended on the old behaviour
// incidentally, as a fixture rather than as a claim -- now gives its caller the
// scope it asks for.
func TestKeyMayNotCarryAScopeItsCreatorDoesNotHold(t *testing.T) {
	t.Parallel()
	mux, _ := newAuthTestMux(t, withAPIKeyStore(testAPIKeyStore(t)))

	// P0-1160: the scope asked for is "files", not "chat:read".
	//
	// "chat:read" is not a scope this server has ever been able to grant -- no
	// route gate consults it and no login mints it -- so once membership is
	// checked, a request for it is refused for a reason that has nothing to do
	// with the subset rule. This test would still have gone green and would
	// have stopped proving its own sentence. "files" is real
	// (RequireScopeOrAdmin("files") in fileapi) and the caller does not hold
	// it, which is exactly the case the rule is about.
	body, _ := json.Marshal(CreateAPIKeyRequest{
		Name:   "Minted Beyond My Reach",
		Scopes: []string{"files"},
	})
	req := httptest.NewRequest("POST", "/api/v1/auth/apikeys", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req = reqWithScopedClaims(req, "user-42", "user", []string{"apikeys"}, true)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("a caller holding only [apikeys] minted a files key: got %d, want 403\nbody: %s",
			rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "do not hold it") {
		t.Fatalf("refused for the wrong reason -- this test is about the SUBSET rule, not "+
			"about whether the scope exists:\n%s", rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "rr_live_") {
		t.Fatalf("the refusal still returned a key: %s", rec.Body.String())
	}
}

// The rule must not be so broad that provisioning stops working: the same
// caller, holding the scope it asks for, still gets its key.
func TestCreatorMayStillMintAScopeItHolds(t *testing.T) {
	t.Parallel()
	mux, _ := newAuthTestMux(t, withAPIKeyStore(testAPIKeyStore(t)))

	// P0-1160: "files" rather than "chat:read", for the reason given above.
	body, _ := json.Marshal(CreateAPIKeyRequest{
		Name:   "Within My Reach",
		Scopes: []string{"files"},
	})
	req := httptest.NewRequest("POST", "/api/v1/auth/apikeys", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req = reqWithScopedClaims(req, "user-42", "user", []string{"apikeys", "files"}, true)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusCreated {
		t.Fatalf("a caller holding files was refused a files key: got %d\nbody: %s",
			rec.Code, rec.Body.String())
	}
}

// P0-1160 -- THE VOCABULARY THE UI OFFERED, DRIVEN THROUGH THE REAL ROUTE.
//
// APIKeyManager.tsx offered chat:read, chat:write, models:read, files:read and
// files:write. Not one of them is a scope this server can grant: no route gate
// consults any of them and no login mints any of them. Before this change the
// two halves failed in opposite directions --
//
//	a non-administrator ticking any box got 403 "you do not hold it";
//	an ADMINISTRATOR ticking any box got 201 and a key carrying a scope that
//	opens nothing, which reads on screen as a narrowed key and is not one.
//
// The administrator half is the one nothing caught, so it is the one driven
// here. It is the same failure shape as a login that looks protected and is
// not: a control that appears to narrow and does not.
func TestAdministratorCannotMintAScopeThatDoesNotExist(t *testing.T) {
	t.Parallel()
	mux, _ := newAuthTestMux(t, withAPIKeyStore(testAPIKeyStore(t)))

	for _, scope := range []string{"chat:read", "chat:write", "models:read", "files:read", "files:write"} {
		body, _ := json.Marshal(CreateAPIKeyRequest{
			Name:   "Looks Narrowed, Is Not",
			Scopes: []string{scope},
		})
		req := httptest.NewRequest("POST", "/api/v1/auth/apikeys", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		// An administrator: the bypass in authorizeRequestedScopes applies, so
		// nothing but the membership check stands between this and a key.
		req = reqWithScopedClaims(req, "admin-1", "admin", []string{"read", "write", "admin"}, true)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden {
			t.Errorf("an administrator minted a key with %q, a scope no gate consults: got %d, want 403\nbody: %s",
				scope, rec.Code, rec.Body.String())
			continue
		}
		if !strings.Contains(rec.Body.String(), "there is no scope named") {
			t.Errorf("%q was refused, but not for not existing:\n%s", scope, rec.Body.String())
		}
		// The refusal names what IS available, rather than leaving the caller
		// to go and find out. WAVES.md: an error that diagnoses correctly and
		// then hands over a homework assignment is not done.
		if !strings.Contains(rec.Body.String(), "apikeys") || !strings.Contains(rec.Body.String(), "tools") {
			t.Errorf("the refusal for %q does not name the scopes the server CAN grant:\n%s",
				scope, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "rr_live_") {
			t.Errorf("the refusal for %q still returned a key: %s", scope, rec.Body.String())
		}
	}
}

// The other half, stated once: an administrator may still mint a REAL scope.
// Membership must not be so broad that it breaks the administrator bypass.
func TestAdministratorMayStillMintARealScope(t *testing.T) {
	t.Parallel()
	mux, _ := newAuthTestMux(t, withAPIKeyStore(testAPIKeyStore(t)))

	body, _ := json.Marshal(CreateAPIKeyRequest{
		Name:   "Genuinely Narrowed",
		Scopes: []string{"files", "tools"},
	})
	req := httptest.NewRequest("POST", "/api/v1/auth/apikeys", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req = reqWithScopedClaims(req, "admin-1", "admin", []string{"read", "write", "admin"}, true)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusCreated {
		t.Fatalf("an administrator was refused a key scoped to two real gates: got %d\nbody: %s",
			rec.Code, rec.Body.String())
	}
}
