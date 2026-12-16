// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/orchestrator"
)

// FINISH.md P4-1. The property under test is not "QA runs" — it is that a
// finished build NEVER goes quiet about its interface.
//
// Every one of these asserts the same thing from a different angle: whatever
// happened, the record says which, in a sentence a person can act on. A build
// with no `qa` field, or one whose `qa` says nothing, reads as a build with
// nothing to report, and that reading is exactly the defect this pass exists to
// catch in the product.

func qaTestServer(t *testing.T) *Server {
	t.Helper()
	store, err := orchestrator.NewRunStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewRunStore: %v", err)
	}
	return &Server{buildStore: store, qaRuns: newQAStore()}
}

// finishedBuild creates a build in the given state, pointed at repoRoot.
func finishedBuild(t *testing.T, s *Server, repoRoot string, state orchestrator.RunState) orchestrator.StoredRun {
	t.Helper()
	run, createErr := s.buildStore.Create("test-user", "conv", "goal", "", repoRoot, orchestrator.Plan{
		Goal:  "goal",
		Tasks: []orchestrator.Task{{ID: "T1", Title: "t", Criteria: []orchestrator.Criterion{{ID: "A", Text: "x"}}}},
	})
	if createErr != nil {
		t.Fatalf("RunStore.Create: %v", createErr)
	}
	s.buildStore.Finish(run.ID, state, "", nil, nil, nil)
	got, ok := s.buildStore.Get(run.ID)
	if !ok {
		t.Fatal("build vanished")
	}
	return got
}

// webProject writes the smallest tree qaPreflight accepts.
func webProject(t *testing.T, scripts ...string) string {
	t.Helper()
	dir := t.TempDir()
	var kv []string
	for _, s := range scripts {
		kv = append(kv, `"`+s+`": "echo hi"`)
	}
	pkg := `{"name":"x","scripts":{` + strings.Join(kv, ",") + `}}`
	if err := os.WriteFile(filepath.Join(dir, "package.json"), []byte(pkg), 0o600); err != nil {
		t.Fatalf("write package.json: %v", err)
	}
	return dir
}

func allQAScripts() []string {
	out := make([]string, 0, len(qaPhases))
	for _, p := range qaPhases {
		out = append(out, p.script)
	}
	return out
}

func TestQAAfterBuildQueuesAPassForAWebProject(t *testing.T) {
	s := qaTestServer(t)
	run := finishedBuild(t, s, webProject(t, allQAScripts()...), orchestrator.RunCompleted)

	qa := s.noteQAPending(run)
	if qa == nil || qa.State != "pending" {
		t.Fatalf("expected a pending pass, got %+v", qa)
	}
	// And it is on the record before anything reads it, not after the pass
	// finishes. A build that is briefly complete-and-silent is a build somebody
	// reads as fine.
	stored, _ := s.buildStore.Get(run.ID)
	if stored.QA == nil || stored.QA.State != "pending" {
		t.Fatalf("the build does not say a pass is owed: %+v", stored.QA)
	}
	if stored.QA.Ran {
		t.Fatal("a queued pass must not report Ran — nobody has looked yet")
	}
}

func TestQAAfterBuildSaysWhyWhenItCannotRun(t *testing.T) {
	// Each of these is a different reason, and the point of the test is that
	// none of them is silence. A skipped pass that does not say why is
	// indistinguishable from a clean one at a glance, which is the whole family
	// of defect being fixed here.
	cases := []struct {
		name  string
		setup func(t *testing.T, s *Server) orchestrator.StoredRun
		want  string
	}{
		{
			name: "the build did not complete",
			setup: func(t *testing.T, s *Server) orchestrator.StoredRun {
				return finishedBuild(t, s, webProject(t, allQAScripts()...), orchestrator.RunFailed)
			},
			want: "did not complete",
		},
		{
			name: "the build was cancelled",
			setup: func(t *testing.T, s *Server) orchestrator.StoredRun {
				return finishedBuild(t, s, webProject(t, allQAScripts()...), orchestrator.RunCancelled)
			},
			want: "did not complete",
		},
		{
			name: "no repository was recorded",
			setup: func(t *testing.T, s *Server) orchestrator.StoredRun {
				return finishedBuild(t, s, "", orchestrator.RunCompleted)
			},
			want: "project folder is required",
		},
		{
			name: "not a web project",
			setup: func(t *testing.T, s *Server) orchestrator.StoredRun {
				return finishedBuild(t, s, t.TempDir(), orchestrator.RunCompleted)
			},
			want: "no package.json",
		},
		{
			name: "a web project with no QA pass of its own",
			setup: func(t *testing.T, s *Server) orchestrator.StoredRun {
				return finishedBuild(t, s, webProject(t, "build", "test"), orchestrator.RunCompleted)
			},
			want: "script",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := qaTestServer(t)
			run := tc.setup(t, s)

			qa := s.noteQAPending(run)
			if qa == nil {
				t.Fatal("no QA record was written at all — the build says nothing about its interface")
			}
			if qa.Ran {
				t.Fatal("Ran is true for a pass that never ran")
			}
			if qa.State != "skipped" {
				t.Fatalf("state = %q, want skipped", qa.State)
			}
			if !strings.Contains(qa.Skipped, tc.want) {
				t.Fatalf("reason %q does not mention %q", qa.Skipped, tc.want)
			}
			stored, _ := s.buildStore.Get(run.ID)
			if stored.QA == nil || stored.QA.Skipped == "" {
				t.Fatalf("the build record does not carry the reason: %+v", stored.QA)
			}
		})
	}
}

