// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

// Confirming the breaker.
//
// The breaker is the last gate in the chain and the only one with nothing
// mechanical behind it. The compiler is a fact. The blind tests are a fact. The
// verifier is an opinion, but a bounded one — it answers a fixed question per
// criterion. The breaker is an adversarial model asked to find something wrong,
// and a model asked that question always answers it.
//
// The cost is not theoretical. On a live run a lexer had compiled, passed the
// tests written blind against its specification, and met three of three
// criteria; one "high severity" finding sent it round again, and the retry came
// back empty. That finding was never checked against the code it described.
//
// But the breaker does not report a feeling. It reports an INPUT, an EXPECTED
// and an ACTUAL — a concrete, executable claim. So it gets executed: a test is
// written from the claim alone and run against the implementation. If it fails,
// the finding is real and the coder gets a failing test instead of a paragraph.
// If it passes, the claim did not reproduce and the task is not sent round again
// for it.
//
// This turns the weakest gate in the system into the same kind of evidence as
// the strongest one, and it uses the breaker's own words to do it.

// AttackVerdict is what execution said about one finding.
type AttackVerdict struct {
	Attack Attack `json:"attack"`
	// Reproduced is true when a test built from the claim actually failed.
	Reproduced bool `json:"reproduced"`
	// Checked is false when no test could be produced or run. Then Reproduced
	// means nothing, and the finding is neither confirmed nor refuted.
	Checked bool `json:"checked"`
	// Output is the test output, which is what the coder should see.
	Output string `json:"output,omitempty"`
}

// confirmAttacks executes the breaker's high-severity claims.
//
// Returns two lists: findings that REPRODUCED, and findings nothing could
// execute. Findings that ran and did not reproduce appear in neither — a claim
// that an input produces the wrong answer, tested on that exact input and
// producing the right one, is refuted.
//
// The split matters because only the first list may block a task.
//
// Unchecked findings were originally treated as blocking, on the reasoning that
// a claim nothing could test is not a claim that was disproved. That is true and
// it was still wrong. Measured on one run: T4 compiled, passed the tests written
// blind against its specification, had two of its three findings refuted by
// execution — and was marked UNVERIFIED by the third, which was never executed
// at all because the confirmation budget stops at two. A cost-control constant
// decided a correctness verdict.
//
// T7 lost its badge the same way, to a finding whose test would not build.
//
// So an unexamined opinion no longer outranks two passed mechanical gates. It is
// recorded, shown, and handed to the coder on any retry another gate triggers —
// it simply does not get a veto it never earned.
func (r *Runner) confirmAttacks(
	ctx context.Context, task Task, ws *Workspace, owned map[string]bool,
	attempt int, attacks []Attack,
) (reproducedOut, unexaminedOut []Attack, operable bool) {
	if len(attacks) == 0 || r.cfg.SkipTests {
		// The gate itself is unavailable, which is a different thing from a
		// claim that could not be tested.
		//
		// The distinction decides whether an unexamined finding blocks. With
		// execution WORKING, a claim it could not pin down is weak evidence
		// against code that already compiled and passed blind tests. With
		// execution switched off entirely, treating findings as harmless would
		// not make the breaker evidence-based — it would delete it, and a run
		// with -SkipTests would quietly lose its adversarial gate as well.
		return nil, attacks, false
	}

	mine := ws.Owned(owned)
	pkg := PackageOf(mine)
	path := attackTestPath(mine)
	if pkg == "" || path == "" {
		// Nothing here can host a test, so the gate never ran.
		return nil, attacks, false
	}

	// Three at most, and now purely a cost decision — which is what it should
	// always have been. While an unexecuted finding could still fail a task, this
	// constant was silently deciding verdicts: raise it and a task passes, lower
	// it and the same task does not.
	const maxConfirm = 3
	var reproduced, unexamined []Attack

	for i, a := range attacks {
		if i >= maxConfirm {
			// Said out loud rather than silently truncated: a finding that was
			// never checked must not be indistinguishable from one that was.
			r.emit(Event{Kind: "breaker", TaskID: task.ID, Attempt: attempt,
				Message: fmt.Sprintf("%d further finding(s) were not executed — recorded as unconfirmed claims, not counted against this task",
					len(attacks)-maxConfirm)})
			unexamined = append(unexamined, attacks[i:]...)
			break
		}

		v := r.confirmOne(ctx, task, ws, mine, pkg, path, attempt, a, "breaker")
		switch {
		case !v.Checked:
			// Unexamined: recorded and shown, never a veto. The coder is told to
			// CHECK it rather than to assume it.
			unexamined = append(unexamined, a)
		case v.Reproduced:
			// The test output travels with the finding. A failing test is a far
			// better revision signal than the prose that predicted it, and it is
			// also the only thing that distinguishes this from an allegation.
			confirmed := a
			confirmed.Evidence = v.Output
			reproduced = append(reproduced, confirmed)
		}
	}
	return reproduced, unexamined, true
}

