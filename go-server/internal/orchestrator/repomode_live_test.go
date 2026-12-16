// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

// P2-2, against the real stack.
//
// TestRepoModeEditsThreeExistingFiles proves the CONTROL FLOW with scripted
// models: given a coder that returns an edited file, the run keeps the edit,
// keeps the test beside it, and the assembled repository still passes. What it
// cannot prove is that a real model, handed a real repository file, edits it
// rather than replacing it — and that is the half of repo mode that lives in
// the prompt rather than in the code.
//
// So this runs the same shape against qwen3.8-27b, with the real compile gate
// and a real `go test` over the result. Skipped unless RIGRUN_LIVE_STACK=1.
//
//	RIGRUN_LIVE_STACK=1 \
//	RIGRUN_ROLE_CODER_URL=http://100.64.0.1:8087 \
//	RIGRUN_ROLE_CODER_MODEL=qwen3.8-27b \
//	RIGRUN_ROLE_VERIFIER_URL=http://100.64.0.1:8088 \
//	RIGRUN_ROLE_VERIFIER_MODEL=muse-glimmer-30b \
//	RIGRUN_ROLE_BREAKER_URL=http://100.64.0.1:8089 \
//	RIGRUN_ROLE_BREAKER_MODEL=gemma4-26b-a4b \
//	go test ./internal/orchestrator/ -run TestLiveRepoMode -v -timeout 40m
func TestLiveRepoModeEditsExistingFiles(t *testing.T) {
	if os.Getenv("RIGRUN_LIVE_STACK") != "1" {
		t.Skip("set RIGRUN_LIVE_STACK=1 to run against the real stack")
	}
	reg := backend.RoleRegistryFromEnv()

	root := repoFixture(t)
	base, err := LoadBaseline(root, DefaultBaselineLimits())
	if err != nil {
		t.Fatalf("LoadBaseline: %v", err)
	}

	plan := Plan{Goal: "extend three existing files in this project", Tasks: []Task{
		{ID: "T1", Title: "add Sub to mathx",
			Detail:   "Add a Sub function to the existing internal/mathx/add.go, alongside Add. Do not change Add.",
			Files:    []string{"internal/mathx/add.go"},
			Provides: []string{"func Sub(a, b int) int"},
			Criteria: []Criterion{{ID: "T1-AC1", Text: "Sub(a, b) returns a-b"},
				{ID: "T1-AC2", Text: "the existing Add function is still present and unchanged"}}},
		{ID: "T2", Title: "add Square to mathx",
			Detail:   "Add a Square function to the existing internal/mathx/mul.go, alongside Mul. Do not change Mul.",
			Files:    []string{"internal/mathx/mul.go"},
			Provides: []string{"func Square(a int) int"},
			Criteria: []Criterion{{ID: "T2-AC1", Text: "Square(a) returns a*a"},
				{ID: "T2-AC2", Text: "the existing Mul function is still present and unchanged"}}},
		{ID: "T3", Title: "add JoinWith to textx",
			Detail:   "Add a JoinWith function to the existing internal/textx/join.go, alongside Join. Do not change Join.",
			Files:    []string{"internal/textx/join.go"},
			Provides: []string{"func JoinWith(parts []string, sep string) string"},
			Criteria: []Criterion{{ID: "T3-AC1", Text: "JoinWith(parts, sep) joins parts with sep"},
				{ID: "T3-AC2", Text: "the existing Join function is still present and unchanged"}}},
	}}

	runner, err := NewRunner(NewClient(12*time.Minute), Config{
		// The plan is written out below, so the architect is never asked for
		// one, and escalation is off. NewRunner still requires the endpoint to
		// be configured, so it points at the local verifier: present, and
		// unused. A run that DID call it would be visible in the event log.
		Architect: Endpoint{
			BaseURL: os.Getenv("RIGRUN_ROLE_VERIFIER_URL"),
			Model:   os.Getenv("RIGRUN_ROLE_VERIFIER_MODEL"),
		},
		Roles:         reg,
		MaxAttempts:   2,
		VerifierVotes: 1,
		SkipBreaker:   true,
		SkipTests:     true,
		SkipUIReview:  true,
		// No cloud architect is configured for this run, so escalation would
		// fail rather than help. Disabled explicitly instead of discovered.
		EscalateAfter: -1,
		ScratchDir:    t.TempDir(),
		Baseline:      base,
	})
	if err != nil {
		t.Fatalf("NewRunner: %v", err)
	}
	var discarded []string
	runner.OnEvent = func(e Event) {
		if e.Kind == "token" {
			// The raw stream is thousands of lines and says nothing this test
			// asks about.
			return
		}
		if strings.Contains(e.Message, "discarded") {
			discarded = append(discarded, e.Message+" | "+strings.Join(e.Detail, " ~ "))
		}
		t.Logf("[%-9s] %-3s a=%d %s | %s", e.Kind, e.TaskID, e.Attempt, e.Message, strings.Join(e.Detail, " ~ "))
	}

	ctx, cancel := context.WithTimeout(context.Background(), 35*time.Minute)
	defer cancel()
	res := runner.RunPlan(ctx, plan, "Go 1.22, standard library only.")

	for _, tr := range res.Results {
		t.Logf("%s %-10s files=%d err=%s", tr.Task.ID, tr.Status, len(tr.Files), tr.Err)
		for _, f := range tr.Files {
			t.Logf("     %s (%d lines)", f.Path, f.Lines)
		}
	}

	// --- what a real model actually did to real files -----------------------
	//
	// The assertions are about EDITING, not about review passing: whether a
	// given model satisfies a given criterion is a property of the model. That
	// the run kept the rest of the file, and that the result still builds and
	// passes the repository's own tests, is a property of this code.
	kept := map[string]string{
		"internal/mathx/add.go":  "func Add(",
		"internal/mathx/mul.go":  "func Mul(",
		"internal/textx/join.go": "func Join(",
	}
	touched := map[string]bool{}
	for _, tr := range res.Results {
		for _, f := range tr.Files {
			touched[f.Path] = true
			if want, ok := kept[f.Path]; ok && !strings.Contains(f.Content, want) {
				t.Errorf("%s rewrote %s instead of editing it — %q is gone:\n%s",
					tr.Task.ID, f.Path, want, f.Content)
			}
		}
	}
	for p := range kept {
		if !touched[p] {
			t.Errorf("the existing file %s was never edited by any task", p)
		}
	}

	// Nothing the model wrote may be dropped on the floor.
	//
	// This is where the pre-fix run failed against a REAL coder rather than a
	// scripted one: qwen3.8-27b, told "tests for this task go in
	// internal/mathx/add_test.go and nowhere else", writes that file — and the
	// repository already had one there, so the write was refused as belonging to
	// "the repository" and the task reported verified without it.
	for _, d := range discarded {
		t.Errorf("a write was discarded during a repository build: %s", d)
	}

	dir := t.TempDir()
	ws := NewWorkspace()
	ws.Apply(base.Files)
	for _, tr := range res.Results {
		ws.Apply(tr.Files)
	}
	if _, err := Materialize(ws.AsRun(), dir); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	run := runCommand(ctx, dir, []string{"go", "test", "-v", "./..."}, 5*time.Minute)
	t.Logf("go test over the edited repository (exit %d):\n%s", run.ExitCode, run.Output)
	if !run.Passed() {
		t.Fatalf("the repository does not pass its own tests after the edits")
	}
	for _, name := range []string{"TestAddOriginal", "TestMulOriginal", "TestJoinOriginal"} {
		if !strings.Contains(run.Output, "--- PASS: "+name) {
			t.Errorf("%s no longer runs: an edit destroyed a test the repository already had", name)
		}
	}

	other, err := os.ReadFile(filepath.Join(dir, "internal", "other", "other.go"))
	if err != nil || !strings.Contains(string(other), "func Keep() string") {
		t.Errorf("a file no task was assigned did not survive the build: %v", err)
	}
	t.Logf("verified %d/3 against the live stack", verifiedCount(res.Results))
}
