// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package authapi_test

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/server"
	"github.com/thornveil-ai/rigrun/internal/server/authapi"
)

// The MFA gate on the API-key routes is conditional (see apikey_mfa_gate.go).
// Both halves of that condition are load-bearing and both are asserted here:
// an account with a second factor still cannot mint a key from a password-only
// session, and an account without one is not locked out of the feature by a
// gate it can never satisfy.
//
// The claims come from a real signed token through the real
// server.JWTAuthMiddleware rather than from a hand-stuffed context, because a
// gate that reads claims is only as good as the thing that puts them there.

// mfaGateRig is a live server exposing just the authapi routes behind real JWT auth.
type mfaGateRig struct {
	ts        *httptest.Server
	jwtSvc    *auth.JWTService
	userStore *auth.UserStore
	user      *auth.User
}

func newMFAGateRig(t *testing.T) *mfaGateRig {
	t.Helper()

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-apikey-mfa-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}

	keyStore, err := auth.OpenAPIKeyStore(t.TempDir()+"/auth/apikeys.json", nil)
	if err != nil {
		t.Fatalf("OpenAPIKeyStore: %v", err)
	}

	userStore := auth.NewUserStore()
	user, err := userStore.CreateUser("gate-owner", "correct-horse-battery-staple", "admin")
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}

	mux := http.NewServeMux()
	authapi.NewService(
		jwtSvc, userStore, nil, auth.NewRefreshTokenStore(),
		keyStore,
		nil, nil, nil, nil, nil, nil,
	).RegisterRoutes(mux)

	ts := httptest.NewServer(server.JWTAuthMiddleware(jwtSvc, nil, keyStore)(mux))
	t.Cleanup(ts.Close)

	return &mfaGateRig{ts: ts, jwtSvc: jwtSvc, userStore: userStore, user: user}
}

// token signs an admin access token for the fixture user.
func (rig *mfaGateRig) token(t *testing.T, mfaVerified bool) string {
	t.Helper()

	tok, err := rig.jwtSvc.GenerateAccessToken(
		rig.user.ID, "admin", []string{"read", "write", "admin"},
		"session-under-test", mfaVerified, "device-under-test",
	)
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}
	return tok
}

// createKey posts a create request and returns the status and body.
func (rig *mfaGateRig) createKey(t *testing.T, token string) (int, string) {
	t.Helper()

	req, err := http.NewRequest(http.MethodPost, rig.ts.URL+"/api/v1/auth/apikeys",
		bytes.NewBufferString(`{"name":"gate-test"}`))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")

	resp, err := rig.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("POST apikeys: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return resp.StatusCode, string(raw)
}

// TestCreateAPIKeyWithoutSecondFactor covers the account RigRun actually ships:
// the local owner, which has no MFA and whose token therefore never carries the
// mfa claim. An unconditional RequireMFA made this 403 forever.
func TestCreateAPIKeyWithoutSecondFactor(t *testing.T) {
	rig := newMFAGateRig(t)

	if rig.user.MFAEnabled {
		t.Fatalf("fixture invariant broken: this account must start without a second factor")
	}

	status, body := rig.createKey(t, rig.token(t, false))
	if status != http.StatusCreated {
		t.Fatalf("an account with no second factor must be able to create an API key; got %d, body %s", status, body)
	}
	if !strings.Contains(body, auth.APIKeyPrefix) {
		t.Fatalf("create succeeded but returned no %s key: %s", auth.APIKeyPrefix, body)
	}
}

// TestCreateAPIKeyWithEnrolledMFAStillRequiresVerification is the half of the
// condition that must not be lost. An API key outlives the session and skips
// MFA on every later request; minting one from a password-only session on an
// MFA-protected account would turn key creation into an MFA bypass.
func TestCreateAPIKeyWithEnrolledMFAStillRequiresVerification(t *testing.T) {
	rig := newMFAGateRig(t)

	enrolled, err := rig.userStore.GetByID(rig.user.ID)
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	enrolled.MFAEnabled = true

	status, body := rig.createKey(t, rig.token(t, false))
	if status != http.StatusForbidden {
		t.Fatalf("an MFA-enrolled account must not mint a key from an unverified session; got %d, body %s", status, body)
	}
	if !strings.Contains(body, "mfa_required") {
		t.Fatalf("rejection must say why: %s", body)
	}

	// And the gate is passable once the factor has actually been used.
	status, body = rig.createKey(t, rig.token(t, true))
	if status != http.StatusCreated {
		t.Fatalf("a verified MFA session must be able to create a key; got %d, body %s", status, body)
	}
}
