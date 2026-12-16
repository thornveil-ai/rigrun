// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package testhome

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// rigrunEnvLiteral matches a RIGRUN_ variable name wherever it appears in Go
// source. Names built at runtime ("RIGRUN_ROLE_" + role) are matched at their
// prefix, which is the honest answer: the full name does not exist in the
// source to be found.
var rigrunEnvLiteral = regexp.MustCompile(`RIGRUN_[A-Z0-9_]*`)

// THE ENUMERATION, SHOWN.
//
// P3-335 asked for the helper to be audited against the FULL list of RIGRUN_*
// variables rather than having one more line added to it. This is that audit,
// run against the source on every `go test` so the list cannot go stale:
// every RIGRUN_* name in the tree is either swept by ProfileEnvOverrides or
// classified as a harness variable with a stated reason.
//
// Because the sweep's default is "clear it", the only way a variable can be
// unclassified is to be named in one of the harness lists, so this test's real
// work is the other direction — it fails the moment somebody widens the harness
// allowlist to cover something that redirects a read or a write, and it prints
// the whole enumeration when it does.
func TestEveryRigrunEnvVarIsClassified(t *testing.T) {
	t.Parallel()

	found := rigrunEnvVarsInSource(t)

	// A scanner that found nothing must fail, not pass.
	const floor = 100
	if len(found) < floor {
		t.Fatalf("only %d RIGRUN_* variables found in the module source; the tree has well over "+
			"%d, so the scanner is broken rather than the code", len(found), floor)
	}

	var (
		swept    []string
		harness  []string
		unstated []string
	)
	for _, name := range found {
		if IsHarnessEnvVar(name) {
			harness = append(harness, name)
			if reason := harnessReasonFor(name); reason == "" {
				unstated = append(unstated, name)
			}
			continue
		}
		swept = append(swept, name)
	}

	if len(unstated) > 0 {
		t.Errorf("%d harness variable(s) are exempt from the sweep with no stated reason:\n  %s",
			len(unstated), strings.Join(unstated, "\n  "))
	}

	// The enumeration itself, in the test log, so the audit is readable rather
	// than merely asserted.
	t.Logf("RIGRUN_* environment surface: %d variables\n  swept by tempHome: %d\n  harness-only: %d\n  harness list: %s",
		len(found), len(swept), len(harness), strings.Join(harness, ", "))
}

// A variable that redirects a read or a write must NEVER be classified as a
// harness variable. This is the assertion that actually protects the isolation:
// the sweep's default is safe, and the only way to break it is to widen the
// allowlist.
//
// The named list is the four incidents P3-335 cites plus the categories it
// names — data dir, server URL, backend port, model backend, offline flags —
// so a future allowlist entry cannot quietly re-open any of them.
func TestRedirectingVariablesAreNeverExemptFromTheSweep(t *testing.T) {
	t.Parallel()

	redirecting := []string{
		// The four incidents.
		"RIGRUN_DATA_DIR",     // P3-335: the profile, independent of HOME
		"RIGRUN_SERVER_URL",   // where the desktop UI thinks the server is
		"RIGRUN_BACKEND_PORT", // the port variable that did not isolate
		"RIGRUN_ROLLING_MEMORY_DISABLE",

		// The categories named in the finding.
		"RIGRUN_BACKEND_URL",
		"RIGRUN_MODEL_BACKEND",
		"RIGRUN_OFFLINE",
		"RIGRUN_NO_NETWORK",
		"RIGRUN_PARANOID",

		// Everything else that moves a read or a write off the isolated
		// profile, found by walking the enumeration by hand.
		"RIGRUN_MODELS_DIR",
		"RIGRUN_BUILD_DIR",
		"RIGRUN_LOCKOUT_STATE_DIR",
		"RIGRUN_CODEBASE_DB",
		"RIGRUN_CODEBASE_ROOT",
		"RIGRUN_ORCH_REPO_ROOTS",
		"RIGRUN_AUDIT_HMAC_KEY",
		"RIGRUN_AUDIT_HMAC_KEY_FILE",
		"RIGRUN_RBAC_HMAC_KEY",
		"RIGRUN_CLOUD_API_KEY",
		"RIGRUN_OPENROUTER_KEY",
		"RIGRUN_OLLAMA_URL",
		"RIGRUN_OLLAMA_HOST",
		"RIGRUN_EMBED_URL",
		"RIGRUN_ROLLING_MEMORY_PORT",
		"RIGRUN_BIND_ADDR",
		"RIGRUN_DEPLOYMENT_PROFILE",
		"RIGRUN_SECURITY_LEVEL",
		"RIGRUN_CLASSIFICATION",
		"RIGRUN_ROLE_CODER_URL",
		"RIGRUN_ARCHITECT_URL",
	}

	for _, name := range redirecting {
		if IsHarnessEnvVar(name) {
			t.Errorf("%s is exempt from the sweep, but it redirects a read or a write. "+
				"A test that runs with it set is not measuring what it thinks it is measuring — "+
				"this is the P3-335 shape, four times over.", name)
		}
	}
}

