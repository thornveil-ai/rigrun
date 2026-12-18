// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/discovery"
)

// FINISH.md P0-407. `EvaluateAgenticGate` gained a THIRD input: the architect,
// which is the feature's other dependency and which this gate never asked
// about -- so it answered READY and the next click returned 412.
//
// Every existing case below is about MODEL counting, so each one supplies a
// configured architect: the subject of those tests is unchanged, and the
// architect gets its own cases at the end of this file rather than quietly
// changing the meaning of twelve others. The zero value is deliberately NOT
// used here, because the zero value is `Determined: false` = UNKNOWN, and a
// test that passed it would be asserting about a different thing than it says.
func architectConfigured() ArchitectPosture {
	return ArchitectPosture{Determined: true, Model: "deepseek/deepseek-chat", BaseURL: "https://openrouter.ai/api"}
}

// The three models on the machine this feature was built for, as probed live
// on 2026-08-26. Two of them answer via `reasoning`, and at max_tokens 16 both
// return content:"" and look completely dead — which is why ContentField and
// ReasoningModel are recorded rather than inferred.
func rigrunElite() []ProbedModel {
	return []ProbedModel{
		{Endpoint: "http://100.64.0.1:8087", Source: "tailscale", Peer: "rigrun-elite",
			ID: "qwen3.8-27b", Answered: true, ContentField: "reasoning", ReasoningModel: true,
			CompletionMS: 1210, ProbeTokens: 256},
		{Endpoint: "http://100.64.0.1:8088", Source: "tailscale", Peer: "rigrun-elite",
			ID: "muse-glimmer-30b", Answered: true, ContentField: "reasoning", ReasoningModel: true,
			CompletionMS: 900, ProbeTokens: 256},
		{Endpoint: "http://100.64.0.1:8089", Source: "tailscale", Peer: "rigrun-elite",
			ID: "gemma4-26b-a4b", Answered: true, ContentField: "content",
			CompletionMS: 300, ProbeTokens: 256},
	}
}

// The reference machine's three models make the feature available, and the
// roles that come back are genuinely independent.
//
// This is the case the whole design document is about: 96 GB of models loaded
// and serving on the user's own tailnet, and a product with no path to them.
func TestAgenticGateReadyOnThreeDistinctModels(t *testing.T) {
	g := EvaluateAgenticGate(rigrunElite(), CloudPosture{}, architectConfigured(), time.Now())

	if !g.Ready {
		t.Fatalf("three distinct answering models is NOT READY: %+v", g)
	}
	if g.Distinct != 3 {
		t.Errorf("counted %d distinct models, want 3", g.Distinct)
	}
	if len(g.Remedies) != 0 {
		t.Errorf("a ready gate offered %d remedies; there is nothing to remedy", len(g.Remedies))
	}

	byRole := map[string]RoleAssignment{}
	for _, a := range g.Roles {
		byRole[a.Role] = a
	}
	for _, want := range []string{"coder", "verifier", "breaker"} {
		if byRole[want].Model == "" {
			t.Fatalf("no model assigned to %s: %+v", want, g.Roles)
		}
	}

	// Largest to the coder. It writes every line; the checkers only judge what
	// it produced, so putting the small model here is backwards.
	if byRole["coder"].Model != "muse-glimmer-30b" {
		t.Errorf("coder is %q; the largest model available is muse-glimmer-30b", byRole["coder"].Model)
	}

	// The three required roles must be three different models. A verifier that
	// is the same model as the coder agrees with itself.
	used := map[string]string{}
	for _, r := range []string{"coder", "verifier", "breaker"} {
		if prev, dup := used[byRole[r].Model]; dup {
			t.Errorf("%s and %s both use %q — a model checking its own work", prev, r, byRole[r].Model)
		}
		used[byRole[r].Model] = r
	}

	// And it says WHY, because a user who disagrees has to know what the
	// assignment was for before overriding it.
	if !strings.Contains(byRole["verifier"].Why, "agrees with itself") {
		t.Errorf("the verifier does not explain why it must differ from the coder: %q", byRole["verifier"].Why)
	}
}

