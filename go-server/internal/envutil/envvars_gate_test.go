// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package envutil

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// THE GATE THAT STOPS envvars.go BECOMING A HAND-MAINTAINED LIST.
//
// FINISH.md P0-342 / P0-453. internal/testhome/profile_env.go already wrote
// down why a list of this surface cannot be trusted to a human: four separate
// "just add one more line" fixes were made in one month, and roles.go builds
// names at runtime so no exact list can be complete. This gate re-derives both
// lists from the source on every run and fails in BOTH directions:
//
//	a name in the source and not in the list   -> a variable that will report
//	                                             itself as unrecognised
//	a name in the list and not in the source   -> a list naming something gone,
//	                                             which reads as coverage
//
// THREE EXIT CODES. If a tree cannot be walked, this reports COULD NOT CHECK
// and fails — it does not pass quietly. A gate whose input did not resolve has
// not checked anything, and saying "clean" then is the failure mode the
// spec-gate rewrite was opened for.
//
// A DUPLICATED WALKER, DISCLOSED. internal/testhome/profile_env_test.go has a
// near-twin of goEnvNamesInSource for a different purpose (which variables the
// hermetic helper must clear). Unifying them means moving a test helper into a
// non-test package, which is a worse trade than ~30 duplicated lines in two
// test files. Named here so the next person finds both.

// quotedServerEnvVar matches a complete Go string literal holding a RIGRUN_*
// name. Deliberately stricter than testhome's bare-name regex, which matches
// inside identifiers too — its own enumeration picks up
// "RIGRUN_BACKEND_PORTW" from the test function
// TestTheBinaryListensOnRIGRUN_BACKEND_PORTWithNoFlag. A name that is not a
// string literal is not a variable anyone can set.
var quotedServerEnvVar = regexp.MustCompile(`"(RIGRUN_[A-Z0-9_]*)"`)

// bareEnvVar is for the TypeScript tree, where the idiomatic read is
// process.env.RIGRUN_X with no quotes at all.
var bareEnvVar = regexp.MustCompile(`RIGRUN_[A-Z0-9_]+`)

// registryFiles are excluded from every scan: they enumerate names rather than
// reading them. Basename match, because the same two names must be skipped
// whether the walk starts at the module root or elsewhere.
var registryFiles = map[string]bool{
	"envvars.go":           true,
	"envvars_gate_test.go": true,
}

var skipDirs = map[string]bool{
	".git": true, "node_modules": true, "vendor": true, "out": true,
	"out-demo": true, "out-qa": true, "dist": true, "dist-electron": true,
	"release": true, "storybook-static": true, "test-results": true,
	"playwright-report": true, "qa-reports": true, "test-output": true,
	"test-screenshots": true,
}

func scanTree(t *testing.T, root string, exts []string, rx *regexp.Regexp) map[string]bool {
	t.Helper()
	seen := map[string]bool{}
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if skipDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		// THE REGISTRY FILES ARE NOT READERS, THEY ARE THE LIST.
		//
		// The gate's first run reported 30 findings and every one was itself:
		// envvars.go holds each name as a string literal, and this file quotes
		// several more in its own comments and fixtures. A scanner that counts
		// the list as evidence for the list proves nothing and would have had
		// me paste the desktop's variables into serverEnvVars.
		if registryFiles[d.Name()] {
			return nil
		}
		ok := false
		for _, e := range exts {
			if strings.HasSuffix(d.Name(), e) {
				ok = true
				break
			}
		}
		if !ok {
			return nil
		}
		src, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		for _, m := range rx.FindAllSubmatch(src, -1) {
			name := string(m[len(m)-1])
			if name == "RIGRUN_" {
				continue // a runtime-built prefix, not a variable
			}
			seen[name] = true
		}
		return nil
	})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: walking %s: %v", root, err)
	}
	if len(seen) == 0 {
		t.Fatalf("COULD NOT CHECK: %s yielded no RIGRUN_* names at all. The scan did not resolve to "+
			"anything real, so a pass here would certify nothing.", root)
	}
	return seen
}

