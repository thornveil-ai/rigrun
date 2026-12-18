// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package testhome

import (
	"os"
	"sort"
	"strings"
)

// The RIGRUN_* environment surface, classified.
//
// ===========================================================================
// WHY THIS EXISTS (P3-335)
// ===========================================================================
// internal/server's tempHome(t) redirected HOME and USERPROFILE and nothing
// else. RIGRUN_DATA_DIR overrides where the profile lives INDEPENDENTLY of the
// home directory — envutil.DataDir checks it first and only falls back to
// ~/.rigrun — so any test run with that variable set escaped its own isolation
// while every line of tempHome looked correct. 42A hit it when
// TestEval52NoConfigIsNotAnError failed for that reason alone and passed with
// HOME alone.
//
// The whole point of a hermetic helper is that a test CANNOT see or touch the
// real profile. One unhandled variable defeats that silently, for every caller.
//
// ===========================================================================
// WHY THIS IS A SWEEP AND NOT ONE MORE LINE
// ===========================================================================
// The obvious fix is `t.Setenv("RIGRUN_DATA_DIR", dir)`. That is the fix that
// has now been made FOUR times this month, each time for a different variable:
//
//	1. RIGRUN_SERVER_URL, set to point a dev UI at another backend, also marked
//	   onboarding complete — so the run under test was not the run intended.
//	2. a port variable that was set for isolation and did not isolate.
//	3. a rolling-memory flag that altered routing while it was meant to be inert.
//	4. RIGRUN_DATA_DIR, here.
//
// Four instances of one shape: an environment variable set (or left set) for
// isolation changed what was being measured. Adding a fifth line fixes the
// fifth variable and nothing else, and the list of variables is not even fixed
// — internal/backend/roles.go BUILDS names at runtime ("RIGRUN_ROLE_" + role),
// so no hand-maintained list can be complete by construction.
//
// So the default is inverted. EVERY RIGRUN_* variable is cleared, and the only
// exceptions are the ones that configure the test harness itself rather than
// the product — each named below with what clearing it would break. A variable
// nobody has thought about yet is cleared, which is the outcome the last four
// incidents all wanted.
//
// Non-RIGRUN isolation (HOME, USERPROFILE, HOMEDRIVE, HOMEPATH, and the Go
// toolchain pinning) is Isolate's business and is not duplicated here.

// harnessEnvVars are exact variable names that steer the TEST HARNESS. Clearing
// one changes which tests run or where the harness puts its own scratch space —
// that is, it changes the measurement rather than isolating it.
var harnessEnvVars = map[string]string{
	"RIGRUN_TEST_HOME": "chooses where Isolate puts the isolated home. Clearing it mid-run " +
		"would move the home out from under a test that has already written to it.",
	"RIGRUN_TEST_INTEGRATION": "opt-in gate for internal/llm's integration tests. Clearing it " +
		"would silently skip the tests the developer asked for.",
	"RIGRUN_TEST_OPTIN":       "fixture for internal/envutil's own opt-in/restriction semantics tests.",
	"RIGRUN_TEST_BOOL":        "fixture for internal/envutil's own parsing tests.",
	"RIGRUN_TEST_BOTH":        "fixture for internal/envutil's own parsing tests.",
	"RIGRUN_TEST_FLAG":        "fixture for internal/envutil's own parsing tests.",
	"RIGRUN_TEST_RESTRICTION": "fixture for internal/envutil's own parsing tests.",
	"RIGRUN_DEFINITELY_UNSET_XYZ": "fixture for internal/envutil's unset-variable test. Its whole " +
		"meaning is that it is not set; clearing it is a no-op that would still be confusing to read.",
	"RIGRUN_P0SEC_REAL_ARTIFACTS": "opt-in gate for the security suite's real-artifact runs.",
}

// harnessEnvPrefixes are families of opt-in gates. A developer sets one to make
// a normally-skipped suite run at all, so clearing it would turn a requested
// live run into a silent skip — the failure mode this package exists to stop,
// pointed the other way.
var harnessEnvPrefixes = map[string]string{
	"RIGRUN_LIVE_": "opt-in gates for internal/orchestrator's live-stack runs against real endpoints.",
	"RIGRUN_QA_":   "opt-in gates for internal/orchestrator's QA-build runs.",
	"RIGRUN_ARTIFACT_MEASURE": "opt-in gates and parameters for the artifact measurement harness, " +
		"which is a measurement rig rather than a product setting.",
}

// IsHarnessEnvVar reports whether key configures the test harness rather than
// the product, and is therefore left alone by ProfileEnvOverrides.
func IsHarnessEnvVar(key string) bool {
	if _, ok := harnessEnvVars[key]; ok {
		return true
	}
	for prefix := range harnessEnvPrefixes {
		if strings.HasPrefix(key, prefix) {
			return true
		}
	}
	return false
}

// ProfileEnvOverrides returns every RIGRUN_* variable currently set to a
// NON-EMPTY value that could redirect a read or a write away from the isolated
// profile — a data directory, a server or backend URL, a port, a model backend,
// an offline or paranoid flag, a credential, a state directory.
//
// Sorted, so a failure message is stable.
//
// Non-empty only, deliberately: it makes the function usable as its own
// post-condition. Clear the keys it returns, call it again, and an empty result
// is proof the clearing applied rather than an assumption that it did.
func ProfileEnvOverrides() []string {
	var out []string
	for _, kv := range os.Environ() {
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			continue
		}
		key, value := kv[:eq], kv[eq+1:]
		if value == "" {
			continue
		}
		if !strings.HasPrefix(key, "RIGRUN_") {
			continue
		}
		if IsHarnessEnvVar(key) {
			continue
		}
		out = append(out, key)
	}
	sort.Strings(out)
	return out
}

// HarnessEnvVarReasons returns the classification as data: every exact name and
// prefix that is deliberately NOT cleared, with the reason.
//
// Exported so the audit test can assert the list has not rotted into a record
// of variables that no longer exist — a list naming things that are gone reads
// as coverage and is the opposite.
func HarnessEnvVarReasons() map[string]string {
	out := make(map[string]string, len(harnessEnvVars)+len(harnessEnvPrefixes))
	for k, v := range harnessEnvVars {
		out[k] = v
	}
	for k, v := range harnessEnvPrefixes {
		out[k] = v
	}
	return out
}
