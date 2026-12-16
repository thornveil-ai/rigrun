// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"fmt"
	"strconv"
	"strings"
)

// ---------------------------------------------------------------------------
// WHICH PORT THIS SERVER LISTENS ON, AND WHO DECIDED (FINISH.md P0-189)
// ---------------------------------------------------------------------------
//
// There were two port mechanisms in this product and only one of them worked.
//
//	-port                  read here, honoured, default 8787
//	RIGRUN_BACKEND_PORT    read by the DESKTOP (electron/main/backend-port.ts),
//	                       turned into a -port argument, and completely ignored
//	                       by this binary
//
// So every caller that launched rigrun-server DIRECTLY — a harness, a script,
// an agent isolating itself from a live server on 8787 — set the documented
// variable, got no error, and bound 8787 anyway. That is how 39D reached the
// owner's port while believing it could not. A variable that callers rely on
// for isolation and that is silently ignored is worse than one that does not
// exist: the absent one fails at the first grep, the ignored one fails at the
// first collision.
//
// The three available designs were: make the variable work, make it fail
// loudly, or leave it inert. The third is what we had. This file does the
// first two — the variable works, and every case where it CANNOT be honoured
// is an error the process dies on rather than a default it slides into.
//
// PRECEDENCE, AND WHY DISAGREEMENT IS FATAL
// -----------------------------------------
// Both mechanisms stay legal, because both have real callers that cannot be
// rewritten from here: Dockerfile.production's CMD, docker-compose's `command:`
// and systemd/rigrun.service all pass -port explicitly, while the desktop and
// every scratch harness set the variable. What is NOT legal is the two of them
// disagreeing. There is no defensible winner in that case — picking the flag
// silently re-creates exactly the defect this repairs, and picking the variable
// silently overrides a container's explicit command — so the process refuses
// and names both values. No live launch path can reach it: the desktop derives
// its -port FROM the variable (backend-port.ts resolveBackendPort), so the two
// always agree there, and the container paths never set the variable.
//
// AN UNUSABLE VALUE IS FATAL, WHICH IS NOT WHAT THE ALIAS PORT DOES
// -----------------------------------------------------------------
// rollingAliasPort() in internal/server/server.go warns and falls back to 8096
// on a bad value, and that is right for an alias whose absence costs one
// feature. It is wrong here. Falling back on the MAIN port means falling back
// to 8787 — the single address this variable is most often set to stay away
// from. The failure mode of refusing is a process that does not start and says
// why; the failure mode of falling back is two servers sharing one profile.

// DefaultBackendPort is the port this server binds when nobody said otherwise.
// The same number lives in electron/main/backend-port.ts as
// DEFAULT_BACKEND_PORT, and in Dockerfile.production / systemd as a literal
// -port argument.
const DefaultBackendPort = 8787

// BackendPortEnvVar is the documented environment override. Named identically
// in electron/main/backend-port.ts (BACKEND_PORT_ENV_VAR).
const BackendPortEnvVar = "RIGRUN_BACKEND_PORT"

// AliasPortEnvVar is the name everybody guesses. FINISH.md P0-342.
//
// THE ROW SAID "EITHER HONOUR THE NAME OR REFUSE IT". THIS HONOURS IT, AND THE
// EVIDENCE FOR THAT HALF IS IN THIS REPOSITORY RATHER THAN IN A PREFERENCE:
//
//	go-server/pentest/docker-compose.pentest.yml:18   RIGRUN_PORT=8787
//	   -- passed INTO the container as an environment variable, and inert
//	      today, because nothing in this module has ever read it.
//	go-server/docker-compose.production.yml:81        "${RIGRUN_PORT:-8787}:8787"
//	   -- compose's own host-side substitution, so the repo already publishes
//	      RIGRUN_PORT as the name of the port.
//
// Two of our own files treat RIGRUN_PORT as the port variable. Refusing the
// name would make the repository's own compose file an error, and would answer
// a user who guessed correctly with a lecture. 51B set it while standing up a
// smoke server, got no error and no effect, and the process bound 8787 -- the
// single address a port override is most often set to stay away from.
//
// IT IS AN ALIAS, NOT A SECOND MECHANISM. P0-189's whole argument is that two
// port mechanisms that can disagree are worse than one, so this one may not
// disagree either: RIGRUN_PORT and RIGRUN_BACKEND_PORT set to different values
// is fatal, exactly as flag-versus-variable already is. Set to the same value,
// or only one of them, and it is simply the port.
//
// No live launch path can reach the refusal. The desktop sets only
// RIGRUN_BACKEND_PORT (electron/main/backend-port.ts), the container paths pass
// -port, and the pentest compose file sets only RIGRUN_PORT.
const AliasPortEnvVar = "RIGRUN_PORT"

