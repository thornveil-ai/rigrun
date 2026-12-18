// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/orchestrator"
)

// FINISH.md P4-1, end to end: a build finishes and the report is on the record.
//
// Real npm, real child processes, real files on disk. The project is a stand-in
// — its three QA scripts are one-liners rather than a browser crawl — but every
// join this item is actually about is the real one: the build goroutine calling
// the hook, npm running each phase in order, the report being read off disk, and
// the finished markdown landing on the build a client will fetch. Those joins
// are where this kind of feature dies. A fully-built pass with nothing calling
// it is the defect this repository produces most often, and it is invisible to
// any test that mocks the call.
//
// The pass itself is exercised for real elsewhere: the capture spec and
// tools/qa/qa-review.mjs run against the desktop app and write
// qa-reports/frontend-qa.md.

// stubQAProject writes a project whose QA scripts really run and really produce
// a report.
func stubQAProject(t *testing.T, report string, failPhase string) string {
	t.Helper()
	dir := t.TempDir()

	scripts := map[string]string{}
	for _, p := range qaPhases {
		switch {
		case p.name == failPhase:
			scripts[p.script] = `node -e "console.log('boom: this step could not run'); process.exit(3)"`
		case p.name == "review" && report != "":
			// The last phase writes the report, exactly as qa-review.mjs does.
			scripts[p.script] = `node -e "` +
				`const fs=require('fs'),path=require('path');` +
				`fs.mkdirSync('qa-reports',{recursive:true});` +
				`fs.writeFileSync(path.join('qa-reports','frontend-qa.md'), process.env.QA_STUB_REPORT)"`
		default:
			scripts[p.script] = `node -e "console.log('` + p.name + ` ok')"`
		}
	}
	pkg, err := json.Marshal(map[string]any{"name": "stub", "private": true, "scripts": scripts})
	if err != nil {
		t.Fatalf("marshal package.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "package.json"), pkg, 0o600); err != nil {
		t.Fatalf("write package.json: %v", err)
	}
	return dir
}

func requireNPM(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("npm"); err != nil {
		t.Skip("npm is not on PATH")
	}
}

func TestABuildEndsWithItsQAReportAttached(t *testing.T) {
	requireNPM(t)
	const report = "# RigRun frontend QA\n\n16 of 16 planned screens were observed.\n"
	t.Setenv("QA_STUB_REPORT", report)

	s := qaTestServer(t)
	run := finishedBuild(t, s, stubQAProject(t, report, ""), orchestrator.RunCompleted)

	// Exactly what the build goroutine does, minus the goroutine — so the
	// assertion is about the result rather than about a timer.
	qa := s.noteQAPending(run)
	if qa.State != "pending" {
		t.Fatalf("the finished build did not queue a pass: %+v", qa)
	}
	s.runQAForBuild(run.ID, run.RepoRoot)

	stored, ok := s.buildStore.Get(run.ID)
	if !ok {
		t.Fatal("build vanished")
	}
	if stored.QA == nil {
		t.Fatal("no QA on the build — nobody looked at the interface and nobody said so")
	}
	if stored.QA.State != "ran" || !stored.QA.Ran {
		t.Fatalf("state = %q ran = %v, want ran/true (%s)", stored.QA.State, stored.QA.Ran, stored.QA.Skipped)
	}
	if stored.QA.Report != report {
		t.Fatalf("the report on the build is not the one written to disk:\n%q", stored.QA.Report)
	}
	if len(stored.QA.Phases) != len(qaPhases) {
		t.Fatalf("recorded %d phases, want %d", len(stored.QA.Phases), len(qaPhases))
	}
	for _, p := range stored.QA.Phases {
		if !p.Done || !p.OK {
			t.Fatalf("phase %q reported done=%v ok=%v", p.Name, p.Done, p.OK)
		}
		if p.Output != "" {
			t.Fatalf("phase %q kept output for a step that passed", p.Name)
		}
	}
	if stored.QA.RunID == "" {
		t.Fatal("no run id, so the per-phase detail cannot be reached")
	}
	if stored.QA.EndedAt.Before(stored.QA.StartedAt) {
		t.Fatal("the pass ended before it started")
	}
}

func TestAFailedQAStepIsNeverACleanPass(t *testing.T) {
	requireNPM(t)
	t.Setenv("QA_STUB_REPORT", "should never be written")

	s := qaTestServer(t)
	// The capture step dies. Reviewing screenshots that were never taken
	// produces a confident report about nothing, so the pass stops — and the
	// build has to say that it stopped.
	run := finishedBuild(t, s, stubQAProject(t, "", "capture"), orchestrator.RunCompleted)

	s.noteQAPending(run)
	s.runQAForBuild(run.ID, run.RepoRoot)

	stored, _ := s.buildStore.Get(run.ID)
	if stored.QA.Ran {
		t.Fatal("Ran is true after a step failed")
	}
	if stored.QA.State != "failed" {
		t.Fatalf("state = %q, want failed", stored.QA.State)
	}
	if !strings.Contains(stored.QA.Skipped, "capture") {
		t.Fatalf("the reason does not name the step that failed: %q", stored.QA.Skipped)
	}
	if !strings.Contains(stored.QA.Skipped, "NOT reviewed") {
		t.Fatalf("a failed pass must not read like a clean one: %q", stored.QA.Skipped)
	}
	if stored.QA.Report != "" {
		t.Fatal("a report exists for a pass that did not finish")
	}
	// And the output of the step that died is kept, because that is the only
	// thing that says why.
	var failed *orchestrator.QAPhaseResult
	for i := range stored.QA.Phases {
		if !stored.QA.Phases[i].OK {
			failed = &stored.QA.Phases[i]
			break
		}
	}
	if failed == nil || !strings.Contains(failed.Output, "boom") {
		t.Fatalf("the failing step kept no output: %+v", failed)
	}
}

func TestEverySucceedingStepStillLeavesNoReportAsAFailure(t *testing.T) {
	requireNPM(t)
	// Every phase exits zero and nothing writes a report. This is the shape
	// that would otherwise attach an empty result to a green build.
	s := qaTestServer(t)
	run := finishedBuild(t, s, stubQAProject(t, "", ""), orchestrator.RunCompleted)

	s.noteQAPending(run)
	s.runQAForBuild(run.ID, run.RepoRoot)

	stored, _ := s.buildStore.Get(run.ID)
	if stored.QA.Ran || stored.QA.State != "failed" {
		t.Fatalf("expected a failure, got state=%q ran=%v", stored.QA.State, stored.QA.Ran)
	}
	if !strings.Contains(stored.QA.Skipped, "no report") {
		t.Fatalf("reason = %q, want it to say no report was written", stored.QA.Skipped)
	}
}
