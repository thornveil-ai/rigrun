// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"sort"
	"strings"
	"time"
)

// The whole-project suite.
//
// Every gate before this one judges a task against its own dependencies. That
// is the right scope for deciding whether the task did what it was asked, and
// it is structurally blind to the failure that matters most at the end: a later
// task changing something an earlier one relied on.
//
// Nothing in the per-task loop can see that. T1 is verified, correctly, against
// the project as it stood when T1 ran. T6 lands two waves later, alters a shared
// type, and T1's tests now fail — but T1 already finished, its badge is already
// green, and no gate ever looks at it again. The run reports 5/8 verified over a
// project that does not pass its own tests.
//
// So the project is tested as a whole after every wave, and what that produces
// is a run-level fact rather than a task-level one: the tasks were each verified
// at the time they ran, and that remains true. What is no longer true is that
// the assembled thing works.

// SuiteState is the whole-project test result at the end of a run.
type SuiteState struct {
	// Ran is false when no toolchain could run the project's tests. Nil-safe
	// consumers must treat that as unknown, never as green.
	Ran bool `json:"ran"`
	// OK is true when the assembled project passes every test it carries.
	OK      bool   `json:"ok"`
	Command string `json:"command,omitempty"`
	Output  string `json:"output,omitempty"`
	// Regressions names test files that passed after an earlier wave and fail
	// now. These are the ones no task-level gate can attribute, because the task
	// that owns the failing test finished before the code that broke it existed.
	Regressions []string `json:"regressions,omitempty"`
}

// suiteWatch runs the project's tests between waves and remembers what was
// already failing, so a NEW failure can be told from a standing one.
//
// The distinction is the whole value. A project with one red package from wave
// one will report that package red after every subsequent wave, and treating
// each of those as a fresh regression would bury the one report that means
// something under four that do not.
type suiteWatch struct {
	failing map[string]bool
	last    SuiteState
	ran     bool
}

func newSuiteWatch() *suiteWatch { return &suiteWatch{failing: map[string]bool{}} }

// observe records a suite run and returns the test files that newly broke.
func (s *suiteWatch) observe(gate TestGate) []string {
	state := SuiteState{Ran: gate.Ran, OK: gate.OK, Command: gate.Command, Output: gate.Output}
	if !gate.Ran {
		// Unknown, not green. Left exactly as it was: a wave where the toolchain
		// could not run says nothing about the wave before it.
		s.last = state
		return nil
	}

	now := failingTestFiles(gate.Output)
	var fresh []string
	for f := range now {
		if !s.failing[f] && s.ran {
			fresh = append(fresh, f)
		}
	}
	sort.Strings(fresh)

	s.failing = now
	s.ran = true
	state.Regressions = fresh
	s.last = state
	return fresh
}

// state returns the latest observation.
func (s *suiteWatch) state() SuiteState { return s.last }

// failingTestFiles is the set of test files named in a failing test run.
func failingTestFiles(output string) map[string]bool {
	out := map[string]bool{}
	for _, m := range goTestFailureRe.FindAllStringSubmatch(output, -1) {
		named := strings.ReplaceAll(m[1], `\`, "/")
		if i := strings.LastIndex(named, "/"); i >= 0 {
			named = named[i+1:]
		}
		if named != "" {
			out[named] = true
		}
	}
	return out
}

// runProjectSuite assembles everything built so far and runs its tests.
//
// Ten minutes, not the per-task 150 seconds: this is the whole project, and a
// timeout that fits one package would report a large healthy suite as unknown —
// which is the one answer that must never be produced by impatience.
func (r *Runner) runProjectSuite(ctx context.Context, done []TaskResult) TestGate {
	ws := NewWorkspace()
	r.seedWorld(ws, done)
	if ws.Empty() {
		return TestGate{Skipped: "nothing built yet"}
	}
	return RunWorkspaceTests(ctx, r.cfg.ScratchDir, ws, 10*time.Minute, r.modulePath())
}

// checkProjectSuite runs the suite, reports it, and returns what newly broke.
func (r *Runner) checkProjectSuite(ctx context.Context, watch *suiteWatch, done []TaskResult) {
	if r.cfg.SkipTests || r.cfg.SkipCompileGate {
		return
	}
	gate := r.runProjectSuite(ctx, done)
	fresh := watch.observe(gate)

	switch {
	case !gate.Ran:
		r.emit(Event{Kind: "suite",
			Message: "the project's own tests could not be run: " + gate.Skipped})
	case gate.OK:
		r.emit(Event{Kind: "suite", Status: StatusVerified, Ask: gate.Command,
			Message: "the assembled project passes its own tests"})
	case len(fresh) > 0:
		// Named as a regression rather than a failure, because the distinction
		// changes what someone does about it. A standing failure is work not
		// finished; this is work that WAS finished and is now broken by
		// something that landed after it, which no task-level result can say.
		r.emit(Event{Kind: "suite", Status: StatusUnverified, Ask: gate.Command,
			Message: "REGRESSION: tests that passed earlier now fail — " + strings.Join(fresh, ", "),
			Detail:  splitLines(gate.Output)})
	default:
		r.emit(Event{Kind: "suite", Status: StatusUnverified, Ask: gate.Command,
			Message: "the assembled project does not pass its own tests",
			Detail:  splitLines(gate.Output)})
	}
}
