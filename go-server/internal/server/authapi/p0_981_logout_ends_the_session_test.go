// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package authapi_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/server"
	"github.com/thornveil-ai/rigrun/internal/server/authapi"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-981 — LOGOUT DID NOT END THE SESSION IT LOGGED OUT OF
// ---------------------------------------------------------------------------
//
// handleLogout's doc comment said "Revokes the refresh token and terminates the
// session". It did the first half. The auth.Session record stayed Active, so
// GET /api/v1/auth/sessions went on listing the device as live for the full
// 24-hour session lifetime after the credential behind it was dead — on the one
// screen a user consults to answer "is anything still signed in?".
//
// The client half of P0-981 is that NOTHING IN THE DESKTOP CALLED THIS ROUTE AT
// ALL; see useAuth.signOut and the test beside settings-account-tab.
// ---------------------------------------------------------------------------

func newLogoutRig(t *testing.T) (*httptest.Server, *auth.JWTService, *auth.SessionStore, *auth.User) {
	t.Helper()

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-logout-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: NewJWTService: %v", err)
	}

	userStore := auth.NewUserStore()
	user, err := userStore.CreateUser("logout-owner", "correct-horse-battery-staple", "user")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: CreateUser: %v", err)
	}

	sessionStore, err := auth.NewSessionStore("")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: NewSessionStore: %v", err)
	}
	t.Cleanup(func() { _ = sessionStore.Close() })

	mux := http.NewServeMux()
	authapi.NewService(
		jwtSvc, userStore, nil, auth.NewRefreshTokenStore(),
		nil, sessionStore,
		nil, nil, nil, nil, nil,
	).RegisterRoutes(mux)

	ts := httptest.NewServer(server.JWTAuthMiddleware(jwtSvc, nil, nil)(mux))
	t.Cleanup(ts.Close)

	return ts, jwtSvc, sessionStore, user
}

func TestLogoutTerminatesTheSessionItWasCalledOn(t *testing.T) {
	ts, jwtSvc, sessions, user := newLogoutRig(t)

	mine, err := sessions.CreateSession(user.ID, "dev-mine", "This device", "ua", "127.0.0.1")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: CreateSession: %v", err)
	}
	other, err := sessions.CreateSession(user.ID, "dev-other", "Laptop", "ua2", "10.0.0.9")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: CreateSession: %v", err)
	}

	tok, err := jwtSvc.GenerateAccessToken(user.ID, "user", []string{"read"}, mine.ID, false, "dev-mine")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: GenerateAccessToken: %v", err)
	}

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/auth/logout", nil)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+tok)

	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: POST logout: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("COULD NOT CHECK: logout returned %d, want 204", resp.StatusCode)
	}

	// The session this call was made on is gone from the live list...
	live := sessions.GetUserSessions(user.ID)
	for _, s := range live {
		if s.ID == mine.ID {
			t.Errorf("logout left its own session Active; GET /auth/sessions would still "+
				"list %q as a signed-in device", s.DeviceName)
		}
	}
	// ...and the OTHER device is untouched, because signing out here is not
	// signing out everywhere. (The Account tab has a separate control for that,
	// and it says what it does.)
	foundOther := false
	for _, s := range live {
		if s.ID == other.ID {
			foundOther = true
		}
	}
	if !foundOther {
		t.Error("logout terminated a session it was not called on")
	}
	if len(live) != 1 {
		t.Errorf("expected exactly the other device to remain, got %d sessions", len(live))
	}
}

// TestLogoutWithoutASessionClaimIsStillAcceptable covers the path a client on
// an older token takes: no `sid`, nothing to terminate, and the logout must not
// fail because of it.
func TestLogoutWithoutASessionClaimIsStillAcceptable(t *testing.T) {
	ts, jwtSvc, sessions, user := newLogoutRig(t)

	if _, err := sessions.CreateSession(user.ID, "dev", "Device", "ua", "127.0.0.1"); err != nil {
		t.Fatalf("COULD NOT CHECK: CreateSession: %v", err)
	}

	tok, err := jwtSvc.GenerateAccessToken(user.ID, "user", []string{"read"}, "", false, "dev")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: GenerateAccessToken: %v", err)
	}

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/auth/logout", nil)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+tok)

	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: POST logout: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("logout with no sid claim returned %d, want 204", resp.StatusCode)
	}
	// Nothing was guessed at: a logout that cannot name a session terminates
	// none, rather than picking one.
	if got := len(sessions.GetUserSessions(user.ID)); got != 1 {
		t.Errorf("a logout with no session claim terminated something; %d sessions remain, want 1", got)
	}
}

