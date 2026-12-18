// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// FINISH.md P0-342 / P0-452. AN ENVIRONMENT VARIABLE WORKS OR SAYS IT IS
// UNKNOWN -- AND RIGRUN_PORT IS ONE THAT SHOULD SIMPLY WORK.
//
// THE ROW'S PREMISE, RE-MEASURED. It says "RIGRUN_PORT is not the port
// variable... cmd/serve takes -port". The first half is true; the second is out
// of date. P0-189 already added RIGRUN_BACKEND_PORT and the whole precedence
// doctrine in port.go, so the defect is narrower than filed: it is not that the
// server has no port variable, it is that it does not answer to the NAME people
// guess. Grepped before changing anything -- RIGRUN_PORT appeared in zero .go
// files and in exactly two of this repository's own deployment files, both of
// which treat it as the port:
//
//	pentest/docker-compose.pentest.yml:18   RIGRUN_PORT=8787   (into the container, inert)
//	docker-compose.production.yml:81        "${RIGRUN_PORT:-8787}:8787"
//
// That is why this honours the name rather than refusing it: refusing would
// make our own compose file an error.

func TestP0452TheGuessedPortNameIsHonoured(t *testing.T) {
	// The row's exact scenario: only RIGRUN_PORT set, no flag.
	raw, envName, err := resolveEnvPort("", "8799")
	if err != nil {
		t.Fatalf("resolveEnvPort with only %s set = error %v; want it honoured", AliasPortEnvVar, err)
	}
	decided, err := resolveListenPort(false, DefaultBackendPort, raw, envName)
	if err != nil {
		t.Fatalf("resolveListenPort: %v", err)
	}
	if decided.Port != 8799 {
		t.Errorf("port = %d, want 8799. Before P0-342 this bound %d with no error and no log line, "+
			"which is how 51B reached a port it believed it had moved away from.",
			decided.Port, DefaultBackendPort)
	}
	if decided.Source != portFromEnv {
		t.Errorf("source = %q, want %q", decided.Source, portFromEnv)
	}
	// The startup line must name the mechanism, not just the number.
	if !strings.Contains(decided.Detail, "8799") {
		t.Errorf("Detail = %q, does not state the port", decided.Detail)
	}
}

func TestP0452TheTwoSpellingsMayNotDisagree(t *testing.T) {
	// Agreement in every form is fine.
	for _, tc := range [][2]string{
		{"8799", "8799"},
		{"8799", " 8799 "},
		{"8799", "08799"},
		{"", "8799"},
		{"8799", ""},
		{"", ""},
	} {
		if _, _, err := resolveEnvPort(tc[0], tc[1]); err != nil {
			t.Errorf("resolveEnvPort(%q, %q) = %v; agreement must not be an error", tc[0], tc[1], err)
		}
	}

	// Disagreement is fatal and names BOTH values, on P0-189's reasoning:
	// there is no defensible winner, and picking one silently re-creates the
	// defect this repairs.
	_, _, err := resolveEnvPort("8788", "8799")
	if err == nil {
		t.Fatal("two different ports from two spellings was accepted; one of them was silently ignored")
	}
	for _, want := range []string{BackendPortEnvVar, AliasPortEnvVar, "8788", "8799"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("the refusal does not name %q:\n%v", want, err)
		}
	}
	// And it must not fall back to the default -- the failure mode port.go's
	// header calls out by name.
	if strings.Contains(err.Error(), "falling back") {
		t.Errorf("the refusal mentions falling back: %v", err)
	}
}

func TestP0452BlankMeansUnsetOnBothSpellings(t *testing.T) {
	// An exported-but-empty variable is what a shell leaves behind when
	// something was cleared. Treating it as a value would fail builds for a
	// port nobody chose, and both sides of this alias must agree about that.
	raw, envName, err := resolveEnvPort("", "   ")
	if err != nil || raw != "" {
		t.Fatalf("resolveEnvPort(\"\", \"   \") = %q, %v; want \"\", nil", raw, err)
	}
	decided, err := resolveListenPort(false, DefaultBackendPort, raw, envName)
	if err != nil {
		t.Fatalf("resolveListenPort: %v", err)
	}
	if decided.Source != portFromDefault {
		t.Errorf("source = %q, want %q -- a cleared variable is not a request", decided.Source, portFromDefault)
	}
}

func TestP0452AnUnusableAliasValueIsFatalNotADefault(t *testing.T) {
	raw, envName, err := resolveEnvPort("", "not-a-port")
	if err != nil {
		t.Fatalf("resolveEnvPort should pass a single bad value through to the port parser: %v", err)
	}
	if _, err := resolveListenPort(false, DefaultBackendPort, raw, envName); err == nil {
		t.Fatal("a nonsense port was accepted; the alias must fail as loudly as the variable it aliases")
	}
}

// TestP0452TheRepositorysOwnComposeFilesStillUseTheName pins the evidence the
// decision rests on. If both files stop setting RIGRUN_PORT, the argument for
// honouring the name over refusing it is weaker and should be re-taken -- this
// is P3-361's shape: a cross-file assumption, gated by a test that reads the
// other file and fails when the assumption expires.
func TestP0452TheRepositorysOwnComposeFilesStillUseTheName(t *testing.T) {
	root, err := os.Getwd()
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	moduleRoot := filepath.Dir(filepath.Dir(root)) // cmd/serve -> cmd -> go-server

	var found []string
	for _, rel := range []string{
		filepath.Join("docker-compose.production.yml"),
		filepath.Join("pentest", "docker-compose.pentest.yml"),
	} {
		path := filepath.Join(moduleRoot, rel)
		src, readErr := os.ReadFile(path)
		if readErr != nil {
			t.Fatalf("COULD NOT CHECK: %s is not readable (%v). The decision to honour %s rather "+
				"than refuse it rests on these files; an unreadable one is not a pass.",
				path, readErr, AliasPortEnvVar)
		}
		if strings.Contains(string(src), AliasPortEnvVar) {
			found = append(found, rel)
		}
	}
	if len(found) == 0 {
		t.Errorf("neither compose file references %s any more. Honouring the name was argued from "+
			"this repository already publishing it as the port variable; re-take that decision "+
			"rather than leaving an alias nobody asked for.", AliasPortEnvVar)
	}
}
