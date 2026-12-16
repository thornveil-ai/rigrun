// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package authapi_test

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
	"github.com/thornveil-ai/rigrun/internal/server"
	"github.com/thornveil-ai/rigrun/internal/server/authapi"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-980 — THE STORED RECORD WAS THE RESPONSE BODY
// ---------------------------------------------------------------------------
//
// handleListAPIKeys ended `httputil.WriteJSON(w, http.StatusOK, keys)` where
// keys is []*auth.APIKey — the STORAGE record. It carries `key_hash`, the
// SHA-256 of the full credential, and `user_id`. handleGetAPIKey and the
// `key_info` of handleCreateAPIKey did the same with a single record.
//
// So the digest of every API key the server holds was in the body of an
// ordinary GET: in the renderer's heap, in any proxy on the path, in any HAR a
// user saves, and in anything that logs response bodies. A hash off the wire is
// attacked offline — no rate limit, no lockout, no audit trail — and the key is
// a fixed prefix plus 20 bytes from the store's own generator.
//
// Nothing noticed because the desktop's APIKeyInfo interface never declared
// key_hash, and TypeScript drops an undeclared field in silence. This test is
// the half that the client could not perform: it reads the RAW BYTES, so a
// field no client declares is still visible here.
//
// The assertions are on the raw body and on the decoded key set, not on a
// hand-listed denylist of two names: a field added to auth.APIKey must not
// reach the wire just because nobody thought to ban it.
// ---------------------------------------------------------------------------

type keyViewRig struct {
	ts       *httptest.Server
	jwtSvc   *auth.JWTService
	store    *auth.APIKeyStore
	user     *auth.User
	otherUID string
}

func newKeyViewRig(t *testing.T) *keyViewRig {
	t.Helper()

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-apikey-view-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: NewJWTService: %v", err)
	}

	keyStore, err := auth.OpenAPIKeyStore(t.TempDir()+"/auth/apikeys.json", nil)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: OpenAPIKeyStore: %v", err)
	}

	userStore := auth.NewUserStore()
	user, err := userStore.CreateUser("key-view-owner", "correct-horse-battery-staple", "admin")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: CreateUser: %v", err)
	}

	mux := http.NewServeMux()
	authapi.NewService(
		jwtSvc, userStore, nil, auth.NewRefreshTokenStore(),
		keyStore,
		nil, nil, nil, nil, nil, nil,
	).RegisterRoutes(mux)

	ts := httptest.NewServer(server.JWTAuthMiddleware(jwtSvc, nil, keyStore)(mux))
	t.Cleanup(ts.Close)

	return &keyViewRig{ts: ts, jwtSvc: jwtSvc, store: keyStore, user: user}
}

func (rig *keyViewRig) token(t *testing.T) string {
	t.Helper()
	tok, err := rig.jwtSvc.GenerateAccessToken(
		rig.user.ID, "admin", []string{"read", "write", "admin"},
		"session-under-test", false, "device-under-test",
	)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: GenerateAccessToken: %v", err)
	}
	return tok
}

func (rig *keyViewRig) do(t *testing.T, method, path, body string) (int, string) {
	t.Helper()
	var rdr io.Reader
	if body != "" {
		rdr = bytes.NewBufferString(body)
	}
	req, err := http.NewRequest(method, rig.ts.URL+path, rdr)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+rig.token(t))
	req.Header.Set("Content-Type", "application/json")

	resp, err := rig.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %s %s: %v", method, path, err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: read body: %v", err)
	}
	return resp.StatusCode, string(raw)
}

// allowedKeyViewFields is the whole contract. It is compared against the keys
// PRESENT in the response, so this fails on an added field rather than only on
// the two that were found.
var allowedKeyViewFields = map[string]bool{
	"id": true, "name": true, "key_prefix": true, "scopes": true,
	"created_at": true, "last_used_at": true, "expires_at": true,
	"revoked": true, "revoked_at": true,
}

