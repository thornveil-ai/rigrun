// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"testing"
	"time"
)

// P0-1047. The 2026-09-15 audit timed the composer's Build row on a packaged
// build with a live Ollama and three chat models:
//
//	t+0s   Build (agentic)  Checking which models can be reached…
//	t+90s  Build (agentic)  Needs a planning model for the architect.
//	                        Settings → Agentic → Architect, and RigRun sets
//	                        it up from there.
//
// The verdict is one of the best sentences in the product and essentially
// nobody reads it, because it arrives ninety seconds into holding a dropdown
// menu open. The architect check is an in-memory configuration read; the
// ninety seconds are the model sweep, which the answer did not depend on.
func TestP0_1047_ArchitectOnlyGateReachesTheSameVerdict(t *testing.T) {
	now := time.Now().UTC()
	noArchitect := ArchitectPosture{Determined: true, Model: "", BaseURL: ""}
	cloud := CloudPosture{}

	fast := EvaluateAgenticGateArchitectOnly(cloud, noArchitect, now)

	// Same conclusion the full evaluation reaches, whatever the models say.
	if fast.Ready {
		t.Fatal("a gate with no architect must not be ready")
	}

	arch := findDep(t, fast, DepArchitect)
	if arch.State != DepMissing {
		t.Fatalf("architect dependency = %q, want %q", arch.State, DepMissing)
	}
	if arch.Remedy != RemedyConfigureArchitect {
		t.Fatalf("architect remedy = %q, want %q — the sentence the user reads names the destination, and it comes from here",
			arch.Remedy, RemedyConfigureArchitect)
	}

	// THE POINT: the models dependency must say "we did not look", never
	// "there is nothing out there". Reporting 0/3 from a probe that never ran
	// is the fabricated measurement this package exists to refuse.
	models := findDep(t, fast, DepModels)
	if models.State != DepUnknown {
		t.Fatalf("models dependency = %q, want %q — no probe ran, so the honest state is unknown",
			models.State, DepUnknown)
	}
	if models.Detail != ModelsNotChecked {
		t.Fatalf("models detail = %q, want %q", models.Detail, ModelsNotChecked)
	}
	if !fast.Unknown {
		t.Fatal("a gate carrying an unknown dependency must report Unknown")
	}
	if fast.Distinct != 0 || len(fast.Have) != 0 {
		t.Fatalf("the fast gate must not claim a model count it did not measure: distinct=%d have=%v",
			fast.Distinct, fast.Have)
	}
}

// The fast answer and the full answer must agree about the architect, so that
// taking the short cut never changes what the user is told.
func TestP0_1047_FastAndFullAgreeAboutTheArchitect(t *testing.T) {
	now := time.Now().UTC()
	cloud := CloudPosture{}
	noArchitect := ArchitectPosture{Determined: true, Model: "", BaseURL: ""}

	// Three distinct models that answered — the machine the audit measured on.
	models := []ProbedModel{
		{ID: "gemma4:e4b", Answered: true, Source: "local"},
		{ID: "gemma4:12b", Answered: true, Source: "local"},
		{ID: "phi4:14b", Answered: true, Source: "local"},
	}

	full := EvaluateAgenticGate(models, cloud, noArchitect, now)
	fast := EvaluateAgenticGateArchitectOnly(cloud, noArchitect, now)

	if full.Ready || fast.Ready {
		t.Fatal("neither answer may be ready without an architect")
	}
	fullArch := findDep(t, full, DepArchitect)
	fastArch := findDep(t, fast, DepArchitect)
	if fullArch.State != fastArch.State || fullArch.Remedy != fastArch.Remedy {
		t.Fatalf("the short cut changed the architect verdict: full=%+v fast=%+v", fullArch, fastArch)
	}
}

// A CONFIGURED architect must never take the short cut: the gate then genuinely
// depends on the model sweep, and answering without it would be a guess.
func TestP0_1047_AConfiguredArchitectStillNeedsTheModelProbe(t *testing.T) {
	now := time.Now().UTC()
	withArchitect := ArchitectPosture{Determined: true, Model: "claude-x", BaseURL: "https://example.invalid"}

	full := EvaluateAgenticGate(nil, CloudPosture{}, withArchitect, now)
	arch := findDep(t, full, DepArchitect)
	if arch.State != DepSatisfied {
		t.Fatalf("architect dependency = %q, want satisfied", arch.State)
	}
	if full.Ready {
		t.Fatal("no models means not ready, architect or no architect")
	}
	// The models dependency here IS a measurement — an empty probe result — and
	// must read as missing, not unknown. This is the distinction the fast path
	// must never blur.
	models := findDep(t, full, DepModels)
	if models.State != DepMissing {
		t.Fatalf("models dependency after a real probe that found nothing = %q, want %q",
			models.State, DepMissing)
	}
}

func findDep(t *testing.T, g AgenticGate, name string) GateDependency {
	t.Helper()
	for _, d := range g.Dependencies {
		if d.Name == name {
			return d
		}
	}
	t.Fatalf("gate carries no %q dependency: %+v", name, g.Dependencies)
	return GateDependency{}
}
