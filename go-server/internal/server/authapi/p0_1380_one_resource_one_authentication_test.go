// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package authapi_test

import (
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

// ---------------------------------------------------------------------------
// FINISH.md P0-1380 -- ONE RESOURCE, TWO AUTHENTICATIONS
// ---------------------------------------------------------------------------
//
// The API-key resource was served by SIX handlers differing by the casing of
// three letters -- handleListApiKeys/handleListAPIKeys,
// handleCreateApiKey/handleCreateAPIKey, handleRevokeApiKey/handleRevokeAPIKey
// -- bound one family per URL prefix. That is not a duplication defect. It is
// a SECURITY defect, because the two families did not agree about who is
// allowed to ask:
//
//   - GET /v1/auth/apikeys had NO claims check of its own. With no credential
//     in context it called httputil.GetUserID, which folds "nobody
//     authenticated" into a sentinel STRING, looked that sentinel up in the
//     key store, found nothing, and answered 200 with []. A caller cannot tell
//     that from "you have no keys." The /api/v1 twin answered 401.
//
//   - With no key store configured, /v1 list answered 200 [] and /v1 revoke
//     answered 204 No Content -- a revocation that never happened, reported as
//     success. The /api/v1 twins answered 500.
//
//   - The response shapes disagreed in the NAME of the same field --
//     `last_used` against `last_used_at` -- and the /v1 view omitted
//     key_prefix, scopes, revoked and revoked_at entirely.
//
//   - The create bodies disagreed: /v1 read `expires_in` SECONDS and ignored
//     any requested scopes; /api/v1 read `expires_at` RFC 3339 and honoured
//     them. The same POST body therefore minted two different credentials
//     depending on which prefix it was sent to.
//
// The outer JWTAuthMiddleware refused an anonymous caller on both prefixes, so
// nothing was exploitable through the shipped server -- that was checked, and
// the first draft of this finding claimed a key_hash leak that does NOT
// reproduce. What was real is that the /v1 family's own defence was a
// placeholder string, and defence-in-depth that depends entirely on one outer
// layer is the layer this repository has twice shipped disabled.
//
// THE FIRST TWO TESTS MOUNT THE ROUTES ON A BARE MUX, WITH NO MIDDLEWARE, ON
// PURPOSE. They ask what the HANDLER does, which is the half the middleware
// hides.
// ---------------------------------------------------------------------------

// bareKeyRig mounts authapi's routes with NO auth middleware, so each handler
// answers for itself.
type bareKeyRig struct {
	ts    *httptest.Server
	store *auth.APIKeyStore
}

func newBareKeyRig(t *testing.T, withStore bool) *bareKeyRig {
	t.Helper()

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-apikey-fork-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: NewJWTService: %v", err)
	}

	var keyStore *auth.APIKeyStore
	if withStore {
		keyStore, err = auth.OpenAPIKeyStore(t.TempDir()+"/auth/apikeys.json", nil)
		if err != nil {
			t.Fatalf("COULD NOT CHECK: OpenAPIKeyStore: %v", err)
		}
	}

	mux := http.NewServeMux()
	authapi.NewService(
		jwtSvc, auth.NewUserStore(), nil, auth.NewRefreshTokenStore(),
		keyStore,
		nil, nil, nil, nil, nil, nil,
	).RegisterRoutes(mux)

	ts := httptest.NewServer(mux)
	t.Cleanup(ts.Close)
	return &bareKeyRig{ts: ts, store: keyStore}
}

func (rig *bareKeyRig) anon(t *testing.T, method, path, body string) (int, string) {
	t.Helper()
	var rdr io.Reader
	if body != "" {
		rdr = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, rig.ts.URL+path, rdr)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: NewRequest %s %s: %v", method, path, err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := rig.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %s %s: %v", method, path, err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: read body of %s %s: %v", method, path, err)
	}
	return resp.StatusCode, string(raw)
}

// TestP01380_AnonymousListIsRefusedOnBothPrefixes is the security half.
//
// An unauthenticated caller must get a REFUSAL, not an empty list. "200 []" is
// indistinguishable from "you have no keys", and it was what the /v1 handler
// answered because GetUserID hands absence back as a string.
func TestP01380_AnonymousListIsRefusedOnBothPrefixes(t *testing.T) {
	rig := newBareKeyRig(t, true)

	for _, path := range []string{"/v1/auth/apikeys", "/api/v1/auth/apikeys"} {
		status, body := rig.anon(t, http.MethodGet, path, "")
		if strings.TrimSpace(body) == "[]" {
			t.Errorf("GET %s with no credentials answered an EMPTY LIST. "+
				"A caller cannot distinguish that from \"you have no keys\".", path)
		}
		if status != http.StatusUnauthorized {
			t.Errorf("GET %s with no credentials: status %d, want 401\nbody: %s",
				path, status, body)
		}
	}
}

