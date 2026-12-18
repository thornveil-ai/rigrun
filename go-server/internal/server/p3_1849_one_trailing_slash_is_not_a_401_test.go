// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import "testing"

// FINISH.md P3-1849 / P3-2888 -- `publicPaths` WAS AN EXACT-MATCH MAP, SO ONE
// TRAILING SLASH TURNED BOTH PRE-CREDENTIAL PROBES INTO 401.
//
// Measured against the shipped rigrun-server.exe: `/health` 200 but `/health/`
// 401; `/v1/desktop/config` 200 but `/v1/desktop/config/` 401 -- the two
// endpoints whose entire job is to be answerable before authenticating.
//
// IT FAILS CLOSED, so this is not a bypass and never was. The lane that found
// it REFUTED ITS OWN ESCALATION to prove that: it hypothesised the Next dev
// proxy forwarded the slash, then showed with a recording backend that Next
// strips it before the rewrite, so the Go server receives the clean path.
//
// What it IS reachable from is any future proxy, container ingress, or curl
// habit that normalises the other way -- and `trailingSlash: true` in
// next.config.mjs means this product already contains a component that
// normalises toward the slash (P3-1850).
//
// THE SECOND HALF IS THE POINT OF THE TEST. Normalising must not widen the
// allowlist: `/v1/files/` must stay private (P0-241), and `/` must not become
// public by collapsing to the empty string.

func TestPublicPathsTolerateOneTrailingSlash(t *testing.T) {
	// Every exact entry answers the same with and without the slash. Driven
	// off the real map so a new entry is covered the day it is added.
	for path := range publicPaths {
		if !isPublicPath(path) {
			t.Fatalf("isPublicPath(%q) = false for its own map entry -- the gate is broken", path)
		}
		if !isPublicPath(path + "/") {
			t.Errorf("isPublicPath(%q) = false: the endpoint whose job is to answer "+
				"before authenticating 401s on one trailing slash", path+"/")
		}
	}
}

func TestTrailingSlashDoesNotWidenTheAllowlist(t *testing.T) {
	private := []string{
		"/",
		"//",
		"/v1/files",
		"/v1/files/",
		"/v1/conversations/",
		"/api/v1/conversations/",
		"/health/x",
		"/healthz",
		// A slash is tolerated, not stripped repeatedly: two of them is a
		// different path and nobody has said it is public.
		"/health//",
		// The prefix rule is unchanged and still prefix-matched.
		"/shared/secrets",
	}
	for _, p := range private {
		if isPublicPath(p) {
			t.Errorf("isPublicPath(%q) = true -- normalising widened the allowlist", p)
		}
	}

	// The one real prefix entry still works, with and without more path.
	for _, p := range []string{"/share/abc", "/share/"} {
		if !isPublicPath(p) {
			t.Errorf("isPublicPath(%q) = false -- the share prefix regressed", p)
		}
	}
}
