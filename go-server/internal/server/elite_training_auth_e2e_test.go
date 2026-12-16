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
	"github.com/thornveil-ai/rigrun/internal/server/elite"
	"github.com/thornveil-ai/rigrun/internal/server/localowner"
	"github.com/thornveil-ai/rigrun/internal/training"
)

// TestEliteTrainingRoutesRealServerLoginE2E stands up the real Server middleware
// chain (buildHandler — modelled on apikey_auth_e2e_test.go:96), mounts both
// authapi and elite on s.Mux(), signs in over HTTP via POST /api/v1/auth/login,
// and proves:
//  1. Unauthenticated requests get 401.
//  2. A normal authenticated user ("user" role) gets 403 on all five training
//     mutation routes.
//  3. The local owner ("admin" role provisioned per cmd/serve/main.go:1438) logs
//     in via POST /api/v1/auth/login and reaches the training handlers (400 with
//     field name on hostile payload, 202 on valid start, 400 on idle cancel).
func TestEliteTrainingRoutesRealServerLoginE2E(t *testing.T) {
	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:          "rigrun-elite-e2e-test",
		AccessTokenTTL:  time.Hour,
		RefreshTokenTTL: 24 * time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}

	keyStore, err := auth.OpenAPIKeyStore(t.TempDir()+"/auth/apikeys.json", nil)
	if err != nil {
		t.Fatalf("OpenAPIKeyStore: %v", err)
	}

	cred, err := localowner.Ensure(t.TempDir())
	if err != nil {
		t.Fatalf("localowner.Ensure: %v", err)
	}

	userStore := auth.NewUserStore()
	if _, err := userStore.CreateUserWithID(cred.UserID, cred.Username, cred.Password, "admin"); err != nil {
		t.Fatalf("CreateUserWithID(local-owner): %v", err)
	}
	const memberUser = "member-under-test"
	const memberPass = "correct-horse-battery-staple"
	if _, err := userStore.CreateUser(memberUser, memberPass, "user"); err != nil {
		t.Fatalf("CreateUser(member): %v", err)
	}

	trainer, err := training.NewTrainer(nil, training.NewDatasetBuilder(nil), t.TempDir())
	if err != nil {
		t.Fatalf("NewTrainer: %v", err)
	}
	t.Cleanup(func() {
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if trainer.ActiveJob() == nil {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
	})

	s := NewServerWithConfig(0, ServerConfig{
		JWTService:  jwtSvc,
		APIKeyStore: keyStore,
	})
	authapi.NewService(
		jwtSvc, userStore, nil, auth.NewRefreshTokenStore(),
		keyStore,
		nil, nil, nil, nil, nil, nil,
	).RegisterRoutes(s.Mux())
	elite.NewService(nil, nil, nil, trainer, nil).RegisterRoutes(s.Mux())

	handler, err := s.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}
	if s.rateLimiter != nil {
		t.Cleanup(s.rateLimiter.Stop)
	}
	if s.authMode() != authModeJWT {
		t.Fatalf("expected authModeJWT, got %d", s.authMode())
	}

	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	doJSON := func(method, path, bearer, body string) (int, string) {
		t.Helper()
		var rdr io.Reader
		if body != "" {
			rdr = bytes.NewBufferString(body)
		}
		req, reqErr := http.NewRequest(method, ts.URL+path, rdr)
		if reqErr != nil {
			t.Fatalf("NewRequest: %v", reqErr)
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, doErr := ts.Client().Do(req)
		if doErr != nil {
			t.Fatalf("%s %s: %v", method, path, doErr)
		}
		defer func() { _ = resp.Body.Close() }()
		raw, readErr := io.ReadAll(resp.Body)
		if readErr != nil {
			t.Fatalf("ReadAll: %v", readErr)
		}
		return resp.StatusCode, string(raw)
	}

	login := func(username, password string) string {
		t.Helper()
		payload, _ := json.Marshal(authapi.LoginRequest{
			Username: username,
			Password: password,
		})
		status, raw := doJSON(http.MethodPost, "/api/v1/auth/login", "", string(payload))
		if status != http.StatusOK {
			t.Fatalf("POST /api/v1/auth/login (%s) = %d, want 200: %s", username, status, raw)
		}
		var out authapi.LoginSuccessResponse
		if decErr := json.Unmarshal([]byte(raw), &out); decErr != nil {
			t.Fatalf("decode login response (%s): %v (%s)", username, decErr, raw)
		}
		if out.AccessToken == "" {
			t.Fatalf("login (%s) returned empty access_token: %s", username, raw)
		}
		return out.AccessToken
	}

	ownerToken := login(cred.Username, cred.Password)
	memberToken := login(memberUser, memberPass)

	gatedRoutes := []struct {
		method string
		path   string
		body   string
		wantOK int
	}{
		// Five training start/cancel routes
		{method: http.MethodPost, path: "/api/v1/elite/training/start", body: `{"loss_type":"sft"}`, wantOK: http.StatusAccepted},
		{method: http.MethodPost, path: "/api/v1/elite/training/simpo", body: `{}`, wantOK: http.StatusAccepted},
		{method: http.MethodPost, path: "/api/v1/elite/training/grpo", body: `{}`, wantOK: http.StatusAccepted},
		{method: http.MethodPost, path: "/api/v1/elite/training/sapo", body: `{}`, wantOK: http.StatusAccepted},
		{method: http.MethodPost, path: "/api/v1/elite/training/cancel", body: ``, wantOK: http.StatusBadRequest},
		// Six shared GPU / dataset / mode / eval mutation POST routes
		{method: http.MethodPost, path: "/api/v1/elite/models/load", body: `{"model":"gemma4:31b"}`, wantOK: http.StatusBadRequest},
		{method: http.MethodPost, path: "/api/v1/elite/models/evict", body: `{"model":"gemma4:31b"}`, wantOK: http.StatusBadRequest},
		{method: http.MethodPost, path: "/api/v1/elite/dataset/build", body: `{}`, wantOK: http.StatusBadRequest},
		{method: http.MethodPost, path: "/api/v1/elite/dataset/export", body: `{"format":"openai"}`, wantOK: http.StatusBadRequest},
		{method: http.MethodPost, path: "/api/v1/elite/mode/switch", body: `{"mode":"chat"}`, wantOK: http.StatusBadRequest},
		{method: http.MethodPost, path: "/api/v1/elite/eval/run", body: `{"model":"gemma4:26b"}`, wantOK: http.StatusBadRequest},
		// Three cross-user feedback & dataset preview GET routes (must answer 200 for owner and admin API key)
		{method: http.MethodGet, path: "/api/v1/elite/feedback", body: ``, wantOK: http.StatusOK},
		{method: http.MethodGet, path: "/api/v1/elite/feedback/trainable", body: ``, wantOK: http.StatusOK},
		{method: http.MethodGet, path: "/api/v1/elite/dataset/preview", body: ``, wantOK: http.StatusOK},
	}

	waitTrainerIdle := func() {
		t.Helper()
		dl := time.Now().Add(2 * time.Second)
		for time.Now().Before(dl) {
			if trainer.ActiveJob() == nil {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
	}

	// 1. Unauthenticated -> 401 on all 14 gated routes.
	for _, rt := range gatedRoutes {
		code, raw := doJSON(rt.method, rt.path, "", rt.body)
		if code != http.StatusUnauthorized {
			t.Fatalf("unauthenticated %s %s = %d, want 401 (%s)", rt.method, rt.path, code, raw)
		}
	}

	// 2. Normal user signed in through /api/v1/auth/login -> 403 on all 14 gated routes.
	for _, rt := range gatedRoutes {
		code, raw := doJSON(rt.method, rt.path, memberToken, rt.body)
		if code != http.StatusForbidden {
			t.Fatalf("normal user %s %s = %d, want 403 (%s)", rt.method, rt.path, code, raw)
		}
	}

	// 3. Admin (local-owner) signed in through /api/v1/auth/login -> reaches every handler (including 200 on all 3 GET routes).
	badCode, badBody := doJSON(
		http.MethodPost,
		"/api/v1/elite/training/start",
		ownerToken,
		`{"output_model":"x\"\nimport os#"}`,
	)
	if badCode != http.StatusBadRequest || !strings.Contains(badBody, "output_model") {
		t.Fatalf("admin hostile POST /api/v1/elite/training/start = %d (%s), want 400 naming output_model", badCode, badBody)
	}
	for _, rt := range gatedRoutes {
		code, raw := doJSON(rt.method, rt.path, ownerToken, rt.body)
		if code != rt.wantOK {
			t.Fatalf("admin owner %s %s = %d, want %d (%s)", rt.method, rt.path, code, rt.wantOK, raw)
		}
		if code == http.StatusAccepted {
			waitTrainerIdle()
		}
	}

	// 4. API keys minted over HTTP via POST /api/v1/auth/apikeys:
	//    - A key scoped to ["read","write"] gets 403 on all 14 gated routes.
	//    - A key scoped to ["read","write","admin"] reaches every handler (including 200 on all 3 GET routes).
	createAPIKey := func(name string, scopesJSON string) string {
		t.Helper()
		status, raw := doJSON(
			http.MethodPost,
			"/api/v1/auth/apikeys",
			ownerToken,
			`{"name":"`+name+`","scopes":`+scopesJSON+`}`,
		)
		if status != http.StatusCreated {
			t.Fatalf("POST /api/v1/auth/apikeys (%s) = %d, want 201: %s", name, status, raw)
		}
		var created struct {
			Key string `json:"key"`
		}
		if decErr := json.Unmarshal([]byte(raw), &created); decErr != nil || created.Key == "" {
			t.Fatalf("decode created API key (%s): err=%v body=%s", name, decErr, raw)
		}
		return created.Key
	}

	rwAPIKey := createAPIKey("rw-only-key", `["read","write"]`)
	adminAPIKey := createAPIKey("admin-scoped-key", `["read","write","admin"]`)

	for _, rt := range gatedRoutes {
		code, raw := doJSON(rt.method, rt.path, rwAPIKey, rt.body)
		if code != http.StatusForbidden {
			t.Fatalf("read,write API key %s %s = %d, want 403 (%s)", rt.method, rt.path, code, raw)
		}
	}

	admBadCode, admBadBody := doJSON(
		http.MethodPost,
		"/api/v1/elite/training/start",
		adminAPIKey,
		`{"output_model":"x\"\nimport os#"}`,
	)
	if admBadCode != http.StatusBadRequest || !strings.Contains(admBadBody, "output_model") {
		t.Fatalf("admin API key hostile POST /api/v1/elite/training/start = %d (%s), want 400 naming output_model", admBadCode, admBadBody)
	}
	for _, rt := range gatedRoutes {
		code, raw := doJSON(rt.method, rt.path, adminAPIKey, rt.body)
		if code != rt.wantOK {
			t.Fatalf("admin API key %s %s = %d, want %d (%s)", rt.method, rt.path, code, rt.wantOK, raw)
		}
		if code == http.StatusAccepted {
			waitTrainerIdle()
		}
	}
}