// One model is NOT READY, and says so with both remedies named.
//
// The behaviour this replaces: AssignRoles handed the single model all four
// roles and recorded "the checks are weaker" in a field almost nothing
// rendered. That stack RAN and produced the same green badges as a real one.
func TestAgenticGateNotReadyOnOneModel(t *testing.T) {
	solo := []ProbedModel{{
		Endpoint: "http://127.0.0.1:11434", Source: "local", Peer: "127.0.0.1",
		ID: "gemma4:e4b", Answered: true, ContentField: "content", ProbeTokens: 256,
	}}

	g := EvaluateAgenticGate(solo, CloudPosture{}, architectConfigured(), time.Now())

	if g.Ready {
		t.Fatalf("one model reported READY for a feature that needs %d", GateRequiredModels)
	}
	if len(g.Roles) != 0 {
		t.Fatalf("a NOT READY gate still assigned %d roles: %+v", len(g.Roles), g.Roles)
	}

	kinds := map[string]bool{}
	for _, r := range g.Remedies {
		kinds[r.Kind] = true
	}
	// Local first (§6), and cloud named as a real alternative rather than
	// omitted.
	if !kinds[RemedyMultiModelServer] {
		t.Errorf("no remedy names pointing RigRun at a multi-model server: %+v", g.Remedies)
	}
	if !kinds[RemedyCloudRoles] {
		t.Errorf("no remedy names the cloud path: %+v", g.Remedies)
	}
	if g.Remedies[0].Kind != RemedyMultiModelServer {
		t.Errorf("cloud is offered before local hardware; local-first ordering is deliberate (§6)")
	}
}

// Two models is NOT READY too. There is no partial stack.
func TestAgenticGateNotReadyOnTwoModels(t *testing.T) {
	two := rigrunElite()[:2]
	if g := EvaluateAgenticGate(two, CloudPosture{}, architectConfigured(), time.Now()); g.Ready || len(g.Roles) > 0 {
		t.Fatalf("two models produced ready=%v with %d roles; the third role would reuse a model", g.Ready, len(g.Roles))
	}
}

// A model that answers via `reasoning` COUNTS.
//
// The trap this pins: at max_tokens 16 two of the three models on the
// reference machine return content:"" with finish_reason "length" and look
// completely dead. A gate that counts only `content` would report READY=false
// on the one machine this feature was built to drive.
func TestAgenticGateCountsReasoningModels(t *testing.T) {
	all := rigrunElite()
	reasoningOnly := 0
	for _, m := range all {
		if m.ContentField == "reasoning" {
			reasoningOnly++
		}
	}
	if reasoningOnly != 2 {
		t.Fatalf("fixture drifted: %d reasoning-field models, want 2", reasoningOnly)
	}

	g := EvaluateAgenticGate(all, CloudPosture{}, architectConfigured(), time.Now())
	if !g.Ready {
		t.Fatalf("models answering via `reasoning` were not counted; gate=%+v", g)
	}

	// Drop them the way a content-only consumer would, and watch the feature
	// disappear. This is what the bug looks like from the user's side.
	var contentOnly []ProbedModel
	for _, m := range all {
		if m.ContentField == "content" {
			contentOnly = append(contentOnly, m)
		}
	}
	if g2 := EvaluateAgenticGate(contentOnly, CloudPosture{}, architectConfigured(), time.Now()); g2.Ready {
		t.Errorf("sanity check failed: one model should not be READY")
	}
}

// Two endpoints serving the same weights are ONE model.
//
// Distinctness is by model id, not by endpoint. Counting ports would let a
// user with one model on two ports pass a gate whose entire purpose is
// independence.
func TestAgenticGateSameModelOnTwoPortsCountsOnce(t *testing.T) {
	dup := []ProbedModel{
		{Endpoint: "http://127.0.0.1:8087", Source: "local", ID: "qwen3.8-27b", Answered: true, ContentField: "content"},
		{Endpoint: "http://127.0.0.1:8088", Source: "local", ID: "Qwen3.8-27B", Answered: true, ContentField: "content"},
		{Endpoint: "http://127.0.0.1:8089", Source: "local", ID: "gemma4-26b-a4b", Answered: true, ContentField: "content"},
	}
	g := EvaluateAgenticGate(dup, CloudPosture{}, architectConfigured(), time.Now())
	if g.Distinct != 2 {
		t.Errorf("counted %d distinct models across a duplicated id, want 2", g.Distinct)
	}
	if g.Ready {
		t.Errorf("three endpoints serving two models reported READY")
	}
}

// Found and not usable is REPORTED, never dropped.
//
// :8090 on the reference machine advertises three models — one of them twice —
// and answers 502 for every one. "0 models found" and "3 found, none answered"
// are different problems with different fixes, and a shape with nowhere to say
// the second produces a UI that cannot say it either (§3.2).
func TestAgenticGateReportsAdvertisedButDead(t *testing.T) {
	pyros := []ProbedModel{
		{Endpoint: "http://100.64.0.1:8090", Source: "tailscale", Peer: "rigrun-elite",
			ID: "llama4-maverick", Answered: false, ContentField: "none", Reason: "502 Backend unavailable"},
		{Endpoint: "http://100.64.0.1:8090", Source: "tailscale", Peer: "rigrun-elite",
			ID: "local", Answered: false, ContentField: "none", Reason: "502 Backend unavailable"},
	}
	g := EvaluateAgenticGate(pyros, CloudPosture{}, architectConfigured(), time.Now())
	if g.Ready {
		t.Fatal("an endpoint that answered nothing reported READY")
	}
	if len(g.NotOffered) != 2 {
		t.Fatalf("recorded %d not-offered models, want 2", len(g.NotOffered))
	}
	for _, m := range g.NotOffered {
		if strings.TrimSpace(m.Reason) == "" {
			t.Errorf("%s was dropped with no reason — the reason is the whole value", m.ID)
		}
	}
	if s := g.Summary(); !strings.Contains(s, "Not offered") || !strings.Contains(s, "502") {
		t.Errorf("the summary does not say what was found and refused:\n%s", s)
	}
}

