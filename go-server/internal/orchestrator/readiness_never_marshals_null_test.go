// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// A nil slice reaches the renderer as `null`, and `null.length` throws.
//
// OBSERVED in the packaged build, Settings -> Agentic:
//
//	"Something went wrong. The Agentic section could not be displayed.
//	 The rest of Settings still works.
//	 Cannot read properties of null (reading 'length')"
//
// `langs` stays nil until some language can be built AND checked end to end,
// which is the ordinary state with no project folder selected -- and exactly
// the state this panel exists to report. Go marshals nil as `null`, the
// renderer's Readiness type declares `languages: string[]`, and
// `data.languages.length` threw. The panel whose whole job is saying which
// gates cannot run, crashed when the answer was "none of them".
//
// Same family as P0-244, cited in the Readiness struct's own comment: an
// absent or null key meeting a non-optional client type.
//
// WHY THIS DOES NOT CALL CheckReadiness. The first version of this file did,
// and read the JSON it produced. On any machine where some language IS
// checkable -- this one, which has node_modules -- `langs` is never nil, so
// the case under test was unreachable and REMOVING THE GUARD LEFT THE TEST
// GREEN. Measured, not supposed. A test whose verdict depends on what happens
// to be installed is not a gate, which is the same objection this wave raised
// to TestLiveFootprintRoundTrip. The rule is a named function now, so the nil
// can be handed to it directly on any machine.
package orchestrator

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestWithEmptySlicesNeverSerialisesNull(t *testing.T) {
	// The exact value the crash came from: a probe that found nothing
	// checkable. Both slices nil, which is the zero value and not a contrivance.
	empty := Readiness{Silent: 3}

	// A control, first. If nil slices somehow no longer marshal as null, this
	// whole file is asserting something that cannot happen, and it should say
	// so rather than pass.
	rawNil, err := json.Marshal(empty)
	if err != nil {
		t.Fatalf("Readiness does not marshal: %v", err)
	}
	if !strings.Contains(string(rawNil), `"languages":null`) {
		t.Fatalf("an unnormalised Readiness no longer serialises languages as null (%s).\n"+
			"Either Go changed or the field did; this test is guarding a hazard that "+
			"may no longer exist, and should be re-derived rather than trusted.", rawNil)
	}

	raw, err := json.Marshal(WithEmptySlices(empty))
	if err != nil {
		t.Fatalf("normalised Readiness does not marshal: %v", err)
	}
	body := string(raw)

	for _, bad := range []string{`"languages":null`, `"capabilities":null`} {
		if strings.Contains(body, bad) {
			t.Errorf("WithEmptySlices left %s.\n"+
				"The renderer's type declares an array, so `.length` and `.filter` throw "+
				"and the Agentic section of Settings renders its error boundary. "+
				"An empty list is the true answer and the one the type promises.\n"+
				"body: %s", bad, body)
		}
	}

	// Decoding into pointers distinguishes [] from null, which is the whole
	// difference here and is invisible to a length check in Go.
	var probe struct {
		Languages    *[]string `json:"languages"`
		Capabilities *[]any    `json:"capabilities"`
	}
	if err := json.Unmarshal(raw, &probe); err != nil {
		t.Fatalf("cannot re-read the normalised Readiness: %v", err)
	}
	if probe.Languages == nil {
		t.Error("languages decoded as null rather than a list")
	}
	if probe.Capabilities == nil {
		t.Error("capabilities decoded as null rather than a list")
	}
}

// Values that are already lists must survive untouched -- a normaliser that
// flattened real data would be a worse bug than the one it fixes.
func TestWithEmptySlicesLeavesRealDataAlone(t *testing.T) {
	in := Readiness{
		Capabilities: []Capability{{Name: "Go build", Available: true}},
		Languages:    []string{"Go", "TypeScript"},
		Silent:       1,
	}
	out := WithEmptySlices(in)
	if len(out.Languages) != 2 || out.Languages[0] != "Go" || out.Languages[1] != "TypeScript" {
		t.Errorf("languages were altered: %#v", out.Languages)
	}
	if len(out.Capabilities) != 1 || out.Capabilities[0].Name != "Go build" {
		t.Errorf("capabilities were altered: %#v", out.Capabilities)
	}
	if out.Silent != 1 {
		t.Errorf("silently_degraded was altered: %d", out.Silent)
	}
}

// The real probe still goes through the rule. Without this, CheckReadiness
// could stop calling WithEmptySlices and both tests above would stay green
// while the endpoint went back to emitting null.
func TestCheckReadinessNormalisesItsResult(t *testing.T) {
	raw, err := json.Marshal(CheckReadiness(""))
	if err != nil {
		t.Fatalf("CheckReadiness result does not marshal: %v", err)
	}
	body := string(raw)
	for _, key := range []string{`"languages"`, `"capabilities"`} {
		if !strings.Contains(body, key) {
			t.Fatalf("no %s key in the serialised Readiness, so nothing was checked: %s", key, body)
		}
	}
	for _, bad := range []string{`"languages":null`, `"capabilities":null`} {
		if strings.Contains(body, bad) {
			t.Errorf("CheckReadiness serialised %s -- it is not going through WithEmptySlices.\n"+
				"body: %s", bad, body)
		}
	}
}

func TestEvaluateAgenticGateArchitectOnlyNeverSerialisesNull(t *testing.T) {
	rawZero, err := json.Marshal(AgenticGate{})
	if err != nil {
		t.Fatalf("AgenticGate zero value does not marshal: %v", err)
	}
	if !strings.Contains(string(rawZero), `"have":null`) {
		t.Fatalf("control failed: AgenticGate{} no longer marshals have as null: %s", rawZero)
	}

	fast := EvaluateAgenticGateArchitectOnly(CloudPosture{}, ArchitectPosture{Determined: true}, time.Now())
	raw, err := json.Marshal(fast)
	if err != nil {
		t.Fatalf("EvaluateAgenticGateArchitectOnly result does not marshal: %v", err)
	}
	if !strings.Contains(string(raw), `"have":[]`) {
		t.Fatalf("EvaluateAgenticGateArchitectOnly serialised %s; expected \"have\":[]", raw)
	}
}
