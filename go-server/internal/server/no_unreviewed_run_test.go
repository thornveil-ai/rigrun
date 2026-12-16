// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"go/ast"
	"go/parser"
	"go/token"
	"strings"
	"testing"
)

// P0-80, the structural half.
//
// TestRunEndpointRefusesAGoalWithNoReviewedPlan proves that today's two
// execution endpoints ask for a plan. It cannot prove anything about the third
// one somebody adds next month, and "the sibling endpoint did not get the gate"
// IS the defect — handleStartBuild had the refusal for as long as
// handleOrchestratorRun did not.
//
// orchestrator.Runner has two entry points and the difference between them is
// the whole item:
//
//	Run(ctx, goal, ...)      plans, then executes. No human in between.
//	RunPlan(ctx, plan, ...)  executes a plan it was handed.
//
// Run is legitimate — the orchestrator package's own tests drive it, and a
// future CLI with an explicit --yes might too. What it must never be is
// reachable from an HTTP handler, because over HTTP there is no human to show
// the plan to and no place to pause. So the rule is stated where it can be
// checked mechanically: nothing in package server calls it.
//
// This is a source-shape test on purpose. The behavioural version can only
// observe the endpoints that exist; the failure being guarded against is an
// endpoint that does not exist yet.
func TestNoHTTPHandlerPlansAndExecutesInOneCall(t *testing.T) {
	fset := token.NewFileSet()
	pkgs, err := parser.ParseDir(fset, ".", nil, 0)
	if err != nil {
		t.Fatalf("parsing package server: %v", err)
	}

	scanned := 0
	for _, p := range pkgs {
		for name, file := range p.Files {
			if strings.HasSuffix(name, "_test.go") {
				continue
			}
			scanned++
			ast.Inspect(file, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				sel, ok := call.Fun.(*ast.SelectorExpr)
				if !ok || sel.Sel.Name != "Run" {
					return true
				}
				// Narrow to the orchestrator runner. Package server calls
				// plenty of unrelated .Run methods (servers, limiters, jobs);
				// matching every one of them would make this test noise, and a
				// test that is noise gets deleted.
				recv, ok := sel.X.(*ast.Ident)
				if !ok || !strings.Contains(strings.ToLower(recv.Name), "runner") {
					return true
				}
				pos := fset.Position(call.Pos())
				t.Errorf("%s:%d calls %s.Run — that plans a goal and executes it in one call, "+
					"with nothing between the architect writing the plan and the coder acting on it. "+
					"An HTTP handler has no human to show the plan to. Use %s.RunPlan with a plan the "+
					"caller supplied, and refuse the request when it supplies none: "+
					"see planRequiredForExecution.",
					pos.Filename, pos.Line, recv.Name, recv.Name)
				return true
			})
		}
	}

	if scanned == 0 {
		t.Fatal("no non-test source files were parsed; this test is asserting nothing")
	}
}
