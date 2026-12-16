// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// temphome_isolation_test.go — P3-335.
//
// tempHome(t) is the helper whose entire job is that a test cannot see or touch
// the real profile. It redirected HOME and USERPROFILE and nothing else, and
// RIGRUN_DATA_DIR moves the profile INDEPENDENTLY of the home directory —
// envutil.DataDir reads the variable first and only falls back to ~/.rigrun.
//
// So on any machine with that variable set, every caller of tempHome was
// writing into whatever directory it named, with all four of its call sites
// looking correct. 42A hit it as a failing TestEval52NoConfigIsNotAnError that
// passed with HOME alone and failed for no other reason.
//
// The helper now sweeps the whole RIGRUN_* surface (see
// internal/testhome/profile_env.go for the enumeration and the reasoning). These
// are the tests that hold it to that.

package server

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// THE REGRESSION, measured the way 42A measured it.
//
// Reverting the fix fails this test: with only HOME and USERPROFILE redirected,
// envutil.DataDir returns the poisoned directory and the test's writes land
// outside its own isolation.
func TestTempHomeIsolatesTheDataDirNotJustTheHome(t *testing.T) {
	poison := filepath.Join(os.TempDir(), "rigrun-p3-335-must-not-be-used")
	t.Setenv(envutil.DataDirEnvVar, poison)

	home := tempHome(t)

	if got := os.Getenv(envutil.DataDirEnvVar); got != "" {
		t.Fatalf("%s is still %q after tempHome; the helper is not hermetic",
			envutil.DataDirEnvVar, got)
	}

	dir, err := envutil.DataDir()
	if err != nil {
		t.Fatalf("envutil.DataDir after tempHome: %v", err)
	}
	if sameDir(dir, poison) {
		t.Fatalf("envutil.DataDir resolved to %q — the directory this test was told NOT to touch. "+
			"tempHome redirected the home and left the data dir pointing elsewhere.", dir)
	}
	if !strings.HasPrefix(strings.ToLower(filepath.Clean(dir)), strings.ToLower(filepath.Clean(home))) {
		t.Errorf("envutil.DataDir resolved to %q, which is not inside the isolated home %q", dir, home)
	}
}

// The sweep is not one variable. A helper that handled RIGRUN_DATA_DIR alone
// would be the fifth instance of the fix that has already been made four times;
// this asserts the OTHER categories the finding names are covered too.
func TestTempHomeClearsTheWholeRedirectingSurface(t *testing.T) {
	set := map[string]string{
		envutil.DataDirEnvVar:  filepath.Join(os.TempDir(), "poison-data"),
		"RIGRUN_SERVER_URL":    "http://127.0.0.1:8787",
		"RIGRUN_BACKEND_URL":   "http://127.0.0.1:11434",
		"RIGRUN_BACKEND_PORT":  "8787",
		"RIGRUN_MODEL_BACKEND": "ollama",
		"RIGRUN_OFFLINE":       "1",
		"RIGRUN_MODELS_DIR":    filepath.Join(os.TempDir(), "poison-models"),
		"RIGRUN_CLOUD_API_KEY": "sk-should-never-be-visible-to-a-test",
		// Built at runtime by internal/backend/roles.go, so no hand-written
		// list would have contained it. The sweep covers it because its default
		// is to clear rather than to enumerate.
		"RIGRUN_ROLE_CODER_URL": "http://10.0.0.5:8087",
	}
	for k, v := range set {
		t.Setenv(k, v)
	}

	tempHome(t)

	for k := range set {
		if got := os.Getenv(k); got != "" {
			t.Errorf("%s survived tempHome with value %q — a test running under it is not "+
				"measuring what it thinks it is measuring", k, got)
		}
	}
}

// tempHome must not clear the variables that steer the harness itself, or a
// developer who asked for a live run gets a silent skip instead — the same
// class of "the environment changed what was measured" failure, pointed the
// other way.
func TestTempHomeLeavesHarnessVariablesAlone(t *testing.T) {
	t.Setenv("RIGRUN_LIVE_STACK", "1")

	tempHome(t)

	if os.Getenv("RIGRUN_LIVE_STACK") != "1" {
		t.Error("tempHome cleared RIGRUN_LIVE_STACK, an opt-in gate; a requested live run " +
			"would now skip silently")
	}
}

func sameDir(a, b string) bool {
	return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
}