// confirmOne writes and runs a test for a single claim.
func (r *Runner) confirmOne(
	ctx context.Context, task Task, ws *Workspace, mine []GeneratedFile,
	pkg, path string, attempt int, a Attack, kind string,
) AttackVerdict {
	// Announced before it happens. The point of the live trace is that a person
	// can watch the machine reason, and a minute of silence while a test is
	// written and a suite is run reads as a stall.
	r.emit(Event{Kind: kind, TaskID: task.ID, Attempt: attempt,
		Ask:     "Turn this claim into a test and run it against the code.",
		Message: "executing a claim: " + attackLine(a)})

	tests := r.writeAttackTest(ctx, task, mine, pkg, path, attempt, a)
	if len(tests) == 0 {
		r.emit(Event{Kind: kind, TaskID: task.ID, Attempt: attempt,
			Message: "could not turn a finding into a test — kept as an unconfirmed claim",
			Detail:  []string{attackLine(a)}})
		return AttackVerdict{Attack: a}
	}

	probe := NewWorkspace()
	probe.Apply(ws.Files())
	probe.Apply(tests)
	gate := RunWorkspaceTests(ctx, r.cfg.ScratchDir, probe, 150*time.Second, r.modulePath())

	if !gate.Ran || testFileFailedToCompile(gate.Output, testPaths(tests)) {
		// The third site that needs the mechanical retry, found the moment the
		// gate started working at all.
		//
		// The first attack test this system ever managed to write failed on
		// `entryA.value undefined (type *list.Element has no field or method
		// value, but does have Value)` — a capitalisation slip the compiler had
		// already corrected in the same sentence. Without a retry that claim is
		// filed unconfirmed, and an unconfirmed claim can block a task outright
		// when nothing else vouches for the code. Losing a verdict to a
		// lower-case v is not a judgement about the software.
		if mechanicalTestError(gate.Output) {
			r.emit(Event{Kind: kind, TaskID: task.ID, Attempt: attempt,
				Message: "the test for this claim has a mechanical slip — asking once for a corrected file",
				Detail:  splitLines(gate.Output)})

			if fixed := r.rewriteAttackTest(ctx, task, mine, pkg, path, attempt, a, gate.Output); len(fixed) > 0 {
				retryProbe := NewWorkspace()
				retryProbe.Apply(ws.Files())
				retryProbe.Apply(fixed)
				retryGate := RunWorkspaceTests(ctx, r.cfg.ScratchDir, retryProbe, 150*time.Second, r.modulePath())
				if retryGate.Ran && !testFileFailedToCompile(retryGate.Output, testPaths(fixed)) {
					r.emit(Event{Kind: kind, TaskID: task.ID, Attempt: attempt,
						Message: "the corrected test builds — this claim will be judged by execution after all"})
					gate = retryGate
					goto judged
				}
			}
		}

		// A claim whose test will not build has not been disproved. It is also
		// weak evidence that the claim was coherent, which is worth saying.
		r.emit(Event{Kind: kind, TaskID: task.ID, Attempt: attempt,
			Message: "a finding's test would not build — kept as an unconfirmed claim",
			Detail:  append([]string{attackLine(a)}, splitLines(gate.Output)...)})
		return AttackVerdict{Attack: a, Output: gate.Output}
	}

judged:

	if gate.OK {
		r.emit(Event{Kind: kind, TaskID: task.ID, Attempt: attempt,
			Status:  StatusVerified,
			Ask:     gate.Command,
			Message: "a finding did NOT reproduce when executed — discarded",
			Detail: []string{attackLine(a),
				"the claim was run against the implementation on exactly the input it names, and the code did what the claim says it should"}})
		return AttackVerdict{Attack: a, Checked: true}
	}

	r.emit(Event{Kind: kind, TaskID: task.ID, Attempt: attempt,
		Status:  StatusUnverified,
		Ask:     gate.Command,
		Message: "a finding REPRODUCED — this is a real defect, not an opinion",
		Detail:  append([]string{attackLine(a)}, splitLines(gate.Output)...)})
	return AttackVerdict{Attack: a, Checked: true, Reproduced: true, Output: gate.Output}
}

