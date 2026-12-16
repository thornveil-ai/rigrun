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
	"github.com/thornveil-ai/rigrun/internal/server/authapi"
)

// P0-10. API keys were dead in production. cmd/serve passed nil for the key
// store, so JWTAuthMiddleware's rr_live_ branch answered every API key with
// "API key store not configured" — the create endpoint minted a credential the
// server would not then accept.
//
// This test therefore refuses to call JWTAuthMiddleware, ValidateKey, or the
// handlers directly. It stands up the server's own middleware chain
// (buildHandler — the same one Start binds), registers the same authapi routes
// cmd/serve registers, and talks to it over a real socket. The key is created
// by an HTTP request and then used as an HTTP Authorization header. Calling the
// store would prove only that the store works, which was never in doubt and is
// exactly the mistake being repaired.

// apiKeyTestRig is the live server plus the credentials needed to drive it.
type apiKeyTestRig struct {
	ts *httptest.Server

	// jwt is a signed access token for an admin account with NO second factor:
	// the posture of the auto-provisioned local owner the desktop signs in as.
	// mfaVerified is deliberately false — see requireMFAIfEnrolled.
	jwt string

	// userID owns both the JWT and every key created through it.
	userID string

	// store is the same instance the server was built with.
	//
	// P0-980: this test used to read `user_id` off the LIST RESPONSE to prove
	// the handler scoped its answer to the caller. That field is gone from the
	// wire — it travelled beside `key_hash`, the SHA-256 of the credential, on
	// an ordinary GET — so ownership is now read from the store, and the
	// handler's scoping is proved the way it should always have been: by
	// planting another user's key and requiring it NOT to come back.
	store *auth.APIKeyStore
}

// newAPIKeyRig builds a server wired exactly the way cmd/serve wires one:
// JWT service, user store, and an on-disk API key store under a temp dir.
func newAPIKeyRig(t *testing.T) *apiKeyTestRig {
	t.Helper()

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-apikey-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}

	// The real constructor against a real file, not an in-memory stub: the
	// production path opens a store on disk and must survive doing so.
	storePath := t.TempDir() + "/auth/apikeys.json"
	keyStore, err := auth.OpenAPIKeyStore(storePath, nil)
	if err != nil {
		t.Fatalf("OpenAPIKeyStore: %v", err)
	}

	userStore := auth.NewUserStore()
	user, err := userStore.CreateUser("owner-under-test", "correct-horse-battery-staple", "admin")
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}
	if user.MFAEnabled {
		t.Fatalf("fixture invariant broken: the owner account must start without a second factor")
	}

	s := NewServerWithConfig(0, ServerConfig{
		JWTService:  jwtSvc,
		APIKeyStore: keyStore,
	})

	// Same registration call cmd/serve makes, with the same store instance.
	authapi.NewService(
		jwtSvc, userStore, nil, auth.NewRefreshTokenStore(),
		keyStore,
		nil, nil, nil, nil, nil, nil,
	).RegisterRoutes(s.Mux())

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

	token, err := jwtSvc.GenerateAccessToken(
		user.ID, "admin", []string{"read", "write", "admin"},
		"session-under-test", false /* mfaVerified */, "device-under-test",
	)
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}

	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	return &apiKeyTestRig{ts: ts, jwt: token, userID: user.ID, store: keyStore}
}

// do performs one request over the wire with the given bearer credential.
// An empty credential sends no Authorization header at all.
func (rig *apiKeyTestRig) do(t *testing.T, method, path, bearer, body string) (int, string) {
	t.Helper()

	var rdr io.Reader
	if body != "" {
		rdr = bytes.NewBufferString(body)
	}
	req, err := http.NewRequest(method, rig.ts.URL+path, rdr)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := rig.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer func() { _ = resp.Body.Close() }()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return resp.StatusCode, string(raw)
}

// createKey mints a key over HTTP and returns the raw rr_live_ secret and its id.
func (rig *apiKeyTestRig) createKey(t *testing.T, name string) (string, string) {
	t.Helper()

	status, body := rig.do(t, http.MethodPost, "/api/v1/auth/apikeys", rig.jwt,
		`{"name":"`+name+`","scopes":["read","write"]}`)
	if status != http.StatusCreated {
		t.Fatalf("create API key: status %d, body %s", status, body)
	}

	var created struct {
		Key     string `json:"key"`
		KeyInfo struct {
			ID string `json:"id"`
		} `json:"key_info"`
	}
	if err := json.Unmarshal([]byte(body), &created); err != nil {
		t.Fatalf("decode create response %q: %v", body, err)
	}
	if !strings.HasPrefix(created.Key, auth.APIKeyPrefix) {
		t.Fatalf("created key %q does not carry the %q prefix the middleware routes on",
			created.Key, auth.APIKeyPrefix)
	}
	return created.Key, created.KeyInfo.ID
}