// portSource says which mechanism produced the port, so the startup log and the
// SERVER_STARTUP audit record can state it rather than leaving an operator to
// infer it from a collision.
type portSource string

const (
	portFromFlag    portSource = "flag"
	portFromEnv     portSource = "env"
	portFromDefault portSource = "default"
)

// portDecision is the whole answer: the port, who decided it, and the sentence
// that explains it.
type portDecision struct {
	Port   int
	Source portSource
	// Detail is a complete sentence naming the mechanism and the value. Always
	// non-empty, because "the server started on some port" is the statement
	// this item exists to stop.
	Detail string
}

// resolveEnvPort collapses the two environment spellings into the single raw
// value resolveListenPort already understands, or returns an error the caller
// must treat as fatal.
//
// FINISH.md P0-342. Deliberately a SEPARATE function rather than two more
// parameters on resolveListenPort: that function's precedence rules and its
// nine tests are P0-189's and are not improved by this row. An alias is a
// question about NAMES, and it is answered before the question about
// mechanisms is asked.
//
// Pure, and takes both values as arguments for the same reason resolveListenPort
// does -- every branch is reachable from a test without a process or a
// t.Setenv race.
//
//	backendRaw  the raw RIGRUN_BACKEND_PORT value
//	aliasRaw    the raw RIGRUN_PORT value
//
// Blank is unset on both sides, matching resolveListenPort and
// parsePortOverride() in electron/main/backend-port.ts.
// Returns the raw value AND the spelling that supplied it, so the startup line
// can name the variable the operator actually set. The first version returned
// only the value, and the real binary then reported
// "listening on port 8799, set by RIGRUN_BACKEND_PORT" for a port RIGRUN_PORT
// had chosen -- a correct number with a false provenance, which is the exact
// shape P0-189 built this file to stop. Driving the real process is what found
// it; the unit tests all passed.
func resolveEnvPort(backendRaw, aliasRaw string) (raw, name string, err error) {
	backend := strings.TrimSpace(backendRaw)
	alias := strings.TrimSpace(aliasRaw)

	switch {
	case alias == "":
		return backend, BackendPortEnvVar, nil
	case backend == "":
		return alias, AliasPortEnvVar, nil
	case backend == alias:
		return backend, BackendPortEnvVar, nil
	}

	// Textually different. Same number written two ways is agreement; anything
	// else is the disagreement P0-189 refuses to resolve silently.
	bp, bErr := strconv.Atoi(backend)
	ap, aErr := strconv.Atoi(alias)
	if bErr == nil && aErr == nil && bp == ap {
		return backend, BackendPortEnvVar, nil
	}

	return "", "", fmt.Errorf(
		"two different ports were requested by two spellings of the same setting:\n"+
			"    %s=%s\n"+
			"    %s=%s\n"+
			"%s is an alias for %s. Picking one silently is the defect this check exists to\n"+
			"prevent. Set only one of them, or make them agree.",
		BackendPortEnvVar, backend, AliasPortEnvVar, alias, AliasPortEnvVar, BackendPortEnvVar)
}

