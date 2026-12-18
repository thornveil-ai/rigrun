// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package testhome points a test binary's home directory somewhere harmless.
//
// P1-26. A test run locked Jesse out of his own account. internal/server/authapi
// exercised the progressive-lockout path, that path writes
// ~/.rigrun/lockout_state.json, and nothing in the package redirected HOME — so
// the counters it wrote were the real ones and the account was locked when the
// suite finished. It was not the only package that could have done it, only the
// one that did; every package that reaches config, storage, the audit log or
// the keystore resolves the path the same way, and only internal/security had
// ever bothered to isolate itself.
//
// The lesson is not "isolate authapi". It is that deciding per package which
// ones "touch the home directory" is the reasoning that failed: authapi does not
// mention ~/.rigrun anywhere in its own source, it reaches it three call levels
// down. So the isolation is applied to every package that has tests, whether or
// not anyone believes it needs it, and TestEveryTestPackageIsolatesHome in this
// package fails when a new test package appears without it.
//
// This package is imported only from _test.go files, so it is never linked into
// a shipped binary.
//
// Why an init() and not t.Setenv: t.Setenv cannot be used in a parallel test,
// and much of this suite is parallel. Why init() is early enough: nothing in
// this tree resolves the home directory in a package-level variable — every
// path is computed inside a function on demand — so an init() in the test
// binary runs before any of it. (If that ever changes, this stops being
// sufficient, and the before/after hash of ~/.rigrun is what would catch it.)
package testhome

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

var once sync.Once

// Isolate points HOME and USERPROFILE at a private directory under the system
// temp dir and creates a .rigrun inside it.
//
// Safe to call more than once; only the first call does anything.
//
// The path is <temp>/rigrun-test-home/<package>/<pid>. The package part comes
// from the CALLER'S SOURCE PATH (see callerKey) so two packages never share a
// config file while the tree is tested in parallel; the pid part so two
// processes testing the SAME package never delete each other's state.
//
// It is deliberately not a bare os.MkdirTemp, which would leave seventy new
// directories behind on every `go test ./...` with nothing able to remove them
// (an init() has no exit hook). Old sibling runs are pruned by age instead —
// see pruneStaleRuns — so the last run's output is still there to look at and
// the total stays bounded.
//
// RIGRUN_TEST_HOME overrides the location for a caller that wants to inspect
// what the tests wrote. It does not disable the isolation: there is no way to
// ask this package for the real home, because there is no legitimate reason for
// a test to want one.
func Isolate() {
	// Taken here rather than inside once.Do so the frame count does not depend
	// on the closure: caller(1) is whoever called Isolate, which is the
	// hermetic_home_test.go of the package being isolated.
	key := callerKey()

	once.Do(func() {
		// Must happen before the redirect, while the real home is still
		// readable.
		pinGoToolchain()

		home := os.Getenv("RIGRUN_TEST_HOME")
		if home == "" {
			pkgDir := filepath.Join(os.TempDir(), "rigrun-test-home", key)
			// One directory per PROCESS under the per-package directory.
			//
			// The obvious design — one directory per package, wiped on entry —
			// is wrong on a machine where two things test the same package at
			// once, which is normal here: several agents share this checkout,
			// and `go test ./internal/server/` in one window while a
			// `go test ./...` is running in another had the second process
			// delete the first's ~/.rigrun mid-test. That surfaces as a share
			// or lockout test failing once and passing on its own, which is a
			// day of debugging and the exact species of flake this whole item
			// is about.
			//
			// Nothing wipes anything a live process owns; instead old sibling
			// directories are pruned by age, which bounds the accumulation
			// without needing to ask the OS whether a pid is still alive.
			pruneStaleRuns(pkgDir)
			home = filepath.Join(pkgDir, strconv.Itoa(os.Getpid()))
			// Its own pid's directory IS this process's to clear: a recycled
			// pid from an earlier run must not leak state into this one.
			_ = os.RemoveAll(home)
		}

		if err := os.MkdirAll(filepath.Join(home, ".rigrun"), 0o700); err != nil {
			// Better to fail loudly at startup than to run the suite against
			// the developer's real ~/.rigrun because a mkdir quietly failed.
			panic("testhome: cannot create an isolated home at " + home + ": " + err.Error())
		}

		// HOME for unix, USERPROFILE for Windows (os.UserHomeDir reads
		// USERPROFILE there). HOMEDRIVE/HOMEPATH are cleared because some
		// libraries fall back to them and would otherwise reassemble the real
		// profile path.
		_ = os.Setenv("HOME", home)
		_ = os.Setenv("USERPROFILE", home)
		_ = os.Unsetenv("HOMEDRIVE")
		_ = os.Unsetenv("HOMEPATH")

		// PROGRAMDATA, since FINISH.md P0-340 wired the system-config layer
		// into config.Load. config.SystemConfigPath() reads
		// %PROGRAMDATA%\rigrun\config.toml on Windows, so without this the
		// suite would consult a real machine-wide administrator policy —
		// the same species of leak this package exists for, one directory
		// over. Pointed at the isolated home rather than unset: an empty
		// PROGRAMDATA falls back to a hardcoded C:\ProgramData inside
		// SystemConfigPath, which would defeat the redirect.
		//
		// KNOWN LIMIT, stated rather than hidden: on Linux and macOS the
		// system config path is /etc/rigrun/config.toml and there is no
		// environment variable behind it, so it cannot be redirected here.
		// Adding one would be a bypass, not an isolation — a user-settable
		// variable that relocates where an administrator's locked settings
		// are read from is exactly the control admin_lock_fields is. CI
		// hosts have no /etc/rigrun, so the leak is theoretical there; if it
		// ever stops being, the fix is a build tag, not an env var.
		_ = os.Setenv("PROGRAMDATA", home)
	})
}