func assertNoStorageFields(t *testing.T, where, body string, obj map[string]json.RawMessage) {
	t.Helper()

	// The raw-byte check first: it catches a leak nested anywhere, including a
	// field this test's decoder shape would skip past.
	for _, banned := range []string{"key_hash", "user_id"} {
		if strings.Contains(body, banned) {
			t.Errorf("%s: response body contains %q. auth.APIKey is the STORAGE record; "+
				"the wire gets authapi.APIKeyView.\nbody: %s", where, banned, body)
		}
	}
	for name := range obj {
		if !allowedKeyViewFields[name] {
			t.Errorf("%s: response carries field %q, which APIKeyView does not declare. "+
				"Add it to APIKeyView and to allowedKeyViewFields deliberately, or stop "+
				"marshalling the stored record.", where, name)
		}
	}
}

func TestListAPIKeysDoesNotShipTheKeyHash(t *testing.T) {
	rig := newKeyViewRig(t)

	// One key that never expires and has never been used — the P0-982 shape —
	// and one with a real expiry, so the null assertions below cannot be
	// satisfied by nulling everything.
	if _, err := rig.store.CreateKey(rig.user.ID, "never-expires", []string{"chat:read"}, time.Time{}); err != nil {
		t.Fatalf("COULD NOT CHECK: CreateKey: %v", err)
	}
	if _, err := rig.store.CreateKey(rig.user.ID, "expires", []string{"chat:read"}, time.Now().Add(72*time.Hour)); err != nil {
		t.Fatalf("COULD NOT CHECK: CreateKey: %v", err)
	}

	status, body := rig.do(t, http.MethodGet, "/api/v1/auth/apikeys", "")
	if status != http.StatusOK {
		t.Fatalf("COULD NOT CHECK: list returned %d: %s", status, body)
	}

	var rows []map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &rows); err != nil {
		t.Fatalf("COULD NOT CHECK: list body is not a JSON array: %v (%s)", err, body)
	}
	if len(rows) != 2 {
		t.Fatalf("COULD NOT CHECK: expected 2 keys, got %d: %s", len(rows), body)
	}

	for _, row := range rows {
		assertNoStorageFields(t, "GET /api/v1/auth/apikeys", body, row)
	}

	// P0-982, on the same bytes: the key that never expires says so with null,
	// not with a year-1 timestamp every client reads as a date in the past.
	byName := map[string]map[string]json.RawMessage{}
	for _, row := range rows {
		var name string
		if err := json.Unmarshal(row["name"], &name); err != nil {
			t.Fatalf("COULD NOT CHECK: name is not a string: %v", err)
		}
		byName[name] = row
	}
	if got := string(byName["never-expires"]["expires_at"]); got != "null" {
		t.Errorf("a key with no expiry must send expires_at null, got %s — "+
			"APIKeyManager.getKeyStatus calls any past date EXPIRED", got)
	}
	if got := string(byName["never-expires"]["last_used_at"]); got != "null" {
		t.Errorf("a key never used must send last_used_at null, got %s — "+
			"the client rendered the zero value as \"Jan 1, 1, 12:00 AM\"", got)
	}
	// Control: a real expiry survives, so the guard above cannot be met by
	// nulling the field unconditionally.
	if got := string(byName["expires"]["expires_at"]); got == "null" {
		t.Error("a key WITH an expiry must still send it; expires_at came back null")
	}
	// And the key that is always present: absent and null are not two states.
	if _, ok := byName["never-expires"]["expires_at"]; !ok {
		t.Error("expires_at must be present-and-null, not omitted")
	}
}

func TestGetAPIKeyDoesNotShipTheKeyHash(t *testing.T) {
	rig := newKeyViewRig(t)

	created, err := rig.store.CreateKey(rig.user.ID, "single", []string{"chat:read"}, time.Time{})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: CreateKey: %v", err)
	}

	status, body := rig.do(t, http.MethodGet, "/api/v1/auth/apikeys/"+created.KeyInfo.ID, "")
	if status != http.StatusOK {
		t.Fatalf("COULD NOT CHECK: get returned %d: %s", status, body)
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &obj); err != nil {
		t.Fatalf("COULD NOT CHECK: get body is not a JSON object: %v (%s)", err, body)
	}
	assertNoStorageFields(t, "GET /api/v1/auth/apikeys/{id}", body, obj)
}

