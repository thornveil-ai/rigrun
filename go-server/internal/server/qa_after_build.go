// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"os"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/orchestrator"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// Run the interface QA pass at the end of every build, and attach the report.
//
// FINISH.md P4-1: the flywheel.
//
// Everything needed for this already existed and none of it happened. The pass
// ran, the app could start one, builds produced reports — and nobody asked. So
// the only gate that looks at what a user actually touches was the one that ran
// least, which is backwards: a build can pass its compile gate, its suite and
// its acceptance check while leaving a control that renders and does nothing,
// and the three gates that did run are precisely the three that cannot see it.
//
// Two constraints shape this, and they pull in opposite directions.
//
// A QA pass takes minutes — a browser crawl over sixteen screens, then a vision
// call per screenshot — so it must not sit in front of anything a person is
// waiting for. That rules out running it before the build reports done: an
// engineer would wait twenty minutes to see code that was ready in three.
//
// And a build that finishes with no mention of QA reads as a build with nothing
// to report. That is the same defect as a screenshot labelled with a state it
// was not in: absence that looks like a clean result. So the field is written
// the instant the build finishes, saying "pending", and is never empty while
// something is still owed.
//
// The result: the build completes and the code is available immediately, the
// record says a pass is running, and the report lands on the same record when
// it is done. Nobody asks for it, and nobody waits for it.

// qaAfterBuildDisabled reports whether the operator has turned the pass off.
//
// Off is a legitimate choice — a QA pass is twenty minutes of a GPU three roles
// are already sharing, and on a box mid-training that is not free. What is not
// legitimate is turning it off invisibly, so the reason is written onto the
// build exactly like any other reason a pass did not run.
func qaAfterBuildDisabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("RIGRUN_QA_AFTER_BUILD"))) {
	case "0", "false", "off", "no":
		return true
	}
	return false
}

// noteQAPending marks a finished build as owing a QA pass, or says why it does
// not owe one.
//
// Called synchronously as the build finishes, before anything can read the
// record. A gap here — even a second — is a window in which a build looks
// complete and silent, and "complete and silent" is the reading this whole
// mechanism exists to make impossible.
func (s *Server) noteQAPending(run orchestrator.StoredRun) *orchestrator.QAPass {
	if s.buildStore == nil {
		return nil
	}

	skip := func(reason string) *orchestrator.QAPass {
		qa := &orchestrator.QAPass{State: "skipped", Ran: false, Skipped: reason}
		s.buildStore.SetQA(run.ID, qa)
		return qa
	}

	// A build that did not finish its own work is not a subject for an
	// interface review. Measuring the screens of a half-applied change would
	// produce findings about a state that will never exist, and spend twenty
	// minutes of GPU doing it. Recorded, not silent: the next question anybody
	// asks is "so was the UI checked or not", and the record answers it.
	if run.State != orchestrator.RunCompleted {
		return skip("the build did not complete, so its interface was not reviewed")
	}
	if qaAfterBuildDisabled() {
		return skip("turned off by RIGRUN_QA_AFTER_BUILD — the interface was NOT reviewed")
	}
	if err := sandbox.AuthorizeHostExecutionInContext(context.Background()); err != nil {
		return skip(err.Error())
	}
	if err := qaPreflight(run.RepoRoot); err != nil {
		return skip(err.Error())
	}

	qa := &orchestrator.QAPass{State: "pending", Ran: false, Skipped: "queued, not yet run"}
	s.buildStore.SetQA(run.ID, qa)
	return qa
}

// runQAForBuild executes the pass and attaches the result to the build.
//
// Runs in its own goroutine with context.Background, for the same reason the
// build does: it must outlive the request, the tab and the window. A pass
// cancelled because somebody closed a view is a pass that produces nothing and
// says nothing.
func (s *Server) runQAForBuild(buildID, repoRoot string) {
	if s.buildStore == nil {
		return
	}
	started := time.Now()
	if err := sandbox.AuthorizeHostExecutionInContext(context.Background()); err != nil {
		s.buildStore.SetQA(buildID, &orchestrator.QAPass{
			State:     "skipped",
			Ran:       false,
			Skipped:   err.Error(),
			StartedAt: started,
			EndedAt:   time.Now(),
		})
		return
	}

	run := newQARun(repoRoot)
	s.qaRuns.put(run)
	s.buildStore.SetQA(buildID, &orchestrator.QAPass{
		State:     "running",
		Ran:       false,
		Skipped:   "the pass is still running",
		RunID:     run.ID,
		StartedAt: started,
	})

	s.executeQARun(context.Background(), run.ID, repoRoot)

	final, ok := s.qaRuns.get(run.ID)
	if !ok {
		// Cannot happen through any path that exists today, and it is still
		// written down rather than assumed: a missing record is not a clean
		// pass, and the one thing this must never do is leave the build saying
		// "running" forever or, worse, "ran".
		s.buildStore.SetQA(buildID, &orchestrator.QAPass{
			State:     "failed",
			Ran:       false,
			Skipped:   "the QA run disappeared before its result could be read",
			RunID:     run.ID,
			StartedAt: started,
			EndedAt:   time.Now(),
		})
		return
	}

	qa := &orchestrator.QAPass{
		RunID:     final.ID,
		Report:    final.Report,
		StartedAt: started,
		EndedAt:   time.Now(),
	}
	for _, p := range final.Phases {
		out := ""
		// The tail of a step's output is where the answer is when it failed,
		// and noise when it did not.
		if !p.OK {
			out = p.Output
		}
		qa.Phases = append(qa.Phases, orchestrator.QAPhaseResult{
			Name: p.Name, Explains: p.Explains, OK: p.OK, Done: p.Done, Output: out,
		})
	}

	switch {
	case final.State == "completed" && final.Report != "":
		qa.State = "ran"
		qa.Ran = true
	case final.State == "completed":
		// Every step exited zero and no report exists. Not a pass: something
		// between the crawl and the writer produced nothing, and calling that
		// "ran" would attach an empty result to a green build.
		qa.State = "failed"
		qa.Skipped = "every step finished but no report was written"
	default:
		qa.State = "failed"
		qa.Skipped = "the " + firstFailedPhase(final) + " step failed — the interface was NOT reviewed"
	}
	s.buildStore.SetQA(buildID, qa)
}

// firstFailedPhase names the step that stopped the pass.
//
// "QA failed" sends somebody to read four screens of Playwright output. "the
// capture step failed" sends them to the right one.
func firstFailedPhase(run QARun) string {
	for _, p := range run.Phases {
		if p.Done && !p.OK {
			return p.Name
		}
	}
	for _, p := range run.Phases {
		if !p.Done {
			return p.Name + " (never finished)"
		}
	}
	return "unknown"
}

// qaAfterBuild is the whole hook, in the shape a build's goroutine can call.
//
// Marks the record, then runs the pass in the background if there is one to
// run. The caller does not wait, and does not have to know which of those
// happened.
func (s *Server) qaAfterBuild(run orchestrator.StoredRun) {
	qa := s.noteQAPending(run)
	if qa == nil || qa.State != "pending" {
		return
	}
	go s.runQAForBuild(run.ID, run.RepoRoot)
}
