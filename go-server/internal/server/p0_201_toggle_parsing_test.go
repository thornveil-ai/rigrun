// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// FINISH.md P0-201 — the toggles AT THE CALL SITE, not just in the parser.
//
// internal/envutil already has a table test for OptIn and Restriction. This
// file exists because a helper being correct proves nothing about whether the
// code that used to spell the comparison inline now calls it: the defect was
// never in the parser, it was in four `os.Getenv(...) == "true"` expressions
// and one `== "1"` that never reached one.
//
// getCurrentUserID is the site chosen because it is the one an operator hits
// first: set RIGRUN_DEV_MODE=1, send X-User-ID from localhost, and see whether
// the header is honoured. Before this change the answer was no, silently,
// because "1" is not "true".
//
// The whole test is localhost-only by construction (RemoteAddr 127.0.0.1), so
// it exercises the permitted path rather than the M-7 non-local refusal.

func devModeRequest(t *testing.T, devMode, allowHeaderAuth, userID string) *http.Request {
	t.Helper()
	t.Setenv("RIGRUN_DEV_MODE", devMode)
	t.Setenv("RIGRUN_ALLOW_HEADER_AUTH", allowHeaderAuth)
	r := httptest.NewRequest(http.MethodGet, "/v1/conversations", nil)
	r.RemoteAddr = "127.0.0.1:54321"
	r.Header.Set("X-User-ID", userID)
	return r
}

func TestDevModeHeaderAuthAcceptsEveryTruthySpelling(t *testing.T) {
	// "1" is the case that motivated P0-201. The others are here so that a
	// future edit cannot fix "1" by widening the string comparison, which just
	// moves the surprise to the next word an operator types.
	for _, v := range []string{"1", "true", "TRUE", "yes", "on", "enabled"} {
		t.Run(v, func(t *testing.T) {
			r := devModeRequest(t, v, v, "operator-1")
			if got := getCurrentUserID(r); got != "operator-1" {
				t.Errorf("RIGRUN_DEV_MODE=%s RIGRUN_ALLOW_HEADER_AUTH=%s: getCurrentUserID = %q, "+
					"want the X-User-ID header. Setting a toggle to a truthy value and seeing "+
					"nothing happen is the defect: the operator cannot tell a refused value "+
					"from an ignored one.", v, v, got)
			}
		})
	}
}

func TestDevModeHeaderAuthRefusesAnUnparseableValueRatherThanReadingItAsTrue(t *testing.T) {
	// A permission withholds itself when it cannot read the value. The refusal
	// is also LOGGED (CONFIG_REFUSED), which is the half that makes it
	// distinguishable from being ignored -- asserted in internal/envutil.
	for _, v := range []string{"ture", "banana", "yes please"} {
		t.Run(v, func(t *testing.T) {
			r := devModeRequest(t, v, "true", "operator-1")
			if got := getCurrentUserID(r); got != "" {
				t.Errorf("RIGRUN_DEV_MODE=%q: getCurrentUserID = %q, want \"\". An unreadable "+
					"value must not grant header-based identity.", v, got)
			}
		})
	}
}

func TestDevModeHeaderAuthStillNeedsBOTHToggles(t *testing.T) {
	// T-10. The AND is the control; routing both sides through the same parser
	// must not have turned it into an OR.
	for _, c := range []struct{ dev, allow string }{
		{"1", ""},
		{"", "1"},
		{"1", "0"},
		{"false", "true"},
		{"", ""},
	} {
		r := devModeRequest(t, c.dev, c.allow, "operator-1")
		if got := getCurrentUserID(r); got != "" {
			t.Errorf("RIGRUN_DEV_MODE=%q RIGRUN_ALLOW_HEADER_AUTH=%q: getCurrentUserID = %q, "+
				"want \"\". Header identity requires BOTH.", c.dev, c.allow, got)
		}
	}
}

func TestDevModeHeaderAuthIsOffByDefault(t *testing.T) {
	// The positive control for the two tests above: if header auth were on
	// without the toggles, every one of them would pass for the wrong reason.
	r := devModeRequest(t, "", "", "operator-1")
	if got := getCurrentUserID(r); got != "" {
		t.Fatalf("with both toggles unset getCurrentUserID = %q; header identity is meant to "+
			"be off by default and every other case in this file is then meaningless", got)
	}
}
