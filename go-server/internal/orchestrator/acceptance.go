// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	gopath "path"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

// The acceptance gate.
//
// Every other check in this package is downstream of the architect. The
// criteria are its words; the verifier grades against those criteria; the blind
// test author writes from those criteria; the breaker attacks the code the
// criteria produced. A plan can be executed perfectly, every task verified, the
// assembled project green — and still not be the thing that was asked for,
// because nothing in that chain ever reads the request.
//
// This does. One test, written from the USER'S OWN WORDS and the finished
// project's public surface, executed against the whole thing. It is the only
// artifact in the run that is not derived from the architect, which is precisely
// what makes it worth having.
//
// It is a report, not a veto over the tasks. The tasks were verified against
// their criteria and that remains true; what this adds is whether those criteria
// added up to the request. When it fails, the run says so at the top rather than
// presenting a wall of green badges over software nobody asked for.

// acceptanceUsageBudget caps how much example test source the acceptance author
// is shown. Generous — the local models here run at 131k context and the whole
// point is that a calling convention is cheap to demonstrate and impossible to
// infer — but bounded, so one enormous table-driven file cannot crowd out three
// small informative ones.
const acceptanceUsageBudget = 24000

// Acceptance is the end-to-end check of the assembled project against the goal.
type Acceptance struct {
	// Ran is false when no test could be written or executed. Unknown, never
	// green: a gate that did not run must not read like one that passed.
	Ran bool `json:"ran"`
	// OK is true when the test written from the goal passed.
	OK bool `json:"ok"`
	// Skipped says why, when Ran is false.
	Skipped string `json:"skipped,omitempty"`
	Command string `json:"command,omitempty"`
	Output  string `json:"output,omitempty"`
	// OnlyGateFailed records that this was the sole failing gate: every task
	// verified, the blind tests passed, and the project's suite is green. It does
	// not soften OK — it tells a reader which of two very different situations
	// they are looking at.
	OnlyGateFailed bool `json:"only_gate_failed,omitempty"`
	// Test is the acceptance test itself, kept so a human can read what the
	// system decided the request meant. That reading is the most interesting
	// output here even when it passes — and when the test is wrong, seeing it is
	// the only way anyone would know.
	Test string `json:"test,omitempty"`
}

