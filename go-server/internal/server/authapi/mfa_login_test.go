// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package authapi

import (
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base32"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// MFA has to actually verify.
//
// handleLogin used to accept any non-empty MFACode on an MFA-protected account
// and then set the token's mfa claim from user.MFAEnabled, which records
// enrollment rather than verification. So enrolling in MFA made every later
// login look MFA-verified, and the submitted code was never checked against
// anything. auth.MFAService.VerifyTOTP existed the whole time, complete and
// tested, with no caller on this path.

// totpNow computes a valid 6-digit RFC 6238 code for a base32 secret.
//
// Reimplemented here rather than reused: the production generator is unexported
// in internal/security, and a test that borrowed it would agree with the
// implementation by construction instead of checking it.
func totpNow(t *testing.T, secret string, step int64) string {
	t.Helper()
	key, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(strings.ToUpper(secret))
	if err != nil {
		t.Fatalf("decode secret: %v", err)
	}
	var buf [8]byte
	binary.BigEndian.PutUint64(buf[:], uint64(time.Now().Unix()/30+step))
	mac := hmac.New(sha1.New, key)
	mac.Write(buf[:])
	sum := mac.Sum(nil)
	off := sum[len(sum)-1] & 0x0f
	code := (binary.BigEndian.Uint32(sum[off:off+4]) & 0x7fffffff) % 1000000
	return fmt.Sprintf("%06d", code)
}

const mfaTestSecret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"

// mfaLoginHarness builds a server whose single user is enrolled in MFA with a
// known secret, so a real code and a garbage code can both be posted at it.
func mfaLoginHarness(t *testing.T, username string) (*http.ServeMux, *auth.JWTService) {
	t.Helper()

	mfaStore := security.NewMFAStore(
		filepath.Join(t.TempDir(), "mfa.json"),
		[]byte("test-enc-key-32-bytes-long!!!!!!"),
	)
	if err := mfaStore.Save(&security.MFAStoreData{
		TOTPSecret: mfaTestSecret,
		EnrolledAt: time.Now(),
		IsEnrolled: true,
	}); err != nil {
		t.Fatalf("seed mfa store: %v", err)
	}

	userStore := testUserStoreWithName(t, username)
	user, err := userStore.GetByUsername(username)
	if err != nil {
		t.Fatalf("get user: %v", err)
	}
	user.MFAEnabled = true

	jwtSvc := testJWTService(t)
	mux, _ := newAuthTestMux(t,
		withJWT(jwtSvc),
		withUserStore(userStore),
		withRefreshStore(auth.NewRefreshTokenStore()),
		withRevocationSet(auth.NewRevocationSet()),
		withMFAService(auth.NewMFAService(mfaStore, nil, nil)),
	)
	return mux, jwtSvc
}

func postAuthJSON(t *testing.T, mux *http.ServeMux, path string, body map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(string(raw)))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

// TestLoginRejectsGarbageMFACode is the ledger verification: a wrong code must
// not authenticate, even alongside the correct password.
func TestLoginRejectsGarbageMFACode(t *testing.T) {
	mux, _ := mfaLoginHarness(t, "mfa-garbage-user")

	rec := postAuthJSON(t, mux, "/api/v1/auth/login", map[string]string{
		"username":  "mfa-garbage-user",
		"password":  "Password123!",
		"mfa_code":  "000000",
		"device_id": "test-device",
	})

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("login with a garbage MFA code returned %d, want 401. body: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "access_token") {
		t.Error("a rejected MFA login still handed back a token")
	}
}

// TestLoginAcceptsRealMFACode proves the rejection above is a real check rather
// than an endpoint that simply refuses everything.
func TestLoginAcceptsRealMFACode(t *testing.T) {
	mux, jwtSvc := mfaLoginHarness(t, "mfa-valid-user")

	rec := postAuthJSON(t, mux, "/api/v1/auth/login", map[string]string{
		"username":  "mfa-valid-user",
		"password":  "Password123!",
		"mfa_code":  totpNow(t, mfaTestSecret, 0),
		"device_id": "test-device",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("login with a valid MFA code returned %d, want 200. body: %s", rec.Code, rec.Body.String())
	}

	var resp struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode login response: %v", err)
	}
	if resp.AccessToken == "" {
		t.Fatal("valid MFA login returned no access token")
	}

	claims, err := jwtSvc.VerifyAccessToken(resp.AccessToken)
	if err != nil {
		t.Fatalf("validate token: %v", err)
	}
	if !claims.MFA {
		t.Error("token from a genuine MFA login does not carry mfa: true")
	}
}

// TestRefreshDoesNotMintMFAClaim is the second half of the ledger verification.
// A session that never passed MFA must not acquire the claim by refreshing.
func TestRefreshDoesNotMintMFAClaim(t *testing.T) {
	// A user enrolled in MFA, holding a refresh token issued without any MFA
	// verification -- exactly what the old login produced.
	userStore := testUserStoreWithName(t, "mfa-refresh-user")
	user, err := userStore.GetByUsername("mfa-refresh-user")
	if err != nil {
		t.Fatalf("get user: %v", err)
	}
	user.MFAEnabled = true

	jwtSvc := testJWTService(t)
	refreshStore := auth.NewRefreshTokenStore()
	mux, _ := newAuthTestMux(t,
		withJWT(jwtSvc),
		withUserStore(userStore),
		withRefreshStore(refreshStore),
		withRevocationSet(auth.NewRevocationSet()),
	)

	token, err := auth.GenerateRefreshToken()
	if err != nil {
		t.Fatalf("generate refresh token: %v", err)
	}
	refreshStore.Store(user.ID, auth.Sha256Hex(token), time.Hour, false)

	rec := postAuthJSON(t, mux, "/api/v1/auth/refresh", map[string]string{"refresh_token": token})
	if rec.Code != http.StatusOK {
		t.Fatalf("refresh returned %d, want 200. body: %s", rec.Code, rec.Body.String())
	}

	var resp struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode refresh response: %v", err)
	}
	claims, err := jwtSvc.VerifyAccessToken(resp.AccessToken)
	if err != nil {
		t.Fatalf("validate refreshed token: %v", err)
	}
	if claims.MFA {
		t.Error("refresh minted mfa: true for a session that never passed an MFA challenge")
	}
}