// A cloud key is not permission to spend it on build roles.
//
// P0-105: a quality slider silently switched Cloud on. Counting a cloud model
// because a key happens to exist is that mistake with a longer fuse — the gate
// would flip to READY and the next build would ship the user's code to a third
// party they never named. Cloud counts only after an explicit opt-in.
func TestAgenticGateCloudNeedsExplicitOptIn(t *testing.T) {
	cloud := []ProbedModel{
		{Endpoint: "https://openrouter.ai/api", Source: "cloud", Peer: "openrouter",
			ID: "deepseek/deepseek-chat", Answered: true, ContentField: "content"},
		{Endpoint: "https://openrouter.ai/api", Source: "cloud", Peer: "openrouter",
			ID: "anthropic/claude-sonnet", Answered: true, ContentField: "content"},
		{Endpoint: "https://openrouter.ai/api", Source: "cloud", Peer: "openrouter",
			ID: "google/gemini-pro", Answered: true, ContentField: "content"},
	}

	off := EvaluateAgenticGate(cloud, CloudPosture{KeyConfigured: true}, architectConfigured(), time.Now())
	if off.Ready {
		t.Fatal("cloud models counted toward the gate without the user turning cloud roles on")
	}
	if off.Distinct != 0 {
		t.Errorf("counted %d cloud models while cloud roles are off, want 0", off.Distinct)
	}
	// And it names the control rather than operating it.
	found := false
	for _, r := range off.Remedies {
		if r.Kind == RemedyEnableCloudRoles {
			found = true
		}
	}
	if !found {
		t.Errorf("a configured key with cloud roles off does not offer the switch: %+v", off.Remedies)
	}

	// Opted in, cloud is a first-class remedy: three distinct cloud models
	// check each other exactly as well as three local ones.
	on := EvaluateAgenticGate(cloud, CloudPosture{KeyConfigured: true, RolesEnabled: true}, architectConfigured(), time.Now())
	if !on.Ready {
		t.Fatalf("three distinct cloud models with cloud roles ON is not READY: %+v", on)
	}
	if len(on.Roles) != 4 {
		t.Errorf("assigned %d roles from three cloud models", len(on.Roles))
	}
}

// The gate states the requirement and names the remedies, in words.
//
// Guards the Summary rendering that `rigrun doctor` consumes, so it cannot rot
// between now and 35.5B landing.
func TestAgenticGateSummaryStatesRequirementAndRemedies(t *testing.T) {
	ready := EvaluateAgenticGate(rigrunElite(), CloudPosture{}, architectConfigured(), time.Now()).Summary()
	for _, want := range []string{"Agentic build needs 3 models it can reach.", "You have 3 on rigrun-elite", "READY"} {
		if !strings.Contains(ready, want) {
			t.Errorf("ready summary is missing %q:\n%s", want, ready)
		}
	}

	solo := EvaluateAgenticGate([]ProbedModel{{
		Endpoint: "http://127.0.0.1:11434", Source: "local", Peer: "127.0.0.1",
		ID: "gemma4:e4b", Answered: true, ContentField: "content",
	}}, CloudPosture{}, architectConfigured(), time.Now()).Summary()
	for _, want := range []string{
		"Agentic build needs 3 models it can reach.",
		"You have 1 on this machine",
		"NOT READY",
		"point RigRun at a multi-model server (Tailscale / LAN)",
		"add an API key",
	} {
		if !strings.Contains(solo, want) {
			t.Errorf("not-ready summary is missing %q:\n%s", want, solo)
		}
	}
}

// AssignRoles refuses to build a stack that reviews its own work.
//
// It used to return four assignments from one model. Nothing downstream
// distinguishes that stack from a real one: it runs, and it reports the same
// criteria-met badges. Returning nothing forces the caller to say NOT READY.
func TestAssignRolesRefusesToReuseOneModel(t *testing.T) {
	solo := AssignRoles([]Discovered{{
		BaseURL: "http://127.0.0.1:8000", Host: "127.0.0.1", Models: []string{"only-model"},
	}})
	if solo != nil {
		t.Fatalf("one model produced %d role assignments: %+v", len(solo), solo)
	}

	// Two endpoints, one model between them, is the same refusal — the trap is
	// that it LOOKS like a two-server setup.
	sameModel := AssignRoles([]Discovered{
		{BaseURL: "http://127.0.0.1:8087", Host: "127.0.0.1", Models: []string{"qwen3.8-27b"}},
		{BaseURL: "http://127.0.0.1:8088", Host: "127.0.0.1", Models: []string{"qwen3.8-27b"}},
	})
	if sameModel != nil {
		t.Errorf("two ports serving one model produced %d roles: %+v", len(sameModel), sameModel)
	}

	if none := AssignRoles(nil); none != nil {
		t.Errorf("assigned %d roles from nothing", len(none))
	}
}

