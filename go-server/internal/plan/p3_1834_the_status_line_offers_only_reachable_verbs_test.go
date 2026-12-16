// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package plan

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// FINISH.md P3-1834 / P3-2881 -- "Plan ready: 5 steps. Approve, reject, or
// edit." THERE IS NO EDIT.
//
// The Review status line is the ONLY channel the desktop panel reads (see the
// ModeIdle comment above it: "status-only: state/active/summary"), so every
// verb it enumerates is a promise about the panel's buttons. The panel holds
// exactly two, Approve and Reject, and no editable field.
//
// The controller DOES have EditStep / InsertStepAt / RemoveStep. They are this
// repository's dominant shape -- a built feature whose halves were never
// joined: zero non-test callers anywhere in go-server, and no HTTP route.
//
// So the string was not wrong about the CONTROLLER, it was wrong about the
// PRODUCT, and the difference is not something a human re-reading the literal
// would catch. This test asks the tree instead: if a mutation method has no
// non-test caller, the status line may not advertise it -- and the day someone
// wires the route, this test is what tells them to put the word back.
//
// The P0-1160 model: a cross-module text match pinned by a test that reads the
// other module and fails when the assumption expires.

// planVerbs maps a word the Review status line might advertise to the
// controller methods that would have to be REACHABLE for it to be true.
var planVerbs = map[string][]string{
	"edit": {"EditStep", "InsertStepAt", "RemoveStep"},
}

func nonTestCallersOf(t *testing.T, method string) []string {
	t.Helper()
	dir, err := os.Getwd() // .../go-server/internal/plan
	if err != nil {
		t.Fatalf("COULD NOT CHECK (exit 2): cannot resolve working directory: %v", err)
	}
	root := filepath.Dir(filepath.Dir(dir)) // .../go-server
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("COULD NOT CHECK (exit 2): expected go.mod at %s: %v", root, err)
	}
	var hits []string
	err = filepath.Walk(root, func(p string, info os.FileInfo, werr error) error {
		if werr != nil {
			return werr
		}
		if info.IsDir() {
			if name := info.Name(); name == "node_modules" || name == "vendor" || name == ".git" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") {
			return nil
		}
		// The declaration itself is not a call.
		if filepath.Base(p) == "codemode.go" {
			return nil
		}
		b, rerr := os.ReadFile(p)
		if rerr != nil {
			return rerr
		}
		if strings.Contains(string(b), "."+method+"(") {
			rel, _ := filepath.Rel(root, p)
			hits = append(hits, rel)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("COULD NOT CHECK (exit 2): walking go-server: %v", err)
	}
	return hits
}

func TestReviewStatusLineOffersOnlyReachableVerbs(t *testing.T) {
	c := NewCodeModeController(nil)
	c.state = ModeReview
	c.currentPlan = &Plan{Steps: []PlanStep{{ID: "1", Description: "one"}}}
	line := c.StatusSummary()

	if !strings.Contains(strings.ToLower(line), "approve") ||
		!strings.Contains(strings.ToLower(line), "reject") {
		t.Fatalf("the Review line no longer names the two buttons the panel has: %q", line)
	}

	for verb, methods := range planVerbs {
		var reachable []string
		for _, m := range methods {
			reachable = append(reachable, nonTestCallersOf(t, m)...)
		}
		advertised := strings.Contains(strings.ToLower(line), verb)
		switch {
		case advertised && len(reachable) == 0:
			t.Errorf("the Review status line advertises %q -- %q -- but %v have "+
				"NO non-test caller anywhere in go-server and no HTTP route, so the "+
				"panel cannot offer it. Either wire a route or drop the word.",
				verb, line, methods)
		case !advertised && len(reachable) > 0:
			t.Errorf("%v now have non-test callers (%v), so %q is a real option "+
				"and the Review status line no longer names it: %q",
				methods, reachable, verb, line)
		}
	}
}
