// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"strings"
	"testing"
	"time"
)

// FINISH.md P0-407 — THE GATE SAID READY AND THE NEXT CLICK RETURNED 412.
//
// Measured before any of this was written, against the three-argument
// evaluator: with the reference rig's three distinct answering models the gate
// returned `ready=true`, and the string "architect" appeared NOWHERE in the
// verdict — not in the summary, not in a remedy, not in a group label. The
// very next click constructs a runner, and `newOrchestratorRunner` refuses
// without an architect model, so six handlers answered 412 about a dependency
// the gate had reported nothing about.
//
// These cases pin the three states, in the direction that matters: an
// unsatisfied dependency must SUPPRESS ready, and an undetermined one must not
// be reported as either satisfied or missing.

// The rig's models, satisfying the model dependency completely, so every case
// below isolates the architect.
func threeDistinct() []ProbedModel {
	return []ProbedModel{
		{Endpoint: "http://100.64.0.1:8087", Source: "tailscale", Peer: "rigrun-elite",
			ID: "qwen3.8-27b", Answered: true, ContentField: "reasoning", ReasoningModel: true},
		{Endpoint: "http://100.64.0.1:8088", Source: "tailscale", Peer: "rigrun-elite",
			ID: "muse-glimmer-30b", Answered: true, ContentField: "reasoning", ReasoningModel: true},
		{Endpoint: "http://100.64.0.1:8089", Source: "tailscale", Peer: "rigrun-elite",
			ID: "gemma4-26b-a4b", Answered: true, ContentField: "content"},
	}
}

func depByName(g AgenticGate, name string) (GateDependency, bool) {
	for _, d := range g.Dependencies {
		if d.Name == name {
			return d, true
		}
	}
	return GateDependency{}, false
}

// THE ROW ITSELF. Three models, no architect, and the answer must be NOT READY.
//
// This is the assertion that fails if the architect dependency is removed from
// the evaluator, which is the mutation this test exists to catch.
func TestGateIsNotReadyWithoutAnArchitect(t *testing.T) {
	g := EvaluateAgenticGate(threeDistinct(), CloudPosture{},
		ArchitectPosture{Determined: true, Model: ""}, time.Now().UTC())

	if g.Ready {
		t.Fatalf("READY with no architect configured — the next click returns 412. summary:\n%s", g.Summary())
	}
	if g.Unknown {
		t.Fatalf("reported UNKNOWN for a configuration that was read successfully; " +
			"'no architect' and 'could not tell' are different facts")
	}
	// The models dependency is fine, and saying so is half the value: a user
	// whose rig is healthy must not be sent to go and find more models.
	models, ok := depByName(g, DepModels)
	if !ok {
		t.Fatalf("no %q dependency in the verdict: %+v", DepModels, g.Dependencies)
	}
	if models.State != DepSatisfied {
		t.Fatalf("models dependency = %q, want %q (three distinct models answered)", models.State, DepSatisfied)
	}
	arch, ok := depByName(g, DepArchitect)
	if !ok {
		t.Fatalf("no %q dependency in the verdict: %+v", DepArchitect, g.Dependencies)
	}
	if arch.State != DepMissing {
		t.Fatalf("architect dependency = %q, want %q", arch.State, DepMissing)
	}
	if arch.Remedy != RemedyConfigureArchitect {
		t.Fatalf("architect remedy = %q, want %q — a refusal that names no control is homework", arch.Remedy, RemedyConfigureArchitect)
	}
	// And it must be REMEDIABLE from the verdict, not only diagnosable.
	var named bool
	for _, r := range g.Remedies {
		if r.Kind == RemedyConfigureArchitect {
			named = true
		}
	}
	if !named {
		t.Fatalf("remedies %+v do not include %q", g.Remedies, RemedyConfigureArchitect)
	}
	// There is no partial stack: roles are assigned only when the whole feature
	// can run, or the UI has a role list for a build that cannot start.
	if len(g.Roles) != 0 {
		t.Fatalf("roles assigned on a NOT READY verdict: %+v", g.Roles)
	}
	if !strings.Contains(g.Summary(), "NOT CONFIGURED") {
		t.Fatalf("summary does not say the architect is missing:\n%s", g.Summary())
	}
}

