// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"fmt"
	"path"
	"regexp"
	"sort"
	"strings"
)

// Contracts that refer to things no task will build.
//
// The plan's "provides" entries are the interface every downstream task is
// written against, and they routinely name types from OTHER tasks in the plan —
// a parser exposes `func (p *Parser) ParseProgram() *ast.Program`, and the ast
// package belongs to somebody else. When that somebody never declares the type,
// the plan is unsatisfiable before a single model runs, and nothing notices
// until three tasks later.
//
// Measured on a seven-task interpreter. T4's contract named `ast.Program`; the
// two tasks that own the ast package declared Node, Expression, Statement,
// Identifier and six literal types between them, and no Program. T4 failed with
// `undefined: ast.Program` on attempt 1, attempt 2 and attempt 3 — the identical
// error each time, because the missing type lives in a file T4 is not allowed to
// write. Three coder generations, a full attempt budget, and a red project
// suite, all decided the moment the plan was written.
//
// This is arithmetic, not judgement, so it runs at plan time and costs nothing.

// qualifiedTypeRe finds package-qualified type references: ast.Program, and the
// pointer and slice forms around it. The package half must start lower-case and
// the type half upper-case, which is Go's own convention and keeps method calls
// on lower-case receivers out of the results.
var qualifiedTypeRe = regexp.MustCompile(`\b([a-z][a-z0-9_]*)\.([A-Z]\w*)\b`)

// ContractHole is one contract entry naming something the plan never builds.
type ContractHole struct {
	// Task is the task whose contract makes the reference.
	Task string
	// Package is the referenced package, owned by some other task in the plan.
	Package string
	// Name is the type that package never declares.
	Name string
	// Owners are the tasks that write that package, and so the ones that would
	// have to declare it.
	Owners []string
}

func (h ContractHole) String() string {
	return fmt.Sprintf("%s promises %s.%s, which no task declares (package %q is written by %s)",
		h.Task, h.Package, h.Name, h.Package, strings.Join(h.Owners, ", "))
}

// ContractHoles finds contract entries that reference types no task provides.
//
// Only packages the PLAN owns are considered. A reference to http.Handler or
// time.Duration is not a hole — the standard library builds those — and the
// check has no business having an opinion about anything it is not responsible
// for creating.
func ContractHoles(p Plan) []ContractHole {
	// Which tasks write each package, by directory name.
	owners := map[string][]string{}
	for _, t := range p.Tasks {
		for _, f := range t.Files {
			rel := SafeRelPath(f)
			if rel == "" || !strings.HasSuffix(rel, ".go") {
				continue
			}
			pkg := path.Base(path.Dir(rel))
			if pkg == "." || pkg == "/" {
				continue
			}
			if !contains(owners[pkg], t.ID) {
				owners[pkg] = append(owners[pkg], t.ID)
			}
		}
	}

	// Every name any task promises, per package.
	declared := map[string]map[string]bool{}
	for _, t := range p.Tasks {
		for _, f := range t.Files {
			rel := SafeRelPath(f)
			if rel == "" || !strings.HasSuffix(rel, ".go") {
				continue
			}
			pkg := path.Base(path.Dir(rel))
			if declared[pkg] == nil {
				declared[pkg] = map[string]bool{}
			}
			for _, provided := range t.Provides {
				for _, name := range declaredNames(provided) {
					declared[pkg][name] = true
				}
			}
		}
	}

	var holes []ContractHole
	seen := map[string]bool{}
	for _, t := range p.Tasks {
		// A task's own package is not a hole: it is about to write it, and
		// "provides" names the contract rather than every helper in the file.
		own := map[string]bool{}
		for _, f := range t.Files {
			if rel := SafeRelPath(f); strings.HasSuffix(rel, ".go") {
				own[path.Base(path.Dir(rel))] = true
			}
		}

		for _, provided := range t.Provides {
			for _, m := range qualifiedTypeRe.FindAllStringSubmatch(provided, -1) {
				pkg, name := m[1], m[2]
				if own[pkg] || len(owners[pkg]) == 0 || declared[pkg][name] {
					continue
				}
				key := t.ID + "|" + pkg + "." + name
				if seen[key] {
					continue
				}
				seen[key] = true
				holes = append(holes, ContractHole{
					Task: t.ID, Package: pkg, Name: name, Owners: owners[pkg],
				})
			}
		}
	}
	sort.Slice(holes, func(i, j int) bool {
		if holes[i].Task != holes[j].Task {
			return holes[i].Task < holes[j].Task
		}
		return holes[i].Name < holes[j].Name
	})
	return holes
}

