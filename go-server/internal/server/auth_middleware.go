// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/auditid"
	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/httputil"
)

// contextKey is a private type for context keys to avoid collisions with
// keys from other packages.
type contextKey int

const (
	// traceIDContextKey is the context key for the per-request trace ID.
	traceIDContextKey contextKey = iota

	// apiKeyAuthContextKey marks a request that authenticated with an API key
	// rather than a user login. AC-12 session enforcement needs to tell the two
	// apart: an API key has no login event and no session to idle out, and the
	// distinction must come from how the request authenticated rather than from
	// the absence of a claim, so that a JWT carrying no session binding cannot
	// pass itself off as a machine credential.
	apiKeyAuthContextKey
)

// isAPIKeyAuth reports whether this request authenticated with an API key.
func isAPIKeyAuth(ctx context.Context) bool {
	v, _ := ctx.Value(apiKeyAuthContextKey).(bool)
	return v
}

// publicPaths is the set of exact paths that do not require authentication.
//
// Adding to this list is a security decision, so each entry says why it is
// safe to answer without a credential -- "it is only a favicon" is how a list
// like this acquires an entry that is not only a favicon.
var publicPaths = map[string]bool{
	"/health": true,
	// M-35: /metrics removed from public paths — requires authentication.
	// Prometheus scrape should use a Bearer token or be firewalled.
	"/v1/version":                         true,
	"/.well-known/jwks.json":              true,
	"/api/v1/auth/login":                  true,
	"/api/v1/auth/refresh":                true,
	"/api/v1/auth/password/reset-request": true,
	// Also allow the existing route patterns
	"/v1/auth/login":                 true,
	"/v1/auth/refresh":               true,
	"/v1/auth/.well-known/jwks.json": true,

	// P4-32: a public share link is the ONE surface a stranger sees, and every
	// browser that opened one asked for /favicon.ico, got a 401, and printed an
	// auth error into the console. Nothing was broken -- the viewer rendered --
	// but an auth failure on the page you hand to somebody outside your
	// organisation is exactly the detail a security-minded reader notices, and
	// they are not wrong to notice it.
	//
	// Safe to answer unauthenticated because the response carries no data at
	// all: handleFavicon returns 204 No Content. 204 rather than 404 because a
	// 404 is still a console error in Chrome, which is the whole complaint.
	"/favicon.ico": true,

	// P3-163: the endpoint whose entire job is to tell a client whether auth is
	// even ON required auth to ask. 31G's client handles the 401 correctly, so
	// nothing was broken -- but a capability probe that cannot be made before
	// authenticating is a question that answers itself wrongly.
	//
	// Safe because handleDesktopConfig returns only static capability facts:
	// which features are compiled in, the request-size and rate limits, the
	// consent-banner version, and the auth_enabled flag that is the reason to
	// call it. It reads no user, no conversation and no key material -- the one
	// runtime-derived field, cloud_models, reports whether a cloud client is
	// configured, not what it is configured with.
	"/v1/desktop/config": true,

	// P0-134: onboarding's model step asks "how much VRAM does this machine
	// have" BEFORE the user has configured auth, in the same pre-credential
	// window that already reaches /health and /v1/desktop/config. Requiring a
	// token here is what pushed the desktop into maintaining its own detector,
	// and that detector reported a phantom virtual display adapter as the GPU.
	//
	// Safe because handleSystemHardware returns only facts about the machine
	// the server is already running on: a GPU product name, a VRAM figure, a
	// driver version, and where those came from. No user, no conversation, no
	// key material. /health already discloses more (backend and Ollama state)
	// to the same caller.
	"/v1/system/hardware":     true,
	"/api/v1/system/hardware": true,
}

// publicPathPrefixes is the set of path prefixes that do not require authentication.
// Used for dynamic routes like /share/{shareId}.
var publicPathPrefixes = []string{
	"/share/",
}

