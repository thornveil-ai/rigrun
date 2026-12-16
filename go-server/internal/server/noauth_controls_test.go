// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http/httptest"
	"sort"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/auth"
)

// P0-52. README.md carried the sentence
//
//	`--no-auth` disables 7 of 44 NIST controls (IA-2, IA-7, AC-2, AC-3, AC-7,
//	AC-11, AC-12)
//
// and it was wrong in both directions at once. AC-2 appears in no non-test Go
// file, so the server cannot disable a control it does not implement; and IA-7
// IS in Go source but is NOT in the 44-control mobile baseline, so "of 44" did
// not describe the denominator either. Nobody had measured it -- the list was
// asserted.
//
// This measures it. The server already answers the question at
// GET /v1/admin/security/compliance, so the honest derivation is to ask the
// same assessment with and without an authentication service installed and diff
// the result. Everything else about the two servers is identical, which is what
// makes the difference attributable to auth rather than to an empty test
// server.
func TestNoAuthDisablesExactlyTheseControls(t *testing.T) {
	assess := func(withAuth bool) map[string]bool {
		s := NewServer(0)
		s.WithAuth(NoAuthConfig())
		if withAuth {
			// The one difference between the two servers. -no-auth's server-side
			// effect is a nil jwtService (see the comment at server.go:6895).
			svc, err := auth.NewJWTService(auth.JWTConfig{Issuer: "rigrun-test"})
			if err != nil {
				t.Fatalf("building a JWT service: %v", err)
			}
			s.mu.Lock()
			s.jwtService = svc
			s.mu.Unlock()
		}
		w := httptest.NewRecorder()
		r := httptest.NewRequest("GET", "/v1/admin/security/compliance", nil)
		out := map[string]bool{}
		for _, c := range s.assessCompliance(w, r).Controls {
			out[c.ID] = c.Enforced
		}
		return out
	}

	with, without := assess(true), assess(false)

	lost := []string{}
	for id, enforced := range with {
		if enforced && !without[id] {
			lost = append(lost, id)
		}
	}
	sort.Strings(lost)

	// Measured, not asserted, and the measured answer is ONE control, not seven.
	// If the server gains or loses an auth-dependent control this fails, and
	// README.md has to be updated with it.
	want := "IA-2"
	if got := strings.Join(lost, " "); got != want {
		t.Errorf("controls that stop being enforced when authentication is removed = [%s], want [%s].\n"+
			"README.md publishes this list; update the README and this test together, "+
			"and do not name a control the server does not implement (that was the P0-52 defect).",
			got, want)
	}

	// AC-3 was on the README's list, and it cannot be: checkRBAC never sets
	// Enforced on ANY server, because no HTTP route consults an RBAC engine. A
	// control that is never enabled cannot be disabled by a flag. Asserting this
	// separately keeps the reason attached to the fact -- if RBAC is ever
	// genuinely wired, this fails and the README claim can grow honestly.
	if with["AC-3"] {
		t.Error("AC-3 is now enforced when a JWT service is present; " +
			"if RBAC became real, README.md may list it among the controls -no-auth disables")
	}

	// The specific false claim, kept as its own assertion so the reason survives.
	if _, present := with["AC-2"]; present {
		t.Error("AC-2 is now assessed by the server; README.md may name it again")
	}

	// IA-7 was also on the README's list. It is referenced in Go source but is
	// NOT in the 44-control mobile baseline, so "7 of 44" mis-stated the
	// denominator as well as the numerator. The server does not assess it.
	if _, present := with["IA-7"]; present {
		t.Error("IA-7 is now assessed by the server; the README sentence can be revisited")
	}
}
