// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"fmt"
	"net"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// An unauthenticated API must never be reachable from off the machine.
//
// This guard already existed, in cmd/serve, inside `if *noAuth`. Keying it to
// the FLAG rather than to the posture is what made it useless: DefaultAuthConfig
// is Enabled:false and nothing ever calls WithAuth(true), so omitting -no-auth
// reached exactly the same unauthenticated code path with the guard switched
// off. The plain, unflagged invocation was therefore more dangerous than the
// explicitly-insecure one, which is the opposite of how a safety default should
// fail. Verified live before this change: a build with no flags served
// GET /api/v1/conversations, with real chat history, to an unauthenticated
// caller.
//
// It now keys on the resolved auth mode -- the thing that actually decides
// whether requests are authenticated -- so every unauthenticated posture is
// covered no matter which combination of flags and defaults produced it.

// loopbackBind reports whether a RIGRUN_BIND_ADDR value keeps the server on this
// machine. An empty value means the default, which is 127.0.0.1.
//
// Classification goes through net.ParseIP().IsLoopback() rather than string
// matching so it agrees with what the bind actually does: any 127/8 address and
// ::1 count, not just the two spellings someone thought to list.
func loopbackBind(bind string) bool {
	bind = strings.TrimSpace(bind)
	if bind == "" || strings.EqualFold(bind, "localhost") {
		return true
	}
	if ip := net.ParseIP(bind); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

// guardUnauthenticatedExposure returns an error when the server would serve an
// unauthenticated API on an address other than loopback.
//
// Deliberate exposure -- a container whose port is only host-mapped, say --
// overrides with RIGRUN_ALLOW_NOAUTH_NONLOCAL. That override is honoured only
// for a mode that is unauthenticated by choice. authModeUnavailable means auth
// was meant to be on and could not start, which is a failure rather than a
// decision, and no environment variable turns a failure into consent.
func guardUnauthenticatedExposure(mode authMode, bind string) error {
	if mode == authModeJWT || loopbackBind(bind) {
		return nil
	}

	if mode == authModeUnavailable {
		return fmt.Errorf(
			"refusing to bind %q: authentication is enabled but unavailable, so every request would be refused or unauthenticated; "+
				"fix the authentication configuration or bind loopback",
			bind)
	}

	if envutil.Flag("RIGRUN_ALLOW_NOAUTH_NONLOCAL") {
		return nil
	}
	return fmt.Errorf(
		"refusing to bind %q: authentication is disabled, so this would expose an unauthenticated API to the network; "+
			"enable authentication, bind loopback, or set RIGRUN_ALLOW_NOAUTH_NONLOCAL=1 to override deliberately",
		bind)
}
