// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"testing"
	"time"
)

// FINISH.md P3-1282 -- ONE CONCLUSION RULE, TWO CALLERS.
//
// WHY THIS EXISTS. Wave 56 shipped `fast=1` and, behind it,
// EvaluateAgenticGateArchitectOnly -- a second evaluator for one gate. It
// stated its verdict as two literals:
//
//	g.Ready = false
//	g.Unknown = true
//
// under a comment reading "Same conclusion rule as EvaluateAgenticGate". That
// is an assertion of agreement with nothing checking it, and wave 56's finding
// is precisely that one capability with two implementations satisfies every
// gate this repository owns -- better, because there are now two of everything
// they look for.
//
// The fix was to DERIVE the verdict in both places from `concludeFromDependencies`.
// This file is what keeps it derived: revert either call site to a literal and
// the drift cases below fail.
//
// WHAT IS DELIBERATELY NOT ASSERTED. That the two evaluators return the same
// gate. They must NOT: the full evaluator reports the models dependency as
// MISSING with a count, the fast one reports it UNKNOWN with "not checked", and
// keeping "we did not look" apart from "there is nothing out there" is the
// reason the fast path exists at all.

func noArchitect() ArchitectPosture {
	return ArchitectPosture{Determined: true, Model: "", BaseURL: ""}
}

func withArchitect() ArchitectPosture {
	return ArchitectPosture{Determined: true, Model: "deepseek/deepseek-chat", BaseURL: "https://api.deepseek.com/v1"}
}

func localPosture() CloudPosture {
	return CloudPosture{KeyConfigured: false, RolesEnabled: false}
}

// The verdict the fast path publishes must be the one the shared rule produces
// from the dependency list it published alongside it. A literal that happens to
// match today passes this; a literal that stops matching does not.
func TestP3_1282_FastGateVerdictIsDerivedFromItsOwnDependencies(t *testing.T) {
	for _, tc := range []struct {
		name      string
		architect ArchitectPosture
	}{
		{"architect missing", noArchitect()},
		{"architect configured", withArchitect()},
		{"architect undetermined", ArchitectPosture{Determined: false}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := EvaluateAgenticGateArchitectOnly(localPosture(), tc.architect, time.Now().UTC())
			wantReady, wantUnknown := concludeFromDependencies(g.Dependencies)
			if g.Ready != wantReady {
				t.Fatalf("Ready = %v, but the shared rule over the SAME dependency list says %v", g.Ready, wantReady)
			}
			if g.Unknown != wantUnknown {
				t.Fatalf("Unknown = %v, but the shared rule over the SAME dependency list says %v", g.Unknown, wantUnknown)
			}
		})
	}
}

// Same question of the full evaluator, so the rule cannot be re-inlined there
// either.
func TestP3_1282_FullGateVerdictIsDerivedFromItsOwnDependencies(t *testing.T) {
	models := []ProbedModel{
		{ID: "muse-glimmer-30b", Answered: true, Source: "local"},
		{ID: "qwen3.8-27b", Answered: true, Source: "local"},
		{ID: "gemma4-26b-a4b", Answered: true, Source: "local"},
	}
	for _, tc := range []struct {
		name      string
		models    []ProbedModel
		architect ArchitectPosture
	}{
		{"three models and an architect", models, withArchitect()},
		{"three models, no architect", models, noArchitect()},
		{"no models, an architect", nil, withArchitect()},
		{"no models, no architect", nil, noArchitect()},
		{"three models, architect undetermined", models, ArchitectPosture{Determined: false}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := EvaluateAgenticGate(tc.models, localPosture(), tc.architect, time.Now().UTC())
			wantReady, wantUnknown := concludeFromDependencies(g.Dependencies)
			if g.Ready != wantReady || g.Unknown != wantUnknown {
				t.Fatalf("published Ready/Unknown = %v/%v, shared rule over the same list = %v/%v",
					g.Ready, g.Unknown, wantReady, wantUnknown)
			}
		})
	}
}

// The one thing `fast=1` is allowed to shortcut: a missing architect blocks the
// gate whatever the models say. If that ever stops being true the shortcut is
// answering a different question from the endpoint it stands in for, and the
// composer's verdict becomes a guess.
func TestP3_1282_AMissingArchitectBlocksBothEvaluators(t *testing.T) {
	three := []ProbedModel{
		{ID: "muse-glimmer-30b", Answered: true, Source: "local"},
		{ID: "qwen3.8-27b", Answered: true, Source: "local"},
		{ID: "gemma4-26b-a4b", Answered: true, Source: "local"},
	}
	full := EvaluateAgenticGate(three, localPosture(), noArchitect(), time.Now().UTC())
	if full.Ready {
		t.Fatalf("the full evaluator reported READY with no architect; the fast path's premise is gone")
	}
	fast := EvaluateAgenticGateArchitectOnly(localPosture(), noArchitect(), time.Now().UTC())
	if fast.Ready {
		t.Fatalf("the fast evaluator reported READY with no architect")
	}
	// And the shortcut must still refuse to claim a count it never measured.
	var models *GateDependency
	for i := range fast.Dependencies {
		if fast.Dependencies[i].Name == DepModels {
			models = &fast.Dependencies[i]
		}
	}
	if models == nil {
		t.Fatalf("the fast gate published no models dependency at all")
	}
	if models.State != DepUnknown || models.Detail != ModelsNotChecked {
		t.Fatalf("models dependency = %q/%q, want %q/%q -- a probe that never ran must not report a count",
			models.State, models.Detail, DepUnknown, ModelsNotChecked)
	}
}
