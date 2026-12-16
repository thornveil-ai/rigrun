// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-63(2) — the server binary must refuse a subcommand, not ignore it.
//
// WHAT IT DID. `rigrun-server audit verify-integrity` printed
//
//	Starting RigRun API server on port 8787...
//
// and went on to open the audit log, the data directory and every store. Three
// shipped documents — CAPABILITY-SHEET, CLAIMS-EVIDENCE and RUNBOOK — cite
// `rigrun audit verify-integrity` as the evidence for an AU-9 claim, and the
// only build command any document gives is `go build -o rigrun-server
// ./cmd/serve`. So the documented path to the documented evidence started a
// second server instead of verifying anything.
//
// And it started it on the DEFAULT port whatever you asked for, because Go's
// flag package stops parsing at the first non-flag argument: the `-port 8798`
// after the subcommand was never read. On a machine already running RigRun that
// is a second process pointed at the first one's profile.
//
// WHY THIS TEST BUILDS THE BINARY. The refusal is a property of the process's
// argument handling, which is `main()`, which a package test cannot call. The
// sibling `internal/cli/audit_integrity_exit_test.go` makes the same choice for
// the same reason: an exit code and a startup decision are observable only from
// outside. It is skipped in -short.
package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// buildServer compiles cmd/serve and returns the binary path.
func buildServer(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "rigrun-server")
	if runtime.GOOS == "windows" {
		bin += ".exe"
	}
	build := exec.Command("go", "build", "-o", bin, ".")
	build.Dir = "."
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("building cmd/serve failed: %v\n%s", err, out)
	}
	return bin
}

// runServer runs the binary with args in an ISOLATED profile and returns its
// combined output.
//
// The home redirect is not hygiene, it is the point: this test asserts that a
// stray argument does NOT start a server, and a test that could start one must
// not be able to start it against the real ~/.rigrun. t.TempDir() is under
// os.TempDir(), which is also what keeps the audit write guard quiet
// (internal/security/audit_writeguard.go).
func runServer(t *testing.T, bin string, args ...string) string {
	t.Helper()
	home := t.TempDir()
	cmd := exec.Command(bin, args...)
	cmd.Env = append(os.Environ(),
		"HOME="+home,
		"USERPROFILE="+home,
		"RIGRUN_DATA_DIR="+filepath.Join(home, "data"),
		// FINISH.md P0-189. CLEARED, not inherited. This harness passes -port, and
		// the server now refuses to start when -port and RIGRUN_BACKEND_PORT name
		// different ports rather than picking one silently. A developer who has the
		// variable exported would otherwise turn every test in this package red for
		// a reason that has nothing to do with what they assert. An empty value is
		// "unset" on both sides of the mechanism.
		BackendPortEnvVar+"=",
	)
	out, _ := cmd.CombinedOutput()
	return string(out)
}

func TestServerRefusesSubcommandsInsteadOfStarting(t *testing.T) {
	if testing.Short() {
		t.Skip("builds a binary; skipped in -short")
	}
	bin := buildServer(t)

	// The exact invocation from CAPABILITY-SHEET / CLAIMS-EVIDENCE / RUNBOOK,
	// aimed at the binary those documents tell you to build.
	out := runServer(t, bin, "audit", "verify-integrity")

	if strings.Contains(out, "Starting RigRun API server") {
		t.Fatalf("rigrun-server started a SERVER for `audit verify-integrity`.\n"+
			"That is the P0-63 defect: the subcommand is ignored, the port flag after it is\n"+
			"never parsed, and a second server opens the profile of whatever is already\n"+
			"running.\nGot:\n%s", out)
	}
	if !strings.Contains(strings.ToLower(out), "not a subcommand") {
		t.Fatalf("the refusal did not say the argument is not a subcommand.\nGot:\n%s", out)
	}
	// A refusal that does not say what to run instead leaves the reader exactly
	// where the three documents left them.
	for _, want := range []string{"go build -o rigrun .", "consent accept"} {
		if !strings.Contains(out, want) {
			t.Errorf("the refusal never mentions %q, so it does not tell the operator what to do.\nGot:\n%s", want, out)
		}
	}
}

func TestServerStillAcceptsItsOwnFlags(t *testing.T) {
	if testing.Short() {
		t.Skip("builds a binary; skipped in -short")
	}
	bin := buildServer(t)

	// The guard must reject stray POSITIONAL arguments and nothing else. A
	// version of this check that also refused unknown flags would break every
	// launcher in the repo, so the negative case is asserted too.
	out := runServer(t, bin, "-help")
	if strings.Contains(strings.ToLower(out), "not a subcommand") {
		t.Fatalf("a flag was rejected as a subcommand.\nGot:\n%s", out)
	}
	if !strings.Contains(out, "-port") || !strings.Contains(out, "-no-auth") {
		t.Fatalf("-help did not list the server's own flags.\nGot:\n%s", out)
	}
}