// TestRefreshPreservesEarnedMFAClaim is the counterpart: refreshing must not
// silently downgrade a session that did pass MFA, or every refresh would lock
// the user out of anything MFA-gated.
func TestRefreshPreservesEarnedMFAClaim(t *testing.T) {
	mux, jwtSvc := mfaLoginHarness(t, "mfa-preserve-user")

	rec := postAuthJSON(t, mux, "/api/v1/auth/login", map[string]string{
		"username":  "mfa-preserve-user",
		"password":  "Password123!",
		"mfa_code":  totpNow(t, mfaTestSecret, 0),
		"device_id": "test-device",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("login returned %d: %s", rec.Code, rec.Body.String())
	}
	var login struct {
		RefreshToken string `json:"refresh_token"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &login); err != nil {
		t.Fatalf("decode login: %v", err)
	}
	if login.RefreshToken == "" {
		t.Fatal("login returned no refresh token")
	}

	rec = postAuthJSON(t, mux, "/api/v1/auth/refresh", map[string]string{"refresh_token": login.RefreshToken})
	if rec.Code != http.StatusOK {
		t.Fatalf("refresh returned %d: %s", rec.Code, rec.Body.String())
	}
	var refreshed struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &refreshed); err != nil {
		t.Fatalf("decode refresh: %v", err)
	}
	claims, err := jwtSvc.VerifyAccessToken(refreshed.AccessToken)
	if err != nil {
		t.Fatalf("validate refreshed token: %v", err)
	}
	if !claims.MFA {
		t.Error("refreshing a genuinely MFA-verified session dropped the mfa claim")
	}
}

// TestMFAEnabledAccountFailsClosedWithoutVerifier pins the no-fallback rule: if
// the MFA service is missing, an MFA account must not degrade to password-only,
// or breaking the verifier becomes the cheapest way to bypass MFA.
func TestMFAEnabledAccountFailsClosedWithoutVerifier(t *testing.T) {
	userStore := testUserStoreWithName(t, "mfa-nosvc-user")
	user, err := userStore.GetByUsername("mfa-nosvc-user")
	if err != nil {
		t.Fatalf("get user: %v", err)
	}
	user.MFAEnabled = true

	mux, _ := newAuthTestMux(t,
		withJWT(testJWTService(t)),
		withUserStore(userStore),
		withRefreshStore(auth.NewRefreshTokenStore()),
		withRevocationSet(auth.NewRevocationSet()),
		// deliberately no MFA service
	)

	rec := postAuthJSON(t, mux, "/api/v1/auth/login", map[string]string{
		"username":  "mfa-nosvc-user",
		"password":  "Password123!",
		"mfa_code":  "123456",
		"device_id": "test-device",
	})
	if rec.Code == http.StatusOK {
		t.Fatalf("login succeeded on an MFA account with no verifier available; body: %s", rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "access_token") {
		t.Error("a login that could not verify MFA still handed back a token")
	}
}
