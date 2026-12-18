// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/orchestrator"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-560 — A READINESS GATE MUST NAME EVERY PRECONDITION THE NEXT
// ACTION ENFORCES. THE GENERAL INSTRUMENT, NOT THE INSTANCE.
// ---------------------------------------------------------------------------
//
// P0-407 is one instance: the architect was required by the very next click and
// checked by no gate, so the product said READY and answered 412. Fixing that
// instance leaves the SHAPE — the next dependency added to
// `newOrchestratorRunner` will be invisible to the gate in exactly the same
// way, and nobody will find out until a user does.
//
// So this test reads the runner constructor's SOURCE. `newOrchestratorRunner`
// is the sole place a runner is built — six handlers call it and every one of
// them turns its error into 412 — which makes its refusals the complete list of
// things that must be true before "Build (agentic)" can do anything. Each
// refusal is mapped, here, to the gate dependency that reports it. Add a
// refusal without adding a dependency and this fails, naming both halves.
//
// WAVES.md calls this the P3-361 model: *"a cross-module text match, pinned by
// a test that reads the other module's source and fails when the assumption
// expires."* It is deliberately a SOURCE read rather than a behavioural probe:
// a behavioural probe can only find preconditions it happens to trip, and the
// whole defect class is a precondition nobody thought to trip.
//
// THE LEDGER LIVES HERE, not in production code. A `var` in the server package
// listing its own preconditions would be a zero-caller declaration — this
// repo's signature defect — and would also be edited by the same hand that adds
// the refusal, which is the hand that just forgot.

// runnerPreconditionDeps maps each refusal branch in `newOrchestratorRunner` to
// the gate dependency that must report it.
//
// One entry per `return nil, <error>` in that function, in source order. When
// this list and the source disagree, the source is right and this list is
// out of date — and the gate is probably out of date with it, which is the
// failure being prevented.
var runnerPreconditionDeps = []struct {
	// Why is the refusal, in the words of the person adding it.
	Why string
	// Dep is the gate dependency name that reports this precondition, or "" if
	// the refusal is deliberately NOT gateable — in which case Why must say so
	// and say what the user sees instead.
	Dep string
}{
	{
		Why: "no architect model configured — the planning role is cloud-only and has no default, " +
			"because which model architects is a cost decision measured in real money",
		Dep: orchestrator.DepArchitect,
	},
	{
		Why: "Air-gapped posture forbids non-local architect or build role endpoints — " +
			"surfaced on the architect dependency via BlockedReason",
		Dep: orchestrator.DepArchitect,
	},
}

// THE INSTRUMENT. Every refusal in the runner constructor is accounted for.
func TestEveryRunnerPreconditionIsADeclaredGateDependency(t *testing.T) {
	refusals := refusalsIn(t, "orchestrator_api.go", "newOrchestratorRunner")

	if len(refusals) != len(runnerPreconditionDeps) {
		t.Fatalf(`newOrchestratorRunner has %d refusal branch(es); runnerPreconditionDeps declares %d.

A refusal here is a 412 from all six handlers that construct a runner. If the
gate does not report the dependency it refuses on, the product says READY and
then refuses — FINISH.md P0-407, measured in a packaged build.

Refusals found in source:
  %s

Add the new one to runnerPreconditionDeps above AND give it a dependency in
orchestrator.EvaluateAgenticGate, or state in Why why it cannot be gated.`,
			len(refusals), len(runnerPreconditionDeps), strings.Join(refusals, "\n  "))
	}

	// A fully satisfied verdict still has to LIST every dependency: the list is
	// the contract, and a dependency that only appears when it fails cannot be
	// checked by anything.
	gate := orchestrator.EvaluateAgenticGate(
		threeAnsweringModels(),
		orchestrator.CloudPosture{},
		orchestrator.ArchitectPosture{Determined: true, Model: "deepseek/deepseek-chat"},
		time.Now().UTC(),
	)
	if !gate.Ready {
		t.Fatalf("precondition for this test: a fully-satisfied gate should be ready, got %+v", gate.Dependencies)
	}

	have := map[string]orchestrator.DepState{}
	for _, d := range gate.Dependencies {
		have[d.Name] = d.State
	}
	for i, p := range runnerPreconditionDeps {
		if p.Dep == "" {
			if strings.TrimSpace(p.Why) == "" {
				t.Errorf("runnerPreconditionDeps[%d] is ungated and gives no reason", i)
			}
			continue
		}
		state, ok := have[p.Dep]
		if !ok {
			t.Errorf(`the runner refuses on %q and the gate reports no dependency of that name.

Refusal: %s
Gate dependencies: %v

A gate that does not check a dependency the next action requires is worse than
no gate: it converts a knowable refusal into a surprise.`, p.Dep, p.Why, gate.Dependencies)
			continue
		}
		if state != orchestrator.DepSatisfied {
			t.Errorf("dependency %q = %q on a verdict that should be fully satisfied", p.Dep, state)
		}
	}
}