// attackLine renders a finding as one readable line.
func attackLine(a Attack) string {
	return fmt.Sprintf("%s: %s → expected %s, got %s", a.Severity, a.Input, a.Expected, a.Actual)
}

// attackTestPath is where a confirmation test is written.
//
// Its own name, distinct from the specification file, because both may exist in
// the package at once and a collision would fail the build and be reported as
// though the code were at fault.
func attackTestPath(files []GeneratedFile) string {
	for _, f := range files {
		if strings.HasSuffix(f.Path, ".go") && !strings.HasSuffix(f.Path, "_test.go") {
			return strings.TrimSuffix(f.Path, ".go") + "_attack_test.go"
		}
	}
	return ""
}

// writeAttackTest asks for a test that reproduces one claim, and nothing else.
//
// The author is the same blind role that writes the specification tests, shown
// the same API surface with bodies removed. It must stay blind for the same
// reason: a test written by something that can read the implementation will be
// written around the implementation, and this test exists precisely to find out
// whether the implementation is wrong.
//
// The instruction is narrow on purpose. A test that also checks three other
// things fails for reasons that have nothing to do with the claim, and a
// confirmation that cannot distinguish those is not a confirmation.
// attackTestMaxTokens bounds one test for one claim.
//
// Sized to the artifact — a single test function — rather than to a model's
// window. Tying a budget to the largest number in the config is what produced a
// request no endpoint in the stack could serve.
const attackTestMaxTokens = 16000

func (r *Runner) writeAttackTest(
	ctx context.Context, task Task, mine []GeneratedFile, pkg, path string, attempt int, a Attack,
) []GeneratedFile {
	ep, err := r.roleEndpoint(backend.RoleTester)
	if err != nil {
		if ep, err = r.roleEndpoint(backend.RoleVerifier); err != nil {
			return nil
		}
	}

	res, err := r.complete(ctx, "tester", ep, []Message{
		{Role: "system", Content: attackTestSystem},
		{Role: "user", Content: attackTestUser(task, mine, pkg, path, a, r.modulePath())},
	}, CallOptions{
		// A single test for a single claim. The specification author gets a
		// coder-sized budget because it writes a whole file of cases; this one
		// writes a function, and a ceiling ten times what it needs is an
		// invitation to a reasoning model to spend it on deliberation.
		//
		// This said exactly that and then passed BreakerMaxTokens — 200000 —
		// which is not merely oversized. This call runs on the TESTER endpoint,
		// whose model serves a 131072 window, so every request was rejected
		// outright:
		//
		//	max_tokens=200000 cannot be greater than max_model_len=131072
		//
		// The error was swallowed by a bare `return nil` below, the caller said
		// "could not turn a finding into a test", and the run concluded "no
		// finding reproduced" — which reads as the code having withstood attack
		// when it means the attack never ran. Every breaker finding in every run
		// was unexecutable, on normal 615-token reports as much as on runaways.
		Temperature: 0.1, MaxTokens: attackTestMaxTokens,
		TaskID: task.ID, Attempt: attempt,
		NudgeOnEmpty: "Write the test file now: the path on its own line, then one fenced code block. No analysis.",
	})
	if err != nil {
		// Never silent. A gate that cannot run must say why: this one failed for
		// weeks behind a message that named the symptom and not the cause.
		r.emit(Event{Kind: "breaker", TaskID: task.ID, Attempt: attempt,
			Message: "the test for this claim could not be written: " + err.Error()})
		return nil
	}

	var tests []GeneratedFile
	for _, f := range ExtractFiles(task.ID, res.Content) {
		if strings.HasSuffix(f.Path, "_test.go") {
			tests = append(tests, f)
		}
	}
	return tests
}

