// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package authapi implements the extracted Auth domain HTTP handlers for RigRun.
//
// This package owns all authentication, authorization, MFA, OAuth, password,
// session, and API-key route handlers. JWTAuthMiddleware remains in the
// parent server package because it is middleware, not a route handler.
package authapi

import (
	"encoding/json"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// SERVICE

// Service groups all auth-domain HTTP handlers and their dependencies.
type Service struct {
	jwtService           *auth.JWTService
	userStore            *auth.UserStore
	revocationSet        *auth.RevocationSet
	refreshStore         *auth.RefreshTokenStore
	apiKeyStore          *auth.APIKeyStore
	sessionStore         *auth.SessionStore
	oauthService         *auth.OAuthService
	mfaService           *auth.MFAService
	persistableUserStore *auth.PersistableUserStore
	resetTokenStore      *auth.ResetTokenStore
	notifier             auth.Notifier
}

// NewService creates a new auth service with all required dependencies.
func NewService(
	jwtService *auth.JWTService,
	userStore *auth.UserStore,
	revocationSet *auth.RevocationSet,
	refreshStore *auth.RefreshTokenStore,
	apiKeyStore *auth.APIKeyStore,
	sessionStore *auth.SessionStore,
	oauthService *auth.OAuthService,
	mfaService *auth.MFAService,
	persistableUserStore *auth.PersistableUserStore,
	resetTokenStore *auth.ResetTokenStore,
	notifier auth.Notifier,
) *Service {
	return &Service{
		jwtService:           jwtService,
		userStore:            userStore,
		revocationSet:        revocationSet,
		refreshStore:         refreshStore,
		apiKeyStore:          apiKeyStore,
		sessionStore:         sessionStore,
		oauthService:         oauthService,
		mfaService:           mfaService,
		persistableUserStore: persistableUserStore,
		resetTokenStore:      resetTokenStore,
		notifier:             notifier,
	}
}

// ---- Accessor methods (used by JWTAuthMiddleware which stays on Server) ----

// JWTService returns the JWT service.
func (svc *Service) JWTService() *auth.JWTService { return svc.jwtService }

// RevocationSet returns the token revocation set.
func (svc *Service) RevocationSet() *auth.RevocationSet { return svc.revocationSet }

// APIKeyStore returns the API key store.
func (svc *Service) APIKeyStore() *auth.APIKeyStore { return svc.apiKeyStore }

// ROUTE REGISTRATION

// RegisterRoutes registers all auth-domain routes on the given mux.
//
// Sensitive operations are gated by additional middleware:
//   - API key create/revoke: RequireScopeOrAdmin("apikeys") + requireMFAIfEnrolled
//   - MFA enroll/disable/backup-codes: RequireMFA (verify is exempt — it's the MFA step itself)
//   - Password change: RequireMFA
//   - Password reset-request/reset: no MFA (recovery flows)
func (svc *Service) RegisterRoutes(mux *http.ServeMux) {
	// Login rate limiter: 10 req/min per IP (inline to avoid circular import
	// with the server package's RateLimiter).
	loginRL := newInlineRateLimiter(10, time.Minute)

	// Middleware for sensitive operations.
	apikeyScope := httputil.RequireScopeOrAdmin("apikeys")
	mfaRequired := httputil.RequireMFA()

	// --- /v1 prefix routes ---
	mux.Handle("POST /v1/auth/login", loginRL.Wrap(http.HandlerFunc(svc.handleLogin)))
	mux.HandleFunc("POST /v1/auth/refresh", svc.handleRefreshToken)
	mux.HandleFunc("POST /v1/auth/logout", svc.handleLogout)
	mux.HandleFunc("GET /v1/auth/.well-known/jwks.json", svc.handleJWKS)
	// API keys. P0-1380: these are ALIASES of the /api/v1 handlers below, not a
	// second implementation. They used to be `handleListApiKeys` /
	// `handleCreateApiKey` / `handleRevokeApiKey` -- three functions differing
	// from their twins by the casing of three letters, which did not agree
	// about who may ask: the /v1 list had no claims check of its own and
	// answered 200 with [] to an anonymous caller, the /v1 revoke answered 204
	// with no key store configured, the /v1 create read `expires_in` SECONDS
	// and silently ignored an `expires_at` it was sent (minting a key that
	// never expires), and the two list shapes spelled one field `last_used`
	// against `last_used_at`. One resource, two authentications. Pinned by
	// p0_1380_one_resource_one_authentication_test.go.
	mux.HandleFunc("GET /v1/auth/apikeys", svc.handleListAPIKeys)
	mux.Handle("POST /v1/auth/apikeys", apikeyScope(svc.requireMFAIfEnrolled(http.HandlerFunc(svc.handleCreateAPIKey))))
	mux.HandleFunc("GET /v1/auth/apikeys/{id}", svc.handleGetAPIKey)
	mux.Handle("DELETE /v1/auth/apikeys/{id}", apikeyScope(svc.requireMFAIfEnrolled(http.HandlerFunc(svc.handleRevokeAPIKey))))
	mux.HandleFunc("POST /v1/auth/mfa/verify", svc.handleMFAVerify)

	// --- /api/v1 prefix routes (frontend uses /api/v1 base) ---
	mux.Handle("POST /api/v1/auth/login", loginRL.Wrap(http.HandlerFunc(svc.handleLogin)))
	mux.HandleFunc("POST /api/v1/auth/refresh", svc.handleRefreshToken)
	mux.HandleFunc("POST /api/v1/auth/logout", svc.handleLogout)
	mux.HandleFunc("GET /.well-known/jwks.json", svc.handleJWKS)

	// API keys (/api/v1) — list/get are read-only; create/revoke require the
	// apikeys scope, plus verified MFA on accounts that have a second factor
	// (see apikey_mfa_gate.go for why that condition is not "always").
	mux.HandleFunc("GET /api/v1/auth/apikeys", svc.handleListAPIKeys)
	mux.Handle("POST /api/v1/auth/apikeys", apikeyScope(svc.requireMFAIfEnrolled(http.HandlerFunc(svc.handleCreateAPIKey))))
	mux.HandleFunc("GET /api/v1/auth/apikeys/{id}", svc.handleGetAPIKey)
	mux.Handle("DELETE /api/v1/auth/apikeys/{id}", apikeyScope(svc.requireMFAIfEnrolled(http.HandlerFunc(svc.handleRevokeAPIKey))))

	// OAuth
	mux.HandleFunc("GET /api/v1/auth/oauth/providers", svc.handleOAuthProviders)
	mux.HandleFunc("POST /api/v1/auth/oauth/authorize", svc.handleOAuthAuthorize)
	mux.HandleFunc("POST /api/v1/auth/oauth/callback", svc.handleOAuthCallback)

	// MFA — verify is the MFA step itself (no MFA gate); enroll/disable/backup-codes require MFA
	// Not mfaRequired: that made enrolment reachable only by accounts that had
	// already enrolled. See requireMFAForReenrollment.
	mux.Handle("POST /api/v1/auth/mfa/enroll", svc.requireMFAForReenrollment(http.HandlerFunc(svc.handleMFAEnroll)))
	// The /v1 prefix was missing enrol and confirm entirely, so a client on that
	// base could verify MFA but never set it up.
	mux.Handle("POST /v1/auth/mfa/enroll", svc.requireMFAForReenrollment(http.HandlerFunc(svc.handleMFAEnroll)))
	mux.HandleFunc("POST /v1/auth/mfa/confirm", svc.handleMFAConfirm)
	mux.HandleFunc("POST /api/v1/auth/mfa/confirm", svc.handleMFAConfirm)
	mux.HandleFunc("POST /api/v1/auth/mfa/verify", svc.handleMFAVerify)
	mux.Handle("DELETE /api/v1/auth/mfa", mfaRequired(http.HandlerFunc(svc.handleMFADisable)))
	mux.Handle("GET /api/v1/auth/mfa/backup-codes", mfaRequired(http.HandlerFunc(svc.handleMFABackupCodes)))
	mux.Handle("POST /api/v1/auth/mfa/backup-codes", mfaRequired(http.HandlerFunc(svc.handleMFARegenerateBackupCodes)))

	// Password — change requires MFA; reset flows are recovery (no MFA)
	mux.Handle("POST /api/v1/auth/password/change", mfaRequired(http.HandlerFunc(svc.handlePasswordChange)))
	mux.HandleFunc("POST /api/v1/auth/password/reset-request", svc.handlePasswordResetRequest)
	mux.HandleFunc("POST /api/v1/auth/password/reset", svc.handlePasswordReset)

	// Sessions
	mux.HandleFunc("GET /api/v1/auth/sessions", svc.handleListActiveSessions)
	mux.HandleFunc("GET /api/v1/auth/sessions/{id}", svc.handleGetSessionByID)
	mux.HandleFunc("DELETE /api/v1/auth/sessions/{id}", svc.handleTerminateSessionByID)
}

// REQUEST / RESPONSE TYPES — auth_handlers

// LoginRequest represents the login request payload.
type LoginRequest struct {
	Username   string `json:"username"`
	Password   string `json:"password"`
	MFACode    string `json:"mfa_code,omitempty"`
	DeviceID   string `json:"device_id,omitempty"`
	DeviceName string `json:"device_name,omitempty"`
}

// LoginSuccessResponse is the JSON body for a successful login.
type LoginSuccessResponse struct {
	AccessToken  string   `json:"access_token"`
	RefreshToken string   `json:"refresh_token"`
	TokenType    string   `json:"token_type"`
	ExpiresIn    int      `json:"expires_in"`
	User         UserMeta `json:"user"`
}

// MFARequiredResponse is the JSON body when MFA verification is needed.
type MFARequiredResponse struct {
	MFARequired bool   `json:"mfa_required"`
	MFAToken    string `json:"mfa_token,omitempty"`
	Message     string `json:"message"`
}

// UserMeta is the public user metadata included in login responses.
type UserMeta struct {
	ID       string `json:"id"`
	Username string `json:"username"`
	Role     string `json:"role"`
}

// RefreshTokenRequest represents the refresh token request payload.
type RefreshTokenRequest struct {
	RefreshToken string `json:"refresh_token"`
}

// REQUEST / RESPONSE TYPES — API keys, on BOTH prefixes.
//
// P0-1380 deleted ApiKeyInfo, CreateApiKeyRequest and CreateApiKeyResponse
// from here. They were a second set of wire types for the same resource, used
// only by the /v1-prefixed handlers, and they disagreed with these: a request
// carrying `expires_in` SECONDS rather than `expires_at` RFC 3339, a flat
// create response rather than {key, key_info}, and a list row spelling the
// last-use field `last_used`. One resource, one shape.

// CreateAPIKeyRequest is the JSON body for POST /v1/auth/apikeys and
// POST /api/v1/auth/apikeys — one shape for both prefixes since P0-1380.
type CreateAPIKeyRequest struct {
	Name      string   `json:"name"`
	Scopes    []string `json:"scopes"`
	ExpiresAt string   `json:"expires_at,omitempty"` // RFC 3339, optional
}

// APIKeyView is the WIRE representation of an API key.
//
// -------------------------------------------------------------------------
// FINISH.md P0-980 -- THE STORED RECORD WAS THE RESPONSE BODY
// -------------------------------------------------------------------------
//
// GET /api/v1/auth/apikeys, GET /api/v1/auth/apikeys/{id} and the `key_info`
// of POST /api/v1/auth/apikeys all marshalled *auth.APIKey verbatim.
// auth.APIKey is the STORAGE record, and it carries `key_hash` -- the
// SHA-256 of the full credential -- alongside `user_id`.
//
// So the digest of every API key this server holds was in the body of an
// ordinary GET: in the renderer, in any proxy between them, in any HAR a
// user saves, and in anything that logs response bodies. Guessing offline
// against a hash is a different problem from guessing against a live
// endpoint -- no rate limit, no lockout, no audit record -- and the key
// format here is a fixed prefix plus 20 random bytes, so the hash IS the
// credential to anyone willing to spend the compute.
//
// Nothing noticed because the desktop's own APIKeyInfo interface does not
// DECLARE key_hash: TypeScript drops an undeclared field silently, so the
// leak was invisible from the side that received it and from the side that
// sent it. That is this whole lane in one sentence.
//
// This type is an ALLOW-LIST, not a redacted copy: a field added to
// auth.APIKey does not reach the wire until somebody adds it here too.
type APIKeyView struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	KeyPrefix string   `json:"key_prefix"`
	Scopes    []string `json:"scopes"`
	// P0-982: pointers, so "never expires" and "never used" are null rather
	// than a year-1 timestamp every client reads as a date in the past.
	CreatedAt  time.Time  `json:"created_at"`
	LastUsedAt *time.Time `json:"last_used_at"`
	ExpiresAt  *time.Time `json:"expires_at"`
	Revoked    bool       `json:"revoked"`
	RevokedAt  *time.Time `json:"revoked_at"`
}

