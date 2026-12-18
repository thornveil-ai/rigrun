// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package elite

import (
	"go/ast"
	"go/parser"
	"go/token"
	"strings"
	"testing"
)

// Work that outlives its request must not carry the request's context.
//
// `go func() { evaluator.RunEvaluation(r.Context(), ...) }()` killed evaluation
// the instant the 202 was written, on every install, permanently — the endpoint
// answered "no results" forever and the desktop EvaluationPanel was deleted
// because of it. The two StartJob calls had the same shape.
//
// This is a source-shape test on purpose. The behavioural version would have to
// start a real trainer or evaluator and race a cancellation, and the defect is
// not in the behaviour of either — it is in which context the handler hands
// them. A grep is what a reviewer would do; this is that grep, enforced.
//
// It is the third instance of this shape found in one day (Code Mode's
// handleCodeModeAction was the first), which is why it is worth a guard rather
// than a comment.
func TestDetachedWorkDoesNotCarryTheRequestContext(t *testing.T) {
	fset := token.NewFileSet()
	pkg, err := parser.ParseDir(fset, ".", nil, 0)
	if err != nil {
		t.Fatalf("parsing the package: %v", err)
	}

	for _, p := range pkg {
		for name, file := range p.Files {
			if strings.HasSuffix(name, "_test.go") {
				continue
			}
			ast.Inspect(file, func(n ast.Node) bool {
				// Any goroutine body, and any call that starts long-lived work.
				var body ast.Node
				switch v := n.(type) {
				case *ast.GoStmt:
					body = v
				case *ast.CallExpr:
					sel, ok := v.Fun.(*ast.SelectorExpr)
					if !ok || sel.Sel.Name != "StartJob" {
						return true
					}
					body = v
				default:
					return true
				}

				ast.Inspect(body, func(inner ast.Node) bool {
					call, ok := inner.(*ast.CallExpr)
					if !ok {
						return true
					}
					// context.WithoutCancel(r.Context()) is the fix, and it
					// necessarily contains r.Context() — so stop descending
					// here rather than flagging the remedy as the defect.
					// (My first version of this test did exactly that.)
					if fn, ok := call.Fun.(*ast.SelectorExpr); ok && fn.Sel.Name == "WithoutCancel" {
						return false
					}
					sel, ok := call.Fun.(*ast.SelectorExpr)
					if !ok || sel.Sel.Name != "Context" {
						return true
					}
					ident, ok := sel.X.(*ast.Ident)
					if !ok || ident.Name != "r" {
						return true
					}
					t.Errorf("%s: work that outlives the request is given r.Context(), "+
						"which is cancelled as soon as the response is written. "+
						"Use context.WithoutCancel(r.Context()) so the request's values "+
						"travel with the work but its lifetime does not.",
						fset.Position(call.Pos()))
					return false
				})
				return true
			})
		}
	}
}

// THE POSITIVE CONTROL for the scan above (FINISH.md P3-190).
//
// The refusal is expressed as "walk the package and t.Errorf if you see
// r.Context() inside detached work". Every way that walk can find NOTHING
// produces the same silent pass: ParseDir given the wrong directory, a package
// with no goroutines left in it, a rename of StartJob, an ast.Inspect
// short-circuit introduced while tuning the WithoutCancel exemption above. The
// test would keep reporting the property it was never able to check -- which is
// the vacuity half of what P3-190 is about, in the file the gate flagged.
//
// So: the same walk, counting instead of judging. If it stops finding detached
// work at all, this fails and says so, and the guard above stops being able to
// pass by looking at nothing.
func TestTheDetachedWorkScanFindsDetachedWork(t *testing.T) {
	fset := token.NewFileSet()
	pkg, err := parser.ParseDir(fset, ".", nil, 0)
	if err != nil {
		t.Fatalf("parsing the package: %v", err)
	}
	if len(pkg) == 0 {
		t.Fatal("ParseDir found no package in this directory; the guard above walked nothing")
	}

	sites := 0
	nonTestFiles := 0
	for _, p := range pkg {
		for name, file := range p.Files {
			if strings.HasSuffix(name, "_test.go") {
				continue
			}
			nonTestFiles++
			ast.Inspect(file, func(n ast.Node) bool {
				switch v := n.(type) {
				case *ast.GoStmt:
					sites++
				case *ast.CallExpr:
					if sel, ok := v.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "StartJob" {
						sites++
					}
				}
				return true
			})
		}
	}

	if nonTestFiles == 0 {
		t.Fatal("no non-test file in this package; the guard above had nothing to inspect")
	}
	if sites == 0 {
		t.Fatalf("the scan found no goroutine and no StartJob call across %d non-test file(s). "+
			"TestDetachedWorkDoesNotCarryTheRequestContext therefore passes without checking "+
			"anything -- either the detached work moved, or StartJob was renamed, or the walk broke.",
			nonTestFiles)
	}
}
