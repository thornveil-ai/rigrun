// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// P0-140 — the dogfood defect, reproduced from a real repository on disk.
//
// The measurement that produced this row: the real orchestrator, pointed at
// C:/rigrun with a local architect, was asked to fix `isRetryableStatus` and
// answered
//
//	notes: "The repository listing is incomplete; the target file is assumed to
//	        be go-server/internal/backend/retry.go"
//	files: ["go-server/internal/backend/retry.go"]
//
// That file does not exist. The function lives in TypeScript. Two things had to
// change and both are exercised below: the architect could not see the repo, and
// nothing refused the plan it produced as a result.

// phantomRepoFixture writes a small multi-language project and loads it.
//
// Shaped like the failure: a TypeScript file declaring the target function, a Go
// tree that looks like a plausible place for it, and a file too large to read so
// that "listed but not read" is covered too.
func phantomRepoFixture(t *testing.T) (*Baseline, string) {
	t.Helper()
	root := t.TempDir()
	write := func(rel, content string) {
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	write("packages/network/src/retry.ts", `
export const DEFAULT_RETRY_CONFIG = { maxAttempts: 3 };

export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}
`)
	write("apps/desktop/src/lib/api.ts", `
function isRetryableStatus(status: number): boolean {
  return status >= 500;
}
`)
	write("go-server/internal/backend/roles.go", `package backend

type Role string

func NewRoleRegistry() *RoleRegistry { return nil }
`)
	// Big enough to be skipped for content, small enough not to slow the test.
	write("assets/generated_bundle.ts", strings.Repeat("// filler\n", 40000))

	limits := DefaultBaselineLimits()
	limits.MaxFileBytes = 64 << 10
	b, err := LoadBaseline(root, limits)
	if err != nil {
		t.Fatal(err)
	}
	return b, root
}

// A plan that names a file the repository does not have is REFUSED.
//
// This is the plan the real architect produced, transcribed. Before the fix it
// passed every check the system had: ids present, criteria present, no two tasks
// claiming one path — and the coder would have created a phantom Go file for a
// TypeScript function.
func TestValidatePlanForRepoRefusesAPathThatDoesNotExist(t *testing.T) {
	b, _ := phantomRepoFixture(t)

	plan := Plan{
		Goal:  "remove 501 from the retryable status set",
		Notes: "The repository listing is incomplete; the target file is assumed to be go-server/internal/backend/retry.go",
		Tasks: []Task{{
			ID:       "T1",
			Title:    "Fix isRetryableStatus",
			Detail:   "Stop treating 501 as retryable.",
			Files:    []string{"go-server/internal/backend/retry.go"},
			Criteria: []Criterion{{ID: "T1-AC1", Text: "isRetryableStatus(501) returns false"}},
		}},
	}

	// Every check that existed before this one PASSES it. That is the whole
	// problem: the plan is well-formed, specific, and aimed at nothing.
	if err := ValidatePlan(plan); err != nil {
		t.Fatalf("this is not the plan the architect produced — ValidatePlan rejected it: %v", err)
	}

	err := ValidatePlanForRepo(plan, b)
	if err == nil {
		t.Fatal("a plan assigning go-server/internal/backend/retry.go was accepted; that file does not exist")
	}
	if !strings.Contains(err.Error(), "go-server/internal/backend/retry.go") {
		t.Errorf("the refusal must name the phantom path, got: %v", err)
	}
	if !strings.Contains(err.Error(), "creates") {
		t.Errorf("the refusal must say how to fix it, got: %v", err)
	}
}

// Declaring the phantom as a creation does not launder it.
//
// The architect can honestly say "I am adding this file" and still be wrong,
// because the function it is adding already exists somewhere else. The refusal
// then has to say WHERE — that is the sentence which turns a rejection into a
// correction the model can act on.
func TestValidatePlanForRepoRefusesCreatingWhatAlreadyExists(t *testing.T) {
	b, _ := phantomRepoFixture(t)

	plan := Plan{
		Goal: "remove 501 from the retryable status set",
		Tasks: []Task{{
			ID:       "T1",
			Title:    "Add isRetryableStatus",
			Detail:   "Write a helper isRetryableStatus that excludes 501.",
			Files:    []string{"go-server/internal/backend/retry.go"},
			Creates:  []string{"go-server/internal/backend/retry.go"},
			Criteria: []Criterion{{ID: "T1-AC1", Text: "returns false for 501"}},
		}},
	}

	err := ValidatePlanForRepo(plan, b)
	if err == nil {
		t.Fatal("a plan creating a new file for a function the repository already declares was accepted")
	}
	if !strings.Contains(err.Error(), "isRetryableStatus") {
		t.Errorf("the refusal must name the symbol, got: %v", err)
	}
	if !strings.Contains(err.Error(), "packages/network/src/retry.ts") {
		t.Errorf("the refusal must name where it actually lives, got: %v", err)
	}
}

// A plan that assigns the real file is accepted.
//
// The negative control. A refusal that fires on correct plans is worse than no
// refusal, because it makes the feature unusable on the repositories it was
// built for.
func TestValidatePlanForRepoAcceptsTheRealPath(t *testing.T) {
	b, _ := phantomRepoFixture(t)

	plan := Plan{
		Goal: "remove 501 from the retryable status set",
		Tasks: []Task{{
			ID:       "T1",
			Title:    "Fix isRetryableStatus",
			Detail:   "Stop treating 501 as retryable.",
			Files:    []string{"packages/network/src/retry.ts", "apps/desktop/src/lib/api.ts"},
			Criteria: []Criterion{{ID: "T1-AC1", Text: "isRetryableStatus(501) returns false"}},
		}},
	}
	if err := ValidatePlanForRepo(plan, b); err != nil {
		t.Fatalf("a plan assigning the real files was refused: %v", err)
	}
}

// Adding a genuinely new file still works, when the plan says so.
//
// The refusal must not cost the product the ability to ADD code to a project.
// Declared creation is the whole difference between "I checked" and "I assumed".
func TestValidatePlanForRepoAllowsDeclaredNewFiles(t *testing.T) {
	b, _ := phantomRepoFixture(t)

	plan := Plan{
		Goal: "add exponential backoff",
		Tasks: []Task{{
			ID:       "T1",
			Title:    "Add a backoff helper",
			Detail:   "A new module computing delays.",
			Files:    []string{"packages/network/src/retry.ts", "packages/network/src/backoff.ts"},
			Creates:  []string{"packages/network/src/backoff.ts"},
			Criteria: []Criterion{{ID: "T1-AC1", Text: "the third attempt waits four times the first"}},
		}},
	}
	if err := ValidatePlanForRepo(plan, b); err != nil {
		t.Fatalf("a plan that declared its new file was refused: %v", err)
	}
}

// Greenfield is untouched: with no repository, every path is new by definition.
func TestValidatePlanForRepoIgnoresGreenfield(t *testing.T) {
	plan := Plan{
		Goal: "build a thing",
		Tasks: []Task{{
			ID:       "T1",
			Title:    "Write it",
			Files:    []string{"internal/thing/thing.go"},
			Criteria: []Criterion{{ID: "T1-AC1", Text: "New() returns a non-nil value"}},
		}},
	}
	if err := ValidatePlanForRepo(plan, nil); err != nil {
		t.Fatalf("greenfield build refused: %v", err)
	}
}

// P0-140(a) — the architect can see the whole repository.
//
// Two failures in one measurement, both reproduced here: the loader stopped at
// its byte budget and the map showed only what the loader had reached. On
// C:\rigrun that was 194 files out of 5,278, all of them Go, and the TypeScript
// the goal was about was absent from both halves.
func TestRepoMapListsEveryPathAndReadsTypeScript(t *testing.T) {
	b, _ := phantomRepoFixture(t)

	m := RepoMap(b, 0)
	for _, want := range []string{
		"packages/network/src/retry.ts",
		"apps/desktop/src/lib/api.ts",
		"go-server/internal/backend/roles.go",
		// Listed even though its contents were over the per-file limit:
		// existence is not budgeted.
		"assets/generated_bundle.ts",
	} {
		if !strings.Contains(m, want) {
			t.Errorf("the map does not list %s", want)
		}
	}
	if !strings.Contains(m, "isRetryableStatus") {
		t.Error("no TypeScript declarations in the map — a project the architect " +
			"cannot read the declarations of is a list of filenames")
	}
	if !strings.Contains(m, "EVERY PATH IN THIS REPOSITORY") {
		t.Error("the map does not tell the architect the listing is complete")
	}
}

// The path index survives the content budget.
//
// A one-byte read budget reads nothing at all, and every path must still be
// there. This is the exact condition that made the real architect guess: it was
// told the listing was incomplete and given no way to find out what was in it.
func TestBaselineKeepsPathsWhenContentBudgetIsExhausted(t *testing.T) {
	_, root := phantomRepoFixture(t)

	limits := DefaultBaselineLimits()
	limits.MaxTotalBytes = 1
	b, err := LoadBaseline(root, limits)
	if err != nil {
		t.Fatal(err)
	}
	if !b.Truncated {
		t.Fatal("a one-byte budget did not report truncation")
	}
	if !b.Has("packages/network/src/retry.ts") {
		t.Fatal("a file past the read budget vanished from the repository — " +
			"'I could not read that' and 'that does not exist' are different answers")
	}
	if len(b.Paths) < 4 {
		t.Fatalf("the walk stopped at the read budget: only %d paths recorded", len(b.Paths))
	}
	// And a plan naming a real-but-unread file is still accepted.
	plan := Plan{
		Goal: "g",
		Tasks: []Task{{
			ID:       "T1",
			Title:    "Fix it",
			Files:    []string{"packages/network/src/retry.ts"},
			Criteria: []Criterion{{ID: "T1-AC1", Text: "works"}},
		}},
	}
	if err := ValidatePlanForRepo(plan, b); err != nil {
		t.Fatalf("a real path was refused because its contents were not read: %v", err)
	}
}
