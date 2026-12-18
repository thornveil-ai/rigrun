// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package httputil

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/golang-jwt/jwt/v5"

	"github.com/thornveil-ai/rigrun/internal/auth"
)

// FINISH.md P3-217: "Two answers to 'who is this', and the ownership layer is
// the one that guesses."
//
// GetUserID returned the literal string "anonymous" for a request that carried
// no identity. That string is not a placeholder in this product -- it is a
// CONCRETE PRINCIPAL THAT OWNS CONVERSATIONS. It is the owner stamped on every
// conversation saved before authentication existed, and the first entry in
// chat.LegacyUnauthenticatedOwners. So "nobody is here" and "everything written
// before we had identities" were spelled with the same characters, and an
// ownership comparison -- the comparison that decides who may READ a
// conversation -- could not tell them apart.
//
// That equality is the shape behind P0-113 (a share ownership check that
// exempted "anonymous", which was every caller in the shipped configuration)
// and P0-124 (an unmarked conversation was publicly shareable). Both were fixed
// at their own call sites. This is the root, and these pin it.
//
// The audit layer had made this distinction from the start: internal/auditid
// refuses to name anyone it cannot identify, recording "-unknown-" and logging
// AU3_ATTRIBUTION_UNKNOWN. The ownership layer now matches it.

// TestAbsentIdentityIsNotAnOwnerOfRealData is the whole row in one assertion.
//
// It does not merely check the constant's spelling -- it checks that the value
// an absent request resolves to is not any of the identities that own data on
// disk today. Written against chat.LegacyUnauthenticatedOwners' contents rather
// than against one string, so that adding a fourth legacy owner to that list
// cannot quietly re-open this.
func TestAbsentIdentityIsNotAnOwnerOfRealData(t *testing.T) {
	got := GetUserID(httptest.NewRequest(http.MethodGet, "/v1/conversations", nil))

	// The three values chat.LegacyUnauthenticatedOwners holds. Duplicated as
	// literals deliberately: internal/chat imports this package, so importing
	// it back would be a cycle, and the point of the test is that these are
	// OWNERS -- values with rows on disk behind them.
	for _, legacyOwner := range []string{"anonymous", "dev", ""} {
		if got == legacyOwner {
			t.Errorf("GetUserID on a request with no identity returned %q, which is a REAL OWNER of conversations on disk.\n"+
				"P3-217: %q is in chat.LegacyUnauthenticatedOwners -- it is stamped on conversations saved before "+
				"authentication existed. Returning it for an absent identity makes 'nobody authenticated' compare EQUAL to "+
				"'the legacy owner', so an unauthenticated caller matches those rows on an ownership check. That is P0-113 "+
				"(the share check exempted anonymous) and P0-124 (an unmarked conversation was shareable) at their root.",
				got, legacyOwner)
		}
	}

	if !IsUnauthenticated(got) {
		t.Errorf("GetUserID returned %q, which IsUnauthenticated does not recognise as absent.\n"+
			"The whole point is that absence is detectable by callers; a marker nothing can test for is just a "+
			"different principal.", got)
	}
}

// TestUserIDReportsAbsenceAsAbsence pins the honest form. GetUserID has to
// return a string because its callers expect one; UserID is the API that lets
// ownership code branch on "was anybody here at all" instead of recognising a
// sentinel by sight.
func TestUserIDReportsAbsenceAsAbsence(t *testing.T) {
	if id, ok := UserID(httptest.NewRequest(http.MethodGet, "/v1/conversations", nil)); ok {
		t.Errorf("UserID on an unauthenticated request returned ok=true with id=%q, want ok=false", id)
	}

	req := httptest.NewRequest(http.MethodGet, "/v1/conversations", nil)
	req = req.WithContext(WithClaims(req.Context(), &auth.RigRunClaims{RegisteredClaims: jwt.RegisteredClaims{Subject: "user_9f3c"}}))

	id, ok := UserID(req)
	if !ok || id != "user_9f3c" {
		t.Errorf("UserID on an authenticated request = (%q, %v), want (%q, true).\n"+
			"Distinguishing absence must not cost the ability to report a real subject.", id, ok, "user_9f3c")
	}
	if IsUnauthenticated(id) {
		t.Errorf("IsUnauthenticated(%q) = true for a genuine subject; the marker is too broad", id)
	}
}
