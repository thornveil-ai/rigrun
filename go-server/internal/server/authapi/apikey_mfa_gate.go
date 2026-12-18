// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package authapi

import (
	"log"
	"net/http"

	"github.com/thornveil-ai/rigrun/internal/httputil"
)

// Creating an API key required MFA that nobody on this product can have.
//
// POST/DELETE on the apikey routes were wrapped in httputil.RequireMFA, which
// rejects with 403 unless the access token carries mfa: true. handleLogin only
// ever sets that claim after verifying a TOTP code, and only for accounts where
// user.MFAEnabled is set. The account RigRun actually ships with — the
// auto-provisioned local-owner the desktop app signs in as — has no second
// factor, so its token never carries the claim and the create route was
// unreachable. This is the same shape as the enrolment deadlock in
// mfa_enroll_gate.go: a real gate placed where the credential that satisfies it
// cannot exist yet.
//
// Deleting the gate is the obvious fix and it is wrong. On an account that HAS
// a second factor, an API key is a bearer credential that outlives the session
// and skips MFA on every subsequent request; minting one from a
// password-only session would make "create an API key" the cheapest way to
// launder a stolen password into permanent MFA-free access.
//
// So the gate is conditional on the thing that decides whether it can be
// satisfied at all: whether the account has a second factor today.
//   - Second factor present  -> demand a verified MFA claim (unchanged, real).
//   - No second factor       -> authentication plus the apikeys scope is the
//     whole of the account's security, and an API key is no weaker than the
//     password that just created it.
//   - Enrolment state unknown -> demand MFA. Fail closed.
//
// The route keeps httputil.RequireScopeOrAdmin("apikeys") in both cases; this
// replaces only the MFA layer.

// requireMFAIfEnrolled gates a handler on verified MFA for accounts that have
// a second factor, and on authentication alone for accounts that do not.
func (svc *Service) requireMFAIfEnrolled(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claims := httputil.ClaimsFromContext(r.Context())
		if claims == nil {
			httputil.WriteProblem(w, httputil.ProblemAuthenticationMissing())
			return
		}

		// Already verified on this token: nothing left to check.
		if claims.MFA {
			next.ServeHTTP(w, r)
			return
		}

		if svc.mfaFactorPresent(claims.Subject) {
			log.Printf("AUTH_MFA_REQUIRED | user=%s path=%s reason=existing_factor_not_verified", claims.Subject, r.URL.Path)
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:  "urn:rigrun:error:authorization:mfa_required",
				Title: "MFA Required",
				Detail: "This account has multi-factor authentication enabled. " +
					"Sign in with your authenticator code before creating or revoking API keys.",
				Status:   http.StatusForbidden,
				Instance: r.URL.Path,
			})
			return
		}

		next.ServeHTTP(w, r)
	})
}

// mfaFactorPresent reports whether the account has a second factor today.
//
// It consults the store handleLogin authenticates against first, because that
// is the store whose MFAEnabled field decides whether a token can ever carry
// the mfa claim; disagreeing with it would either re-create the deadlock or
// open the hole. The persistable store is consulted only for accounts the
// in-memory store has never seen.
//
// Unknown counts as present. If the enrolment state cannot be determined, the
// safe reading is that a factor might exist, and the caller is told to verify.
func (svc *Service) mfaFactorPresent(userID string) bool {
	if userID == "" {
		return true
	}

	if svc.userStore != nil {
		if user, err := svc.userStore.GetByID(userID); err == nil {
			return user.MFAEnabled
		}
	}

	if svc.persistableUserStore != nil {
		if user, err := svc.persistableUserStore.GetByID(userID); err == nil {
			return user.MFAEnabled
		}
	}

	log.Printf("AUTH_MFA_STATE_UNKNOWN | user=%s decision=require_mfa", userID)
	return true
}