// resolveListenPort decides the listen port from the two mechanisms, or returns
// an error the caller must treat as fatal.
//
// Pure, and takes the environment as arguments rather than reading it, so every
// branch below is exercised by cmd/serve/port_test.go without a process, a
// socket or a t.Setenv race.
//
//	flagSet    true when -port appeared on the command line (flag.Visit), NOT
//	           merely when *port is non-zero — the flag's default is 8787 and
//	           "the operator typed 8787" and "nobody typed anything" are
//	           different facts that this function must be able to tell apart.
//	flagValue  the parsed -port value.
//	envRaw     the raw environment value; "" when unset or blank. resolveEnvPort
//	           produces it from the two legal spellings.
//	envName    which spelling supplied envRaw, for every message this function
//	           writes. "" means RIGRUN_BACKEND_PORT, the canonical name, which
//	           is also the right thing to name when nothing was set at all.
func resolveListenPort(flagSet bool, flagValue int, envRaw, envName string) (portDecision, error) {
	trimmed := strings.TrimSpace(envRaw)
	// P0-342: the SPELLING the operator actually used. Quoting
	// RIGRUN_BACKEND_PORT at somebody who set RIGRUN_PORT is a provenance
	// statement that is wrong, which is the defect class this whole file
	// exists to close -- measured on the real binary, which said
	// "set by RIGRUN_BACKEND_PORT" for a port RIGRUN_PORT had chosen.
	if envName == "" {
		envName = BackendPortEnvVar
	}

	// Blank is unset. An exported-but-empty variable is what a shell leaves
	// behind when something was cleared, and treating it as an error would fail
	// builds for a value nobody chose. This matches parsePortOverride() in
	// electron/main/backend-port.ts, deliberately: the two sides of this
	// variable must agree about what "not set" means.
	if trimmed == "" {
		if flagSet {
			if err := validatePort(flagValue); err != nil {
				return portDecision{}, fmt.Errorf("-port %d is not a usable port: %w", flagValue, err)
			}
			return portDecision{
				Port:   flagValue,
				Source: portFromFlag,
				Detail: fmt.Sprintf("listening on port %d, set by the -port flag", flagValue),
			}, nil
		}
		return portDecision{
			Port:   DefaultBackendPort,
			Source: portFromDefault,
			Detail: fmt.Sprintf(
				"listening on port %d, the built-in default — no -port flag and no %s",
				DefaultBackendPort, envName),
		}, nil
	}

	envPort, convErr := strconv.Atoi(trimmed)
	if convErr != nil || validatePort(envPort) != nil {
		// The loud half of "either it works or it fails loudly". Note what is
		// NOT here: a fallback to 8787. See the header.
		return portDecision{}, fmt.Errorf(
			"%s is set to %q, which is not a port number (expected 1-65535).\n"+
				"This server will not fall back to %d, because %s is most often set to keep a\n"+
				"process AWAY from that port and falling back would put it there. Fix or clear\n"+
				"%s and start again.",
			envName, trimmed, DefaultBackendPort, envName, envName)
	}

	if flagSet && flagValue != envPort {
		return portDecision{}, fmt.Errorf(
			"two different ports were requested and neither can be ignored:\n"+
				"    -port %d            (command line)\n"+
				"    %s=%d  (environment)\n"+
				"Picking one silently is the defect this check exists to prevent. Pass only the\n"+
				"flag, or set only the variable, or make them agree.",
			flagValue, envName, envPort)
	}

	if flagSet {
		return portDecision{
			Port:   envPort,
			Source: portFromFlag,
			Detail: fmt.Sprintf(
				"listening on port %d, set by the -port flag and confirmed by %s",
				envPort, envName),
		}, nil
	}

	return portDecision{
		Port:   envPort,
		Source: portFromEnv,
		Detail: fmt.Sprintf("listening on port %d, set by %s", envPort, envName),
	}, nil
}

// validatePort rejects the values a listener cannot usefully take. 0 is
// excluded on purpose: it means "give me any free port", and a server whose
// port changes every launch cannot be firewalled, bookmarked, or named in a
// support question — the same reasoning backend-port.ts records for refusing
// ephemeral allocation on the desktop side.
func validatePort(p int) error {
	if p < 1 || p > 65535 {
		return fmt.Errorf("expected 1-65535, got %d", p)
	}
	return nil
}
