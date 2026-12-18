// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// doctor_exit_test.go - P0-47, second finding from the CLI sweep.
//
// `rigrun doctor` is the same fail-open class as `audit verify-integrity`, but
// broken in two DIFFERENT places, and that is the interesting part:
//
//  1. HandleDoctor already did the right thing in text mode -- it returns
//     "N health check(s) failed". main.go called it as a bare statement and
//     threw the error away. It is the only handler in the package whose error
//     is discarded at the CALL SITE, so the correct code in doctor.go had no
//     effect whatsoever.
//
//  2. --json never returned an error at all. handleDoctorJSON sets
//     resp.Success = false and resp.Error, then returns resp.Print(), which is
//     nil. A consumer reading the exit status saw success while the body it
//     had just printed said otherwise.
//
// A handler being right is not enough if nobody reads its answer. That is why
// the dispatch table is asserted here directly rather than assumed.

package cli

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// TestDoctorJSONReturnsAnErrorWhenChecksFail asserts the --json path agrees
// with its own body.
func TestDoctorJSONReturnsAnErrorWhenChecksFail(t *testing.T) {
	checks := []*HealthCheck{
		{Name: "ok", Status: CheckPass, Message: "fine"},
		{Name: "broken", Status: CheckFail, Message: "not fine"},
	}

	err := handleDoctorJSON(checks, 1, 0, 1)
	if err == nil {
		t.Fatal("rigrun doctor --json printed a body with success=false and " +
			"returned nil, so the process exits 0 while its own output says a " +
			"health check failed (P0-47)")
	}
	if code := GetExitCode(err); code == ExitSuccess {
		t.Fatalf("doctor --json failed but GetExitCode returned %d (success)", code)
	}
}

// TestDoctorJSONSucceedsWhenNothingFailed keeps the fix from degenerating into
// "always return an error".
func TestDoctorJSONSucceedsWhenNothingFailed(t *testing.T) {
	checks := []*HealthCheck{
		{Name: "ok", Status: CheckPass, Message: "fine"},
		{Name: "meh", Status: CheckWarn, Message: "warning only"},
	}

	if err := handleDoctorJSON(checks, 1, 1, 0); err != nil {
		t.Fatalf("doctor --json must succeed when no check FAILED (warnings are "+
			"not failures), got: %v", err)
	}
}

// TestEveryCommandDispatchChecksItsError reads main.go and asserts that no
// error-returning Handle* function is invoked as a bare statement.
//
// This is the structural half, and it is deliberately a source check rather
// than a behavioural one. The defect was an OMISSION -- a missing
// `exitOnError(` around one call in a switch of thirty -- and an omission is
// exactly what a behavioural test cannot see: every other command was wired
// correctly, the suite was green, and `rigrun doctor` exited 0 no matter what
// it found. The next command added to that switch will be wired by hand too.
func TestEveryCommandDispatchChecksItsError(t *testing.T) {
	root := moduleRootForExitTest(t)
	source, err := os.ReadFile(filepath.Join(root, "main.go"))
	if err != nil {
		t.Fatalf("reading main.go: %v", err)
	}

	// A dispatch line that calls cli.HandleX(...) as a whole statement, i.e.
	// with nothing consuming the result.
	bare := regexp.MustCompile(`(?m)^\s*cli\.(Handle\w+)\(`)

	// Handlers that genuinely return nothing. Listed explicitly so that a
	// handler which GAINS an error return is caught here rather than silently
	// joining the exempt set.
	voidHandlers := map[string]bool{
		"HandleVersion":         true,
		"HandleVersionWithJSON": true,
		"HandleHelp":            true,
		"HandleAsk":             true, // exits internally via os.Exit
		"HandleChat":            true, // exits internally via os.Exit
		// HandleSetup, HandleStatus, HandleConfig and HandleCache all return an
		// error and are now checked; none belong here.
	}

	var offenders []string
	for _, m := range bare.FindAllStringSubmatch(string(source), -1) {
		name := m[1]
		if voidHandlers[name] {
			continue
		}
		// Only flag it if the function actually returns an error.
		if !handlerReturnsError(t, root, name) {
			continue
		}
		offenders = append(offenders, name)
	}

	if len(offenders) > 0 {
		t.Fatalf("main.go calls %d error-returning handler(s) as a bare "+
			"statement, discarding the error so the command always exits 0: %s\n\n"+
			"Wrap each in exitOnError(...). `rigrun doctor` shipped this way: it "+
			"computed \"%%d health check(s) failed\" correctly and nobody read it "+
			"(P0-47).", len(offenders), strings.Join(offenders, ", "))
	}
}

// handlerReturnsError reports whether the named exported handler in
// internal/cli is declared to return an error.
func handlerReturnsError(t *testing.T, root, name string) bool {
	t.Helper()
	dir := filepath.Join(root, "internal", "cli")
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("reading %s: %v", dir, err)
	}
	decl := regexp.MustCompile(`(?m)^func ` + regexp.QuoteMeta(name) + `\([^)]*\)\s*error\s*\{`)
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		body, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			continue
		}
		if decl.Match(body) {
			return true
		}
	}
	return false
}
