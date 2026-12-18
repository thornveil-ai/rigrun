// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package testhome

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// TestEveryTestPackageIsolatesHome is the check P1-26 exists for.
//
// The sweep that closed the item is worth little on its own: the next package
// somebody adds will not have the isolation, and nobody will notice until it
// writes to the real ~/.rigrun. So the requirement is enforced structurally —
// a directory that contains a _test.go must also contain hermetic_home_test.go.
//
// It is a file-presence check rather than something cleverer because the thing
// being guarded against is an omission, and an omission is exactly what a
// behavioural test cannot see: a package whose tests happen not to reach the
// home directory today passes every behavioural check right up until the day
// somebody adds a call three levels down that does.
func TestEveryTestPackageIsolatesHome(t *testing.T) {
	t.Parallel()

	root := moduleRoot(t)

	var missing []string
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() {
			return nil
		}
		switch d.Name() {
		case ".git", "node_modules", "vendor", "testdata":
			return filepath.SkipDir
		}
		// This package cannot import itself.
		if sameFile(t, path, filepath.Join(root, "internal", "testhome")) {
			return nil
		}

		entries, err := os.ReadDir(path)
		if err != nil {
			return err
		}
		hasTests, hasGuard := false, false
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			switch {
			case e.Name() == "hermetic_home_test.go":
				hasGuard = true
			case strings.HasSuffix(e.Name(), "_test.go"):
				hasTests = true
			}
		}
		if hasTests && !hasGuard {
			rel, relErr := filepath.Rel(root, path)
			if relErr != nil {
				rel = path
			}
			missing = append(missing, filepath.ToSlash(rel))
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walking the module: %v", err)
	}

	sort.Strings(missing)
	if len(missing) > 0 {
		t.Errorf("%d package(s) have tests but no hermetic_home_test.go, so their tests run against the developer's real home directory:\n  %s\n\nAdd a hermetic_home_test.go calling testhome.Isolate(); copy one from a sibling package. This is not optional per package — see the package comment in internal/testhome.",
			len(missing), strings.Join(missing, "\n  "))
	}
}

// TestIsolateRedirectsHome asserts the redirect actually happened in this
// binary, which is the one place the mechanism itself can be checked.
func TestIsolateRedirectsHome(t *testing.T) {
	Isolate()

	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatalf("os.UserHomeDir after Isolate: %v", err)
	}

	// The isolated home must be under the system temp directory. Comparing
	// against a hardcoded profile path would only work on one machine.
	tmp, err := filepath.EvalSymlinks(os.TempDir())
	if err != nil {
		tmp = os.TempDir()
	}
	resolved, err := filepath.EvalSymlinks(home)
	if err != nil {
		resolved = home
	}
	if !strings.HasPrefix(strings.ToLower(resolved), strings.ToLower(tmp)) &&
		os.Getenv("RIGRUN_TEST_HOME") == "" {
		t.Fatalf("os.UserHomeDir() is %q, which is not under the temp directory %q — tests would write to a real home", resolved, tmp)
	}

	if _, err := os.Stat(filepath.Join(home, ".rigrun")); err != nil {
		t.Errorf("the isolated home has no .rigrun directory: %v", err)
	}
}

// TestIsolateIsIdempotent guards the sync.Once: a second call must not move the
// home out from under a test that has already written to it.
func TestIsolateIsIdempotent(t *testing.T) {
	Isolate()
	first, err := os.UserHomeDir()
	if err != nil {
		t.Fatalf("UserHomeDir: %v", err)
	}

	marker := filepath.Join(first, ".rigrun", "idempotence-marker")
	if err := os.WriteFile(marker, []byte("x"), 0o600); err != nil {
		t.Fatalf("writing a marker into the isolated home: %v", err)
	}

	Isolate()

	second, err := os.UserHomeDir()
	if err != nil {
		t.Fatalf("UserHomeDir: %v", err)
	}
	if second != first {
		t.Fatalf("a second Isolate() moved the home from %q to %q", first, second)
	}
	if _, err := os.Stat(marker); err != nil {
		t.Errorf("a second Isolate() wiped the home out from under the first: %v", err)
	}
}

// TestCallerKeyIsStableAcrossRuns is the regression for a bug in this very
// package.
//
// The first version keyed the isolated home off os.Args[0]. `go test` builds
// into a fresh random temp directory every invocation, so the "reused"
// directory was a new one each run and 237 of them piled up in one session,
// under a doc comment promising the opposite. The key must come from the
// caller's compile-time source path, which does not move.
func TestCallerKeyIsStableAcrossRuns(t *testing.T) {
	t.Parallel()

	a := probeCallerKey()
	b := probeCallerKey()
	if a != b {
		t.Errorf("callerKey is not deterministic within a process: %q then %q", a, b)
	}

	// Source-derived, so it names the package directory...
	if !strings.Contains(a, "testhome") {
		t.Errorf("callerKey %q does not name the calling package's directory", a)
	}
	// ...and specifically NOT the test binary, whose path changes every run.
	if strings.Contains(a, ".test") {
		t.Errorf("callerKey %q looks like it came from os.Args[0] (%q) rather than the source path; that value changes on every `go test` invocation",
			a, os.Args[0])
	}
}

// probeCallerKey calls callerKey through one intermediate frame, matching the
// Isolate -> callerKey depth so runtime.Caller(2) resolves to this file.
func probeCallerKey() string { return callerKey() }

// moduleRoot finds the directory holding go.mod.
func moduleRoot(t *testing.T) string {
	t.Helper()

	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	for i := 0; i < 10; i++ {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	t.Fatalf("no go.mod above %s", dir)
	return ""
}

func sameFile(t *testing.T, a, b string) bool {
	t.Helper()

	ai, err := os.Stat(a)
	if err != nil {
		return false
	}
	bi, err := os.Stat(b)
	if err != nil {
		return false
	}
	return os.SameFile(ai, bi)
}