func TestCreateAPIKeyDoesNotShipTheKeyHashBesideTheKey(t *testing.T) {
	rig := newKeyViewRig(t)

	// P0-1160: `read`, not `chat:read`. This test is about what the CREATE
	// RESPONSE contains, and `chat:read` is a scope the server cannot grant, so
	// the fixture turned a body-shape assertion into a 403 and the test
	// correctly reported COULD NOT CHECK. `read` is a real member of
	// auth.GrantableScopes and one the rig's caller holds.
	status, body := rig.do(t, http.MethodPost, "/api/v1/auth/apikeys", `{"name":"fresh","scopes":["read"]}`)
	if status != http.StatusCreated {
		t.Fatalf("COULD NOT CHECK: create returned %d: %s", status, body)
	}

	var envelope struct {
		Key     string                     `json:"key"`
		KeyInfo map[string]json.RawMessage `json:"key_info"`
	}
	if err := json.Unmarshal([]byte(body), &envelope); err != nil {
		t.Fatalf("COULD NOT CHECK: create body did not decode: %v (%s)", err, body)
	}
	if !strings.HasPrefix(envelope.Key, auth.APIKeyPrefix) {
		t.Fatalf("COULD NOT CHECK: create returned no raw key: %s", body)
	}
	assertNoStorageFields(t, "POST /api/v1/auth/apikeys", body, envelope.KeyInfo)

	// The raw key is returned exactly once, by design; its DIGEST must not
	// travel with it. Handing over both makes the one-time-display property
	// worthless for anyone who captured the response.
	if strings.Contains(body, auth.Sha256Hex(envelope.Key)) {
		t.Error("the create response carries the hash of the key it just issued")
	}
}

// TestTheV1ApiKeyInfoAlsoSpellsNeverAsNull covers the /v1 PREFIX.
//
// It used to cover the other route FAMILY: /v1/auth/apikeys projected through
// ApiKeyInfo, which had the same `,omitempty` timestamps, and two families with
// two behaviours is how P0-982 survived. P0-1380 collapsed that second family --
// /v1 and /api/v1 now share one handler and one view -- so what this test still
// buys is that the collapse HOLDS: the /v1 spelling must keep answering with
// the same nulls, under the field name APIKeyView actually uses.
func TestTheV1ApiKeyInfoAlsoSpellsNeverAsNull(t *testing.T) {
	rig := newKeyViewRig(t)

	if _, err := rig.store.CreateKey(rig.user.ID, "v1-never", []string{"chat:read"}, time.Time{}); err != nil {
		t.Fatalf("COULD NOT CHECK: CreateKey: %v", err)
	}

	status, body := rig.do(t, http.MethodGet, "/v1/auth/apikeys", "")
	if status != http.StatusOK {
		t.Fatalf("COULD NOT CHECK: v1 list returned %d: %s", status, body)
	}
	var rows []map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &rows); err != nil {
		t.Fatalf("COULD NOT CHECK: v1 list body is not an array: %v (%s)", err, body)
	}
	if len(rows) != 1 {
		t.Fatalf("COULD NOT CHECK: expected 1 key, got %d: %s", len(rows), body)
	}
	if got := string(rows[0]["expires_at"]); got != "null" {
		t.Errorf("/v1 expires_at for a never-expiring key: got %s, want null", got)
	}
	if got := string(rows[0]["last_used_at"]); got != "null" {
		t.Errorf("/v1 last_used_at for an unused key: got %s, want null", got)
	}
	if _, ok := rows[0]["last_used"]; ok {
		t.Errorf("/v1 still spells the last-use field \"last_used\"; the one handler "+
			"serving both prefixes spells it \"last_used_at\": %s", body)
	}
	if strings.Contains(body, "key_hash") {
		t.Errorf("/v1 list leaked key_hash: %s", body)
	}
}