// TestAPIKeyAuthenticatesOverHTTP is the ledger item: create a key, authenticate
// with it, assert success.
func TestAPIKeyAuthenticatesOverHTTP(t *testing.T) {
	rig := newAPIKeyRig(t)

	// The route must genuinely be behind authentication, or "it returned 200
	// with an API key" would mean nothing.
	if status, body := rig.do(t, http.MethodGet, "/api/v1/auth/apikeys", "", ""); status != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET must be 401 or this test proves nothing; got %d, body %s", status, body)
	}

	rawKey, keyID := rig.createKey(t, "ledger-p0-10")

	// A key belonging to somebody else, planted straight into the store. The
	// list below must not contain it; without this the "scoped to the caller"
	// claim is satisfied by a handler that returns everything.
	stranger, err := rig.store.CreateKey("some-other-user", "not-yours", []string{"read"}, time.Time{})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: planting another user's key: %v", err)
	}
	strangerID := stranger.KeyInfo.ID

	// The whole point: the raw key, in an Authorization header, on the wire.
	status, body := rig.do(t, http.MethodGet, "/api/v1/auth/apikeys", rawKey, "")
	if status != http.StatusOK {
		t.Fatalf("API key authentication failed: status %d, body %s", status, body)
	}

	var listed []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(body), &listed); err != nil {
		t.Fatalf("decode list response %q: %v", body, err)
	}

	// The handler read the caller's identity from the API key, not from a
	// leftover JWT: it returned this user's keys, including the one just made.
	found := false
	for _, k := range listed {
		if k.ID == keyID {
			found = true
		}
		if k.ID == strangerID {
			t.Fatalf("the list returned another user's key %s; the handler is not scoping "+
				"to the identity the API key carries", k.ID)
		}
	}
	if !found {
		t.Fatalf("key %s missing from the response the API key itself authenticated: %s", keyID, body)
	}

	// And the key really is this user's — read from the store, which is where
	// ownership lives. P0-980 took `user_id` off the wire; asserting it from
	// the response body would now be asserting that the leak is still there.
	stored, err := rig.store.GetKey(keyID)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: the store has no record of %s: %v", keyID, err)
	}
	if stored.UserID != rig.userID {
		t.Fatalf("key %s is owned by %q, expected the authenticated user %q", keyID, stored.UserID, rig.userID)
	}

	// The response must not be carrying the storage record's secrets either.
	for _, banned := range []string{"key_hash", "user_id"} {
		if strings.Contains(body, banned) {
			t.Fatalf("list response carries %q: %s", banned, body)
		}
	}
}

// TestUnknownAPIKeyIsRejected guards the test above from passing for the wrong
// reason. If the rr_live_ branch ever waves keys through without consulting the
// store, this fails while the success case still passes.
func TestUnknownAPIKeyIsRejected(t *testing.T) {
	rig := newAPIKeyRig(t)

	forged := auth.APIKeyPrefix + strings.Repeat("ab", 20)
	status, body := rig.do(t, http.MethodGet, "/api/v1/auth/apikeys", forged, "")
	if status != http.StatusUnauthorized {
		t.Fatalf("a key the store never issued must be rejected; got %d, body %s", status, body)
	}
	if strings.Contains(body, "not configured") {
		t.Fatalf("rejected for the wrong reason — the store is not wired: %s", body)
	}
}

// TestRevokedAPIKeyStopsAuthenticating closes the loop: revocation issued over
// HTTP has to be visible to the middleware that validates the next request.
func TestRevokedAPIKeyStopsAuthenticating(t *testing.T) {
	rig := newAPIKeyRig(t)

	rawKey, keyID := rig.createKey(t, "revoke-me")
	if status, body := rig.do(t, http.MethodGet, "/api/v1/auth/apikeys", rawKey, ""); status != http.StatusOK {
		t.Fatalf("key must work before revocation: status %d, body %s", status, body)
	}

	if status, body := rig.do(t, http.MethodDelete, "/api/v1/auth/apikeys/"+keyID, rig.jwt, ""); status != http.StatusOK && status != http.StatusNoContent {
		t.Fatalf("revoke: status %d, body %s", status, body)
	}

	status, body := rig.do(t, http.MethodGet, "/api/v1/auth/apikeys", rawKey, "")
	if status != http.StatusUnauthorized {
		t.Fatalf("revoked key still authenticates: status %d, body %s", status, body)
	}
}
