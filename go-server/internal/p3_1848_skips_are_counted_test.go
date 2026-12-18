// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package internal

// FINISH.md P3-1848 -- A `t.Skip` MEANING "COULD NOT CHECK" STILL MAKES THE
// PACKAGE GREEN.
//
// `pool_test.go` prints *"COULD NOT CHECK (exit 2): ... This is not a pass"*
// and then exits 0, because Go has no third exit code and nothing aggregates
// skips. `p0_432_a_reading_has_an_age_test.go` skips with *"a Docker daemon
// IS answering on this box, so the stale-true transition could be driven for
// real -- re-run this lane's assertions against it"* -- [[P0-1633]]'s shape,
// mitigated only by a sentence instructing a human to do it by hand, which
// nothing automates.
//
// The row asks for exactly one thing: "A report counting skips by package and
// naming the ones whose own message declares an instrument fault would turn
// 229 silent zeroes into a number." This is that report.
//
// WHY IT IS A RATCHET AND NOT A FAILURE.
//
// Every one of these skips is DEFENSIBLE on its own -- a container engine
// that is not installed, a platform this case does not apply to. Failing on
// them would make this suite permanently red, which is P3-215's defect: a
// gate that is usually red is one people learn to ignore. What must not
// happen is the number GROWING unnoticed, because a skip is the cheapest way
// to make a failing test stop failing. So the count is printed on every run
// and gated with a ceiling, the same discipline `ratchet-gate.mjs` applies on
// the desktop side.
//
// WHAT THIS CANNOT SEE, stated rather than left to be found:
//   - It is a TEXT SCAN. A skip reached through a helper (`requireDocker(t)`)
//     is one call site here and many skipped tests at run time, so the
//     INSTANCE count is a floor on the skipped-test count, not equal to it.
//   - It cannot tell a skip that fired from one that did not. A case guarded
//     by `runtime.GOOS` is counted on every platform and skipped on one.
//   - The row's figure was 229 and this measures 252. Both are right: the
//     row counted a different tree seven waves ago. That drift is the
//     argument for the number being produced rather than quoted.

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// SKIP_CEILING is the number of `t.Skip` CALL SITES under go-server.
//
// Raised only DELIBERATELY, with the reason written beside it. A new skip is
// a test that has stopped measuring its subject, and that is a decision
// somebody should have to make in this file rather than in passing.
// 252 -> 253: 9201e66a (Wave 83 PARITY 9.2) added 1 skip site in
// why_names_the_signal_that_decided_test.go on base tree bf663728.
// 253 -> 259 (M3, 19 Nov 2026): six justified external-dependency/live guards
// added during live-review remediation (duplicate Python check folded into
// requirePython helper so 7 -> 6):
//
//	+2 internal/research/pdf_{compiler,realworld}_test.go (B15: local typesetter image absent)
//	+1 internal/server/agentic_tool_did_not_run_test.go (B10: -short ApprovalWindow guard)
//	+1 internal/tools/code_interpreter_output_test.go (B11/I7: shared requirePython helper)
//	+1 internal/sandbox/notebook_runner_test.go (I7: live rigrun-sandbox container image guard)
//	+1 internal/server/skills_injection_test.go (I6: opt-in LIVE_GEMMA3_CHECK=1 Ollama guard)
const skipCeiling = 259

// faultCeiling is the subset whose own message says the instrument could not
// check -- "COULD NOT CHECK", "this is not a pass", "exit 2". These are the
// ones the row is really about: a skip that ADMITS it is a third exit code
// and is counted as a zero anyway.
const faultCeiling = 52

var (
	skipCall  = regexp.MustCompile(`t\.Skip(?:f|Now)?\s*\(`)
	faultText = regexp.MustCompile(`(?i)COULD NOT CHECK|not a pass|exit 2|re-run this lane`)
)

type skipSite struct {
	pkg   string
	file  string
	line  int
	fault bool
}

func collectSkips(t *testing.T) []skipSite {
	t.Helper()
	var out []skipSite
	// `..` so the walk covers cmd/ and tools/ as well as internal/: the row
	// names `tools/qa` explicitly, and a census scoped to this package's own
	// directory would report a smaller number with no mention that it had
	// looked at less. That is the exact scope-limit-reads-as-coverage defect
	// this ledger has filed a dozen times.
	root := ".."
	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			switch info.Name() {
			case "testdata", "node_modules", ".git", "vendor":
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, "_test.go") {
			return nil
		}
		b, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		lines := strings.Split(string(b), "\n")
		for i, ln := range lines {
			if !skipCall.MatchString(ln) {
				continue
			}
			// The message often wraps onto the next lines, so the window is
			// four rather than one. A one-line window reported 0 faults on a
			// tree that has dozens, which is a census that is silent rather
			// than green.
			end := i + 4
			if end > len(lines) {
				end = len(lines)
			}
			window := strings.Join(lines[i:end], "\n")
			out = append(out, skipSite{
				pkg:   filepath.ToSlash(filepath.Dir(path)),
				file:  filepath.ToSlash(path),
				line:  i + 1,
				fault: faultText.MatchString(window),
			})
		}
		return nil
	})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: walking %s: %v", root, err)
	}
	if len(out) == 0 {
		t.Fatal("COULD NOT CHECK: no t.Skip call site found anywhere, which is" +
			" not a plausible reading of this tree -- the walk measured nothing")
	}
	return out
}

