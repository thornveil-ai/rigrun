// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

// P2-5. Python was UNGATED: not compiled, not tested, not checked against the
// request — and the run reported its criteria met anyway.
//
// The cause was one word. compileCommands and the python toolchain both spell
// the interpreter "python", and on this machine `python` is not on PATH at all;
// `py`, the launcher every official Windows installer ships, runs Python 3.12.8
// out of C:\Windows. commandAvailable("python") answered false, the gate
// returned Skipped, and every caller reads Skipped as "no opinion, carry on".
// So a model's prose was the only thing standing behind a green badge.
//
// Two halves are needed and both are tested here, because either alone leaves
// the defect standing:
//
//   - GATE IT. resolveInterpreter finds what actually runs here, so
//     `py -3 -m compileall -q .` executes and a syntax error becomes a fact.
//   - REFUSE IT. On a box with no interpreter there is nothing to gate with, and
//     the task is FAILED rather than skipped. Silence is the thing being
//     removed; a machine that cannot judge Python has to say so.

func pyPlan() Plan {
	return Plan{Goal: "one python task", Tasks: []Task{{
		ID: "T1", Title: "adder", Detail: "write add",
		Files:    []string{"calc.py"},
		Criteria: []Criterion{{ID: "T1-AC1", Text: "add(a,b) returns a+b"}},
	}}}
}

func pyFence(path, body string) string {
	return path + "\n" + "```python\n" + body + "```\n"
}