// JWTAuthMiddleware returns HTTP middleware that validates JWT access tokens
// and API keys.
//
// Token handling:
//   - If no Authorization header is present and the path is public, the request passes through.
//   - If the token starts with "rr_live_", it is validated against the API key store.
//   - Otherwise, the token is parsed as a JWT, verified with RS256, and checked against the revocation set.
//   - Valid claims are added to the request context.
func JWTAuthMiddleware(jwtService *auth.JWTService, revocationSet *auth.RevocationSet, apiKeyStore ...*auth.APIKeyStore) func(http.Handler) http.Handler {
	var keyStore *auth.APIKeyStore
	if len(apiKeyStore) > 0 {
		keyStore = apiKeyStore[0]
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// Always pass through CORS preflight requests so the
			// CORSMiddleware can add Access-Control-Allow-* headers.
			if r.Method == http.MethodOptions {
				next.ServeHTTP(w, r)
				return
			}

			// Check if path is public
			if isPublicPath(r.URL.Path) {
				// AU-3. A public route has no credential to read, and that is a
				// property of the route rather than a failure to look — so it is
				// stated here, once, at the point that makes the decision.
				// Without the stamp a downstream audit record would read
				// auditid.Unknown, which is the marker for "this should have had
				// a user and did not", and would send a reviewer hunting a
				// defect that is not there.
				next.ServeHTTP(w, r.WithContext(auditid.WithAnonymous(r.Context())))
				return
			}

			// Extract Authorization header
			authHeader := r.Header.Get("Authorization")
			if authHeader == "" {
				writeProblemResponse(w, http.StatusUnauthorized, "urn:rigrun:error:authentication:missing", "Authentication Required", "No authentication credentials provided. Include a Bearer token in the Authorization header.")
				return
			}

			// Must be Bearer scheme
			if !strings.HasPrefix(authHeader, "Bearer ") {
				writeProblemResponse(w, http.StatusUnauthorized, "urn:rigrun:error:authentication:invalid", "Invalid Authentication", "Authorization header must use Bearer scheme.")
				return
			}

			tokenString := strings.TrimPrefix(authHeader, "Bearer ")

			// Check if this is an API key (rr_live_ prefix)
			if strings.HasPrefix(tokenString, "rr_live_") {
				if keyStore == nil {
					writeProblemResponse(w, http.StatusUnauthorized, "urn:rigrun:error:authentication:api_key_unsupported", "API Key Not Supported", "API key store not configured.")
					return
				}

				apiKey, err := keyStore.ValidateKey(tokenString)
				if err != nil {
					log.Printf("AUTH_APIKEY_INVALID | error=%v path=%s", err, r.URL.Path)
					writeProblemResponse(w, http.StatusUnauthorized, "urn:rigrun:error:authentication:invalid", "Invalid API Key", "API key is invalid, expired, or revoked.")
					return
				}

				// Build synthetic JWT claims from the API key.
				// T-11: Derive role from scopes instead of hardcoding "user".
				role := "user"
				for _, scope := range apiKey.Scopes {
					if scope == "admin" || scope == "admin:*" {
						role = "admin"
						break
					}
				}
				claims := &auth.RigRunClaims{
					Role:  role,
					Perms: apiKey.Scopes,
				}
				claims.Subject = apiKey.UserID

				ctx := context.WithValue(r.Context(), httputil.ClaimsContextKey, claims)
				ctx = context.WithValue(ctx, apiKeyAuthContextKey, true)
				// AU-3: an API key acts for its owner, so its owner is who the
				// audit record names.
				ctx = auditid.WithUser(ctx, apiKey.UserID)
				next.ServeHTTP(w, r.WithContext(ctx))
				return
			}

			// Parse and verify JWT
			if jwtService == nil {
				writeProblemResponse(w, http.StatusInternalServerError, "urn:rigrun:error:server:internal", "Internal Server Error", "JWT service not configured.")
				return
			}

			claims, err := jwtService.VerifyAccessToken(tokenString)
			if err != nil {
				log.Printf("AUTH_JWT_INVALID | error=%v path=%s", err, r.URL.Path)
				writeProblemResponse(w, http.StatusUnauthorized, "urn:rigrun:error:authentication:invalid", "Invalid Token", "Access token is invalid or expired.")
				return
			}

			// Check revocation
			if revocationSet != nil && revocationSet.IsRevoked(claims.ID) {
				log.Printf("AUTH_JWT_REVOKED | token_id=%s path=%s", claims.ID, r.URL.Path)
				writeProblemResponse(w, http.StatusUnauthorized, "urn:rigrun:error:authentication:token_expired", "Token Revoked", "Access token has been revoked.")
				return
			}

			// Add claims to request context
			ctx := context.WithValue(r.Context(), httputil.ClaimsContextKey, claims)
			// AU-3: the identity every audit record caused by this request must
			// name. It is stamped HERE, on the per-request context, and not on
			// the audit logger — the logger is one object shared by every
			// in-flight request, so an identity stored on it belongs to whoever
			// wrote it last rather than to the request being served. See
			// internal/auditid.
			ctx = auditid.WithUser(ctx, claims.Subject)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// RequireScope returns middleware that checks whether the JWT claims contain
// the specified scope in the Perms list.
func RequireScope(scope string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			claims := ClaimsFromContext(r.Context())
			// Nil claims and an unauthenticated marker are the same answer. -no-auth
			// injects a non-nil marker so local data keeps its subject; testing
			// claims != nil alone would let that marker straight through this gate.
			if !claims.Authenticated() {
				writeProblemResponse(w, http.StatusUnauthorized, "urn:rigrun:error:authentication:missing", "Authentication Required", "No valid authentication credentials in request context.")
				return
			}

			// Check if the required scope is in the perms list
			for _, p := range claims.Perms {
				if p == scope {
					next.ServeHTTP(w, r)
					return
				}
			}

			log.Printf("AUTH_SCOPE_DENIED | required=%s user=%s perms=%v", scope, claims.Subject, claims.Perms)
			writeProblemResponse(w, http.StatusForbidden, "urn:rigrun:error:authorization:insufficient_scope", "Insufficient Permissions", "Token does not have the required scope: "+scope)
		})
	}
}