// declaredNames pulls the identifiers a "provides" entry declares.
//
// Both halves matter. `type Program struct { ... }` declares Program, and
// `func (p *Parser) ParseProgram() *ast.Program` declares ParseProgram — but a
// receiver type is also a declaration as far as this check is concerned, since
// a task promising a method on *Parser is promising Parser exists.
func declaredNames(provided string) []string {
	s := strings.TrimSpace(provided)
	var out []string
	if m := declNameRe.FindStringSubmatch(s); len(m) == 2 {
		out = append(out, m[1])
	}
	// The receiver, when there is one.
	if strings.HasPrefix(s, "func (") {
		if end := strings.Index(s, ")"); end > 0 {
			recv := s[len("func ("):end]
			fields := strings.Fields(recv)
			if len(fields) > 0 {
				out = append(out, strings.TrimPrefix(strings.TrimSpace(fields[len(fields)-1]), "*"))
			}
		}
	}
	return out
}

func contains(list []string, want string) bool {
	for _, s := range list {
		if s == want {
			return true
		}
	}
	return false
}

// RepairContractHoles closes every hole by making the owning task declare it.
//
// A hole is not ambiguous about the fix. If T4's contract promises ast.Program
// and T2 is the task that writes the ast package, then T2 has to declare
// Program — there is no other task that could, and no other type it could mean.
// So it is repaired rather than reported: the owning task's contract gains the
// type, and the coder that writes that package is now told to expose it.
//
// This replaces two worse designs, both of which shipped. Refusing the plan
// outright turned a probable defect into a build that would not start at all.
// Attaching a warning and running anyway left the user reading a note about a
// failure the system had already predicted and chosen not to prevent.
//
// The dependency edge is added too, when the owner is an earlier task. A task
// that calls another's package depends on it whether or not the architect said
// so, and without the edge the scheduler may run them at the same time — which
// is how a task ends up compiled against a package that does not exist yet.
//
// Returns the repaired plan and a line per repair, for the trace.
func RepairContractHoles(p Plan) (Plan, []string) {
	holes := ContractHoles(p)
	if len(holes) == 0 {
		return p, nil
	}

	index := make(map[string]int, len(p.Tasks))
	for i, t := range p.Tasks {
		index[t.ID] = i
	}

	var notes []string
	for _, h := range holes {
		// The first owner listed, which is the earliest task writing that
		// package: the type belongs with the foundation, not with a later file
		// that happens to share the directory.
		owner, ok := index[h.Owners[0]]
		if !ok {
			continue
		}
		decl := "type " + h.Name
		if !containsDecl(p.Tasks[owner].Provides, h.Name) {
			p.Tasks[owner].Provides = append(p.Tasks[owner].Provides, decl)
			notes = append(notes, fmt.Sprintf("%s now declares %s, which %s promises",
				p.Tasks[owner].ID, h.Name, h.Task))
		}

		// And the edge, if it is safe to add: the owner must come first, or the
		// scheduler would be given a cycle.
		ref, ok := index[h.Task]
		if !ok || owner >= ref {
			continue
		}
		if !contains(p.Tasks[ref].Needs, p.Tasks[owner].ID) {
			p.Tasks[ref].Needs = append(p.Tasks[ref].Needs, p.Tasks[owner].ID)
			notes = append(notes, fmt.Sprintf("%s now depends on %s, whose package it calls",
				p.Tasks[ref].ID, p.Tasks[owner].ID))
		}
	}
	return p, notes
}

// containsDecl reports whether any contract entry already declares this name.
func containsDecl(provides []string, name string) bool {
	for _, p := range provides {
		for _, declared := range declaredNames(p) {
			if declared == name {
				return true
			}
		}
	}
	return false
}

// ImpliedTestPaths returns the test file each assigned source file owns.
//
// The architect is asked for implementation paths and does not reliably list
// test paths — Gemini listed none at all, across six tasks, for a goal that
// explicitly asked for table-driven tests. The coder therefore invents a
// location, and on a task owning two packages it has two plausible homes and no
// reason to prefer either.
//
// Measured: T1 owned token/token.go and lexer/lexer.go, and the coder put
// TestNextToken — a test of lexer.Lexer — in token/token_test.go. It compiled,
// failed its own tests, and took three attempts and an escalation to sort out.
//
// Derived rather than requested, because a rule the architect must remember is a
// rule that gets forgotten: foo.go owns foo_test.go, always, in the package it
// already lives in. Nothing to guess and nothing to assign.
func ImpliedTestPaths(files []string) []string {
	var out []string
	seen := map[string]bool{}
	for _, f := range files {
		rel := SafeRelPath(f)
		if rel == "" || !strings.HasSuffix(rel, ".go") || strings.HasSuffix(rel, "_test.go") {
			continue
		}
		t := strings.TrimSuffix(rel, ".go") + "_test.go"
		if seen[t] {
			continue
		}
		seen[t] = true
		out = append(out, t)
	}
	return out
}

// PackagesOf returns the distinct directories a task's files live in.
//
// More than one means the task spans packages, which is the shape that produced
// the misplaced test above: two homes, no stated preference.
func PackagesOf(files []string) []string {
	var out []string
	seen := map[string]bool{}
	for _, f := range files {
		rel := SafeRelPath(f)
		if rel == "" || !strings.HasSuffix(rel, ".go") {
			continue
		}
		d := path.Dir(rel)
		if seen[d] {
			continue
		}
		seen[d] = true
		out = append(out, d)
	}
	sort.Strings(out)
	return out
}