// TestSkipCensus is the report the row asked for. It PRINTS on every run, so
// `go test -v ./internal/ -run TestSkipCensus` is the answer to "how much of
// this suite is not measuring anything".
func TestSkipCensus(t *testing.T) {
	t.Parallel()

	sites := collectSkips(t)
	perPkg := map[string]int{}
	perFault := map[string]int{}
	faults := 0
	for _, s := range sites {
		perPkg[s.pkg]++
		if s.fault {
			faults++
			perFault[s.pkg]++
		}
	}

	pkgs := make([]string, 0, len(perPkg))
	for p := range perPkg {
		pkgs = append(pkgs, p)
	}
	sort.Slice(pkgs, func(i, j int) bool {
		if perPkg[pkgs[i]] != perPkg[pkgs[j]] {
			return perPkg[pkgs[i]] > perPkg[pkgs[j]]
		}
		return pkgs[i] < pkgs[j]
	})

	t.Logf("%d t.Skip call site(s) across %d package(s); %d declare an"+
		" instrument fault in their own message", len(sites), len(perPkg), faults)
	for _, p := range pkgs {
		t.Logf("  %4d  %-40s  (%d declared COULD NOT CHECK)", perPkg[p], p, perFault[p])
	}
	for _, s := range sites {
		if s.fault {
			t.Logf("  DECLARED FAULT  %s:%d", s.file, s.line)
		}
	}
	t.Log("  CEILING: a text scan. A skip behind a helper is ONE site here and" +
		" many skipped tests at run time, and a platform guard is counted on" +
		" every platform. This number is a FLOOR.")

	// THE POSITIVE CONTROL (P3-190). Everything above is a t.Logf: this function
	// REPORTS, and a test that asserts nothing is not a control -- which is exactly
	// what check-positive-controls says about it.
	//
	// Non-vacuity is the assertion that matters here. TestSkipCountDoesNotGrow
	// below compares a scanned count against a ceiling, and a scan that read ZERO
	// files satisfies every comparison it makes. The census must prove it
	// perceived its own subject before the ratchet beside it means anything.
	if len(sites) == 0 {
		t.Error("the skip census found no t.Skip call sites anywhere in the tree. " +
			"That is not a clean tree, it is a scan that read nothing -- and it makes " +
			"TestSkipCountDoesNotGrow pass against any ceiling.")
	}
}

// TestSkipCountDoesNotGrow is the gate half.
//
// A skip is the cheapest way to make a failing test stop failing, and nothing
// in Go's runner distinguishes it from a pass. Growth is what this catches;
// a DROP fails too, so the ceiling cannot quietly stop meaning anything after
// somebody removes skips -- the same rule the i18n baseline follows.
func TestSkipCountDoesNotGrow(t *testing.T) {
	t.Parallel()

	sites := collectSkips(t)
	faults := 0
	for _, s := range sites {
		if s.fault {
			faults++
		}
	}

	if len(sites) > skipCeiling {
		t.Errorf("t.Skip call sites ROSE: %d against a ceiling of %d.\n"+
			"A new skip is a test that has stopped measuring its subject.\n"+
			"Either it goes, or skipCeiling is raised DELIBERATELY with the\n"+
			"reason written beside it. Run `go test -v ./internal/ -run\n"+
			"TestSkipCensus` for the per-package breakdown.",
			len(sites), skipCeiling)
	}
	if len(sites) < skipCeiling {
		t.Errorf("t.Skip call sites FELL: %d against a ceiling of %d. Lower\n"+
			"skipCeiling to %d so the number keeps meaning what it says.",
			len(sites), skipCeiling, len(sites))
	}
	if faults > faultCeiling {
		t.Errorf("skips DECLARING an instrument fault rose: %d against %d.\n"+
			"These are the ones FINISH.md P3-1848 is about -- a skip whose own\n"+
			"message says it could not check, counted as a zero.",
			faults, faultCeiling)
	}
	if faults < faultCeiling {
		t.Errorf("skips declaring an instrument fault FELL: %d against %d.\n"+
			"Lower faultCeiling to %d.", faults, faultCeiling, faults)
	}
}
