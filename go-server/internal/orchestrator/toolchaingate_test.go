// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"strings"
	"testing"
	"time"
)

// P2-6. Go and TypeScript had P2-5's defect one language over.
//
// The Python fix stopped at resolveInterpreter, deliberately, to keep a
// contended session small. So `CompileWorkspace` still returned an advisory
// Skipped when `go` or `npx` was absent — and every caller reads Skipped as "no
// opinion, carry on". A Node-less user handed a TypeScript goal therefore got
// exactly what Python gave everyone: nothing compiled, nothing tested, nothing
// checked against the request, and a green badge on top.
//
// HOW THE ABSENCE IS SIMULATED. PATH is emptied for the duration of the test.
// That is not a stub or an injected seam — commandAvailable is exec.LookPath and
// exec.LookPath reads PATH, so this is the same question the gate asks, answered
// the way a machine without the toolchain would answer it. The alternative
// (uninstalling Go to run the test) is not available, and a hand-rolled
// "pretend it is missing" flag would test the flag.
//
// Both directions are asserted for each language, because "always refuses" is as
// useless as "always passes": only the pair shows the gate is reading the
// machine rather than reaching a fixed conclusion.

// gateOnFiles compiles one file set through the real entry point.
func gateOnFiles(t *testing.T, files []GeneratedFile) GateResult {
	t.Helper()
	ws := NewWorkspace()
	ws.Apply(files)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	return CompileWorkspace(ctx, t.TempDir(), ws, 90*time.Second, ModulePath)
}

func goodGoFile() []GeneratedFile {
	return []GeneratedFile{{
		Path:    "calc/calc.go",
		Content: "package calc\n\n// Add sums two integers.\nfunc Add(a, b int) int { return a + b }\n",
	}}
}

func goodTSFile() []GeneratedFile {
	return []GeneratedFile{{
		Path:    "src/calc.ts",
		Content: "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
	}}
}

// TestToolchainAbsentIsRefusedNotSkipped is the P2-6 verification, verbatim: "A
// goal in a language whose toolchain is absent is refused, not silently
// passed."
func TestToolchainAbsentIsRefusedNotSkipped(t *testing.T) {
	// P4-31: measured at 26s. See slowtest_test.go.
	realToolchainTest(t, 26*time.Second)
	for _, tc := range []struct {
		lang  string
		exe   string
		files []GeneratedFile
	}{
		{"go", "go", goodGoFile()},
		{"typescript", "npx", goodTSFile()},
	} {
		t.Run(tc.lang, func(t *testing.T) {
			// --- the machine as it is: the gate must NOT refuse -------------
			//
			// Without this half the test passes on a box where the toolchain is
			// missing for an unrelated reason, and certifies nothing.
			if !commandAvailable(tc.exe) {
				t.Skipf("%s is not installed here, so the present-toolchain half cannot be measured", tc.exe)
			}
			present := gateOnFiles(t, tc.files)
			if present.Refused {
				t.Fatalf("%s is installed and the gate refused anyway: %s", tc.exe, present.Skipped)
			}
			if !present.Ran {
				t.Fatalf("%s is installed and the gate did not run: %s", tc.exe, present.Skipped)
			}

			// --- the same code on a machine without the toolchain -----------
			t.Setenv("PATH", "")
			if commandAvailable(tc.exe) {
				t.Fatalf("emptying PATH did not hide %s — this test cannot measure anything", tc.exe)
			}
			absent := gateOnFiles(t, tc.files)

			if absent.Ran {
				t.Fatalf("the gate claims it ran with no %s on the machine: %+v", tc.exe, absent)
			}
			if !absent.Refused {
				t.Fatalf("a %s goal on a machine with no %s was SKIPPED, not refused: %q\n"+
					"Every caller reads Skipped as \"no opinion, carry on\", so this code is about to be "+
					"compiled by nothing, tested by nothing, checked against the request by nothing, and "+
					"reported as meeting its criteria.", tc.lang, tc.exe, absent.Skipped)
			}
			if !strings.Contains(absent.Skipped, tc.exe) {
				t.Errorf("the refusal does not name what is missing, so the user cannot fix it: %q", absent.Skipped)
			}
		})
	}
}