// pyRun executes the one-task Python plan with a coder that returns code and a
// verifier that says every criterion is met.
//
// The verifier is deliberately credulous. That is the point: it stands in for
// the model opinion that was the ONLY thing judging Python before, so anything
// this test observes came from a gate and not from a review.
func pyRun(t *testing.T, code string) (RunResult, []Event) {
	t.Helper()

	coderURL := resumeSrv(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		resumeReply(w, code)
	})
	verifierURL := resumeSrv(t, func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		id := resumeWhichTask(string(b))
		if id == "" {
			id = "T1"
		}
		resumeReply(w, fmt.Sprintf(
			`{"criteria":[{"id":"%s-AC1","met":true,"why":"looks right to me"}],"summary":"ok"}`, id))
	})

	reg := backend.NewRoleRegistry()
	if err := reg.Set(backend.RoleCoder, coderURL, "coder-m"); err != nil {
		t.Fatal(err)
	}
	if err := reg.Set(backend.RoleVerifier, verifierURL, "verifier-m"); err != nil {
		t.Fatal(err)
	}

	runner, err := NewRunner(NewClient(60*time.Second), Config{
		Architect:     Endpoint{BaseURL: verifierURL, Model: "a"},
		Roles:         reg,
		VerifierVotes: 1,
		MaxAttempts:   1,
		SkipBreaker:   true,
		SkipTests:     true,
		SkipUIReview:  true,
		ScratchDir:    t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	var events []Event
	runner.OnEvent = func(e Event) { events = append(events, e) }

	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()
	return runner.RunPlan(ctx, pyPlan(), ""), events
}

func pyCompileAttempt(t *testing.T, res RunResult) (TaskResult, GateResult) {
	t.Helper()
	tr := findResult(t, res.Results, "T1")
	for i := len(tr.Attempts) - 1; i >= 0; i-- {
		if tr.Attempts[i].Compile != nil {
			return tr, *tr.Attempts[i].Compile
		}
	}
	t.Fatalf("T1 recorded no compile gate at all:\n%s", describeResults(res.Results))
	return tr, GateResult{}
}

// TestPythonSyntaxErrorFailsTheTask is the P2-5 verification, verbatim: "A
// Python task with a syntax error fails."
//
// Both directions are asserted in one test on purpose. "Python always fails" is
// as useless as "Python always passes", and only the pair shows the gate is
// reading the code rather than reaching a fixed conclusion.
func TestPythonSyntaxErrorFailsTheTask(t *testing.T) {
	if len(pythonLaunch()) == 0 {
		t.Skip("no python interpreter here; the refusal path is TestPythonWithNoInterpreterIsRefused")
	}

	// --- the good direction: valid Python must reach the verifier -----------
	good, _ := pyRun(t, pyFence("calc.py", "def add(a, b):\n    return a + b\n"))
	goodTR, goodGate := pyCompileAttempt(t, good)
	if !goodGate.Ran {
		t.Fatalf("the compile gate did not run on valid Python — it was %q.\n"+
			"An unrun gate IS the P2-5 defect: nothing is checked and the run reports criteria met.",
			goodGate.Skipped)
	}
	if !goodGate.OK {
		t.Fatalf("valid Python failed the compile gate: %s", goodGate.Output)
	}
	if goodTR.Status != StatusVerified {
		t.Fatalf("valid Python did not verify: %s / %s", goodTR.Status, goodTR.Err)
	}

	// --- the direction the ledger names -------------------------------------
	bad, events := pyRun(t, pyFence("calc.py", "def add(a b):\n    return a + b\n"))
	badTR, badGate := pyCompileAttempt(t, bad)

	if !badGate.Ran {
		t.Fatalf("the compile gate did not run on BROKEN Python — it was %q.\n"+
			"This is the whole item: the interpreter is present, the gate looked for the wrong "+
			"name, found nothing, and waved the task through.", badGate.Skipped)
	}
	if badGate.OK {
		t.Fatalf("a Python file with a syntax error passed the compile gate.\ncommand: %s\noutput: %s",
			badGate.Command, badGate.Output)
	}
	if !strings.Contains(badGate.Output, "SyntaxError") {
		t.Errorf("the gate failed the task without the interpreter's own reason in it.\n"+
			"The compiler's exact words are what the coder is handed to fix; a verdict with no "+
			"message is a revision prompt with nothing in it.\ngot: %s", badGate.Output)
	}
	if badTR.Status == StatusVerified {
		t.Fatalf("a Python task whose code does not parse reported VERIFIED.\n%s",
			describeResults(bad.Results))
	}
	if badTR.Compiled == nil || *badTR.Compiled {
		t.Errorf("the task did not record that it failed to build: compiled=%v", badTR.Compiled)
	}

	// The user has to be TOLD, not merely have the badge withheld.
	var said bool
	for _, e := range events {
		if e.Kind == "compile" && strings.Contains(e.Message+strings.Join(e.Detail, "\n"), "SyntaxError") {
			said = true
		}
	}
	if !said {
		t.Errorf("no event carried the syntax error to the user; events were:\n%s", describeEvents(events))
	}
}

// TestPythonWithNoInterpreterIsRefused is the other half: a machine that cannot
// judge Python must SAY SO rather than skip.
//
// The resolver's answer is cached behind a sync.Once, so the cache is primed and
// then emptied for the duration of this test. That is white-box, and it is the
// only way to reach the branch from the kind of box the fix was written on —
// which is precisely where a "works on my machine" version of this bug would
// survive untested.
func TestPythonWithNoInterpreterIsRefused(t *testing.T) {
	pythonLaunch() // prime the Once, so the swap below is what callers observe
	restore := pythonLaunchOnce.argv
	pythonLaunchOnce.argv = nil
	t.Cleanup(func() { pythonLaunchOnce.argv = restore })

	// Perfectly good Python. Nothing is wrong with this code; what is wrong is
	// that this machine cannot say so, and must not pretend otherwise.
	res, events := pyRun(t, pyFence("calc.py", "def add(a, b):\n    return a + b\n"))
	tr := findResult(t, res.Results, "T1")

	if tr.Status == StatusVerified {
		t.Fatalf("a Python task on a machine with no interpreter reported VERIFIED.\n"+
			"Nothing compiled it, nothing ran it, nothing checked it against the request — the "+
			"only thing behind that badge is a model saying the code looks right.\n%s",
			describeResults(res.Results))
	}
	if tr.Status != StatusFailed {
		t.Errorf("want the task FAILED so the run stops rather than quietly degrades; got %s", tr.Status)
	}
	if !strings.Contains(strings.ToLower(tr.Err), "interpreter") {
		t.Errorf("the failure does not name what is missing, so the user cannot fix it: %q", tr.Err)
	}

	var told bool
	for _, e := range events {
		if strings.Contains(strings.ToLower(e.Message+strings.Join(e.Detail, "\n")), "interpreter") {
			told = true
		}
	}
	if !told {
		t.Errorf("the refusal was never emitted; events were:\n%s", describeEvents(events))
	}
}

// TestPythonInterpreterIsResolvedNotAssumed pins the seam itself.
//
// The failure it guards is narrow and was the entire bug: an argv holds a
// SPELLING of an interpreter, and something has to turn that into the one this
// machine actually has.
func TestPythonInterpreterIsResolvedNotAssumed(t *testing.T) {
	if len(pythonLaunch()) == 0 {
		t.Skip("no python interpreter on this machine")
	}
	got, ok := resolveInterpreter([]string{"python", "-m", "compileall", "-q", "."})
	if !ok {
		t.Fatal("resolveInterpreter refused despite pythonLaunch finding an interpreter")
	}
	if !commandAvailable(got[0]) {
		t.Fatalf("resolved to %q, which is not on PATH", got[0])
	}
	// Only the interpreter is replaced; the arguments after it are the
	// allowlist's and must arrive in the same order, unchanged.
	if tail := strings.Join(got[len(got)-4:], " "); tail != "-m compileall -q ." {
		t.Errorf("resolution mangled the arguments: %v", got)
	}
	// Everything else passes through untouched; only the interpreter is ours to
	// decide.
	if out, ok := resolveInterpreter([]string{"go", "vet", "./..."}); !ok ||
		strings.Join(out, " ") != "go vet ./..." {
		t.Errorf("a non-interpreter argv was rewritten: %v (ok=%v)", out, ok)
	}
}

func describeEvents(events []Event) string {
	var b strings.Builder
	for _, e := range events {
		fmt.Fprintf(&b, "  [%s] %s | %s\n", e.Kind, e.Message, strings.Join(e.Detail, " ~ "))
	}
	return b.String()
}
