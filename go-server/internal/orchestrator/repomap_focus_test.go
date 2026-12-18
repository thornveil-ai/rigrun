// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// repomap_focus_test.go - P0-140(a), second measurement.
//
// The path index closed half the row: the map lists every file, so the
// architect can no longer be told "the listing is incomplete" and fill the gap
// by inventing go-server/internal/backend/retry.go. ValidatePlanForRepo closed
// the other half by refusing a plan that names a path the repository does not
// have.
//
// Measured on C:\rigrun with both of those in place:
//
//	RepoMap (walk order)   bytes=164925  mentions isRetryableStatus=false
//	RepoMapForGoal         bytes=164896  mentions isRetryableStatus=true
//	paths=5299 truncated=false
//
// 5,299 paths, listing complete, and the walk-order map never mentioned the
// function the goal was about — declarations are budgeted and spent from the
// front, and 60,000 characters of Go run out long before
// rigrun-desktop/packages/network/src/retry.ts. An architect that cannot invent
// a path and cannot find the right one picks a wrong one that EXISTS, and a
// wrong-but-existing path passes validation by looking real.
//
// Every test below runs at the REAL budget (RepoMap's own default, passed as 0)
// against a fixture big enough to exhaust it, because the defect is a budget
// interacting with an order. An earlier version of this file used a small
// budget and a small fixture; the wiring test then passed with prompts.go
// calling the unfocused RepoMap, since everything fitted either way.
package orchestrator

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	// Many SMALL files, not a few large ones. The declaration loop skips an
	// entry that does not fit and keeps going, so a handful of oversized entries
	// leaves room for the small one at the end — which is not what a real
	// repository does. 1,200 small entries fill the
	// 60,000-character declaration budget several times over — the same
	// relationship the real repository has to it.
	bulkFiles        = 1200
	typesPerBulkFile = 1
)

// deepTargetFixture is a repository whose target file sorts LAST and whose bulk
// exhausts the declaration budget before the walk reaches it.
//
// The shape of the real failure: a pile of Go the walk sees first, and the file
// the goal is about at the far end of the tree. The directory names put the
// bulk ahead of the target under filepath.WalkDir's lexical order, which is
// what put go-server/ ahead of rigrun-desktop/ on the real repository.
func deepTargetFixture(t *testing.T) *Baseline {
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

	for i := 0; i < bulkFiles; i++ {
		var b strings.Builder
		b.WriteString("package bulk\n\n")
		for j := 0; j < typesPerBulkFile; j++ {
			fmt.Fprintf(&b, "type BulkThing%03d%02d struct{ Field int }\n\n", i, j)
			fmt.Fprintf(&b, "func NewBulkThing%03d%02d() *BulkThing%03d%02d { return nil }\n\n", i, j, i, j)
		}
		write(fmt.Sprintf("go-server/internal/bulk/mod%03d.go", i), b.String())
	}
	write("rigrun-desktop/packages/network/src/retry.ts", `
export const DEFAULT_RETRY_CONFIG = { maxAttempts: 3 };

export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}
`)

	b, err := LoadBaseline(root, DefaultBaselineLimits())
	if err != nil {
		t.Fatal(err)
	}
	return b
}

const retryGoal = "Fix isRetryableStatus so that HTTP 501 is not treated as retryable"

// The goal decides which declarations the budget is spent on.
//
// Revert declarationOrder to `b.Files` and this fails on the second assertion:
// the map is 60,000 characters of BulkThing and never names the function the
// goal is about.
func TestRepoMapForGoalHoistsTheFilesTheGoalNames(t *testing.T) {
	b := deepTargetFixture(t)

	walk := RepoMap(b, 0)
	if strings.Contains(walk, "isRetryableStatus") {
		t.Fatalf("the fixture does not reproduce the defect: walk order reached the "+
			"target inside the budget, so the focused map cannot be shown to fix "+
			"anything (map is %d bytes over %d files)", len(walk), len(b.Files))
	}
	// The control: the path is listed either way. Existence stopped being the
	// problem when the path index landed; findability did not.
	if !strings.Contains(walk, "rigrun-desktop/packages/network/src/retry.ts") {
		t.Fatal("the path index regressed — the target file is not even listed")
	}

	focused := RepoMapForGoal(b, 0, retryGoal)
	if !strings.Contains(focused, "isRetryableStatus") {
		t.Fatalf("a goal naming isRetryableStatus produced a map that never mentions it.\n"+
			"The architect is left choosing among %d files it was shown declarations "+
			"for, none of which has the function — and a wrong-but-existing path passes "+
			"ValidatePlanForRepo by looking real (P0-140a).", len(b.Files))
	}

	// A reordering, not a filter: nothing that fitted before may have been
	// dropped to make room.
	if len(focused) < len(walk)/2 {
		t.Errorf("the focused map is %d bytes against %d for walk order; this is "+
			"supposed to reorder the budget, not shrink it", len(focused), len(walk))
	}
	if !strings.Contains(focused, "BulkThing") {
		t.Error("hoisting the goal's files evicted every other declaration")
	}
	if strings.Index(focused, "isRetryableStatus") > strings.Index(focused, "BulkThing000") {
		t.Error("the goal's file was not hoisted; it merely happened to fit")
	}
}

// An empty goal, or one naming nothing the repository declares, changes nothing.
//
// The greenfield and ordinary-prose cases. A reordering that fired on unrelated
// English words would shuffle the map for every run and make the architect's
// input depend on wording rather than on content.
func TestRepoMapForGoalIsInertWithoutAKnownName(t *testing.T) {
	b := deepTargetFixture(t)
	base := RepoMap(b, 0)

	for _, goal := range []string{
		"",
		"   ",
		"make the retry behaviour better and faster please",
		"fix ThisNameIsNotDeclaredAnywhere",
	} {
		if got := RepoMapForGoal(b, 0, goal); got != base {
			t.Errorf("goal %q changed the map without naming anything the repository declares", goal)
		}
	}

	// Nil stays nil-safe: the architect prompt calls this before it knows
	// whether a repository was supplied.
	if got := RepoMapForGoal(nil, 0, "anything"); got != "" {
		t.Errorf("RepoMapForGoal(nil, ...) = %q, want empty", got)
	}
}

// The architect prompt actually calls the focused renderer.
//
// The wiring is the half that goes missing — a renderer with no caller is the
// zero-caller shape this project keeps finding, and the tests above would still
// pass with prompts.go calling RepoMap. That is not hypothetical: it is what
// the first version of this file failed to catch.
func TestArchitectPromptUsesTheFocusedRepoMap(t *testing.T) {
	b := deepTargetFixture(t)
	prompt := architectUser(retryGoal, "", b)

	if !strings.Contains(prompt, "isRetryableStatus") {
		t.Fatal("the architect prompt does not contain the declaration of the function " +
			"its own goal names — prompts.go is rendering the repository in walk order, " +
			"so the focused renderer has no caller (P0-140a)")
	}
	if !strings.Contains(prompt, "rigrun-desktop/packages/network/src/retry.ts") {
		t.Error("the architect prompt does not list the file that declares it")
	}
}