// The harness allowlist must not rot into a record of variables that are gone.
// A list naming things that no longer exist reads as coverage and is the
// opposite — the same anti-rot check the SSE census makes about its own lists.
func TestHarnessAllowlistNamesNothingThatHasVanished(t *testing.T) {
	t.Parallel()

	present := map[string]bool{}
	for _, name := range rigrunEnvVarsInSource(t) {
		present[name] = true
	}

	for entry := range HarnessEnvVarReasons() {
		if present[entry] {
			continue
		}
		// A prefix entry is satisfied by any variable that starts with it.
		matched := false
		for name := range present {
			if strings.HasPrefix(name, entry) {
				matched = true
				break
			}
		}
		if !matched {
			t.Errorf("the harness allowlist names %q, which appears nowhere in the module source",
				entry)
		}
	}
}

// ProfileEnvOverrides has to actually see a variable that is set, and has to
// report nothing once it is cleared — that second half is what lets a caller
// use it as its own post-condition instead of assuming the clearing worked.
func TestProfileEnvOverridesSeesAndThenStopsSeeingAVariable(t *testing.T) {
	t.Setenv("RIGRUN_DATA_DIR", filepath.Join(os.TempDir(), "definitely-not-the-real-profile"))

	found := false
	for _, k := range ProfileEnvOverrides() {
		if k == "RIGRUN_DATA_DIR" {
			found = true
		}
	}
	if !found {
		t.Fatal("ProfileEnvOverrides did not report RIGRUN_DATA_DIR while it was set — " +
			"a sweep that cannot see a variable cannot clear it")
	}

	t.Setenv("RIGRUN_DATA_DIR", "")
	for _, k := range ProfileEnvOverrides() {
		if k == "RIGRUN_DATA_DIR" {
			t.Error("ProfileEnvOverrides still reports RIGRUN_DATA_DIR after it was cleared, " +
				"so it cannot be used as a post-condition")
		}
	}
}

// A harness variable must survive the sweep, or a developer who asked for a
// live run would get a silent skip instead.
func TestHarnessVariablesSurviveTheSweep(t *testing.T) {
	t.Setenv("RIGRUN_LIVE_STACK", "1")
	t.Setenv("RIGRUN_TEST_HOME", filepath.Join(os.TempDir(), "inspect-me"))

	for _, k := range ProfileEnvOverrides() {
		if k == "RIGRUN_LIVE_STACK" || k == "RIGRUN_TEST_HOME" {
			t.Errorf("%s was swept; clearing it turns a requested live run into a silent skip", k)
		}
	}
}

// harnessReasonFor returns the stated reason for an exact name or, failing
// that, the prefix that covers it.
func harnessReasonFor(name string) string {
	reasons := HarnessEnvVarReasons()
	if r, ok := reasons[name]; ok {
		return r
	}
	for entry, r := range reasons {
		if strings.HasPrefix(name, entry) {
			return r
		}
	}
	return ""
}

// rigrunEnvVarsInSource is the enumeration: every RIGRUN_* name appearing in
// any .go file in the module, tests included.
func rigrunEnvVarsInSource(t *testing.T) []string {
	t.Helper()

	root := moduleRoot(t)
	seen := map[string]bool{}

	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			switch d.Name() {
			case ".git", "node_modules", "vendor":
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(d.Name(), ".go") {
			return nil
		}
		src, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		for _, m := range rigrunEnvLiteral.FindAll(src, -1) {
			name := string(m)
			// Bare "RIGRUN_" is a prefix used to build names at runtime, not a
			// variable. Counting it as one would be an invented finding.
			if name == "RIGRUN_" {
				continue
			}
			seen[name] = true
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walking the module: %v", err)
	}

	out := make([]string, 0, len(seen))
	for name := range seen {
		out = append(out, name)
	}
	sort.Strings(out)
	return out
}