// TestRefusedToolchainFailsTheTask drives the real loop, because a GateResult
// field nothing acts on is the shape of defect this ledger exists to remove.
//
// The verifier here is deliberately credulous — it says every criterion is met
// no matter what it is shown. That is the point: it stands in for the model
// opinion that was the ONLY thing behind a TypeScript badge on a Node-less box,
// so anything this test observes came from a gate and not from a review.
func TestRefusedToolchainFailsTheTask(t *testing.T) {
	// P4-31: measured at 28s. See slowtest_test.go.
	realToolchainTest(t, 28*time.Second)
	if !commandAvailable("go") {
		t.Skip("no Go toolchain here; there is no present-toolchain baseline to compare against")
	}

	run := func(t *testing.T) TaskResult {
		t.Helper()
		h := newHarness(t, func(cfg *Config) {
			cfg.SkipCompileGate = false
			cfg.SkipUIReview = true
			cfg.SkipBreaker = true
			cfg.SkipTests = true
			cfg.MaxAttempts = 1
			cfg.ScratchDir = t.TempDir()
		})
		h.coder.replies = []string{"calc/calc.go\n" + fence("go", goodGoFile()[0].Content)}
		h.verifier.replies = []string{
			`{"criteria":[{"id":"T1-AC1","met":true,"why":"looks right to me"}],"summary":"ok"}`}
		h.breaker.replies = []string{cleanBreaker}

		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
		defer cancel()
		return h.runner.runTask(ctx, Task{
			ID: "T1", Title: "Add two integers", Detail: "Sum two ints.",
			Files:    []string{"calc/calc.go"},
			Criteria: []Criterion{{ID: "T1-AC1", Text: "Add(2,3) returns 5."}},
		}, "", nil)
	}

	// Baseline: with a Go toolchain present this task verifies.
	t.Run("toolchain present", func(t *testing.T) {
		res := run(t)
		if res.Status != StatusVerified {
			t.Fatalf("the control case did not verify, so the comparison has no baseline: %s / %s\n%s",
				res.Status, res.Err, describeResults([]TaskResult{res}))
		}
	})

	t.Run("toolchain absent", func(t *testing.T) {
		t.Setenv("PATH", "")
		if commandAvailable("go") {
			t.Fatal("emptying PATH did not hide go — this test cannot measure anything")
		}
		res := run(t)

		if res.Status == StatusVerified {
			t.Fatalf("a Go task on a machine with no Go toolchain reported VERIFIED.\n"+
				"Nothing compiled it, nothing ran it, nothing checked it against the request — the only "+
				"thing behind that badge is a model saying the code looks right.\n%s",
				describeResults([]TaskResult{res}))
		}
		if res.Status != StatusFailed {
			t.Errorf("want the task FAILED so the run stops rather than quietly degrades; got %s", res.Status)
		}
		if !strings.Contains(res.Err, "go") {
			t.Errorf("the failure does not name the missing toolchain, so the user cannot fix it: %q", res.Err)
		}
	})
}

// A refusal must not become a permanent fact about the code.
//
// The asymmetry is deliberate and P2-5 states it: a build error is a fact about
// the CODE and carries across a resume; a refusal is a fact about the MACHINE,
// and the user's next move is to install the thing it named. carriedFailures
// requires Compile.Ran, and a refusal never sets it — so this pins the property
// at the field rather than trusting the sentence.
func TestRefusalIsNotACarriedBuildFailure(t *testing.T) {
	t.Setenv("PATH", "")
	if commandAvailable("go") {
		t.Skip("PATH could not be emptied on this machine")
	}
	g := gateOnFiles(t, goodGoFile())
	if !g.Refused {
		t.Fatalf("expected a refusal with no toolchain: %+v", g)
	}
	if g.Ran {
		t.Error("a refusal set Ran, which is what makes a build failure survive a resume — " +
			"the next run would remember an answer about a machine that may since have changed")
	}
	if g.OK {
		t.Error("a refusal reported OK")
	}
}