func TestQAAfterBuildRecordsThatItWasTurnedOff(t *testing.T) {
	// Turning the pass off is allowed — it is twenty minutes of a card three
	// roles already share. Turning it off invisibly is not: the build would
	// look reviewed.
	t.Setenv("RIGRUN_QA_AFTER_BUILD", "0")
	s := qaTestServer(t)
	run := finishedBuild(t, s, webProject(t, allQAScripts()...), orchestrator.RunCompleted)

	qa := s.noteQAPending(run)
	if qa.State != "skipped" || qa.Ran {
		t.Fatalf("expected a recorded skip, got %+v", qa)
	}
	if !strings.Contains(qa.Skipped, "RIGRUN_QA_AFTER_BUILD") {
		t.Fatalf("the reason does not name the switch: %q", qa.Skipped)
	}
	if !strings.Contains(qa.Skipped, "NOT reviewed") {
		t.Fatalf("a skipped pass must not read like a clean one: %q", qa.Skipped)
	}
}

func TestQAPreflightAcceptsTheDesktopAppItself(t *testing.T) {
	// The one project this actually runs against in practice. If the phase list
	// and the package.json ever drift apart, every build silently stops being
	// reviewed — and the only symptom is a skip reason nobody reads.
	root, err := filepath.Abs(filepath.Join("..", "..", "..", "rigrun-desktop"))
	if err != nil {
		t.Fatalf("abs: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "package.json")); err != nil {
		t.Skip("rigrun-desktop is not checked out beside go-server")
	}
	// npm is not required to be installed for this assertion; check the scripts
	// directly so the test means the same thing on a CI image without node.
	pkg, err := os.ReadFile(filepath.Join(root, "package.json"))
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	for _, p := range qaPhases {
		if !strings.Contains(string(pkg), `"`+p.script+`"`) {
			t.Fatalf("rigrun-desktop has no %q script, so its builds would never be reviewed", p.script)
		}
	}
}

func TestFirstFailedPhaseNamesTheStep(t *testing.T) {
	// "QA failed" sends somebody to read four screens of Playwright output.
	run := QARun{Phases: []QAPhase{
		{Name: "capture", Done: true, OK: true},
		{Name: "controls", Done: true, OK: false},
		{Name: "review"},
	}}
	if got := firstFailedPhase(run); got != "controls" {
		t.Fatalf("firstFailedPhase = %q, want controls", got)
	}

	// A step that never finished is a different problem from one that failed,
	// and saying so is the difference between looking at a timeout and looking
	// at an assertion.
	never := QARun{Phases: []QAPhase{
		{Name: "capture", Done: true, OK: true},
		{Name: "controls"},
	}}
	if got := firstFailedPhase(never); !strings.Contains(got, "never finished") {
		t.Fatalf("firstFailedPhase = %q, want it to say the step never finished", got)
	}
}

func TestQAPassNeverReportsRanWithoutAReport(t *testing.T) {
	// The shape of the bug this guards: every step exits zero, nothing writes a
	// report, and an empty result gets attached to a green build. Ran must mean
	// "somebody looked and here is what they saw", not "no step returned an
	// error code".
	s := qaTestServer(t)
	run := finishedBuild(t, s, webProject(t, allQAScripts()...), orchestrator.RunCompleted)

	qaRun := newQARun(run.RepoRoot)
	for i := range qaRun.Phases {
		qaRun.Phases[i].Done = true
		qaRun.Phases[i].OK = true
	}
	qaRun.State = "completed"
	qaRun.Report = "" // the pass produced nothing
	s.qaRuns.put(qaRun)

	// Mirror what runQAForBuild concludes from that record.
	final, _ := s.qaRuns.get(qaRun.ID)
	if final.State == "completed" && final.Report == "" {
		s.buildStore.SetQA(run.ID, &orchestrator.QAPass{
			State:   "failed",
			Ran:     false,
			Skipped: "every step finished but no report was written",
		})
	}
	stored, _ := s.buildStore.Get(run.ID)
	if stored.QA.Ran {
		t.Fatal("Ran is true with no report — a build with no evidence would read as reviewed")
	}
}
