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
)

func buildWith(files ...GeneratedFile) *StoredRun {
	return &StoredRun{
		ID:   "run_test",
		Goal: "g",
		Results: []TaskResult{{
			Task:  Task{ID: "T1", Title: "t"},
			Files: files,
		}},
	}
}

// A generated "path" is untrusted input. It must never escape the build dir.
func TestMaterializeCannotEscapeTheBuildDirectory(t *testing.T) {
	dir := t.TempDir()
	sentinel := filepath.Join(filepath.Dir(dir), "escaped.go")

	_, err := Materialize(buildWith(
		GeneratedFile{Path: "../escaped.go", Content: "package evil"},
		GeneratedFile{Path: "/etc/passwd", Content: "root"},
		GeneratedFile{Path: "ok.go", Content: "package a"},
	), dir)
	if err != nil {
		t.Fatalf("Materialize: %v", err)
	}

	if _, err := os.Stat(sentinel); err == nil {
		t.Fatal("a generated path escaped the build directory")
	}
	if _, err := os.Stat(filepath.Join(dir, "escaped.go")); err != nil {
		t.Error("the traversal attempt should have been flattened into the build dir, not dropped")
	}
	if _, err := os.Stat(filepath.Join(dir, "ok.go")); err != nil {
		t.Error("a normal file was not written")
	}
}

func TestRunTestsSkipsUnknownToolchain(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("hi"), 0o600); err != nil {
		t.Fatal(err)
	}
	report := RunTests(context.Background(), dir, 10*time.Second)
	if report.Skipped == "" {
		t.Error("expected a skip explanation for files with no toolchain")
	}
	if report.Passed() {
		t.Error("a skipped report must not report as passing")
	}
}

// The whole point of the workbench: catch what static review cannot.
func TestRunTestsCatchesCodeThatDoesNotCompile(t *testing.T) {
	// P4-31: measured at 26s. See slowtest_test.go.
	realToolchainTest(t, 26*time.Second)
	if _, err := os.Stat(os.Getenv("GOROOT")); os.Getenv("GOROOT") == "" && err != nil {
		// go is resolved via PATH below; this is only a hint.
		_ = err
	}
	dir := t.TempDir()
	// A genuine compile error: calling with the wrong number of arguments —
	// exactly the cross-task defect that passed every criterion in a real run.
	src := `package main

func Add(a, b int) int { return a + b }

func use() int { return Add(1) }
`
	if err := os.WriteFile(filepath.Join(dir, "main.go"), []byte(src), 0o600); err != nil {
		t.Fatal(err)
	}
	report := RunTests(context.Background(), dir, 60*time.Second)
	if report.Skipped != "" {
		t.Skipf("go toolchain unavailable: %s", report.Skipped)
	}
	if report.Passed() {
		t.Fatal("code that does not compile was reported as passing")
	}
	if len(report.Runs) == 0 {
		t.Fatal("no commands ran")
	}
	if !strings.Contains(report.Summary(), "failed") {
		t.Errorf("summary = %q, want a failure", report.Summary())
	}
}

func TestRunTestsPassesOnHealthyCode(t *testing.T) {
	// P4-31: measured at 115s. See slowtest_test.go.
	realToolchainTest(t, 115*time.Second)
	dir := t.TempDir()
	src := "package main\n\nfunc Add(a, b int) int { return a + b }\n"
	test := "package main\n\nimport \"testing\"\n\nfunc TestAdd(t *testing.T) {\n\tif Add(1, 2) != 3 {\n\t\tt.Fatal(\"bad\")\n\t}\n}\n"
	_ = os.WriteFile(filepath.Join(dir, "main.go"), []byte(src), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "main_test.go"), []byte(test), 0o600)

	report := RunTests(context.Background(), dir, 90*time.Second)
	if report.Skipped != "" {
		t.Skipf("go toolchain unavailable: %s", report.Skipped)
	}
	if !report.Passed() {
		t.Fatalf("healthy code reported as failing: %+v", report.Runs)
	}
	if report.Toolchain != "go" {
		t.Errorf("toolchain = %q", report.Toolchain)
	}
}

// A failing first command must stop the sequence — test output from code that
// does not compile is noise stacked on the real error.
func TestRunTestsStopsAtFirstFailure(t *testing.T) {
	// P4-31: measured at 17s. See slowtest_test.go.
	realToolchainTest(t, 17*time.Second)
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, "main.go"), []byte("package main\nfunc broken( {}\n"), 0o600)

	report := RunTests(context.Background(), dir, 60*time.Second)
	if report.Skipped != "" {
		t.Skipf("go toolchain unavailable: %s", report.Skipped)
	}
	if len(report.Runs) != 1 {
		t.Errorf("ran %d commands after a failure; expected to stop at 1", len(report.Runs))
	}
}

// The reviewer must be told when the code was never executed, so it does not
// speak as if it had seen test output.
func TestReviewPromptDistinguishesUntestedBuilds(t *testing.T) {
	rc := ReviewContext{
		Goal:    "g",
		Results: []TaskResult{{Task: Task{ID: "T1", Title: "t"}, Files: []GeneratedFile{{Path: "a.go", Content: "package a"}}}},
	}
	prompt := buildReviewPrompt(rc, "is it correct?")
	if !strings.Contains(prompt, "NOT been compiled") {
		t.Error("prompt does not tell the model the code was never executed")
	}

	rc.Report = &TestReport{Runs: []ToolchainRun{{Command: "go vet ./...", ExitCode: 1, Output: "undefined: Foo"}}}
	prompt = buildReviewPrompt(rc, "is it correct?")
	if !strings.Contains(prompt, "undefined: Foo") {
		t.Error("real compiler output was not given to the reviewer")
	}
	if !strings.Contains(prompt, "ground truth") {
		t.Error("compiler output was not marked as authoritative")
	}
}

// A build stored before file extraction existed still holds its code in the
// raw response. It must stay runnable — a stored build is meant to remain
// usable for as long as the user keeps it.
func TestMaterializeFallsBackToParsingLegacyBuilds(t *testing.T) {
	dir := t.TempDir()
	legacy := &StoredRun{
		ID: "run_legacy",
		Results: []TaskResult{{
			Task:  Task{ID: "T1", Title: "t"},
			Final: "limiter.go\n```go\npackage ratelimit\n```\n",
			// Files deliberately empty, as older records are.
		}},
	}
	written, err := Materialize(legacy, dir)
	if err != nil {
		t.Fatalf("Materialize: %v", err)
	}
	if len(written) != 1 || written[0] != "limiter.go" {
		t.Fatalf("written = %v, want [limiter.go]", written)
	}
	if _, err := os.Stat(filepath.Join(dir, "limiter.go")); err != nil {
		t.Error("legacy build's code was not materialised")
	}
}