// TestP01380_AnonymousRevokeIsRefusedOnBothPrefixes.
//
// 204 No Content is the wire's word for "done". A revoke that never ran must
// not say it.
func TestP01380_AnonymousRevokeIsRefusedOnBothPrefixes(t *testing.T) {
	rig := newBareKeyRig(t, false) // no store: the case /v1 answered 204 to

	for _, path := range []string{"/v1/auth/apikeys/some-id", "/api/v1/auth/apikeys/some-id"} {
		status, body := rig.anon(t, http.MethodDelete, path, "")
		if status == http.StatusNoContent {
			t.Errorf("DELETE %s with no credentials and no key store answered 204 -- "+
				"a revocation that never happened, reported as success.", path)
		}
		if status < 400 {
			t.Errorf("DELETE %s with no credentials: status %d, want a refusal\nbody: %s",
				path, status, body)
		}
	}
}

// TestP01380_ListShapeIsIdenticalOnBothPrefixes is the contract half.
//
// One resource has one wire shape. `last_used` against `last_used_at` for the
// same field is the whole finding in two field names.
func TestP01380_ListShapeIsIdenticalOnBothPrefixes(t *testing.T) {
	rig := newKeyViewRig(t) // authenticated rig from p0_980; JWT middleware on

	if _, err := rig.store.CreateKey(rig.user.ID, "shape-parity", []string{"read"}, time.Time{}); err != nil {
		t.Fatalf("COULD NOT CHECK: CreateKey: %v", err)
	}

	statusV1, bodyV1 := rig.do(t, http.MethodGet, "/v1/auth/apikeys", "")
	statusAPI, bodyAPI := rig.do(t, http.MethodGet, "/api/v1/auth/apikeys", "")

	if statusV1 != statusAPI {
		t.Errorf("GET /v1/auth/apikeys answered %d, GET /api/v1/auth/apikeys answered %d", statusV1, statusAPI)
	}
	if bodyV1 != bodyAPI {
		t.Errorf("one resource, two wire shapes:\n  /v1     : %s\n  /api/v1 : %s", bodyV1, bodyAPI)
	}

	// And name the specific disagreement, so a failure reads as a diagnosis.
	var v1 []map[string]any
	if err := json.Unmarshal([]byte(bodyV1), &v1); err != nil {
		t.Fatalf("COULD NOT CHECK: /v1 list body is not a JSON array: %v (%s)", err, bodyV1)
	}
	if len(v1) != 1 {
		t.Fatalf("COULD NOT CHECK: /v1 list returned %d keys, want 1", len(v1))
	}
	for _, field := range []string{"key_prefix", "scopes", "revoked", "last_used_at"} {
		if _, ok := v1[0][field]; !ok {
			t.Errorf("/v1 list omits %q, which /api/v1 sends for the same key", field)
		}
	}
	if _, ok := v1[0]["last_used"]; ok {
		t.Errorf("/v1 list still spells the last-use field \"last_used\"; /api/v1 spells it \"last_used_at\"")
	}
}

// TestP01380_CreateBodyMeansTheSameThingOnBothPrefixes.
//
// The same POST body must mint the same credential. /v1 read `expires_in`
// seconds and dropped `scopes`; /api/v1 read `expires_at` RFC 3339 and
// honoured them, so one body produced two different keys.
func TestP01380_CreateBodyMeansTheSameThingOnBothPrefixes(t *testing.T) {
	rig := newKeyViewRig(t)

	expires := time.Now().Add(72 * time.Hour).UTC().Format(time.RFC3339)
	body := `{"name":"parity","scopes":["read"],"expires_at":"` + expires + `"}`

	decode := func(path string) map[string]any {
		status, raw := rig.do(t, http.MethodPost, path, body)
		if status != http.StatusCreated {
			t.Fatalf("POST %s: status %d, want 201\nbody: %s", path, status, raw)
		}
		var out map[string]any
		if err := json.Unmarshal([]byte(raw), &out); err != nil {
			t.Fatalf("COULD NOT CHECK: POST %s body is not a JSON object: %v (%s)", path, err, raw)
		}
		return out
	}

	v1 := decode("/v1/auth/apikeys")
	api := decode("/api/v1/auth/apikeys")

	keysOf := func(m map[string]any) []string {
		out := make([]string, 0, len(m))
		for k := range m {
			out = append(out, k)
		}
		return out
	}

	if len(v1) != len(api) {
		t.Errorf("create responses have different shapes:\n  /v1     : %v\n  /api/v1 : %v",
			keysOf(v1), keysOf(api))
	}
	for k := range api {
		if _, ok := v1[k]; !ok {
			t.Errorf("/api/v1 create returns %q; /v1 create does not", k)
		}
	}

	// The expiry the caller asked for must be honoured on both prefixes. /v1
	// ignored `expires_at` entirely (it read `expires_in` SECONDS), so the key
	// it minted never expired.
	expiryOf := func(m map[string]any) any {
		if info, ok := m["key_info"].(map[string]any); ok {
			return info["expires_at"]
		}
		return m["expires_at"]
	}
	if expiryOf(v1) == nil {
		t.Errorf("POST /v1/auth/apikeys was asked for expires_at=%s and minted a key that NEVER EXPIRES", expires)
	}
}