// RequireScopeOrAdmin returns middleware that passes if the user has the
// specified scope OR has the "admin" role. This is the standard gate for
// sensitive-but-not-admin-only endpoints (e.g. file uploads, tool execution).
//
// Delegates to httputil.RequireScopeOrAdmin so sub-services (fileapi, authapi)
// can use the same logic without importing the server package.
func RequireScopeOrAdmin(scope string) func(http.Handler) http.Handler {
	return httputil.RequireScopeOrAdmin(scope)
}

// RequireMFA returns middleware that rejects requests where the JWT claims
// do not indicate MFA completion (claims.MFA == false).
//
// Delegates to httputil.RequireMFA so sub-services can share the logic.
func RequireMFA() func(http.Handler) http.Handler {
	return httputil.RequireMFA()
}

// ClaimsFromContext extracts *auth.RigRunClaims from the request context.
// Returns nil if no claims are present.
func ClaimsFromContext(ctx context.Context) *auth.RigRunClaims {
	return httputil.ClaimsFromContext(ctx)
}

// isPublicPath checks if the given path is in the public allowlist.
// Supports both exact matches and prefix-based matches for dynamic routes.
func isPublicPath(path string) bool {
	if publicPaths[path] {
		return true
	}

	// P3-1849: ONE trailing slash, and only one.
	//
	// publicPaths is an exact-match map, so the shipped server answered /health
	// 200 and /health/ 401 -- the two endpoints whose entire job is to be
	// answerable before authenticating. It fails CLOSED, so this was never a
	// bypass, and it is not reachable through `next dev` today (Next strips the
	// slash before the rewrite, measured). It is reachable from any proxy,
	// ingress or curl habit that normalises the other way -- and this product
	// already ships a component that normalises TOWARD the slash
	// (next.config.mjs trailingSlash: true, P3-1850).
	//
	// Trimmed rather than TrimRight so "/health//" stays a different path, and
	// guarded on length so "/" cannot collapse to "" and match an empty key.
	if len(path) > 1 && strings.HasSuffix(path, "/") {
		if publicPaths[path[:len(path)-1]] {
			return true
		}
	}
	// Check prefix-based public paths for dynamic routes
	for _, prefix := range publicPathPrefixes {
		if strings.HasPrefix(path, prefix) {
			return true
		}
	}
	return false
}