// apiKeyToView is the single conversion from the stored record to the wire.
// Every handler that returns key metadata goes through it.
func apiKeyToView(k *auth.APIKey) APIKeyView {
	scopes := k.Scopes
	if scopes == nil {
		// An absent scope list and an empty one are the same fact here, and the
		// client maps over this field. `null` would be a TypeError at render.
		scopes = []string{}
	}
	return APIKeyView{
		ID:         k.ID,
		Name:       k.Name,
		KeyPrefix:  k.KeyPrefix,
		Scopes:     scopes,
		CreatedAt:  k.CreatedAt,
		LastUsedAt: httputil.NullableTime(k.LastUsedAt),
		ExpiresAt:  httputil.NullableTime(k.ExpiresAt),
		Revoked:    k.Revoked,
		RevokedAt:  httputil.NullableTime(k.RevokedAt),
	}
}

// CreateAPIKeyResponse is the JSON body returned after creating an API key.
type CreateAPIKeyResponse struct {
	Key     string     `json:"key"`      // the full raw key (shown once)
	KeyInfo APIKeyView `json:"key_info"` // the stored metadata, redacted for the wire
}

// REQUEST / RESPONSE TYPES — oauth_handlers

// OAuthAuthorizeRequest is the payload for POST /api/v1/auth/oauth/authorize.
type OAuthAuthorizeRequest struct {
	ProviderID  string `json:"provider_id"`
	RedirectURI string `json:"redirect_uri"`
}

// OAuthCallbackRequest is the payload for POST /api/v1/auth/oauth/callback.
type OAuthCallbackRequest struct {
	State        string `json:"state"`
	Code         string `json:"code"`
	CodeVerifier string `json:"code_verifier"`
}

// REQUEST / RESPONSE TYPES — mfa_handlers

// MFAConfirmRequest is the payload for POST /api/v1/auth/mfa/confirm.
type MFAConfirmRequest struct {
	Code string `json:"code"`
}

// MFAVerifyRequest is the payload for POST /api/v1/auth/mfa/verify.
type MFAVerifyRequest struct {
	Code string `json:"code"`
}

// MFADisableRequest is the payload for DELETE /api/v1/auth/mfa.
type MFADisableRequest struct {
	Password string `json:"password"`
}

// MFARegenerateRequest is the payload for POST /api/v1/auth/mfa/backup-codes.
type MFARegenerateRequest struct {
	Password string `json:"password"`
}

// MFAEnrollResponse is the API response for a successful enrollment start.
type MFAEnrollResponse struct {
	Secret      string   `json:"secret"`
	URI         string   `json:"uri"`
	BackupCodes []string `json:"backup_codes"`
}

// MFABackupCodeCountResponse is the API response for GET backup-codes.
type MFABackupCodeCountResponse struct {
	RemainingCount int `json:"remaining_count"`
}

// MFARegenerateResponse is the API response for POST backup-codes.
type MFARegenerateResponse struct {
	Codes []string `json:"codes"`
}

// REQUEST / RESPONSE TYPES — password_handlers

// PasswordChangeRequest is the payload for POST /api/v1/auth/password/change.
type PasswordChangeRequest struct {
	CurrentPassword        string `json:"current_password"`
	NewPassword            string `json:"new_password"`
	TerminateOtherSessions bool   `json:"terminate_other_sessions,omitempty"`
}

// PasswordResetRequestPayload is the payload for POST /api/v1/auth/password/reset-request.
type PasswordResetRequestPayload struct {
	Email string `json:"email"`
}

// PasswordResetPayload is the payload for POST /api/v1/auth/password/reset.
type PasswordResetPayload struct {
	Token       string `json:"token"`
	NewPassword string `json:"new_password"`
}

// PasswordChangeResponse is the response for a successful password change.
type PasswordChangeResponse struct {
	Message string `json:"message"`
}

