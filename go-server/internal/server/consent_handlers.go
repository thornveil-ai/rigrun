// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"

	"github.com/thornveil-ai/rigrun/internal/cli"
	"github.com/thornveil-ai/rigrun/internal/httputil"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-234 — A NOTICE THAT MUST BE RECORDED IS RECORDED BY THE SHIPPED
// PATH.
//
// THE ROW'S FIRST QUESTION IS ALREADY ANSWERED, AND THE ANSWER WAS "REMOVE IT"
// ---------------------------------------------------------------------------
// "Decide first whether a U.S. Government consent banner belongs in a public
// AGPL desktop build at all. That is a product question, not a compliance one,
// and 'remove it' is a legitimate answer."
//
// It was removed, by P0-73, before this row was written. The desktop gates the
// banner on `HAS_DOD_CONSENT_BANNER` — `process.env
// .NEXT_PUBLIC_RIGRUN_CONSENT_BANNER === 'dod'`, inlined by Next at BUILD time
// — and the public release does not set it. The JSX is `{HAS_DOD_CONSENT_BANNER
// && (...)}` and the button text switches on the same constant, so a general
// build cannot render the notice however this server answers. Checked by
// reading rigrun-desktop/src/app/onboarding.tsx, not inferred from the row.
//
// WHAT IS LEFT, AND IT IS REAL
// ----------------------------
// A build that DOES declare `dod` shows the notification and records nothing,
// because `internal/server` had no consent route at all — the acceptance
// record was written only by `rigrun consent accept`, a CLI the desktop never
// invokes. AC-8 requires the notification AND its retention. That build had
// the notification only, and the self-assessed posture counted the control as
// satisfied by the presence of a banner.
//
// WHAT THESE HANDLERS DO NOT DO
// -----------------------------
// They do not gate anything. Whether the desktop may proceed without an
// acceptance is the operator's `consent.required` posture, which
// `GET /v1/desktop/config` already reports and which P3-194 already made
// honest. Adding a second enforcement point here would give the product two
// answers to one question, which is the defect P0-226 was opened for.
//
// They also never record an acceptance for a caller with no identity. An AC-8
// record naming nobody is not a record; it is the same shape as the banner
// with no retention, one field down.
// ---------------------------------------------------------------------------

// handleConsentStatus reports the current AC-8 posture and its AU-9 integrity
// verdict.
//
// GET /v1/system/consent
func (s *Server) handleConsentStatus(w http.ResponseWriter, r *http.Request) {
	st := cli.ConsentStatusNow()
	s.writeJSON(w, http.StatusOK, consentPayload(st))
}

// handleConsentAccept records an acceptance attributed to the authenticated
// user, HMAC-signed (AU-9) and audited (AU-12).
//
// POST /v1/system/consent
//
// Fails LOUDLY. A 500 here is correct and important: the desktop must not tell
// a user their acknowledgment was recorded when it was not, and the record is
// the control.
func (s *Server) handleConsentAccept(w http.ResponseWriter, r *http.Request) {
	userID, ok := httputil.UserID(r)
	if !ok || httputil.IsUnauthenticated(userID) {
		// Not a 401 dressed up: the auth middleware decides access. This says
		// the RECORD cannot be written because there is nobody to attribute it
		// to, which is a different failure and deserves its own message.
		s.writeError(w, http.StatusUnauthorized,
			"Consent cannot be recorded for an unauthenticated request: an AC-8 acceptance must name who accepted")
		return
	}

	st, err := cli.RecordConsentAcceptanceBy(userID)
	if err != nil {
		s.writeErrorFrom(w, http.StatusInternalServerError,
			"Failed to record consent acceptance", err)
		return
	}

	s.writeJSON(w, http.StatusOK, consentPayload(st))
}

// consentPayload is the one wire shape, so the status route and the accept
// route cannot come to describe the same record differently.
func consentPayload(st cli.ConsentStatus) map[string]interface{} {
	out := map[string]interface{}{
		"required":        st.Required,
		"accepted":        st.Accepted,
		"valid":           st.Valid,
		"message":         st.Message,
		"banner_version":  st.BannerVersion,
		"current_version": st.CurrentVersion,
		"accepted_by":     st.AcceptedBy,
		// null rather than the zero time, which renders as year 1 and reads
		// as a real timestamp.
		"accepted_at": nil,
	}
	if !st.AcceptedAt.IsZero() {
		out["accepted_at"] = st.AcceptedAt.UTC().Format("2006-01-02T15:04:05Z07:00")
	}
	return out
}
