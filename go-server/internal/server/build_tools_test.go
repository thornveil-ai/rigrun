// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/orchestrator"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// storeWithBuild seeds a finished build.
//
// P0-79: owner is a parameter because build routes are ownership-gated now, so
// a test driving one over HTTP has to seed the build owned by the identity it
// authenticates as. Tests that only reach the store directly can pass anything.
func storeWithBuild(t *testing.T, owner string) (*orchestrator.RunStore, string) {
	t.Helper()
	store, err := orchestrator.NewRunStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewRunStore: %v", err)
	}
	run, createErr := store.Create(owner, "conv_a", "build a clamp", "", "", orchestrator.Plan{
		Goal: "g",
		Tasks: []orchestrator.Task{
			{ID: "T1", Title: "clamp", Criteria: []orchestrator.Criterion{{ID: "A", Text: "x"}}},
		},
	})
	if createErr != nil {
		t.Fatalf("RunStore.Create: %v", createErr)
	}
	yes := true
	store.AppendResult(run.ID, orchestrator.TaskResult{
		Task:     orchestrator.Task{ID: "T1", Title: "clamp"},
		Status:   orchestrator.StatusVerified,
		Compiled: &yes,
		Files:    []orchestrator.GeneratedFile{{Path: "internal/m/clamp.go", Content: "package m", Lines: 1}},
	})
	store.Finish(run.ID, orchestrator.RunCompleted, "", nil, nil, nil)
	return store, run.ID
}

// The assistant must be able to answer "how did the build go" from fact, rather
// than from whatever it can infer out of the conversation.
func TestBuildStatusToolReportsTheBuild(t *testing.T) {
	store, id := storeWithBuild(t, "test-user")
	e := buildStatusExecutor{deps: buildToolDeps{store: store}}

	res, err := e.Execute(context.Background(), map[string]interface{}{})
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	if !res.Success {
		t.Fatalf("tool failed: %s", res.Error)
	}
	for _, want := range []string{id, "verified", "clamp.go", `"compiled": true`} {
		if !strings.Contains(res.Output, want) {
			t.Errorf("status output missing %q:\n%s", want, res.Output)
		}
	}
}

// Omitting build_id must act on the build the user is looking at, not error.
func TestBuildToolsDefaultToTheLatestBuild(t *testing.T) {
	store, _ := storeWithBuild(t, "test-user")
	e := buildReadFileExecutor{deps: buildToolDeps{store: store}}

	// Suffix match: the assistant should not have to know the full path.
	res, _ := e.Execute(context.Background(), map[string]interface{}{"path": "clamp.go"})
	if !res.Success {
		t.Fatalf("suffix-matched read failed: %s", res.Error)
	}
	if !strings.Contains(res.Output, "package m") {
		t.Errorf("file contents not returned: %s", res.Output)
	}
}

// A wrong filename must name what IS there, rather than leaving the assistant
// to guess a second time.
func TestBuildReadFileListsWhatExistsOnAMiss(t *testing.T) {
	store, _ := storeWithBuild(t, "test-user")
	e := buildReadFileExecutor{deps: buildToolDeps{store: store}}

	res, _ := e.Execute(context.Background(), map[string]interface{}{"path": "nope.go"})
	if res.Success {
		t.Fatal("reading a missing file reported success")
	}
	if !strings.Contains(res.Error, "internal/m/clamp.go") {
		t.Errorf("error should list the real files, got: %s", res.Error)
	}
}

func TestBuildToolsExplainThemselvesWithNoBuilds(t *testing.T) {
	store, err := orchestrator.NewRunStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	e := buildStatusExecutor{deps: buildToolDeps{store: store}}

	res, _ := e.Execute(context.Background(), map[string]interface{}{})
	if res.Success {
		t.Fatal("reported success with no builds")
	}
	if !strings.Contains(res.Error, "no builds") {
		t.Errorf("unhelpful error: %s", res.Error)
	}
}

// Executing model-written code must never be silent: it goes through the same
// confirmation path as Bash, while the read-only tools do not nag.
func TestBuildTestToolRequiresConfirmation(t *testing.T) {
	s := &Server{toolRegistry: tools.NewRegistry()}
	s.registerBuildTools()

	tool := s.toolRegistry.Get("BuildTest")
	if tool == nil {
		t.Fatal("BuildTest was not registered")
	}
	if tool.Permission != tools.PermissionAsk {
		t.Errorf("BuildTest permission = %v; executing model-written code must ask", tool.Permission)
	}
	if tool.RiskLevel != tools.RiskHigh {
		t.Errorf("BuildTest risk = %v, want high", tool.RiskLevel)
	}

	for _, name := range []string{"BuildStatus", "BuildReadFile"} {
		rt := s.toolRegistry.Get(name)
		if rt == nil {
			t.Fatalf("%s was not registered", name)
		}
		if rt.Permission != tools.PermissionAuto {
			t.Errorf("%s should not prompt — it only reads", name)
		}
	}
}