// pinGoToolchain freezes the Go toolchain's home-derived paths at their real
// values before the home is moved.
//
// Found the hard way. internal/orchestrator's compile gate shells out to the Go
// toolchain, and GOPATH defaults to $HOME/go (%USERPROFILE%\go on Windows). Move
// the home and the child `go build` sees an empty module cache, starts
// downloading the world, and TestCompileFailureSkipsVerifierAndFeedsTheCompilerError
// hangs until the package timeout — with a stack that points at os/exec and
// says nothing about the home directory. The whole `go test ./...` run stalls
// behind it.
//
// GOENV matters for the same reason on unix, where os.UserConfigDir is
// $HOME/.config: without it, anything the developer set with `go env -w`
// silently stops applying inside tests.
//
// Values already present in the environment are left alone, so an explicit
// GOPATH or a CI-provided cache still wins.
func pinGoToolchain() {
	origHome, err := os.UserHomeDir()
	if err != nil || origHome == "" {
		return
	}

	setIfEmpty("GOPATH", filepath.Join(origHome, "go"))
	setIfEmpty("GOMODCACHE", filepath.Join(os.Getenv("GOPATH"), "pkg", "mod"))
	setIfEmpty("GOCACHE", defaultGoCache(origHome))
	if cfg, cfgErr := os.UserConfigDir(); cfgErr == nil && cfg != "" {
		setIfEmpty("GOENV", filepath.Join(cfg, "go", "env"))
	}
}

// defaultGoCache mirrors the toolchain's own default build-cache location.
func defaultGoCache(origHome string) string {
	switch runtime.GOOS {
	case "windows":
		// LOCALAPPDATA is not derived from USERPROFILE, so this survives the
		// redirect on its own; pinned anyway so the rule is one rule.
		if local := os.Getenv("LocalAppData"); local != "" {
			return filepath.Join(local, "go-build")
		}
		return filepath.Join(origHome, "AppData", "Local", "go-build")
	case "darwin":
		return filepath.Join(origHome, "Library", "Caches", "go-build")
	default:
		if xdg := os.Getenv("XDG_CACHE_HOME"); xdg != "" {
			return filepath.Join(xdg, "go-build")
		}
		return filepath.Join(origHome, ".cache", "go-build")
	}
}

// staleRunAge is how long a run directory is left alone before another run may
// delete it. The longest thing in this suite is bounded by `go test`'s own
// timeout, which is set to 900s, so two hours is roughly an eight-fold margin
// over any run that could still be using its directory.
const staleRunAge = 2 * time.Hour

// pruneStaleRuns removes run directories under pkgDir that are old enough that
// no live test process can still own them.
//
// Best effort throughout: a directory that cannot be read or removed is left
// where it is. Failing to tidy up is not a reason to fail a test run.
func pruneStaleRuns(pkgDir string) {
	entries, err := os.ReadDir(pkgDir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-staleRunAge)
	for _, e := range entries {
		info, statErr := e.Info()
		if statErr != nil || info.ModTime().After(cutoff) {
			continue
		}
		_ = os.RemoveAll(filepath.Join(pkgDir, e.Name()))
	}
}

func setIfEmpty(key, value string) {
	if os.Getenv(key) == "" && value != "" {
		_ = os.Setenv(key, value)
	}
}

// callerKey is a stable, unique, filesystem-safe name for the package being
// isolated.
//
// It has to be derived from the SOURCE path, not from os.Args[0].
//
// The first version hashed the test binary's path, on the reasoning that
// server.test.exe names its package. It does — but `go test` builds into a
// fresh random temp directory on every invocation, so the hash changed every
// run and the directory this package claims to reuse was in fact a new one each
// time. Two hundred and thirty-seven of them accumulated in a single session,
// under a comment asserting the opposite. Exactly the class of thing the
// hermetic sweep is supposed to stop.
//
// runtime.Caller gives the compile-time path of the caller's source file, which
// is stable across runs and unique per package — including for the several
// packages here whose leaf names collide (internal/auth and
// internal/security/auth both compile to auth.test.exe, which the old scheme
// would have merged had the hash ever been stable).
func callerKey() string {
	_, file, _, ok := runtime.Caller(2) // callerKey -> Isolate -> the caller
	if !ok || file == "" {
		// No source info (an inlined or stripped build): fall back to the
		// binary name. Less stable, still isolated, which is the part that
		// matters.
		file = os.Args[0]
	}

	dir := filepath.ToSlash(filepath.Dir(file))
	// Keep the tail of the path — enough to name the package, short enough to
	// read in a directory listing.
	if i := strings.LastIndex(dir, "/go-server/"); i >= 0 {
		dir = dir[i+len("/go-server/"):]
	}
	sum := sha256.Sum256([]byte(dir))

	safe := make([]byte, 0, len(dir))
	for i := 0; i < len(dir); i++ {
		c := dir[i]
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', c == '-', c == '.':
			safe = append(safe, c)
		default:
			safe = append(safe, '_')
		}
	}
	if len(safe) > 60 {
		safe = safe[len(safe)-60:]
	}
	// The hash disambiguates anything the truncation or the character
	// substitution above could have collapsed together.
	return string(safe) + "-" + hex.EncodeToString(sum[:4])
}