func TestLoginCreatesTheSessionTheAccountTabLists(t *testing.T) {
	ts, _, sessions, user := newLogoutRig(t)

	loginBody := bytes.NewBufferString(`{"username":"logout-owner","password":"correct-horse-battery-staple"}`)
	loginResp, err := ts.Client().Post(ts.URL+"/api/v1/auth/login", "application/json", loginBody)
	if err != nil {
		t.Fatalf("POST login: %v", err)
	}
	defer loginResp.Body.Close()
	if loginResp.StatusCode != http.StatusOK {
		t.Fatalf("login status = %d, want 200", loginResp.StatusCode)
	}
	var loginOut struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.NewDecoder(loginResp.Body).Decode(&loginOut); err != nil {
		t.Fatalf("decode login response: %v", err)
	}

	listReq, err := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/auth/sessions", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	listReq.Header.Set("Authorization", "Bearer "+loginOut.AccessToken)
	listResp, err := ts.Client().Do(listReq)
	if err != nil {
		t.Fatalf("GET sessions: %v", err)
	}
	defer listResp.Body.Close()
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("GET sessions status = %d, want 200", listResp.StatusCode)
	}
	var listed []struct {
		ID         string `json:"id"`
		DeviceName string `json:"device_name"`
		IsCurrent  bool   `json:"is_current"`
	}
	if err := json.NewDecoder(listResp.Body).Decode(&listed); err != nil {
		t.Fatalf("decode sessions: %v", err)
	}
	if len(listed) != 1 {
		t.Fatalf("len(listed) = %d, want 1", len(listed))
	}
	if !listed[0].IsCurrent {
		t.Errorf("listed[0].IsCurrent = false, want true")
	}
	if listed[0].DeviceName != "This device" {
		t.Errorf("listed[0].DeviceName = %q, want %q", listed[0].DeviceName, "This device")
	}

	logoutReq, err := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/auth/logout", nil)
	if err != nil {
		t.Fatalf("NewRequest logout: %v", err)
	}
	logoutReq.Header.Set("Authorization", "Bearer "+loginOut.AccessToken)
	logoutResp, err := ts.Client().Do(logoutReq)
	if err != nil {
		t.Fatalf("POST logout: %v", err)
	}
	_ = logoutResp.Body.Close()
	if logoutResp.StatusCode != http.StatusNoContent {
		t.Fatalf("logout status = %d, want 204", logoutResp.StatusCode)
	}
	if got := len(sessions.GetUserSessions(user.ID)); got != 0 {
		t.Errorf("after logout GetUserSessions = %d, want 0", got)
	}
}

func TestRefreshKeepsOneSessionRow(t *testing.T) {
	ts, _, _, _ := newLogoutRig(t)

	loginBody := bytes.NewBufferString(`{"username":"logout-owner","password":"correct-horse-battery-staple"}`)
	loginResp, err := ts.Client().Post(ts.URL+"/api/v1/auth/login", "application/json", loginBody)
	if err != nil {
		t.Fatalf("POST login: %v", err)
	}
	defer loginResp.Body.Close()
	var loginOut struct {
		RefreshToken string `json:"refresh_token"`
	}
	if err := json.NewDecoder(loginResp.Body).Decode(&loginOut); err != nil {
		t.Fatalf("decode login response: %v", err)
	}

	refBody, _ := json.Marshal(map[string]string{"refresh_token": loginOut.RefreshToken})
	refResp, err := ts.Client().Post(ts.URL+"/api/v1/auth/refresh", "application/json", bytes.NewReader(refBody))
	if err != nil {
		t.Fatalf("POST refresh: %v", err)
	}
	defer refResp.Body.Close()
	if refResp.StatusCode != http.StatusOK {
		t.Fatalf("refresh status = %d, want 200", refResp.StatusCode)
	}
	var refOut struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.NewDecoder(refResp.Body).Decode(&refOut); err != nil {
		t.Fatalf("decode refresh response: %v", err)
	}

	listReq, err := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/auth/sessions", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	listReq.Header.Set("Authorization", "Bearer "+refOut.AccessToken)
	listResp, err := ts.Client().Do(listReq)
	if err != nil {
		t.Fatalf("GET sessions: %v", err)
	}
	defer listResp.Body.Close()
	var listed []struct {
		ID        string `json:"id"`
		IsCurrent bool   `json:"is_current"`
	}
	if err := json.NewDecoder(listResp.Body).Decode(&listed); err != nil {
		t.Fatalf("decode sessions: %v", err)
	}
	if len(listed) != 1 {
		t.Fatalf("after refresh len(listed) = %d, want 1", len(listed))
	}
	if !listed[0].IsCurrent {
		t.Errorf("after refresh listed[0].IsCurrent = false, want true")
	}
}