// And the other direction: a gate that lists nothing has checked nothing.
//
// An empty dependency list must never be READY. Without this, deleting the
// dependency ledger would make every verdict vacuously ready — the
// twelve-vacuous-gates failure, reintroduced by a deletion rather than by a
// mistake.
func TestAGateThatListsNoDependenciesIsNotReady(t *testing.T) {
	gate := orchestrator.EvaluateAgenticGate(
		threeAnsweringModels(),
		orchestrator.CloudPosture{},
		orchestrator.ArchitectPosture{Determined: true, Model: "deepseek/deepseek-chat"},
		time.Now().UTC(),
	)
	if len(gate.Dependencies) == 0 {
		t.Fatal("the gate returned a verdict with an empty dependency list; " +
			"a conclusion with no working behind it is the shape this instrument exists to stop")
	}
}

// threeAnsweringModels is the reference rig, enough to satisfy the model
// dependency completely so the architect is what these cases are about.
func threeAnsweringModels() []orchestrator.ProbedModel {
	return []orchestrator.ProbedModel{
		{Endpoint: "http://100.64.0.1:8087", Source: "tailscale", Peer: "rigrun-elite", ID: "qwen3.8-27b", Answered: true},
		{Endpoint: "http://100.64.0.1:8088", Source: "tailscale", Peer: "rigrun-elite", ID: "muse-glimmer-30b", Answered: true},
		{Endpoint: "http://100.64.0.1:8089", Source: "tailscale", Peer: "rigrun-elite", ID: "gemma4-26b-a4b", Answered: true},
	}
}

// refusalsIn returns one line per `return nil, <expr>` in the named function.
//
// Parsed, not grepped. A regex over this file would match the string "return
// nil," inside a comment or a nested literal, and a gate that miscounts its own
// input is the thing being prevented two levels up.
func refusalsIn(t *testing.T, file, fn string) []string {
	t.Helper()
	fset := token.NewFileSet()
	parsed, err := parser.ParseFile(fset, file, nil, parser.ParseComments)
	if err != nil {
		// WAVES.md: if a gate's input does not resolve to something real, that
		// is COULD NOT CHECK — and in `go test` the only honest rendering of
		// that is a failure that says so, never a silent pass.
		t.Fatalf("COULD NOT CHECK: %s did not parse: %v", file, err)
	}

	var decl *ast.FuncDecl
	ast.Inspect(parsed, func(n ast.Node) bool {
		fd, ok := n.(*ast.FuncDecl)
		if ok && fd.Name != nil && fd.Name.Name == fn {
			decl = fd
		}
		return decl == nil
	})
	if decl == nil {
		t.Fatalf("COULD NOT CHECK: %s has no function %s. It is the sole runner "+
			"constructor and six handlers turn its error into 412; if it was renamed, "+
			"this instrument must follow it rather than quietly find nothing.", file, fn)
	}

	var out []string
	ast.Inspect(decl.Body, func(n ast.Node) bool {
		ret, ok := n.(*ast.ReturnStmt)
		if !ok || len(ret.Results) != 2 {
			return true
		}
		// A refusal is `return nil, <something>`: no runner, and an error.
		if id, ok := ret.Results[0].(*ast.Ident); !ok || id.Name != "nil" {
			return true
		}
		pos := fset.Position(ret.Pos())
		out = append(out, fmt.Sprintf("%s  (%s:%d)", exprText(ret.Results[1]), file, pos.Line))
		return true
	})
	return out
}

// exprText renders just enough of the error expression to identify it in a
// failure message.
func exprText(e ast.Expr) string {
	switch v := e.(type) {
	case *ast.CallExpr:
		for _, a := range v.Args {
			if lit, ok := a.(*ast.BasicLit); ok && lit.Kind == token.STRING {
				return strings.Trim(lit.Value, "\"`")
			}
		}
		return "call"
	case *ast.Ident:
		return v.Name
	default:
		return "expression"
	}
}
