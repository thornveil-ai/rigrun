// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package authapi

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/httputil"
)

// enrollGateResult drives the gate with a given claim and enrolment state and
// reports what happened to the request behind it.
func enrollGateResult(t *testing.T, svc *Service, subject string, mfaVerified bool) (int, bool) {
	t.Helper()
	reached := false
	h := svc.requireMFAForReenrollment(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached = true
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/mfa/enroll", nil)
	claims := &auth.RigRunClaims{MFA: mfaVerified}
	claims.Subject = subject
	req = req.WithContext(httputil.WithClaims(req.Context(), claims))

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec.Code, reached
}

// TestFirstEnrollmentDoesNotRequireMFA is the deadlock this gate exists to
// break. The enrol route was wrapped in RequireMFA, which rejects any token
// without mfa: true -- and a user who has never enrolled never has it. So
// enrolment was reachable only by accounts that had already enrolled, and the
// desktop MFAEnrollment component pointed at a door that could not open.
func TestFirstEnrollmentDoesNotRequireMFA(t *testing.T) {
	const email = "first-enroll@example.com"
	store := testPersistableUserStore(t, email, "Password123!")
	user, err := store.GetByEmail(email)
	if err != nil {
		t.Fatalf("get seeded user: %v", err)
	}
	if user.MFAEnabled {
		t.Fatal("a freshly created user should not be enrolled in MFA")
	}

	svc := &Service{persistableUserStore: store}
	code, reached := enrollGateResult(t, svc, user.ID, false)
	if !reached {
		t.Fatalf("a user with no MFA could not reach enrolment: status %d", code)
	}
	if code != http.StatusOK {
		t.Errorf("status %d, want 200", code)
	}
}

// TestUnauthenticatedEnrollmentIsRejected: opening enrolment to the un-enrolled
// must not open it to the unauthenticated.
func TestUnauthenticatedEnrollmentIsRejected(t *testing.T) {
	svc := &Service{}
	h := svc.requireMFAForReenrollment(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("an unauthenticated request reached the enrolment handler")
	}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/auth/mfa/enroll", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("unauthenticated enrolment returned %d, want 401", rec.Code)
	}
}

// TestVerifiedUserMayAlwaysReEnroll: someone who has just proved their current
// factor is allowed to replace it, whatever the store says.
func TestVerifiedUserMayAlwaysReEnroll(t *testing.T) {
	svc := &Service{}
	code, reached := enrollGateResult(t, svc, "user-under-test", true)
	if !reached || code != http.StatusOK {
		t.Errorf("an MFA-verified user was blocked from re-enrolling: status %d reached=%v", code, reached)
	}
}

// TestUnverifiedUserCannotReplaceAnExistingFactor is the hole the obvious fix
// would have opened. Enrolment mints a NEW secret, so letting a password-only
// session call it turns MFA enrolment into an MFA bypass.
//
// alreadyEnrolled defaults to true when the enrolment state cannot be read,
// which is what a nil store models here: unknown must fail closed.
func TestUnverifiedUserCannotReplaceAnExistingFactor(t *testing.T) {
	svc := &Service{}
	code, reached := enrollGateResult(t, svc, "user-under-test", false)
	if reached {
		t.Fatal("a password-only session reached enrolment for an account that may already have MFA")
	}
	if code != http.StatusForbidden {
		t.Errorf("status %d, want 403", code)
	}
}