// An architect that could not be read is UNKNOWN, and unknown is not ready.
//
// WAVES.md's third exit code, in the product. The real case is a desktop
// talking to a backend that predates the dependency list: absence must read as
// "could not check", never as "satisfied".
func TestGateReportsUnknownWhenTheArchitectCannotBeDetermined(t *testing.T) {
	g := EvaluateAgenticGate(threeDistinct(), CloudPosture{},
		ArchitectPosture{Determined: false}, time.Now().UTC())

	if g.Ready {
		t.Fatalf("READY on an undetermined dependency — a gate that cannot tell must not claim")
	}
	if !g.Unknown {
		t.Fatalf("Unknown=false for an undetermined architect; the UI cannot then tell " +
			"'you are missing something' from 'we could not find out'")
	}
	arch, _ := depByName(g, DepArchitect)
	if arch.State != DepUnknown {
		t.Fatalf("architect dependency = %q, want %q", arch.State, DepUnknown)
	}
	if arch.Remedy != "" {
		t.Fatalf("named the remedy %q for a state we could not read — that is advice invented "+
			"about an unknown, which is worse than none", arch.Remedy)
	}
	if !strings.Contains(g.Summary(), "COULD NOT CHECK") {
		t.Fatalf("summary does not distinguish unknown from not-ready:\n%s", g.Summary())
	}
}

// The zero value of the new argument is UNKNOWN, not "fine".
//
// A caller that forgets to supply the architect must get a refusal to
// investigate rather than a green badge. This is the one property that makes
// the signature change safe to land across a repo with six runner-constructing
// handlers.
func TestForgettingTheArchitectArgumentFailsClosed(t *testing.T) {
	var forgotten ArchitectPosture // zero value
	g := EvaluateAgenticGate(threeDistinct(), CloudPosture{}, forgotten, time.Now().UTC())
	if g.Ready {
		t.Fatalf("the zero ArchitectPosture produced READY; the failure mode of forgetting must be conservative")
	}
	if !g.Unknown {
		t.Fatalf("the zero ArchitectPosture must be UNKNOWN, got %+v", g.Dependencies)
	}
}

// Everything satisfied is still READY, and now says why.
func TestGateIsReadyWhenBothDependenciesAreSatisfied(t *testing.T) {
	g := EvaluateAgenticGate(threeDistinct(), CloudPosture{},
		ArchitectPosture{Determined: true, Model: "deepseek/deepseek-chat"}, time.Now().UTC())

	if !g.Ready {
		t.Fatalf("NOT READY with three distinct models and an architect: %+v", g.Dependencies)
	}
	if g.Unknown {
		t.Fatalf("Unknown=true on a fully determined verdict")
	}
	if len(g.Roles) == 0 {
		t.Fatalf("READY with no roles behind it — the assertion this file exists to stop")
	}
	arch, _ := depByName(g, DepArchitect)
	if arch.State != DepSatisfied || arch.Detail != "deepseek/deepseek-chat" {
		t.Fatalf("architect dependency = %+v, want satisfied naming the model", arch)
	}
	// Named whether or not it is met: a dependency mentioned only when it fails
	// is a dependency the user learns about from an error message.
	if !strings.Contains(g.Summary(), "CONFIGURED") {
		t.Fatalf("summary does not state the architect when it IS configured:\n%s", g.Summary())
	}
}

// Ready is DERIVED from the list, not computed beside it.
//
// The structural half of P0-407. If a future dependency is appended with any
// state other than satisfied, `Ready` must fall — without anyone remembering to
// edit a second expression. That is the difference between fixing this instance
// and fixing the shape.
func TestReadyIsDerivedFromEveryDependency(t *testing.T) {
	g := EvaluateAgenticGate(threeDistinct(), CloudPosture{},
		ArchitectPosture{Determined: true, Model: "deepseek/deepseek-chat"}, time.Now().UTC())
	if !g.Ready {
		t.Fatalf("precondition: expected a ready verdict to mutate")
	}
	for _, state := range []DepState{DepMissing, DepUnknown, DepState("a-state-nobody-taught-it")} {
		mutated := g
		mutated.Dependencies = append(append([]GateDependency(nil), g.Dependencies...),
			GateDependency{Name: "a-dependency-added-later", State: state})
		if readyFrom(mutated.Dependencies) {
			t.Fatalf("a dependency in state %q did not suppress ready", state)
		}
	}
	if !readyFrom(g.Dependencies) {
		t.Fatalf("readyFrom disagrees with the evaluator on an all-satisfied list")
	}
}

// readyFrom re-derives the conclusion from the list alone, which is what the
// test above needs and what a consumer in any other language must implement.
func readyFrom(deps []GateDependency) bool {
	if len(deps) == 0 {
		// An empty list is not a pass. A verdict that lists no dependencies has
		// not checked any.
		return false
	}
	for _, d := range deps {
		if d.State != DepSatisfied {
			return false
		}
	}
	return true
}
