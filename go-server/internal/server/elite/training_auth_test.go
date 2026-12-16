// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package elite

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/server/localowner"
)

func TestTrainingRoutesRequireAdminAndAllowLocalOwner(t *testing.T) {
	t.Parallel()

	// Provision a real local-owner credential and register both the local owner ("admin")
	// and an ordinary authenticated account ("user") through UserStore + RS256 JWTService,
	// matching go-server/cmd/serve/main.go:1438's boot provisioning path.
	cred, err := localowner.Ensure(t.TempDir())
	if err != nil {
		t.Fatalf("localowner.Ensure: %v", err)
	}
	userStore := auth.NewUserStore()
	ownerUser, err := userStore.CreateUserWithID(cred.UserID, cred.Username, cred.Password, "admin")
	if err != nil {
		t.Fatalf("CreateUserWithID(local-owner): %v", err)
	}
	nonAdminUser, err := userStore.CreateUser("ordinary-member", "Str0ng!Passphrase#2026", "user")
	if err != nil {
		t.Fatalf("CreateUser(non-admin): %v", err)
	}

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:          "rigrun",
		AccessTokenTTL:  15 * time.Minute,
		RefreshTokenTTL: 24 * time.Hour,
		KeyID:           "elite-auth-test-key",
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}

	mintVerifiedClaims := func(u *auth.User) *auth.RigRunClaims {
		t.Helper()
		tok, mErr := jwtSvc.GenerateAccessToken(
			u.ID,
			u.Role,
			strings.Fields(u.Scope),
			"sess-"+u.Username,
			false,
			"desktop",
		)
		if mErr != nil {
			t.Fatalf("GenerateAccessToken(%s): %v", u.Username, mErr)
		}
		claims, vErr := jwtSvc.VerifyAccessToken(tok)
		if vErr != nil {
			t.Fatalf("VerifyAccessToken(%s): %v", u.Username, vErr)
		}
		return claims
	}

	ownerClaims := mintVerifiedClaims(ownerUser)
	nonAdminClaims := mintVerifiedClaims(nonAdminUser)
	rwAPIKeyClaims := &auth.RigRunClaims{
		Role:  "apikey",
		Perms: []string{"read", "write"},
	}
	rwAPIKeyClaims.Subject = ownerUser.ID
	adminAPIKeyClaims := &auth.RigRunClaims{
		Role:  "apikey",
		Perms: []string{"read", "write", "admin"},
	}
	adminAPIKeyClaims.Subject = ownerUser.ID
	noAuthSentinel := &auth.RigRunClaims{
		Role:  auth.RoleUnauthenticated,
		Perms: nil,
	}
	noAuthSentinel.Subject = "dev"

	gatedRoutes := []struct {
		method    string
		path      string
		body      string
		ownerWant int
	}{
		// Five training start/cancel routes
		{method: http.MethodPost, path: "/api/v1/elite/training/start", body: `{"loss_type":"sft"}`, ownerWant: http.StatusAccepted},
		{method: http.MethodPost, path: "/api/v1/elite/training/simpo", body: `{}`, ownerWant: http.StatusAccepted},
		{method: http.MethodPost, path: "/api/v1/elite/training/grpo", body: `{}`, ownerWant: http.StatusAccepted},
		{method: http.MethodPost, path: "/api/v1/elite/training/sapo", body: `{}`, ownerWant: http.StatusAccepted},
		{method: http.MethodPost, path: "/api/v1/elite/training/cancel", body: ``, ownerWant: http.StatusBadRequest},
		// Six shared GPU / dataset / mode / eval mutation POST routes
		{method: http.MethodPost, path: "/api/v1/elite/models/load", body: `{"model":"gemma4:31b"}`, ownerWant: http.StatusBadRequest},
		{method: http.MethodPost, path: "/api/v1/elite/models/evict", body: `{"model":"gemma4:31b"}`, ownerWant: http.StatusBadRequest},
		{method: http.MethodPost, path: "/api/v1/elite/dataset/build", body: `{}`, ownerWant: http.StatusBadRequest},
		{method: http.MethodPost, path: "/api/v1/elite/dataset/export", body: `{"format":"openai"}`, ownerWant: http.StatusBadRequest},
		{method: http.MethodPost, path: "/api/v1/elite/mode/switch", body: `{"mode":"chat"}`, ownerWant: http.StatusBadRequest},
		{method: http.MethodPost, path: "/api/v1/elite/eval/run", body: `{"model":"gemma4:26b"}`, ownerWant: http.StatusBadRequest},
		// Three cross-user feedback & dataset preview GET routes (must answer 200 for owner/admin)
		{method: http.MethodGet, path: "/api/v1/elite/feedback", body: ``, ownerWant: http.StatusOK},
		{method: http.MethodGet, path: "/api/v1/elite/feedback/trainable", body: ``, ownerWant: http.StatusOK},
		{method: http.MethodGet, path: "/api/v1/elite/dataset/preview", body: ``, ownerWant: http.StatusOK},
	}

	for _, rt := range gatedRoutes {
		t.Run(rt.method+"_"+rt.path, func(t *testing.T) {
			postWithClaims := func(claims *auth.RigRunClaims) *httptest.ResponseRecorder {
				mux, trainer := newRawTrainerMuxWithTrainer(t)
				var req *http.Request
				if rt.body == "" {
					req = httptest.NewRequest(rt.method, rt.path, nil)
				} else {
					req = httptest.NewRequest(rt.method, rt.path, strings.NewReader(rt.body))
					req.Header.Set("Content-Type", "application/json")
				}
				if claims != nil {
					req = req.WithContext(httputil.WithClaims(req.Context(), claims))
				}
				rec := httptest.NewRecorder()
				mux.ServeHTTP(rec, req)
				if rec.Code == http.StatusAccepted {
					deadline := time.Now().Add(2 * time.Second)
					for time.Now().Before(deadline) {
						if trainer.ActiveJob() == nil {
							break
						}
						time.Sleep(5 * time.Millisecond)
					}
				}
				return rec
			}

			// 1. Missing credentials -> 401 Unauthorized.
			if rec := postWithClaims(nil); rec.Code != http.StatusUnauthorized {
				t.Fatalf("unauthenticated POST %s = %d, want 401 (%s)", rt.path, rec.Code, rec.Body.String())
			}

			// 2. -no-auth RoleUnauthenticated sentinel -> 401 Unauthorized.
			if rec := postWithClaims(noAuthSentinel); rec.Code != http.StatusUnauthorized {
				t.Fatalf("-no-auth sentinel POST %s = %d, want 401 (%s)", rt.path, rec.Code, rec.Body.String())
			}

			// 3. Authenticated non-admin user -> 403 Forbidden.
			if rec := postWithClaims(nonAdminClaims); rec.Code != http.StatusForbidden {
				t.Fatalf("non-admin POST %s = %d, want 403 (%s)", rt.path, rec.Code, rec.Body.String())
			}

			// 4. API key with only read,write scopes -> 403 Forbidden.
			if rec := postWithClaims(rwAPIKeyClaims); rec.Code != http.StatusForbidden {
				t.Fatalf("read,write API key POST %s = %d, want 403 (%s)", rt.path, rec.Code, rec.Body.String())
			}

			// 5. API key with admin scope -> reaches the handler.
			if rec := postWithClaims(adminAPIKeyClaims); rec.Code != rt.ownerWant {
				t.Fatalf("admin API key POST %s = %d, want %d (%s)", rt.path, rec.Code, rt.ownerWant, rec.Body.String())
			}

			// 6. Local owner ("admin" role provisioned by cmd/serve/main.go:1438) -> reaches the handler (202 on start routes, 400 on idle cancel).
			rec := postWithClaims(ownerClaims)
			if rec.Code != rt.ownerWant {
				t.Fatalf("local-owner POST %s = %d, want %d (%s)", rt.path, rec.Code, rt.ownerWant, rec.Body.String())
			}
		})
	}
}