func moduleRootDir(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	for i := 0; i < 8; i++ {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	t.Fatalf("COULD NOT CHECK: no go.mod above the working directory")
	return ""
}

// TestEveryServerEnvVarInSourceIsRegistered is the direction that matters at
// runtime: a variable this module reads but envvars.go does not list would be
// reported to the user as unrecognised while actually working.
func TestEveryServerEnvVarInSourceIsRegistered(t *testing.T) {
	root := moduleRootDir(t)
	found := scanTree(t, root, []string{".go"}, quotedServerEnvVar)

	registered := map[string]bool{}
	for _, n := range serverEnvVars {
		registered[n] = true
	}

	var missing []string
	for name := range found {
		if strings.HasSuffix(name, "_") {
			// A runtime-built family. It must be covered by a prefix.
			covered := false
			for _, p := range serverEnvPrefixes {
				if name == p {
					covered = true
					break
				}
			}
			if !covered {
				missing = append(missing, name+"  (add to serverEnvPrefixes)")
			}
			continue
		}
		if !registered[name] {
			missing = append(missing, "\t\""+name+"\",")
		}
	}
	sort.Strings(missing)
	if len(missing) > 0 {
		t.Errorf("%d RIGRUN_* name(s) are read by this module and not registered in envvars.go, so the "+
			"server would report them to the user as unrecognised. Paste into serverEnvVars:\n%s",
			len(missing), strings.Join(missing, "\n"))
	}
}

// TestNoRegisteredServerEnvVarHasVanished is the rot direction. A list that
// names variables that no longer exist reads as coverage and is the opposite —
// and here it would also feed NearestKnownEnvVar a suggestion pointing at a
// variable that does nothing.
func TestNoRegisteredServerEnvVarHasVanished(t *testing.T) {
	root := moduleRootDir(t)
	found := scanTree(t, root, []string{".go"}, quotedServerEnvVar)

	var gone []string
	for _, name := range serverEnvVars {
		if !found[name] {
			gone = append(gone, name)
		}
	}
	sort.Strings(gone)
	if len(gone) > 0 {
		t.Errorf("%d registered name(s) no longer appear anywhere in this module's source:\n  %s\n"+
			"Remove them. NearestKnownEnvVar would otherwise suggest a variable that does nothing.",
			len(gone), strings.Join(gone, "\n  "))
	}
}

// TestOtherComponentEnvVarsMatchTheDesktop keeps the silent list honest. These
// names exist so the packaged app does not print a warning for every variable
// the desktop sets on the server process it spawns; if the desktop stops
// setting one, this module should stop excusing it.
func TestOtherComponentEnvVarsMatchTheDesktop(t *testing.T) {
	desktop := filepath.Join(filepath.Dir(moduleRootDir(t)), "rigrun-desktop")
	if _, err := os.Stat(desktop); err != nil {
		t.Skipf("COULD NOT CHECK: the desktop tree is not present at %s (%v). "+
			"This is a skip and not a pass: otherComponentEnvVars was not verified.", desktop, err)
	}
	found := scanTree(t, desktop, []string{".ts", ".tsx", ".mjs", ".js", ".cjs", ".yml", ".json"}, bareEnvVar)

	goFound := scanTree(t, moduleRootDir(t), []string{".go"}, quotedServerEnvVar)

	var gone []string
	for _, name := range otherComponentEnvVars {
		if !found[name] {
			gone = append(gone, name)
		}
	}
	sort.Strings(gone)
	if len(gone) > 0 {
		t.Errorf("%d name(s) in otherComponentEnvVars are no longer set anywhere in the desktop tree:\n  %s\n"+
			"They are being silently excused for no reason.", len(gone), strings.Join(gone, "\n  "))
	}

	// And nothing may be in BOTH lists: a name this module reads is ours, and
	// listing it as somebody else's would be a claim about ownership that the
	// source contradicts.
	for _, name := range otherComponentEnvVars {
		if goFound[name] {
			t.Errorf("%s is listed as another component's but this module reads it", name)
		}
	}
}

// TestUnrecognisedEnvVarsReportsWhatItShould drives the function the startup
// line calls, including the three cases that decide whether the line is signal
// or noise.
func TestUnrecognisedEnvVarsReportsWhatItShould(t *testing.T) {
	environ := []string{
		"PATH=/usr/bin",                      // not ours
		"RIGRUN_BACKEND_PORT=8799",           // known, read here
		"RIGRUN_DEVTOOLS=1",                  // known, the desktop's
		"RIGRUN_ROLE_ARCHITECT_URL=http://x", // known by prefix, built at runtime
		"RIGRUN_CLEARED=",                    // exported and empty: nobody chose it
		"RIGRUN_NOT_A_THING=1",               // the case the line exists for
		"RIGRUN_OLAMA_URL=http://y",          // a typo of a real one
	}
	got := UnrecognisedEnvVars(environ)
	want := []string{"RIGRUN_NOT_A_THING", "RIGRUN_OLAMA_URL"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("UnrecognisedEnvVars = %v, want %v", got, want)
	}

	if s, ok := NearestKnownEnvVar("RIGRUN_OLAMA_URL"); !ok || s != "RIGRUN_OLLAMA_URL" {
		t.Errorf("NearestKnownEnvVar(RIGRUN_OLAMA_URL) = %q, %v; want RIGRUN_OLLAMA_URL, true", s, ok)
	}
	// Nothing close: an absent suggestion beats a distant one presented as help.
	if s, ok := NearestKnownEnvVar("RIGRUN_NOT_A_THING"); ok {
		t.Errorf("NearestKnownEnvVar(RIGRUN_NOT_A_THING) = %q, true; want no suggestion", s)
	}
}

// TestNoDesktopVariableIsEverReported is the invariant that actually protects
// the packaged app, and it is not the one I wrote first.
//
// The first version asserted that no desktop variable is within the suggestion
// threshold of a server one. It failed on four names — which was the gate being
// right about the threshold (3 was picked for feel and is now 2) and WRONG
// about the risk. A desktop variable never reaches NearestKnownEnvVar at all,
// because UnrecognisedEnvVars excludes every recognised name before the
// suggestion step. The path the old test guarded does not exist.
//
// This is the real guarantee: the desktop passes its whole environment to the
// server process it spawns, so every launch of the packaged app runs this
// function over ~27 names it does not read, and it must say nothing about any
// of them.
func TestNoDesktopVariableIsEverReported(t *testing.T) {
	if len(otherComponentEnvVars) == 0 {
		t.Fatal("COULD NOT CHECK: there are no other-component names, so this proves nothing")
	}
	environ := make([]string, 0, len(otherComponentEnvVars))
	for _, name := range otherComponentEnvVars {
		environ = append(environ, name+"=set-by-the-desktop")
	}
	if got := UnrecognisedEnvVars(environ); len(got) != 0 {
		t.Errorf("the packaged app's own environment would produce %d warning line(s) on every "+
			"launch: %v", len(got), got)
	}
}

// TestASuggestionIsNeverForAVariableThisServerDoesNotRead. NearestKnownEnvVar
// answers with server variables only; advice naming another component's
// setting would not apply to the process printing it.
func TestASuggestionIsNeverForAVariableThisServerDoesNotRead(t *testing.T) {
	server := map[string]bool{}
	for _, n := range serverEnvVars {
		server[n] = true
	}
	// Probe with a typo of each server variable: drop one character.
	for _, n := range serverEnvVars {
		if len(n) < 10 {
			continue
		}
		typo := n[:len(n)-2] + n[len(n)-1:]
		s, ok := NearestKnownEnvVar(typo)
		if ok && !server[s] {
			t.Errorf("NearestKnownEnvVar(%q) suggested %q, which this server does not read", typo, s)
		}
	}
}