// PasswordResetRequestResponse is the response for a password reset request.
// Intentionally identical regardless of whether the email exists (anti-enumeration).
type PasswordResetRequestResponse struct {
	Message string `json:"message"`
}

// REQUEST / RESPONSE TYPES — session_handlers

// SessionResponse represents a single session in the API response.
type SessionResponse struct {
	ID         string    `json:"id"`
	DeviceID   string    `json:"device_id"`
	DeviceName string    `json:"device_name"`
	UserAgent  string    `json:"user_agent"`
	IPAddress  string    `json:"ip_address"`
	CreatedAt  time.Time `json:"created_at"`
	LastActive time.Time `json:"last_active"`
	ExpiresAt  time.Time `json:"expires_at"`
	IsCurrent  bool      `json:"is_current"`
}

// AUTH HANDLERS (from auth_handlers.go)

// handleLogin handles POST /v1/auth/login and POST /api/v1/auth/login.
// Authenticates with email+password, checks lockout, optionally gates on MFA,
// then returns a JWT access + refresh token pair.
func (svc *Service) handleLogin(w http.ResponseWriter, r *http.Request) {
	var req LoginRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_body",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Request body must be valid JSON",
			Instance: r.URL.Path,
		})
		return
	}

	// Validate required fields.
	if req.Username == "" || req.Password == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:authentication:invalid",
			Title:    "Invalid Credentials",
			Status:   http.StatusBadRequest,
			Detail:   "Username and password are required",
			Instance: r.URL.Path,
		})
		return
	}

	// Check lockout status via existing GlobalLockoutManager.
	lockoutMgr := security.GlobalLockoutManager()
	if lockoutMgr.IsLocked(req.Username) {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:authorization:lockout",
			Title:    "Account Locked",
			Status:   http.StatusTooManyRequests,
			Detail:   "Account is temporarily locked due to too many failed login attempts",
			Instance: r.URL.Path,
		})
		return
	}

	// Authenticate via userStore if available.
	if svc.userStore == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Not Configured",
			Status:   http.StatusInternalServerError,
			Detail:   "User store not configured",
			Instance: r.URL.Path,
		})
		return
	}

	user, err := svc.userStore.Authenticate(req.Username, req.Password)
	if err != nil {
		// Record failed attempt.
		if recordErr := lockoutMgr.RecordAttempt(req.Username, false); recordErr != nil {
			log.Printf("AUTH_AUDIT_ERROR | user=%s action=failed_login record_err=%v", req.Username, recordErr)
		}

		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:authentication:invalid",
			Title:    "Invalid Credentials",
			Status:   http.StatusUnauthorized,
			Detail:   "Invalid username or password",
			Instance: r.URL.Path,
		})
		return
	}

	// Record successful attempt.
	if recordErr := lockoutMgr.RecordAttempt(req.Username, true); recordErr != nil {
		log.Printf("AUTH_AUDIT_ERROR | user=%s action=successful_login record_err=%v", req.Username, recordErr)
	}

	// Check if MFA is required, and if so actually check the code.
	//
	// This used to test only that req.MFACode was non-empty, so any string at
	// all completed a login on an MFA-protected account, and the mfa claim was
	// then set from user.MFAEnabled -- enrollment, not verification. The code is
	// now put to auth.MFAService.VerifyTOTP, which was already written, already
	// tested, and called from nowhere on this path.
	mfaVerified := false
	if user.MFAEnabled {
		if req.MFACode == "" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			if err := json.NewEncoder(w).Encode(MFARequiredResponse{
				MFARequired: true,
				Message:     "Multi-factor authentication code required",
			}); err != nil {
				log.Printf("AUTH_ENCODE_ERROR | user=%s err=%v", req.Username, err)
			}
			return
		}

		// Fail closed. An account with MFA enabled must never fall back to
		// password-only because the verifier is missing; that would make
		// breaking the MFA service the cheapest way to bypass MFA.
		if svc.mfaService == nil {
			log.Printf("AUTH_ERROR | user=%s action=mfa_login reason=mfa_service_unavailable", req.Username)
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:     "urn:rigrun:error:server:internal",
				Title:    "Not Configured",
				Status:   http.StatusInternalServerError,
				Detail:   "Multi-factor authentication is required for this account but is not available on this server",
				Instance: r.URL.Path,
			})
			return
		}

		if err := svc.mfaService.VerifyTOTP(user.ID, req.MFACode); err != nil {
			// A bad code is a failed login: it must count toward lockout, or
			// the code becomes brute-forceable behind a correct password.
			if recordErr := lockoutMgr.RecordAttempt(req.Username, false); recordErr != nil {
				log.Printf("AUTH_AUDIT_ERROR | user=%s action=failed_mfa record_err=%v", req.Username, recordErr)
			}
			log.Printf("AUTH_AUDIT | user=%s action=failed_mfa reason=%v", req.Username, err)
			// Deliberately indistinguishable from a bad password, so the
			// response cannot be used to confirm a valid password.
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:     "urn:rigrun:error:auth:invalid_credentials",
				Title:    "Authentication Failed",
				Status:   http.StatusUnauthorized,
				Detail:   "Invalid username, password, or authentication code",
				Instance: r.URL.Path,
			})
			return
		}
		mfaVerified = true
	}

	// Generate JWT access token.
	if svc.jwtService == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Not Configured",
			Status:   http.StatusInternalServerError,
			Detail:   "JWT service not configured",
			Instance: r.URL.Path,
		})
		return
	}

	// P0-260: this id becomes the JWT "sid" claim, so a login that cannot mint
	// it has not produced a session and must not pretend it has. The old
	// fallback inside GenerateRequestID answered an entropy failure with the
	// clock; a session identity derived from the clock is guessable by anyone
	// who knows roughly when the user logged in.
	sessionID, err := httputil.GenerateRequestID()
	if err != nil {
		log.Printf("AUTH_ERROR | session_id_mint_failed | %v", err)
		httputil.WriteProblem(w, httputil.ProblemEntropyUnavailable(r.URL.Path))
		return
	}
	if svc.sessionStore != nil {
		devName := strings.TrimSpace(req.DeviceName)
		if devName == "" {
			devName = "This device"
		}
		if _, createErr := svc.sessionStore.CreateSessionWithID(
			sessionID, user.ID, req.DeviceID, devName, r.UserAgent(), clientIPAddress(r),
		); createErr != nil {
			log.Printf("AUTH_ERROR | session_create_failed | %v", createErr)
		}
	}
	perms := []string{"read", "write"}
	if user.Role == "admin" {
		perms = append(perms, "admin")
	}

	accessToken, err := svc.jwtService.GenerateAccessToken(
		user.ID, user.Role, perms, sessionID, mfaVerified, req.DeviceID,
	)
	if err != nil {
		log.Printf("AUTH_ERROR | access_token_generation_failed")
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// Generate refresh token.
	refreshToken, err := auth.GenerateRefreshToken()
	if err != nil {
		log.Printf("AUTH_ERROR | refresh_token_generation_failed")
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// Store hashed refresh token.
	if svc.refreshStore != nil {
		refreshHash := auth.Sha256Hex(refreshToken)
		svc.refreshStore.StoreWithSession(user.ID, refreshHash, svc.jwtService.GetConfig().RefreshTokenTTL, mfaVerified, sessionID)
	}

	cfg := svc.jwtService.GetConfig()

	httputil.WriteJSON(w, http.StatusOK, LoginSuccessResponse{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
		TokenType:    "Bearer",
		ExpiresIn:    int(cfg.AccessTokenTTL.Seconds()),
		User: UserMeta{
			ID:       user.ID,
			Username: user.Username,
			Role:     user.Role,
		},
	})
}

// handleRefreshToken handles POST /v1/auth/refresh and POST /api/v1/auth/refresh.
// Implements full refresh token rotation with reuse detection.
func (svc *Service) handleRefreshToken(w http.ResponseWriter, r *http.Request) {
	var req RefreshTokenRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_body",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Request body must be valid JSON",
			Instance: r.URL.Path,
		})
		return
	}

	if req.RefreshToken == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_parameter",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Refresh token is required",
			Instance: r.URL.Path,
		})
		return
	}

	if svc.refreshStore == nil || svc.jwtService == nil || svc.userStore == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Not Configured",
			Status:   http.StatusInternalServerError,
			Detail:   "Auth services not configured",
			Instance: r.URL.Path,
		})
		return
	}

	// Hash the refresh token for lookup.
	refreshHash := auth.Sha256Hex(req.RefreshToken)

	// Atomically validate-and-consume the refresh token (TOCTOU-safe).
	entry, err := svc.refreshStore.Consume(refreshHash)
	if err != nil {
		if err == auth.ErrRefreshTokenReused {
			// COMPROMISE DETECTED: Revoke all tokens for this user.
			if entry != nil {
				log.Printf("AUTH_COMPROMISE | refresh token reuse detected for user=%s", entry.UserID)
				svc.refreshStore.RevokeAllForUser(entry.UserID)
			}
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:     "urn:rigrun:error:authentication:token_reuse",
				Title:    "Token Reuse Detected",
				Status:   http.StatusUnauthorized,
				Detail:   "Refresh token has been reused. All sessions have been terminated for security.",
				Instance: r.URL.Path,
			})
			return
		}

		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:authentication:refresh_expired",
			Title:    "Invalid Refresh Token",
			Status:   http.StatusUnauthorized,
			Detail:   "Refresh token is invalid or expired",
			Instance: r.URL.Path,
		})
		return
	}

	// Look up user.
	user, err := svc.userStore.GetByID(entry.UserID)
	if err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:resource:not_found",
			Title:    "User Not Found",
			Status:   http.StatusUnauthorized,
			Detail:   "User associated with refresh token not found",
			Instance: r.URL.Path,
		})
		return
	}

	// Generate new token pair.
	//
	// P0-260: same reasoning as the login path -- a refresh that cannot mint a
	// session identity refuses rather than issuing a clock-derived one.
	sessionID, err := httputil.GenerateRequestID()
	if err != nil {
		log.Printf("AUTH_ERROR | session_id_mint_failed_on_refresh | %v", err)
		httputil.WriteProblem(w, httputil.ProblemEntropyUnavailable(r.URL.Path))
		return
	}
	devID := ""
	devName := "This device"
	if svc.sessionStore != nil {
		if entry.SessionID != "" {
			if prev, getErr := svc.sessionStore.GetSession(entry.SessionID); getErr == nil && prev != nil {
				devID = prev.DeviceID
				if strings.TrimSpace(prev.DeviceName) != "" {
					devName = prev.DeviceName
				}
			}
			_ = svc.sessionStore.TerminateSession(entry.SessionID)
		}
		if _, createErr := svc.sessionStore.CreateSessionWithID(
			sessionID, user.ID, devID, devName, r.UserAgent(), clientIPAddress(r),
		); createErr != nil {
			log.Printf("AUTH_ERROR | session_rotate_create_failed | %v", createErr)
		}
	}
	perms := []string{"read", "write"}
	if user.Role == "admin" {
		perms = append(perms, "admin")
	}

	// Carry the session's verification fact forward; never re-derive it from
	// enrollment. Refreshing is not an authentication event, so a refresh can
	// preserve an mfa claim that was earned at login but must never mint one.
	accessToken, err := svc.jwtService.GenerateAccessToken(
		user.ID, user.Role, perms, sessionID, entry.MFAVerified, devID,
	)
	if err != nil {
		log.Printf("AUTH_ERROR | access_token_generation_failed_on_refresh")
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	newRefreshToken, err := auth.GenerateRefreshToken()
	if err != nil {
		log.Printf("AUTH_ERROR | refresh_token_generation_failed_on_refresh")
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// Store new hashed refresh token.
	newHash := auth.Sha256Hex(newRefreshToken)
	svc.refreshStore.StoreWithSession(user.ID, newHash, svc.jwtService.GetConfig().RefreshTokenTTL, entry.MFAVerified, sessionID)

	cfg := svc.jwtService.GetConfig()

	httputil.WriteJSON(w, http.StatusOK, LoginSuccessResponse{
		AccessToken:  accessToken,
		RefreshToken: newRefreshToken,
		TokenType:    "Bearer",
		ExpiresIn:    int(cfg.AccessTokenTTL.Seconds()),
		User: UserMeta{
			ID:       user.ID,
			Username: user.Username,
			Role:     user.Role,
		},
	})
}

// handleLogout handles POST /v1/auth/logout and POST /api/v1/auth/logout.
// Revokes the refresh token and terminates the session.
//
// P0-981. Two halves of that sentence were missing.
//
// (1) NOTHING IN THE DESKTOP EVER CALLED THIS. `useAuth.logout` dispatched
//     LOGOUT to the renderer state machine and wiped local stores; the
//     refresh token and the server-side session record both outlived the
//     sign-out, until natural expiry. "Sign out" meant "stop showing me
//     the data", not "end this session". See useAuth.signOut.
//
// (2) THIS HANDLER DID NOT TERMINATE THE SESSION its own doc comment
//     claims it terminates. It revoked the access token and the refresh
//     tokens and left the auth.Session record Active, so the session went
//     on being listed by GET /api/v1/auth/sessions as a live device long
//     after the credential behind it was dead. The Account tab is the one
//     screen a user consults to answer "is anything still signed in?", and
//     it was answering from a store nobody updated on sign-out.
func (svc *Service) handleLogout(w http.ResponseWriter, r *http.Request) {
	// Extract claims from context (set by JWT middleware).
	claims := httputil.ClaimsFromContext(r.Context())

	// The session record goes with the credential. Not conditional on
	// revocationSet: a build with no revocation set still has sessions, and
	// the list this feeds is a security control.
	if claims != nil && claims.SessionID != "" && svc.sessionStore != nil {
		if err := svc.sessionStore.TerminateSession(claims.SessionID); err != nil {
			// Already gone is the desired end state, so this is not an error the
			// caller can act on -- but it is not nothing either, and a logout
			// that could not find its own session is worth a line.
			log.Printf("LOGOUT_SESSION_NOT_TERMINATED | session=%s: %v", claims.SessionID, err)
		}
	}

	if claims != nil && svc.revocationSet != nil {
		// Revoke the current access token.
		if claims.ExpiresAt != nil {
			svc.revocationSet.Revoke(claims.ID, claims.ExpiresAt.Time)
		}

		// Revoke all refresh tokens for this user.
		if svc.refreshStore != nil {
			svc.refreshStore.RevokeAllForUser(claims.Subject)
		}
	}

	// Also handle logout via refresh token in body.
	var body struct {
		RefreshToken string `json:"refresh_token"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err == nil && body.RefreshToken != "" {
		if svc.refreshStore != nil {
			refreshHash := auth.Sha256Hex(body.RefreshToken)
			entry, err := svc.refreshStore.Validate(refreshHash)
			if err == nil && entry != nil {
				svc.refreshStore.RevokeAllForUser(entry.UserID)
			}
		}
	}

	w.WriteHeader(http.StatusNoContent)
}

// handleJWKS handles GET /.well-known/jwks.json and GET /v1/auth/.well-known/jwks.json.
// Returns the JWK set containing the public RSA key(s) for JWT verification.
func (svc *Service) handleJWKS(w http.ResponseWriter, r *http.Request) {
	if svc.jwtService == nil {
		httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
			"keys": []interface{}{},
		})
		return
	}

	jwksData, err := svc.jwtService.GetJWKS()
	if err != nil {
		log.Printf("JWKS_ERROR | failed to generate JWKS: %v", err)
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "public, max-age=3600")
	w.WriteHeader(http.StatusOK)
	w.Write(jwksData)
}

// API KEY HANDLERS — SERVED ON BOTH PREFIXES.
//
// P0-1380: there used to be a second family here, `handleListApiKeys` /
// `handleCreateApiKey` / `handleRevokeApiKey`, bound to /v1 while these were
// bound to /api/v1. Six functions for one resource, differing by the casing
// of three letters, disagreeing about authentication and about the name of
// the same field. RegisterRoutes now binds BOTH prefixes to these, and the
// older family is gone. Do not add a prefix-specific twin: add a prefix.

// handleListAPIKeys handles GET /v1/auth/apikeys and GET /api/v1/auth/apikeys.
// Lists all API keys belonging to the authenticated caller.
func (svc *Service) handleListAPIKeys(w http.ResponseWriter, r *http.Request) {
	claims := httputil.ClaimsFromContext(r.Context())
	if claims == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:authentication:missing",
			Title:    "Authentication Required",
			Status:   http.StatusUnauthorized,
			Detail:   "Valid authentication credentials are required to list API keys.",
			Instance: r.URL.Path,
		})
		return
	}

	if svc.apiKeyStore == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Not Configured",
			Status:   http.StatusInternalServerError,
			Detail:   "API key store not configured.",
			Instance: r.URL.Path,
		})
		return
	}

	keys := svc.apiKeyStore.ListKeys(claims.Subject)

	// P0-980: the stored records are NOT the response. Each one is projected
	// through apiKeyToView, which has neither key_hash nor user_id.
	out := make([]APIKeyView, 0, len(keys))
	for _, k := range keys {
		out = append(out, apiKeyToView(k))
	}

	httputil.WriteJSON(w, http.StatusOK, out)
}

// handleCreateAPIKey handles POST /v1/auth/apikeys and POST /api/v1/auth/apikeys.
// Creates a new API key and returns the raw key exactly once.
func (svc *Service) handleCreateAPIKey(w http.ResponseWriter, r *http.Request) {
	claims := httputil.ClaimsFromContext(r.Context())
	if claims == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:authentication:missing",
			Title:    "Authentication Required",
			Status:   http.StatusUnauthorized,
			Detail:   "Valid authentication credentials are required to create API keys.",
			Instance: r.URL.Path,
		})
		return
	}

	var req CreateAPIKeyRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	if req.Name == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_parameter",
			Title:    "Invalid Parameter",
			Status:   http.StatusBadRequest,
			Detail:   "Parameter 'name' is required.",
			Instance: r.URL.Path,
		})
		return
	}

	if svc.apiKeyStore == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Not Configured",
			Status:   http.StatusInternalServerError,
			Detail:   "API key store not configured.",
			Instance: r.URL.Path,
		})
		return
	}

	// Parse optional expiration.
	var expiresAt time.Time
	if req.ExpiresAt != "" {
		var err error
		expiresAt, err = time.Parse(time.RFC3339, req.ExpiresAt)
		if err != nil {
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:     "urn:rigrun:error:validation:invalid_parameter",
				Title:    "Invalid Parameter",
				Status:   http.StatusBadRequest,
				Detail:   "Parameter 'expires_at' must be a valid RFC 3339 timestamp.",
				Instance: r.URL.Path,
			})
			return
		}
	}

	// A key may never carry a scope its creator does not hold. Without this a
	// credential with only the "apikeys" scope could mint an admin key and come
	// back as an administrator; see apikey_scopes.go.
	grantedScopes, scopeErr := authorizeRequestedScopes(claims, req.Scopes)
	if scopeErr != nil {
		log.Printf("AUTH_APIKEY_SCOPE_DENIED | user=%s requested=%v held=%v", claims.Subject, req.Scopes, claims.Perms)
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:authorization:insufficient_scope",
			Title:    "Insufficient Scope",
			Status:   http.StatusForbidden,
			Detail:   scopeErr.Error(),
			Instance: r.URL.Path,
		})
		return
	}

	result, err := svc.apiKeyStore.CreateKey(claims.Subject, req.Name, grantedScopes, expiresAt)
	if err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Key Creation Failed",
			Status:   http.StatusInternalServerError,
			Detail:   "Failed to create API key. Please try again.",
			Instance: r.URL.Path,
		})
		return
	}

	httputil.WriteJSON(w, http.StatusCreated, CreateAPIKeyResponse{
		Key:     result.Key,
		KeyInfo: apiKeyToView(&result.KeyInfo),
	})
}

// handleGetAPIKey handles GET /v1/auth/apikeys/{id} and GET /api/v1/auth/apikeys/{id}.
// Returns key metadata (never the raw key).
func (svc *Service) handleGetAPIKey(w http.ResponseWriter, r *http.Request) {
	claims := httputil.ClaimsFromContext(r.Context())
	if claims == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:authentication:missing",
			Title:    "Authentication Required",
			Status:   http.StatusUnauthorized,
			Detail:   "Valid authentication credentials are required.",
			Instance: r.URL.Path,
		})
		return
	}

	keyID := r.PathValue("id")
	if keyID == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_parameter",
			Title:    "Invalid Parameter",
			Status:   http.StatusBadRequest,
			Detail:   "API key ID is required.",
			Instance: r.URL.Path,
		})
		return
	}

	if svc.apiKeyStore == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Not Configured",
			Status:   http.StatusInternalServerError,
			Detail:   "API key store not configured.",
			Instance: r.URL.Path,
		})
		return
	}

	key, err := svc.apiKeyStore.GetKey(keyID)
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("APIKey", keyID))
		return
	}

	// Ensure caller owns the key.
	if key.UserID != claims.Subject {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("APIKey", keyID))
		return
	}

	// P0-980: the stored record carries key_hash. The wire gets the view.
	httputil.WriteJSON(w, http.StatusOK, apiKeyToView(key))
}

// handleRevokeAPIKey handles DELETE /v1/auth/apikeys/{id} and DELETE /api/v1/auth/apikeys/{id}.
// Revokes a key (soft-delete). The caller must own the key.
func (svc *Service) handleRevokeAPIKey(w http.ResponseWriter, r *http.Request) {
	claims := httputil.ClaimsFromContext(r.Context())
	if claims == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:authentication:missing",
			Title:    "Authentication Required",
			Status:   http.StatusUnauthorized,
			Detail:   "Valid authentication credentials are required.",
			Instance: r.URL.Path,
		})
		return
	}

	keyID := r.PathValue("id")
	if keyID == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_parameter",
			Title:    "Invalid Parameter",
			Status:   http.StatusBadRequest,
			Detail:   "API key ID is required.",
			Instance: r.URL.Path,
		})
		return
	}

	if svc.apiKeyStore == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:server:internal",
			Title:    "Not Configured",
			Status:   http.StatusInternalServerError,
			Detail:   "API key store not configured.",
			Instance: r.URL.Path,
		})
		return
	}

	if err := svc.apiKeyStore.RevokeKey(keyID, claims.Subject); err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:resource:not_found",
			Title:    "Key Not Found",
			Status:   http.StatusNotFound,
			Detail:   "API key not found or you do not have permission to revoke it.",
			Instance: r.URL.Path,
		})
		return
	}

	w.WriteHeader(http.StatusNoContent)
}

// OAUTH HANDLERS (from oauth_handlers.go)

// handleOAuthProviders handles GET /api/v1/auth/oauth/providers.
// Returns the list of configured OAuth providers (no secrets exposed).
func (svc *Service) handleOAuthProviders(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "about:blank",
			Title:    "Method Not Allowed",
			Status:   http.StatusMethodNotAllowed,
			Detail:   "Only GET is accepted",
			Instance: r.URL.Path,
		})
		return
	}

	if svc.oauthService == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:oauth:not_configured",
			Title:    "OAuth Not Configured",
			Status:   http.StatusServiceUnavailable,
			Detail:   "OAuth authentication is not configured on this server",
			Instance: r.URL.Path,
		})
		return
	}

	providers := svc.oauthService.GetProviders()
	httputil.WriteJSON(w, http.StatusOK, providers)
}

// handleOAuthAuthorize handles POST /api/v1/auth/oauth/authorize.
// Takes {provider_id, redirect_uri} and returns {auth_url, state, code_verifier}.
func (svc *Service) handleOAuthAuthorize(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "about:blank",
			Title:    "Method Not Allowed",
			Status:   http.StatusMethodNotAllowed,
			Detail:   "Only POST is accepted",
			Instance: r.URL.Path,
		})
		return
	}

	var req OAuthAuthorizeRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	if req.ProviderID == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("provider_id", "provider_id is required"))
		return
	}

	if svc.oauthService == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:oauth:not_configured",
			Title:    "OAuth Not Configured",
			Status:   http.StatusServiceUnavailable,
			Detail:   "OAuth authentication is not configured on this server",
			Instance: r.URL.Path,
		})
		return
	}

	resp, err := svc.oauthService.BeginAuthorize(req.ProviderID, req.RedirectURI)
	if err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:oauth:authorize_failed",
			Title:    "Authorization Failed",
			Status:   http.StatusBadRequest,
			Detail:   err.Error(),
			Instance: r.URL.Path,
		})
		return
	}

	httputil.WriteJSON(w, http.StatusOK, resp)
}

// handleOAuthCallback handles POST /api/v1/auth/oauth/callback.
// Takes {state, code, code_verifier}, exchanges code for tokens, returns JWT pair.
func (svc *Service) handleOAuthCallback(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "about:blank",
			Title:    "Method Not Allowed",
			Status:   http.StatusMethodNotAllowed,
			Detail:   "Only POST is accepted",
			Instance: r.URL.Path,
		})
		return
	}

	var req OAuthCallbackRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	if req.State == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("state", "state is required"))
		return
	}
	if req.Code == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("code", "authorization code is required"))
		return
	}

	if svc.oauthService == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:oauth:not_configured",
			Title:    "OAuth Not Configured",
			Status:   http.StatusServiceUnavailable,
			Detail:   "OAuth authentication is not configured on this server",
			Instance: r.URL.Path,
		})
		return
	}

	result, err := svc.oauthService.HandleCallback(req.State, req.Code)
	if err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:oauth:callback_failed",
			Title:    "OAuth Callback Failed",
			Status:   http.StatusUnauthorized,
			Detail:   "Failed to complete OAuth authentication",
			Instance: r.URL.Path,
		})
		return
	}

	httputil.WriteJSON(w, http.StatusOK, result)
}

// MFA HANDLERS (from mfa_handlers.go)

// handleMFAEnroll handles POST /api/v1/auth/mfa/enroll.
// Requires an authenticated user. Starts MFA enrollment and returns the TOTP
// secret, otpauth URI, and backup codes.
func (svc *Service) handleMFAEnroll(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "about:blank",
			Title:    "Method Not Allowed",
			Status:   http.StatusMethodNotAllowed,
			Detail:   "Only POST is accepted",
			Instance: r.URL.Path,
		})
		return
	}

	userID := getCurrentUserID(r)
	if userID == "" {
		httputil.WriteProblem(w, httputil.ProblemAuthenticationMissing())
		return
	}

	if svc.mfaService == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:server:not_configured",
			Title:    "MFA Not Configured",
			Status:   http.StatusServiceUnavailable,
			Detail:   "MFA service is not configured on this server",
			Instance: r.URL.Path,
		})
		return
	}

	// Look up the user email for the TOTP label.
	if svc.persistableUserStore == nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(nil))
		return
	}

	user, err := svc.persistableUserStore.GetByID(userID)
	if err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:authentication:invalid",
			Title:    "User Not Found",
			Status:   http.StatusUnauthorized,
			Detail:   "Authenticated user not found",
			Instance: r.URL.Path,
		})
		return
	}

	resp, err := svc.mfaService.BeginEnrollment(userID, user.Email)
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusOK, MFAEnrollResponse{
		Secret:      resp.Secret,
		URI:         resp.URI,
		BackupCodes: resp.BackupCodes,
	})
}

// handleMFAConfirm handles POST /api/v1/auth/mfa/confirm.
// Takes a TOTP code and confirms the pending enrollment.
func (svc *Service) handleMFAConfirm(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "about:blank",
			Title:    "Method Not Allowed",
			Status:   http.StatusMethodNotAllowed,
			Detail:   "Only POST is accepted",
			Instance: r.URL.Path,
		})
		return
	}

	userID := getCurrentUserID(r)
	if userID == "" {
		httputil.WriteProblem(w, httputil.ProblemAuthenticationMissing())
		return
	}

	var req MFAConfirmRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	if req.Code == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("code", "TOTP code is required"))
		return
	}

	if svc.mfaService == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:server:not_configured",
			Title:    "MFA Not Configured",
			Status:   http.StatusServiceUnavailable,
			Detail:   "MFA service is not configured on this server",
			Instance: r.URL.Path,
		})
		return
	}

	if err := svc.mfaService.ConfirmEnrollment(userID, req.Code); err != nil {
		if err == auth.ErrInvalidMFACode {
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:     "urn:rigrun:error:mfa:invalid_code",
				Title:    "Invalid MFA Code",
				Status:   http.StatusUnauthorized,
				Detail:   "The provided TOTP code is invalid. Ensure your authenticator app is set up correctly.",
				Instance: r.URL.Path,
			})
			return
		}
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:mfa:enrollment_failed",
			Title:    "Enrollment Failed",
			Status:   http.StatusBadRequest,
			Detail:   err.Error(),
			Instance: r.URL.Path,
		})
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]string{
		"status":  "ok",
		"message": "MFA enrollment confirmed",
	})
}

// handleMFAVerify handles POST /v1/auth/mfa/verify and POST /api/v1/auth/mfa/verify.
// Takes a TOTP code and verifies it for the login flow.
func (svc *Service) handleMFAVerify(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "about:blank",
			Title:    "Method Not Allowed",
			Status:   http.StatusMethodNotAllowed,
			Detail:   "Only POST is accepted",
			Instance: r.URL.Path,
		})
		return
	}

	userID := getCurrentUserID(r)
	if userID == "" {
		httputil.WriteProblem(w, httputil.ProblemAuthenticationMissing())
		return
	}

	var req MFAVerifyRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	if req.Code == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("code", "MFA code is required"))
		return
	}

	if svc.mfaService == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:server:not_configured",
			Title:    "MFA Not Configured",
			Status:   http.StatusServiceUnavailable,
			Detail:   "MFA service is not configured on this server",
			Instance: r.URL.Path,
		})
		return
	}

	if err := svc.mfaService.VerifyTOTP(userID, req.Code); err != nil {
		if err == auth.ErrInvalidMFACode {
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:     "urn:rigrun:error:mfa:invalid_code",
				Title:    "Invalid MFA Code",
				Status:   http.StatusUnauthorized,
				Detail:   "The provided MFA code is invalid.",
				Instance: r.URL.Path,
			})
			return
		}
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:mfa:rate_limited",
			Title:    "MFA Rate Limited",
			Status:   http.StatusTooManyRequests,
			Detail:   err.Error(),
			Instance: r.URL.Path,
		})
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]string{
		"status":  "ok",
		"message": "MFA verification successful",
	})
}

// handleMFADisable handles DELETE /api/v1/auth/mfa.
// Requires the user's password to disable MFA.
func (svc *Service) handleMFADisable(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodDelete {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "about:blank",
			Title:    "Method Not Allowed",
			Status:   http.StatusMethodNotAllowed,
			Detail:   "Only DELETE is accepted",
			Instance: r.URL.Path,
		})
		return
	}

	userID := getCurrentUserID(r)
	if userID == "" {
		httputil.WriteProblem(w, httputil.ProblemAuthenticationMissing())
		return
	}

	var req MFADisableRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	if req.Password == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("password", "password is required to disable MFA"))
		return
	}

	if svc.mfaService == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:server:not_configured",
			Title:    "MFA Not Configured",
			Status:   http.StatusServiceUnavailable,
			Detail:   "MFA service is not configured on this server",
			Instance: r.URL.Path,
		})
		return
	}

	if err := svc.mfaService.DisableMFA(userID, req.Password); err != nil {
		if err == auth.ErrInvalidCredentials {
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:     "urn:rigrun:error:authentication:invalid",
				Title:    "Invalid Password",
				Status:   http.StatusUnauthorized,
				Detail:   "The provided password is incorrect",
				Instance: r.URL.Path,
			})
			return
		}
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]string{
		"status":  "ok",
		"message": "MFA disabled",
	})
}

// handleMFABackupCodes handles GET /api/v1/auth/mfa/backup-codes.
// Returns the number of remaining backup codes.
func (svc *Service) handleMFABackupCodes(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "about:blank",
			Title:    "Method Not Allowed",
			Status:   http.StatusMethodNotAllowed,
			Detail:   "Only GET is accepted",
			Instance: r.URL.Path,
		})
		return
	}

	userID := getCurrentUserID(r)
	if userID == "" {
		httputil.WriteProblem(w, httputil.ProblemAuthenticationMissing())
		return
	}

	if svc.mfaService == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:server:not_configured",
			Title:    "MFA Not Configured",
			Status:   http.StatusServiceUnavailable,
			Detail:   "MFA service is not configured on this server",
			Instance: r.URL.Path,
		})
		return
	}

	count, err := svc.mfaService.GetBackupCodes(userID)
	if err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:mfa:not_enrolled",
			Title:    "MFA Not Enrolled",
			Status:   http.StatusBadRequest,
			Detail:   "MFA is not enabled for this account",
			Instance: r.URL.Path,
		})
		return
	}

	httputil.WriteJSON(w, http.StatusOK, MFABackupCodeCountResponse{
		RemainingCount: count,
	})
}

// handleMFARegenerateBackupCodes handles POST /api/v1/auth/mfa/backup-codes.
// Requires the user's password. Returns new backup codes (displayed once).
func (svc *Service) handleMFARegenerateBackupCodes(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "about:blank",
			Title:    "Method Not Allowed",
			Status:   http.StatusMethodNotAllowed,
			Detail:   "Only POST is accepted",
			Instance: r.URL.Path,
		})
		return
	}

	userID := getCurrentUserID(r)
	if userID == "" {
		httputil.WriteProblem(w, httputil.ProblemAuthenticationMissing())
		return
	}

	var req MFARegenerateRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	if req.Password == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("password", "password is required to regenerate backup codes"))
		return
	}

	if svc.mfaService == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:server:not_configured",
			Title:    "MFA Not Configured",
			Status:   http.StatusServiceUnavailable,
			Detail:   "MFA service is not configured on this server",
			Instance: r.URL.Path,
		})
		return
	}

	codes, err := svc.mfaService.RegenerateBackupCodes(userID, req.Password)
	if err != nil {
		if err == auth.ErrInvalidCredentials {
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:     "urn:rigrun:error:authentication:invalid",
				Title:    "Invalid Password",
				Status:   http.StatusUnauthorized,
				Detail:   "The provided password is incorrect",
				Instance: r.URL.Path,
			})
			return
		}
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusOK, MFARegenerateResponse{
		Codes: codes,
	})
}

// PASSWORD HANDLERS (from password_handlers.go)

// handlePasswordChange handles POST /api/v1/auth/password/change.
//
// Requires authentication. Verifies the current password, validates the new
// password against policy, and updates the stored hash.
func (svc *Service) handlePasswordChange(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "about:blank",
			Title:    "Method Not Allowed",
			Status:   http.StatusMethodNotAllowed,
			Detail:   "Only POST is accepted",
			Instance: r.URL.Path,
		})
		return
	}

	// Extract authenticated user ID from JWT claims in context.
	claims := httputil.ClaimsFromContext(r.Context())
	if claims == nil || claims.Subject == "" {
		httputil.WriteProblem(w, httputil.ProblemAuthenticationMissing())
		return
	}
	userID := claims.Subject

	var req PasswordChangeRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	if req.CurrentPassword == "" || req.NewPassword == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:validation:missing_fields",
			Title:    "Missing Required Fields",
			Status:   http.StatusBadRequest,
			Detail:   "Both current_password and new_password are required",
			Instance: r.URL.Path,
		})
		return
	}

	// Look up the user in the persistable user store.
	if svc.persistableUserStore == nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(nil))
		return
	}

	user, err := svc.persistableUserStore.GetByID(userID)
	if err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:authentication:invalid",
			Title:    "Authentication Failed",
			Status:   http.StatusUnauthorized,
			Detail:   "User not found",
			Instance: r.URL.Path,
		})
		return
	}

	// Validate new password against policy before attempting the update.
	validation := auth.ValidatePasswordPolicy(req.NewPassword, user.Email, user.PasswordHistory)
	if !validation.Valid {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:validation:password_policy",
			Title:    "Password Policy Violation",
			Status:   http.StatusBadRequest,
			Detail:   strings.Join(validation.Errors, "; "),
			Instance: r.URL.Path,
		})
		return
	}

	// Attempt password update (verifies old password internally).
	if err := svc.persistableUserStore.UpdatePassword(userID, req.CurrentPassword, req.NewPassword); err != nil {
		if err == auth.ErrInvalidCredentials {
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:     "urn:rigrun:error:authentication:invalid",
				Title:    "Invalid Current Password",
				Status:   http.StatusUnauthorized,
				Detail:   "The current password provided is incorrect",
				Instance: r.URL.Path,
			})
			return
		}
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// Terminate other sessions if requested.
	if req.TerminateOtherSessions && svc.sessionStore != nil && claims.SessionID != "" {
		count, _ := svc.sessionStore.TerminateAllUserSessions(userID, claims.SessionID)
		if count > 0 {
			log.Printf("PASSWORD_CHANGE | user=%s terminated_sessions=%d", userID, count)
		}
	}

	httputil.WriteJSON(w, http.StatusOK, PasswordChangeResponse{
		Message: "Password changed successfully",
	})
}

// handlePasswordResetRequest handles POST /api/v1/auth/password/reset-request.
//
// Always returns the same response regardless of whether the email exists,
// to prevent user enumeration.
func (svc *Service) handlePasswordResetRequest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "about:blank",
			Title:    "Method Not Allowed",
			Status:   http.StatusMethodNotAllowed,
			Detail:   "Only POST is accepted",
			Instance: r.URL.Path,
		})
		return
	}

	var req PasswordResetRequestPayload
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	if req.Email == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:validation:missing_fields",
			Title:    "Missing Required Fields",
			Status:   http.StatusBadRequest,
			Detail:   "Email address is required",
			Instance: r.URL.Path,
		})
		return
	}

	// Generate a token if the user exists; always return the same response
	// regardless to prevent email enumeration.
	if svc.persistableUserStore != nil && svc.resetTokenStore != nil {
		if user, err := svc.persistableUserStore.GetByEmail(req.Email); err == nil {
			token, err := svc.resetTokenStore.CreateToken(user.ID, user.Email)
			if err == nil {
				if svc.notifier != nil {
					if notifyErr := svc.notifier.SendPasswordReset(user.Email, token); notifyErr != nil {
						log.Printf("ERROR | PASSWORD_RESET_NOTIFICATION_FAILED | email=%s error=%v", maskEmail(user.Email), notifyErr)
					}
				}
				log.Printf("PASSWORD_RESET_REQUEST | email=%s token_created=true", maskEmail(req.Email))
			}
		}
	}

	// Always return the same response to prevent email enumeration.
	httputil.WriteJSON(w, http.StatusOK, PasswordResetRequestResponse{
		Message: "If an account with that email exists, a password reset link has been sent.",
	})
}

// handlePasswordReset handles POST /api/v1/auth/password/reset.
//
// Validates the reset token and new password, then updates the user's password.
func (svc *Service) handlePasswordReset(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "about:blank",
			Title:    "Method Not Allowed",
			Status:   http.StatusMethodNotAllowed,
			Detail:   "Only POST is accepted",
			Instance: r.URL.Path,
		})
		return
	}

	var req PasswordResetPayload
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	if req.Token == "" || req.NewPassword == "" {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:validation:missing_fields",
			Title:    "Missing Required Fields",
			Status:   http.StatusBadRequest,
			Detail:   "Both token and new_password are required",
			Instance: r.URL.Path,
		})
		return
	}

	if svc.resetTokenStore == nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(nil))
		return
	}

	// Validate the reset token (single-use: consumed on success).
	userID, _, err := svc.resetTokenStore.ValidateToken(req.Token)
	if err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:authentication:invalid_token",
			Title:    "Invalid or Expired Token",
			Status:   http.StatusBadRequest,
			Detail:   "The password reset token is invalid or has expired",
			Instance: r.URL.Path,
		})
		return
	}

	if svc.persistableUserStore == nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(nil))
		return
	}

	if err := svc.persistableUserStore.ResetPassword(userID, req.NewPassword); err != nil {
		if strings.Contains(err.Error(), "password policy violation") {
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:     "urn:rigrun:error:validation:password_policy",
				Title:    "Password Policy Violation",
				Status:   http.StatusBadRequest,
				Detail:   err.Error(),
				Instance: r.URL.Path,
			})
			return
		}
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// Terminate all sessions for this user after a password reset.
	if svc.sessionStore != nil {
		count, _ := svc.sessionStore.TerminateAllUserSessions(userID, "")
		if count > 0 {
			log.Printf("PASSWORD_RESET_COMPLETE | user=%s terminated_sessions=%d", userID, count)
		}
	}

	httputil.WriteJSON(w, http.StatusOK, PasswordChangeResponse{
		Message: "Password has been reset successfully",
	})
}

// SESSION HANDLERS (from session_handlers.go)

// handleListActiveSessions handles GET /api/v1/auth/sessions.
// Returns all active sessions for the authenticated user.
func (svc *Service) handleListActiveSessions(w http.ResponseWriter, r *http.Request) {
	if svc.sessionStore == nil {
		httputil.WriteJSON(w, http.StatusOK, []SessionResponse{})
		return
	}

	userID := getCurrentUserID(r)
	if userID == "" {
		httputil.WriteJSON(w, http.StatusOK, []SessionResponse{})
		return
	}

	currentSessionID := getCurrentSessionID(r)
	sessions := svc.sessionStore.GetUserSessions(userID)

	result := make([]SessionResponse, 0, len(sessions))
	for _, sess := range sessions {
		result = append(result, sessionToResponse(sess, currentSessionID))
	}

	httputil.WriteJSON(w, http.StatusOK, result)
}

// handleGetSessionByID handles GET /api/v1/auth/sessions/{id}.
// Returns details for a specific session.
func (svc *Service) handleGetSessionByID(w http.ResponseWriter, r *http.Request) {
	if svc.sessionStore == nil {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("Session", r.PathValue("id")))
		return
	}

	sessionID := r.PathValue("id")
	if sessionID == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("id", "session ID is required"))
		return
	}

	sess, err := svc.sessionStore.GetSession(sessionID)
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("Session", sessionID))
		return
	}

	// Ownership check: user can only view their own sessions.
	userID := getCurrentUserID(r)
	if userID != "" && sess.UserID != userID {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("Session", sessionID))
		return
	}

	currentSessionID := getCurrentSessionID(r)
	httputil.WriteJSON(w, http.StatusOK, sessionToResponse(sess, currentSessionID))
}

// handleTerminateSessionByID handles DELETE /api/v1/auth/sessions/{id}.
// Terminates a specific session. The caller cannot terminate their own current session.
func (svc *Service) handleTerminateSessionByID(w http.ResponseWriter, r *http.Request) {
	if svc.sessionStore == nil {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("Session", r.PathValue("id")))
		return
	}

	sessionID := r.PathValue("id")
	if sessionID == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("id", "session ID is required"))
		return
	}

	// Ownership check: load the session first to verify it belongs to this user.
	sess, err := svc.sessionStore.GetSession(sessionID)
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("Session", sessionID))
		return
	}

	userID := getCurrentUserID(r)
	if userID != "" && sess.UserID != userID {
		// Return 404 to avoid leaking session existence to other users.
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("Session", sessionID))
		return
	}

	// Do not allow terminating the current session.
	currentSessionID := getCurrentSessionID(r)
	if sessionID == currentSessionID {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:session:self_terminate",
			Title:  "Cannot Terminate Current Session",
			Status: http.StatusForbidden,
			Detail: "You cannot terminate the session you are currently using. Use the logout endpoint instead.",
		})
		return
	}

	if err := svc.sessionStore.TerminateSession(sessionID); err != nil {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("Session", sessionID))
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]string{
		"status":  "ok",
		"message": "Session terminated",
	})
}

// HELPER FUNCTIONS

// maskEmail masks an email address for safe logging, e.g. "j***@example.com".
func maskEmail(email string) string {
	at := strings.LastIndex(email, "@")
	if at <= 0 {
		return "***"
	}
	local := email[:at]
	domain := email[at:]
	if len(local) <= 1 {
		return local + "***" + domain
	}
	return string(local[0]) + "***" + domain
}

// getCurrentSessionID extracts the current session ID from the request.
//
// SECURITY: Reads session ID from authenticated JWT claims in the request context.
// Falls back to X-Session-Id header only when no JWT is present (local dev mode)
// and logs a warning.
func getCurrentSessionID(r *http.Request) string {
	if claims := httputil.ClaimsFromContext(r.Context()); claims != nil && claims.SessionID != "" {
		return claims.SessionID
	}
	// T-10: Header-based identity requires BOTH dev mode AND explicit allow flag.
	// M-7: Further restricted to localhost-only to prevent remote bypass.
	if envutil.OptIn("RIGRUN_DEV_MODE") && envutil.OptIn("RIGRUN_ALLOW_HEADER_AUTH") {
		if hdr := r.Header.Get("X-Session-Id"); hdr != "" {
			if isLocalhostRequest(r) {
				log.Printf("SECURITY_WARNING | session_id from header (dev mode + header auth enabled + localhost) path=%s", r.URL.Path)
				return hdr
			}
			log.Printf("SECURITY_BLOCKED | header session auth rejected for non-localhost path=%s", r.URL.Path)
		}
	}
	return ""
}

// getCurrentUserID extracts the current user ID from the request.
//
// SECURITY: Reads user ID from the authenticated JWT subject claim in the request context.
// Falls back to X-User-ID header only when BOTH RIGRUN_DEV_MODE and RIGRUN_ALLOW_HEADER_AUTH are set
// AND the request originates from localhost.
func getCurrentUserID(r *http.Request) string {
	if claims := httputil.ClaimsFromContext(r.Context()); claims != nil && claims.Subject != "" {
		return claims.Subject
	}
	// T-10: Header-based identity requires BOTH dev mode AND explicit allow flag.
	// M-7: Further restricted to localhost-only to prevent remote bypass.
	if envutil.OptIn("RIGRUN_DEV_MODE") && envutil.OptIn("RIGRUN_ALLOW_HEADER_AUTH") {
		if hdr := r.Header.Get("X-User-ID"); hdr != "" {
			if isLocalhostRequest(r) {
				log.Printf("SECURITY_WARNING | user_id from header (dev mode + header auth enabled + localhost) path=%s", r.URL.Path)
				return hdr
			}
			log.Printf("SECURITY_BLOCKED | header auth rejected for non-localhost path=%s", r.URL.Path)
		}
	}
	return ""
}

// isLocalhostRequest returns true if the request originates from a loopback address.
func isLocalhostRequest(r *http.Request) bool {
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	return host == "127.0.0.1" || host == "::1" || host == "localhost"
}

func clientIPAddress(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil {
		return host
	}
	return r.RemoteAddr
}

// sessionToResponse converts an auth.Session to the API response format.
func sessionToResponse(sess *auth.Session, currentSessionID string) SessionResponse {
	devName := sess.DeviceName
	if strings.TrimSpace(devName) == "" && sess.ID == currentSessionID {
		devName = "This device"
	}
	return SessionResponse{
		ID:         sess.ID,
		DeviceID:   sess.DeviceID,
		DeviceName: devName,
		UserAgent:  sess.UserAgent,
		IPAddress:  sess.IPAddress,
		CreatedAt:  sess.CreatedAt,
		LastActive: sess.LastActive,
		ExpiresAt:  sess.ExpiresAt,
		IsCurrent:  sess.ID == currentSessionID,
	}
}

// INLINE RATE LIMITER (avoids circular import with server package)

// inlineRateLimiter is a simple per-IP token-bucket rate limiter.
// It replaces server.RateLimiter to avoid importing the server package.
type inlineRateLimiter struct {
	mu       sync.Mutex
	requests map[string][]time.Time
	limit    int
	window   time.Duration
}

// newInlineRateLimiter creates a rate limiter that allows limit requests per window.
func newInlineRateLimiter(limit int, window time.Duration) *inlineRateLimiter {
	return &inlineRateLimiter{
		requests: make(map[string][]time.Time),
		limit:    limit,
		window:   window,
	}
}

// allow checks if a request from the given IP should be allowed.
func (rl *inlineRateLimiter) allow(ip string) bool {
	rl.mu.Lock()
	defer rl.mu.Unlock()

	now := time.Now()
	cutoff := now.Add(-rl.window)

	// Filter out expired entries.
	valid := rl.requests[ip][:0]
	for _, t := range rl.requests[ip] {
		if t.After(cutoff) {
			valid = append(valid, t)
		}
	}

	if len(valid) >= rl.limit {
		rl.requests[ip] = valid
		return false
	}

	rl.requests[ip] = append(valid, now)
	return true
}

// Wrap returns middleware that enforces the rate limit based on remote address.
func (rl *inlineRateLimiter) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ip := r.RemoteAddr
		// Strip port from ip:port.
		if idx := strings.LastIndex(ip, ":"); idx != -1 {
			ip = ip[:idx]
		}

		if !rl.allow(ip) {
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:     "urn:rigrun:error:rate_limit:exceeded",
				Title:    "Rate Limit Exceeded",
				Status:   http.StatusTooManyRequests,
				Detail:   "Too many login attempts. Please try again later.",
				Instance: r.URL.Path,
			})
			return
		}
		next.ServeHTTP(w, r)
	})
}