// The adapter carries BOTH halves of a probe result into the gate.
//
// The reference proxy is the case: it advertises three ids — one of them twice
// — and serves none. discovery reports that as an empty Models list plus three
// AdvertisedButDead entries. If the adapter reads only Models, the endpoint
// arrives as silence, the gate says "0 found", and the user is told nothing
// happened when in fact three models were claimed and all three 502'd. Those
// are different problems, and only one of them is theirs to fix.
func TestModelsFromProbeResultsCarriesTheDeadOnesToo(t *testing.T) {
	peer := "rigrun-elite"
	longHTML := "502 Backend unavailable. <!DOCTYPE HTML>\n<html lang=\"en\">\n<head>\n" +
		strings.Repeat("<meta charset=\"utf-8\">\n", 40) + "</head></html>"

	results := []discovery.ProbeResult{{
		Endpoint: "http://100.64.0.1:8090",
		Source:   discovery.SourceTailscale,
		Peer:     &peer,
		Serving: &discovery.Serving{
			Models: []discovery.ModelProbe{},
			AdvertisedButDead: []discovery.DeadModel{
				{ID: "local", Reason: longHTML},
				{ID: "llama4-maverick", Reason: longHTML},
				{ID: "llama4-maverick", Reason: longHTML},
			},
			DuplicateIDs: []string{"llama4-maverick"},
		},
	}, {
		Endpoint: "http://100.64.0.1:8087",
		Source:   discovery.SourceTailscale,
		Peer:     &peer,
		Serving: &discovery.Serving{
			Models: []discovery.ModelProbe{{
				ID: "qwen3.8-27b", Answered: true, CompletionMS: 1210,
				ContentField: discovery.FieldReasoning, ReasoningModel: true, ProbeTokens: 76,
			}},
			AdvertisedButDead: []discovery.DeadModel{},
		},
	}, {
		// Refused outright. No model to name, so no row — this belongs in the
		// discovery ledger, which renders ProbeResult directly.
		Endpoint: "http://100.64.0.1:9999",
		Source:   discovery.SourceTailscale,
		Refused:  &discovery.Reason{Reason: "connect: connection refused"},
	}}

	models := ModelsFromProbeResults(results)
	if len(models) != 4 {
		t.Fatalf("adapted %d rows, want 4 (3 dead + 1 answering)", len(models))
	}

	answered, dead := 0, 0
	for _, m := range models {
		if m.Answered {
			answered++
			if m.ContentField != string(discovery.FieldReasoning) || !m.ReasoningModel {
				t.Errorf("%s lost its reasoning-model marking: field=%q reasoning=%v", m.ID, m.ContentField, m.ReasoningModel)
			}
			continue
		}
		dead++
		if !strings.Contains(m.Reason, "502") {
			t.Errorf("%s arrived without its upstream reason: %q", m.ID, m.Reason)
		}
		// A reason is rendered in a menu note and a ledger row. An HTML error
		// document pasted in verbatim is a reason nobody can read.
		if strings.Contains(m.Reason, "\n") || len(m.Reason) > 200 {
			t.Errorf("%s reason is not one readable line (%d chars)", m.ID, len(m.Reason))
		}
		if m.ContentField != string(discovery.FieldNone) {
			t.Errorf("%s content_field = %q, want none", m.ID, m.ContentField)
		}
	}
	if answered != 1 || dead != 3 {
		t.Errorf("answered=%d dead=%d, want 1 and 3", answered, dead)
	}

	// And the conclusion the gate draws from it: one model is not three.
	g := EvaluateAgenticGate(models, CloudPosture{}, architectConfigured(), time.Now())
	if g.Ready {
		t.Error("one answering model reported READY")
	}
	if g.Distinct != 1 {
		t.Errorf("distinct = %d, want 1 — the advertised-but-dead ids must not count", g.Distinct)
	}
	if len(g.NotOffered) != 3 {
		t.Errorf("not-offered = %d, want 3; the duplicate is an upstream defect, reported not collapsed", len(g.NotOffered))
	}
	if g.Have[0].Label != "rigrun-elite" {
		t.Errorf("peer name lost in adaptation: %q", g.Have[0].Label)
	}
}
