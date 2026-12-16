// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package authapi

import (
	"log"
	"net/http"

	"github.com/thornveil-ai/rigrun/internal/httputil"
)

// You could not enrol in MFA without already having MFA.
//
// The enrol route was wrapped in RequireMFA, which rejects with 403 unless the
// token already carries mfa: true. A user who has never enrolled never carries
// it, so enrolment was unreachable by exactly the people who needed it: the only
// accounts that could reach the endpoint were the ones that had already used it.
// The desktop MFAEnrollment component was written, complete, and pointed at a
// door that could not open.
//
// Dropping the gate outright is the obvious fix and it is wrong. Enrolment mints
// a NEW secret, so an unguarded enrol route lets anyone holding only a password
// overwrite the second factor on an account that has one -- turning MFA
// enrolment into an MFA bypass.
//
// So the gate is conditional on the thing that actually matters: whether there
// is an existing second factor to protect. First enrolment needs authentication
// only. Re-enrolment, which replaces a working factor, needs the current one.

// requireMFAForReenrollment allows a first enrolment through on authentication
// alone, and demands a verified MFA claim from anyone who already has MFA.
func (svc *Service) requireMFAForReenrollment(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claims := httputil.ClaimsFromContext(r.Context())
		if claims == nil {
			httputil.WriteProblem(w, httputil.ProblemAuthenticationMissing())
			return
		}

		// Already verified this session: nothing to protect against.
		if claims.MFA {
			next.ServeHTTP(w, r)
			return
		}

		if svc.alreadyEnrolled(claims.Subject) {
			// Fail closed, and say which of the two situations this is, because
			// "MFA required" on the enrol endpoint is what made the original bug
			// look like a broken component rather than a policy.
			log.Printf("AUTH_MFA_REENROLL_DENIED | user=%s reason=existing_factor_not_verified", claims.Subject)
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:  "urn:rigrun:error:authorization:mfa_required",
				Title: "MFA Required",
				Detail: "This account already has multi-factor authentication. " +
					"Verify with your current authenticator before replacing it.",
				Status:   http.StatusForbidden,
				Instance: r.URL.Path,
			})
			return
		}

		// No existing factor: this is a first enrolment.
		next.ServeHTTP(w, r)
	})
}

// alreadyEnrolled reports whether the user has a second factor today.
//
// Unknown counts as enrolled. If the enrolment state cannot be determined, the
// safe reading is that a factor might exist and must not be silently replaced;
// the user is told to verify rather than handed a new secret.
func (svc *Service) alreadyEnrolled(userID string) bool {
	if userID == "" {
		return true
	}
	if svc.persistableUserStore == nil {
		return true
	}
	user, err := svc.persistableUserStore.GetByID(userID)
	if err != nil {
		return true
	}
	return user.MFAEnabled
}