// TraceMiddleware returns HTTP middleware that generates a unique trace ID for
// each incoming request, stores it in the request context, and sets the
// X-Trace-ID response header.
func TraceMiddleware() func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			traceID := generateTraceID()
			w.Header().Set("X-Trace-ID", traceID)
			ctx := context.WithValue(r.Context(), traceIDContextKey, traceID)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// TraceIDFromContext extracts the trace ID from the request context.
// Returns "" if no trace ID is present.
func TraceIDFromContext(ctx context.Context) string {
	id, _ := ctx.Value(traceIDContextKey).(string)
	return id
}

// generateTraceID returns a 16-character hex string (8 bytes of randomness).
func generateTraceID() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		// Fallback: should never happen, but don't panic.
		return "0000000000000000"
	}
	return hex.EncodeToString(b)
}

// UnauthenticatedMiddleware marks every request as what it actually is when the
// server was started with -no-auth: unauthenticated. It is applied ONLY in that
// mode, where the JWT middleware is consequently skipped.
//
// It was called NoAuthDevMiddleware and it injected Role: "admin". The rationale
// on the original was that per-route scope middleware otherwise sees nil claims
// and 401s, so "a chunk of the API silently fails in dev" — most visibly
// paste-as-attachment uploads to POST /v1/files. That rationale was sound about
// the symptom and wrong about the cure. The desktop app passes -no-auth
// unconditionally, packaged as well as dev (electron/main/backend-process.ts),
// so the "dev only" reasoning did not hold and the shipped product ran every
// request as an administrator. Every httputil.RequireScopeOrAdmin gate in the
// codebase — tool execution, tool approval, tool-grant revocation, codegen
// execution, code mode, file upload, API key issuance — passed unconditionally.
//
// So the identity is still injected and the AUTHORITY is not:
//
//   - Subject stays "dev". Conversations and audit records are keyed on it, and
//     dropping it would orphan existing local history and relabel it "anonymous".
//   - Role is auth.RoleUnauthenticated. Every gate consults claims.Authenticated(),
//     which reads that sentinel as "no credential presented" and refuses.
//   - Perms stays empty. A scope list here would be a credential the user never
//     presented, granted by a flag whose name says the opposite.
//
// The consequence is deliberate and is the point of the change: a -no-auth server
// can chat, and cannot execute tools, upload files, or mint API keys. That is not
// a regression to work around by widening scopes — it is -no-auth finally meaning
// what it says. The desktop's fix is to stop passing the flag and sign in with the
// local owner credential (internal/server/localowner), which cmd/serve provisions
// on every boot when auth is on.
//
// SECURITY: never apply this in production. It is selected by authMode() only when
// AuthConfig.Enabled is false, and cmd/serve refuses that on a non-loopback bind.
func UnauthenticatedMiddleware() func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			anonClaims := &auth.RigRunClaims{
				Role:  auth.RoleUnauthenticated,
				Perms: nil,
			}
			anonClaims.Subject = "dev"
			ctx := context.WithValue(r.Context(), httputil.ClaimsContextKey, anonClaims)
			// AU-3: audit records from a -no-auth server name "dev", not a
			// plausible-looking account. Nobody authenticated, and the log has
			// to say so in a way a reviewer can grep for and discount.
			ctx = auditid.WithUser(ctx, anonClaims.Subject)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// writeProblemResponse writes a minimal RFC 7807 problem details response.
func writeProblemResponse(w http.ResponseWriter, status int, problemType, title, detail string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	resp := &ProblemDetails{
		Type:   problemType,
		Title:  title,
		Status: status,
		Detail: detail,
	}
	if err := json.NewEncoder(w).Encode(resp); err != nil {
		log.Printf("AUTH_MIDDLEWARE_ENCODE_ERROR | status=%d err=%v", status, err)
	}
}
