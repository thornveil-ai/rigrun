// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"fmt"
	"sort"
	"strings"
	"sync"
)

// Workspace is a run's shared dev area: the accumulated file tree that every
// role sees, rather than whatever the last model happened to emit.
//
// This exists because of a failure that looked like a model problem and was
// not. On a three-task interpreter build the coder wrote five files, the
// compile gate rejected one line in one of them, and the revision — sensibly —
// re-emitted only the file it was fixing. The gate then staged only that file,
// the other four vanished, and the next compile failed with
//
//	go: finding module for package rigrun.local/app/pkg/lexer
//
// which is not a code defect at all: it is the workspace telling the model that
// work it had already completed no longer existed. The task burned its whole
// attempt budget and finished unverified.
//
// The rule that fixes it is the one any developer already assumes: writing a
// file changes that file and leaves the rest of the tree alone. A revision is
// an overlay, not a replacement.
//
// Containment is unchanged from the rest of this package — every path goes
// through SafeRelPath, which neutralises traversal, drive letters and leading
// slashes into ordinary relative paths. A model cannot name a location outside
// the run's own directory; a path that tries lands inside the sandbox instead
// of being refused, which keeps a badly-formatted path from silently costing a
// task its output.
type Workspace struct {
	mu    sync.Mutex
	files map[string]GeneratedFile
	// order preserves first-write order so listings read the way the project
	// was built rather than alphabetically by accident.
	order []string
}

// NewWorkspace returns an empty workspace.
func NewWorkspace() *Workspace {
	return &Workspace{files: make(map[string]GeneratedFile)}
}

// Seed loads the files produced by already-completed tasks.
//
// Later tasks build on earlier ones, so T3's compile has to see T1's package.
func (w *Workspace) Seed(prior []TaskResult) {
	for _, res := range prior {
		files := res.Files
		if len(files) == 0 {
			files = ExtractFiles(res.Task.ID, res.Final)
		}
		w.Apply(files)
	}
}

// Apply overlays files onto the workspace and reports the paths it touched.
//
// Newest write wins per path; paths not mentioned are left exactly as they
// were. That asymmetry is the whole point of the type.
func (w *Workspace) Apply(files []GeneratedFile) []string {
	w.mu.Lock()
	defer w.mu.Unlock()

	var touched []string
	for _, f := range files {
		rel := SafeRelPath(f.Path)
		if rel == "" {
			continue
		}
		if _, seen := w.files[rel]; !seen {
			w.order = append(w.order, rel)
		}
		f.Path = rel
		w.files[rel] = f
		touched = append(touched, rel)
	}
	return touched
}

// Files returns the whole tree as it currently stands, in write order.
func (w *Workspace) Files() []GeneratedFile {
	w.mu.Lock()
	defer w.mu.Unlock()

	out := make([]GeneratedFile, 0, len(w.order))
	for _, p := range w.order {
		out = append(out, w.files[p])
	}
	return out
}

// Owned returns just the files whose paths are in the given set, in write
// order — a task's own output, separated from the tree it was seeded with.
func (w *Workspace) Owned(paths map[string]bool) []GeneratedFile {
	w.mu.Lock()
	defer w.mu.Unlock()

	out := make([]GeneratedFile, 0, len(paths))
	for _, p := range w.order {
		if paths[p] {
			out = append(out, w.files[p])
		}
	}
	return out
}

// Empty reports whether anything has been written yet.
func (w *Workspace) Empty() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.files) == 0
}

// Manifest renders the tree for a prompt: what exists, and how big it is.
//
// Given to the coder so a revision knows the rest of its work is still there.
// Without it the model has to guess whether re-emitting every file is required,
// and guessing wrong in the cheap direction is what produced the failure this
// type exists to prevent.
func (w *Workspace) Manifest() string {
	w.mu.Lock()
	defer w.mu.Unlock()

	if len(w.order) == 0 {
		return ""
	}
	paths := append([]string(nil), w.order...)
	sort.Strings(paths)

	var b strings.Builder
	for _, p := range paths {
		fmt.Fprintf(&b, "  %s (%d lines)\n", p, w.files[p].Lines)
	}
	return b.String()
}

// AsRun adapts the workspace to the shape Materialize writes.
func (w *Workspace) AsRun() *StoredRun {
	return &StoredRun{Results: []TaskResult{{
		Task:  Task{ID: "workspace"},
		Files: w.Files(),
	}}}
}

// ProtectedPaths returns the files already owned by earlier tasks.
//
// A task may create a file nobody assigned it — that is a judgement call the
// implementer is allowed to make. Overwriting a file another task already
// produced is not: the workspace applies whole files, so the second write
// destroys the first completely.
//
// Observed: the architect assigned T6 "eval/builtin.go, lang.go, lang_test.go"
// and the coder wrote eval/evaluator.go too, wiping out T5's evaluator wholesale
// and taking its verdict with it. Nothing noticed, because plan-time validation
// checks what the architect ASSIGNED and this was what the coder DID.
func ProtectedPaths(prior []TaskResult) map[string]string {
	owned := make(map[string]string)
	for _, res := range prior {
		files := res.Files
		if len(files) == 0 {
			files = ExtractFiles(res.Task.ID, res.Final)
		}
		for _, f := range files {
			if rel := SafeRelPath(f.Path); rel != "" {
				owned[rel] = res.Task.ID
			}
		}
	}
	return owned
}

// SplitProtectedWrites separates a task's output into files it may write and
// files that belong to an earlier task.
func SplitProtectedWrites(
	files []GeneratedFile, protected map[string]string, self string,
) (allowed []GeneratedFile, rejected map[string]string) {
	rejected = make(map[string]string)
	for _, f := range files {
		rel := SafeRelPath(f.Path)
		if owner, taken := protected[rel]; taken && owner != self {
			rejected[rel] = owner
			continue
		}
		allowed = append(allowed, f)
	}
	return allowed, rejected
}

// Remove deletes a path from the workspace.
//
// Used for exactly one thing: dropping a test file the coder wrote for itself
// that will not compile. The implementation beside it is kept, because a comma
// in a table-driven case says nothing about the code it was meant to exercise —
// and the tests that actually judge the task were written by something else.
func (w *Workspace) Remove(path string) {
	rel := SafeRelPath(path)
	if rel == "" {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	delete(w.files, rel)
	for i, p := range w.order {
		if p == rel {
			w.order = append(w.order[:i], w.order[i+1:]...)
			break
		}
	}
}
