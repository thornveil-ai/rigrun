// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"strings"
	"testing"
)

// A plan with no declared edges must behave exactly as it did before waves
// existed: strictly sequential, every task seeing everything before it.
// Guessing independence would hand a coder a package that does not exist yet.
func TestPlanWithoutEdgesIsTreatedAsSequential(t *testing.T) {
	p := Plan{Tasks: []Task{{ID: "T1"}, {ID: "T2"}}}
	if PlanDeclaresDependencies(p) {
		t.Error("a plan with no needs was reported as carrying a dependency graph")
	}
	p.Tasks[1].Needs = []string{"T1"}
	if !PlanDeclaresDependencies(p) {
		t.Error("a declared edge was not detected")
	}
}

// Independent tasks go in the same wave; dependents wait.
func TestReadyTasksFormWaves(t *testing.T) {
	tasks := []Task{
		{ID: "T1"},
		{ID: "T2"},
		{ID: "T3", Needs: []string{"T1"}},
		{ID: "T4", Needs: []string{"T1", "T2"}},
	}
	done := map[string]TaskResult{}

	ready, waiting := splitReadyTasks(tasks, done)
	if len(ready) != 2 || ready[0].ID != "T1" || ready[1].ID != "T2" {
		t.Fatalf("first wave = %v, want [T1 T2]", ids(ready))
	}
	if len(waiting) != 2 {
		t.Fatalf("waiting = %v, want [T3 T4]", ids(waiting))
	}

	done["T1"] = TaskResult{Task: tasks[0], Status: StatusVerified}
	ready, waiting = splitReadyTasks(waiting, done)
	if len(ready) != 1 || ready[0].ID != "T3" {
		t.Fatalf("second wave = %v, want [T3] — T4 still needs T2", ids(ready))
	}

	done["T2"] = TaskResult{Task: tasks[1], Status: StatusVerified}
	ready, _ = splitReadyTasks(waiting, done)
	if len(ready) != 1 || ready[0].ID != "T4" {
		t.Fatalf("third wave = %v, want [T4]", ids(ready))
	}
}

// A task whose dependency FAILED must not run against a package that does not
// exist — it would fail for a reason that looks like its own mistake.
func TestTaskBlockedByAFailedDependency(t *testing.T) {
	tasks := []Task{{ID: "T2", Needs: []string{"T1"}}}
	done := map[string]TaskResult{
		"T1": {Task: Task{ID: "T1"}, Status: StatusFailed},
	}
	ready, waiting := splitReadyTasks(tasks, done)
	if len(ready) != 0 {
		t.Error("a task ran despite its dependency having failed")
	}
	if len(waiting) != 1 {
		t.Fatal("the blocked task was dropped instead of reported")
	}
	if got := missingDeps(tasks[0], done); len(got) != 1 || got[0] != "T1" {
		t.Errorf("missingDeps = %v, want [T1]", got)
	}

	// Unverified is different: the code compiled and exists, so downstream work
	// can legitimately build on it.
	done["T1"] = TaskResult{Task: Task{ID: "T1"}, Status: StatusUnverified}
	if ready, _ = splitReadyTasks(tasks, done); len(ready) != 1 {
		t.Error("an unverified dependency blocked downstream work; its code still exists")
	}
}

// What a task is shown must not depend on which sibling finished first, or the
// same plan produces different results on different runs.
func TestDependencyClosureIsTransitiveAndExcludesSiblings(t *testing.T) {
	byID := map[string]Task{
		"T1": {ID: "T1"},
		"T2": {ID: "T2", Needs: []string{"T1"}},
		"T3": {ID: "T3", Needs: []string{"T2"}},
		"TX": {ID: "TX"}, // unrelated sibling that happened to finish
	}
	done := map[string]TaskResult{
		"T1": {Task: byID["T1"], Status: StatusVerified},
		"T2": {Task: byID["T2"], Status: StatusVerified},
		"TX": {Task: byID["TX"], Status: StatusVerified},
	}

	got := dependencyClosure(byID["T3"], done, byID)
	if len(got) != 2 {
		t.Fatalf("closure = %v, want T1 and T2 (transitive), not the sibling", ids2(got))
	}
	if got[0].Task.ID != "T1" || got[1].Task.ID != "T2" {
		t.Errorf("closure = %v, want dependencies in build order [T1 T2]", ids2(got))
	}
	for _, r := range got {
		if r.Task.ID == "TX" {
			t.Error("an unrelated sibling leaked into the closure; results would depend on scheduling")
		}
	}
}

func ids(ts []Task) []string {
	var out []string
	for _, t := range ts {
		out = append(out, t.ID)
	}
	return out
}

func ids2(rs []TaskResult) []string {
	var out []string
	for _, r := range rs {
		out = append(out, r.Task.ID)
	}
	return out
}

// Dependency references are validated, because a typo silently becomes "no
// dependency" and the task then runs too early.
func TestValidatePlanChecksDependencyReferences(t *testing.T) {
	base := func(needs []string) Plan {
		return Plan{Tasks: []Task{
			{ID: "T1", Title: "a", Criteria: []Criterion{{ID: "A", Text: "x"}}, Files: []string{"a.go"}},
			{ID: "T2", Title: "b", Criteria: []Criterion{{ID: "B", Text: "y"}}, Files: []string{"b.go"}, Needs: needs},
		}}
	}
	if err := ValidatePlan(base([]string{"T1"})); err != nil {
		t.Fatalf("a valid backward dependency was rejected: %v", err)
	}
	if err := ValidatePlan(base([]string{"T9"})); err == nil ||
		!strings.Contains(err.Error(), "not in the plan") {
		t.Errorf("a dependency on a nonexistent task was accepted: %v", err)
	}
	if err := ValidatePlan(base([]string{"T2"})); err == nil ||
		!strings.Contains(err.Error(), "itself") {
		t.Errorf("a self-dependency was accepted: %v", err)
	}
}