// refuteVerdict runs the concrete cases behind not-met verdicts and returns the
// criterion ids whose stated failure did not reproduce.
//
// Only criteria the verifier described as a specific input and output are
// checkable at all, and only a test that BUILDS and PASSES refutes one. Every
// other outcome leaves the verdict untouched: this exists to overturn a
// judgement execution contradicts, never to quietly soften one.
func (r *Runner) refuteVerdict(
	ctx context.Context, task Task, ws *Workspace, owned map[string]bool,
	attempt int, verdict Verdict,
) map[string]bool {
	if r.cfg.SkipTests {
		return nil
	}
	var claims []Attack
	for _, c := range verdict.Criteria {
		if a, ok := c.Claim(); ok {
			claims = append(claims, a)
		}
	}
	if len(claims) == 0 {
		return nil
	}
	// The same ceiling as the breaker's, for the same reason: each check is a
	// generation plus a suite run, and a task with five failing criteria on
	// three attempts would spend fifteen of each proving what the next coder
	// attempt is about to change anyway. Two is where the value is — a task
	// failing on one or two criteria is the one worth not sending back.
	if len(claims) > 2 {
		r.emit(Event{Kind: "verifier", TaskID: task.ID, Attempt: attempt,
			Message: fmt.Sprintf("%d not-met verdicts were not executed — they stand as the reviewer gave them",
				len(claims)-2)})
		claims = claims[:2]
	}

	mine := ws.Owned(owned)
	pkg, path := PackageOf(mine), attackTestPath(mine)
	if pkg == "" || path == "" {
		return nil
	}

	refuted := map[string]bool{}
	for _, a := range claims {
		v := r.confirmOne(ctx, task, ws, mine, pkg, path, attempt, a, "verifier")
		if v.Checked && !v.Reproduced {
			refuted[a.Criterion] = true
			r.emit(Event{Kind: "verifier", TaskID: task.ID, Attempt: attempt,
				Status:  StatusVerified,
				Message: fmt.Sprintf("%s was marked NOT MET, but the failure did not reproduce when executed — restored to met", a.Criterion),
				Detail:  []string{attackLine(a)}})
		}
	}
	return refuted
}

// applyRefutations returns the verdict with refuted criteria marked met.
//
// The original reasoning is kept and annotated rather than replaced. A trace
// that silently shows "met" where a reviewer said otherwise hides a
// disagreement the reader is entitled to see — and the whole value here is that
// something settled it with evidence.
func applyRefutations(v Verdict, refuted map[string]bool) Verdict {
	out := Verdict{Summary: v.Summary, Criteria: make([]CriterionVerdict, 0, len(v.Criteria))}
	for _, c := range v.Criteria {
		if refuted[c.ID] {
			c.Met = true
			c.Why = "the reviewer said: " + c.Why +
				" — this was executed on the input it names and the code produced the expected result, so the objection is refuted"
		}
		out.Criteria = append(out.Criteria, c)
	}
	return out
}

// rewriteAttackTest re-asks for the same claim's test with a compile slip fixed.
//
// Gated by mechanicalTestError before it is ever called, so this never rewrites
// a test that failed because the claim referenced something the code does not
// have. That case is real information about the claim, and recovering it would
// turn an incoherent finding into a plausible-looking one.
func (r *Runner) rewriteAttackTest(
	ctx context.Context, task Task, mine []GeneratedFile, pkg, path string, attempt int, a Attack, compileErr string,
) []GeneratedFile {
	ep, err := r.roleEndpoint(backend.RoleTester)
	if err != nil {
		if ep, err = r.roleEndpoint(backend.RoleVerifier); err != nil {
			return nil
		}
	}

	res, err := r.complete(ctx, "tester", ep, []Message{
		{Role: "system", Content: attackTestSystem},
		{Role: "user", Content: attackTestUser(task, mine, pkg, path, a, r.modulePath()) +
			"\n\nYOUR PREVIOUS FILE DID NOT COMPILE:\n" + compileErr +
			"\nReturn the same test with ONLY that fixed. Change nothing it asserts."},
	}, CallOptions{
		Temperature: 0.1, MaxTokens: attackTestMaxTokens,
		TaskID: task.ID, Attempt: attempt,
		NudgeOnEmpty: "Write the corrected test now: the path on its own line, then one fenced code block.",
	})
	if err != nil {
		return nil
	}

	var out []GeneratedFile
	for _, f := range ExtractFiles(task.ID, res.Content) {
		if strings.HasSuffix(f.Path, "_test.go") {
			out = append(out, f)
		}
	}
	return out
}
