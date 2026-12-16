// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"strings"
	"testing"
)

// The case that mattered: no flags at all.
//
// The old guard lived in cmd/serve inside `if *noAuth`, so it only ran when the
// operator explicitly asked for an insecure posture. But DefaultAuthConfig is
// Enabled:false and nothing calls WithAuth(true), so a server started with no
// flags took the same unauthenticated path with the guard switched off. Verified
// live before the fix: GET /api/v1/conversations returned 200 with real chat
// history to an unauthenticated caller.
func TestUnauthenticatedServerRefusesNonLoopbackBind(t *testing.T) {
	// authModeNone is what a plain `rigrun serve` resolves to today -- no
	// -no-auth flag anywhere in sight.
	err := guardUnauthenticatedExposure(authModeNone, "0.0.0.0")
	if err == nil {
		t.Fatal("an unauthenticated server was allowed to bind 0.0.0.0")
	}
	if !strings.Contains(err.Error(), "unauthenticated API") {
		t.Errorf("refusal does not say what the danger is: %v", err)
	}

	// A tailnet address is the realistic version of this: RigRun ships a mobile
	// app, so widening the bind to reach a phone is the natural thing to do.
	if err := guardUnauthenticatedExposure(authModeNone, "100.64.0.1"); err == nil {
		t.Error("an unauthenticated server was allowed to bind a tailnet address")
	}
}

// Loopback stays allowed, or the fix would brick every desktop install.
func TestUnauthenticatedServerStillBindsLoopback(t *testing.T) {
	for _, bind := range []string{"", "127.0.0.1", "localhost", "LOCALHOST", "127.0.0.53", "::1", "  127.0.0.1  "} {
		if err := guardUnauthenticatedExposure(authModeNone, bind); err != nil {
			t.Errorf("loopback bind %q was refused: %v", bind, err)
		}
	}
}

// An authenticated server may bind anywhere; that is the entire point of
// authenticating. Without this the guard would block the fix for P0-16.
func TestAuthenticatedServerMayBindAnywhere(t *testing.T) {
	if err := guardUnauthenticatedExposure(authModeJWT, "0.0.0.0"); err != nil {
		t.Errorf("an authenticated server was refused a public bind: %v", err)
	}
}

// The override is consent, and consent only applies to a posture that was
// chosen. Auth that was meant to be on and could not start is a failure, and no
// environment variable should be able to reinterpret a failure as a decision.
func TestOverrideDoesNotCoverBrokenAuth(t *testing.T) {
	t.Setenv("RIGRUN_ALLOW_NOAUTH_NONLOCAL", "1")

	if err := guardUnauthenticatedExposure(authModeNone, "0.0.0.0"); err != nil {
		t.Errorf("deliberate override was not honoured for a chosen no-auth posture: %v", err)
	}

	err := guardUnauthenticatedExposure(authModeUnavailable, "0.0.0.0")
	if err == nil {
		t.Fatal("the override let a server bind publicly when authentication was broken, not disabled")
	}
	if !strings.Contains(err.Error(), "unavailable") {
		t.Errorf("refusal does not distinguish broken auth from disabled auth: %v", err)
	}
}