// checkAcceptance writes a test from the goal and runs it against the project.
//
// Skipped when there is nothing to test, when tests are disabled, or when
// nothing usable came back. Never fails the run on its own inability: an absent
// check is reported as absent, which is the one thing it must never be confused
// with passing.
func (r *Runner) checkAcceptance(ctx context.Context, goal string, done []TaskResult, suite *SuiteState) *Acceptance {
	if r.cfg.SkipTests || strings.TrimSpace(goal) == "" {
		return nil
	}
	// A cancelled run has nothing to accept. Attempting it anyway would spend a
	// generation to fail and then report "the acceptance test could not be
	// written: context canceled", which reads as a defect in the check rather
	// than as the user having stopped the build.
	if ctx.Err() != nil {
		return nil
	}
	ws := NewWorkspace()
	r.seedWorld(ws, done)
	if ws.Empty() {
		return nil
	}

	// Only what this run built. The acceptance test is about the delivered
	// thing, and on a repository build the surrounding project is context
	// rather than deliverable — showing all of it would bury the request under
	// code that has nothing to do with it.
	var built []GeneratedFile
	for _, res := range done {
		built = append(built, res.Files...)
	}
	if len(built) == 0 {
		return nil
	}
	// Blind specification tests first: written from the criteria without sight of
	// the implementation, and passing. Whatever they show about how the API is
	// driven is the least circular evidence in the run. The coder's own tests
	// back them up where a package produced no usable spec file.
	var spec, own []GeneratedFile
	for _, res := range done {
		for _, a := range res.Attempts {
			spec = append(spec, a.SpecTests...)
		}
		own = append(own, res.Files...)
	}
	usage := UsageExamples(spec, own, acceptanceUsageBudget)

	path, pkg := acceptanceTarget(built)
	if pkg == "" || path == "" {
		return &Acceptance{Skipped: "the project exposes no Go package to test end to end"}
	}

	r.emit(Event{Kind: "acceptance",
		Ask:     "Write one end-to-end test from the ORIGINAL REQUEST — not from the plan's criteria.",
		Message: "checking the finished project against what was actually asked for"})

	ep, err := r.roleEndpoint(backend.RoleTester)
	if err != nil {
		if ep, err = r.roleEndpoint(backend.RoleVerifier); err != nil {
			return &Acceptance{Skipped: "no reviewer endpoint is configured"}
		}
	}

	res, err := r.complete(ctx, "tester", ep, []Message{
		{Role: "system", Content: acceptanceSystem},
		{Role: "user", Content: acceptanceUser(goal, built, usage, pkg, path, r.modulePath())},
	}, CallOptions{
		Temperature: 0.1, MaxTokens: r.cfg.TesterMaxTokens,
		NudgeOnEmpty: "Write the test file now: the path on its own line, then one fenced code block. No analysis.",
	})
	if err != nil {
		return &Acceptance{Skipped: "the acceptance test could not be written: " + err.Error()}
	}

	var tests []GeneratedFile
	for _, f := range ExtractFiles("acceptance", res.Content) {
		if strings.HasSuffix(f.Path, "_test.go") {
			tests = append(tests, f)
		}
	}
	if len(tests) == 0 {
		out := &Acceptance{Skipped: "no acceptance test was produced, so nothing checked the finished project against the request"}
		r.emit(Event{Kind: "acceptance", Message: out.Skipped})
		return out
	}

	probe := NewWorkspace()
	probe.Apply(ws.Files())
	probe.Apply(tests)
	gate := RunWorkspaceTests(ctx, r.cfg.ScratchDir, probe, 10*time.Minute, r.modulePath())

	// The same one-line slip that silenced the blind gate silences this one, and
	// here it costs more: this is the only check in the run that reads the user's
	// own words, so losing it to an unused variable means nothing at all
	// compared the delivered project against the request.
	//
	// Measured on the event bus goal, in the same run: the blind tester wrote
	// `ch declared and not used`, recovered on one re-ask, and the recovered test
	// then caught a real defect. The acceptance author made the IDENTICAL slip
	// four lines apart in its own file and was thrown away, because the recovery
	// had only been wired into one of the two paths.
	if gate.Ran && testFileFailedToCompile(gate.Output, testPaths(tests)) && mechanicalTestError(gate.Output) {
		r.emit(Event{Kind: "acceptance",
			Message: "the acceptance test has a mechanical slip — asking once for a corrected file",
			Detail:  splitLines(gate.Output)})

		if fixed := r.rewriteAcceptance(ctx, goal, built, usage, pkg, path, gate.Output); len(fixed) > 0 {
			retryProbe := NewWorkspace()
			retryProbe.Apply(ws.Files())
			retryProbe.Apply(fixed)
			retry := RunWorkspaceTests(ctx, r.cfg.ScratchDir, retryProbe, 10*time.Minute, r.modulePath())
			if retry.Ran && !testFileFailedToCompile(retry.Output, testPaths(fixed)) {
				r.emit(Event{Kind: "acceptance",
					Message: "the corrected acceptance test compiles — the request will be checked after all"})
				tests, gate = fixed, retry
			}
		}
	}

	out := &Acceptance{Command: gate.Command, Output: gate.Output, Test: tests[0].Content}
	switch {
	case !gate.Ran:
		out.Skipped = "the acceptance test could not be run: " + gate.Skipped
	case testFileFailedToCompile(gate.Output, testPaths(tests)):
		// The test itself is broken. That is not evidence about the project, and
		// it is worth saying loudly: the check the user would care about most is
		// the one that did not happen.
		out.Skipped = "the acceptance test did not compile, so the finished project was never checked against the request"
	default:
		out.Ran = true
		out.OK = gate.OK
	}

	switch {
	case !out.Ran:
		r.emit(Event{Kind: "acceptance", Message: out.Skipped, Detail: splitLines(gate.Output)})
	case out.OK:
		r.emit(Event{Kind: "acceptance", Status: StatusVerified, Ask: gate.Command,
			Message: "the finished project does what was asked, tested end to end",
			Detail:  []string{"this test was written from the request itself, not from the plan's criteria"}})
	default:
		detail := []string{
			"every task may still have met its own criteria — this checks whether those criteria added up to the request",
		}
		// Say when this gate is the ONLY thing that failed.
		//
		// Not a dismissal and not a pass — the badge stays red, because a red
		// badge over software nobody asked for is the whole reason this check
		// exists. But "acceptance failed while every other executed gate passed"
		// is a materially different situation from "acceptance failed and so did
		// the suite", and collapsing both into one message throws away the
		// distinction a reader needs first. Measured on four runs: each time this
		// combination appeared, the acceptance test was misusing the API and the
		// project was correct.
		if allOtherGatesPassed(done, suite) {
			out.OnlyGateFailed = true
			detail = append(detail,
				"NOTE: every other executed gate passed — every task verified, the blind specification tests passed, and the assembled project's own suite is green.",
				"That combination has historically meant the acceptance test misused the API rather than the project being wrong. Read the test above before treating this as a defect.")
		}
		r.emit(Event{Kind: "acceptance", Status: StatusUnverified, Ask: gate.Command,
			Message: "the finished project does NOT do what was asked",
			Detail:  append(detail, splitLines(gate.Output)...)})
	}
	return out
}

// acceptanceTarget chooses where the end-to-end test lives, and which package
// it must declare.
//
// One function returning both, because computing them apart is how they came to
// disagree. The path rule picked cmd/server — genuinely the package importing
// the most others — while the package name came from PackageOf over the whole
// build and said "api". The file landed in a main package declaring package
// api:
//
//	found packages main (main.go) and api (main_acceptance_test.go) in cmd\server
//
// The test itself was fine. It covered the request properly, in several named
// cases, and would very likely have passed. It could not be compiled because of
// where this function put it.
//
// Main packages are skipped outright. An end-to-end test belongs with the
// library it drives, not with the binary that wires it up, and a test in package
// main can only ever be an internal one. Among the rest, the package importing
// the most others is the front door, and putting the test there cannot form a
// cycle — everything it reaches already sits below it.
func acceptanceTarget(files []GeneratedFile) (path string, pkg string) {
	type pkgInfo struct {
		dir   string
		name  string
		files []GeneratedFile
	}
	byDir := map[string]*pkgInfo{}
	for _, f := range files {
		rel := SafeRelPath(f.Path)
		if !strings.HasSuffix(rel, ".go") || strings.HasSuffix(rel, "_test.go") {
			continue
		}
		name := PackageOf([]GeneratedFile{f})
		if name == "" {
			continue
		}
		dir := gopath.Dir(rel)
		if byDir[dir] == nil {
			byDir[dir] = &pkgInfo{dir: dir, name: name}
		}
		byDir[dir].files = append(byDir[dir].files, f)
	}

	best, bestScore := (*pkgInfo)(nil), -1
	for dir, info := range byDir {
		if info.name == "main" {
			continue
		}
		score := 0
		for other := range byDir {
			if other == dir {
				continue
			}
			for _, f := range info.files {
				if strings.Contains(f.Content, "/"+other+"\"") || strings.Contains(f.Content, "\""+other+"\"") {
					score++
					break
				}
			}
		}
		if score > bestScore ||
			(score == bestScore && best != nil && len(strings.Split(dir, "/")) < len(strings.Split(best.dir, "/"))) {
			best, bestScore = info, score
		}
	}
	if best == nil {
		return "", ""
	}
	for _, f := range best.files {
		return strings.TrimSuffix(SafeRelPath(f.Path), ".go") + "_acceptance_test.go", best.name
	}
	return "", ""
}

// allOtherGatesPassed reports whether acceptance is the only failing gate.
//
// Deliberately strict. A nil or non-running suite is unknown, not green, and a
// task whose blind tests never ran was never checked by execution — neither may
// contribute to a claim that everything else passed.
func allOtherGatesPassed(done []TaskResult, suite *SuiteState) bool {
	if suite == nil || !suite.Ran || !suite.OK {
		return false
	}
	if len(done) == 0 {
		return false
	}
	var executed int
	for _, res := range done {
		if res.Status != StatusVerified {
			return false
		}
		if res.Compiled == nil || !*res.Compiled {
			return false
		}
		if res.SpecTested != nil {
			if !*res.SpecTested {
				return false
			}
			executed++
		}
	}
	// At least one task has to have been checked by execution. A run where the
	// blind gate never ran anywhere has no standing to say the code is fine.
	return executed > 0
}

// rewriteAcceptance re-asks for the same test with a compile error corrected.
//
// Narrow on purpose, and gated by mechanicalTestError before it is ever called:
// this exists for an unused variable or a missing comma, never for an author
// that reached for something the project does not expose. That second case is a
// real answer — the surface cannot express part of the request — and recovering
// it would destroy the most useful thing this gate produces.
func (r *Runner) rewriteAcceptance(
	ctx context.Context, goal string, built, usage []GeneratedFile, pkg, path, compileErr string,
) []GeneratedFile {
	ep, err := r.roleEndpoint(backend.RoleTester)
	if err != nil {
		if ep, err = r.roleEndpoint(backend.RoleVerifier); err != nil {
			return nil
		}
	}

	res, err := r.complete(ctx, "tester", ep, []Message{
		{Role: "system", Content: acceptanceSystem},
		{Role: "user", Content: acceptanceUser(goal, built, usage, pkg, path, r.modulePath()) +
			"\n\nYOUR PREVIOUS FILE DID NOT COMPILE:\n" + compileErr +
			"\nReturn the same tests with ONLY that fixed. Change no assertion."},
	}, CallOptions{
		Temperature: 0.1, MaxTokens: r.cfg.TesterMaxTokens,
		NudgeOnEmpty: "Write the corrected file now: the path on its own line, then one fenced code block.",
	})
	if err != nil {
		return nil
	}

	var out []GeneratedFile
	for _, f := range ExtractFiles("acceptance", res.Content) {
		if strings.HasSuffix(f.Path, "_test.go") {
			out = append(out, f)
		}
	}
	return out
}
