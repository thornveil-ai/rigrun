// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// FINISH.md P1-2687. THE BACKEND ANSWERS "CAN THIS MODEL SEE" FOR EVERY
// INSTALLED MODEL, THIS PRODUCT ALREADY CALLS THE ENDPOINT THAT SAYS SO, AND
// THE STRUCT DROPPED THE FIELD.
//
// llm.Client.GetModel has posted /api/show since the beginning and decoded
// into a ShowModelResponse declaring license, modelfile, parameters, template
// and details -- and no `capabilities`. So the one fact a typed prefix list
// can never keep up with, WHAT THE USER ACTUALLY INSTALLED, was fetched and
// discarded on every call.
//
// The three cases below are the whole contract, and the second is the one that
// makes this safe to ship: the engine is a better derivation for the tail
// nobody has catalogued, and it is NEVER allowed to overturn a measurement.
//
// WHAT THIS TEST CANNOT SEE: whether /api/show is TRUE. It reports the model
// card's claim, and the card for gemma4:e4b claims vision while the model is
// blind (P0-2765 / P1-2683). That is the reason for case 2, not a gap in it.

func p12687Caps(t *testing.T, name string, show *llm.ShowModelResponse) (map[string]any, int) {
	t.Helper()
	mb := backend.NewMockBackend()
	calls := 0
	mb.GetModelFunc = func(ctx context.Context, n string) (*llm.ShowModelResponse, error) {
		calls++
		return show, nil
	}
	s := &Server{backend: mb}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/models/{name}/capabilities", s.handleModelCapabilities)
	req := httptest.NewRequest("GET", "/v1/models/"+name+"/capabilities", nil)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("%s: status = %d, want 200", name, w.Code)
	}
	var out map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("%s: decode: %v", name, err)
	}
	return out, calls
}

// The exact list Ollama returns for a modern multimodal model on the author's
// disk. It is written out rather than reduced to the one key under test so
// that `audio` -- which no table in this repository has a column for -- is
// visible in the fixture as something the engine reports and nothing reads.
var p12687OllamaShow = &llm.ShowModelResponse{
	Capabilities: []string{"completion", "vision", "audio", "tools", "thinking"},
}

func TestP12687TheEngineAnswersForAModelNoTableHasHeardOf(t *testing.T) {
	t.Parallel()
	// mistral-small3.1 is UNKNOWN to llm.VisionSupport by construction: P0-300
	// narrowed the `mistral` entry to matchExact precisely so this multimodal
	// model would stop being refused. Before this row it therefore answered
	// null on all three while the engine holding it answered five capabilities.
	const name = "mistral-small3.1"
	if _, known := llm.VisionSupport(name); known {
		t.Fatalf("premise gone: %s is now catalogued, so it no longer exercises the unknown tail", name)
	}
	// Named explicitly rather than asserting all three: `tools` IS catalogued
	// for this model, so it would read `true` with this entire change reverted
	// and would make the assertion vacuous for the thing under test.
	derived := []string{"vision"}
	if _, known := llm.ThinkingSupport(name); !known {
		derived = append(derived, "thinking")
	}

	out, calls := p12687Caps(t, name, p12687OllamaShow)
	if calls != 1 {
		t.Errorf("GetModel called %d time(s), want exactly 1 -- the engine is asked once per request, not once per capability", calls)
	}
	for _, field := range derived {
		v, present := out[field]
		if !present {
			t.Fatalf("%s: the %s member is missing entirely", name, field)
		}
		if v != true {
			t.Errorf("%s: %s = %v, want true -- no table in this build has heard of this model, and the engine holding it reports %v",
				name, field, v, p12687OllamaShow.Capabilities)
		}
	}
}

func TestP12687AMeasuredTableEntryOutranksTheEnginesClaim(t *testing.T) {
	t.Parallel()
	// gemma4:e4b's model card claims `vision`. It cannot see: measured four
	// times by 67C, reproduced by 69D, and textOnlyModelPrefixes carries an
	// explicit entry for it on that evidence. If the engine were asked first,
	// or asked at all for a model the tables know, this claim would overturn
	// that measurement and hand a user an answer about a picture nobody looked
	// at -- which is the failure P0-280 exists to prevent.
	const name = "gemma4:e4b"
	supported, known := llm.VisionSupport(name)
	if !known || supported {
		t.Fatalf("premise gone: VisionSupport(%q) = (%v, %v), want (false, true)", name, supported, known)
	}

	out, calls := p12687Caps(t, name, p12687OllamaShow)
	if out["vision"] != false {
		t.Errorf("%s: vision = %v, want false -- /api/show claims vision for this model and the table measured it blind; the measurement wins",
			name, out["vision"])
	}
	// thinking and tools are also in the table for this model, so nothing is
	// unknown and the backend must not be consulted at all.
	if calls != 0 {
		t.Errorf("GetModel called %d time(s) for a fully catalogued model, want 0 -- a request that needs no derivation must cost no network call", calls)
	}
}

func TestP12687AnEngineWithNoCapabilityListLeavesTheAnswerUnknown(t *testing.T) {
	t.Parallel()
	// llama.cpp has no per-model show endpoint: LlamaCppClient.GetModel
	// synthesises a ShowModelResponse carrying Details and nothing else. An
	// empty list folded into `false` would publish a confident denial of every
	// capability for every model served that way -- P0-2682's defect, arriving
	// through the fix for P1-2687.
	//
	// Only the fields the TABLES leave unknown are asserted on: `tools` is
	// catalogued for this model, so a null there would be a different defect
	// and asserting it would make this test fail for a reason it is not about.
	const name = "mistral-small3.1"
	unknown := []string{}
	if _, known := llm.VisionSupport(name); !known {
		unknown = append(unknown, "vision")
	}
	if _, known := llm.ThinkingSupport(name); !known {
		unknown = append(unknown, "thinking")
	}
	if len(unknown) == 0 {
		t.Fatalf("premise gone: %s is now fully catalogued, so no field exercises the empty-engine case", name)
	}

	out, _ := p12687Caps(t, name, &llm.ShowModelResponse{})
	for _, field := range unknown {
		v, present := out[field]
		if !present {
			t.Fatalf("%s: the %s member is missing entirely", name, field)
		}
		if v != nil {
			t.Errorf("%s: %s = %v, want null -- an engine that reports no capabilities is an ABSENCE OF KNOWLEDGE, not a denial",
				name, field, v)
		}
	}
}

func TestP12687EngineCapabilityDistinguishesNoFromUnknown(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		caps      []string
		want      string
		supported bool
		known     bool
	}{
		{"present", []string{"completion", "vision"}, llm.CapabilityVision, true, true},
		{"absent from a real answer", []string{"completion", "tools"}, llm.CapabilityVision, false, true},
		{"engine said nothing", nil, llm.CapabilityVision, false, false},
		{"empty slice is also nothing", []string{}, llm.CapabilityTools, false, false},
		{"case and space are the engine's, not ours", []string{" Vision "}, llm.CapabilityVision, true, true},
		{"audio is reported and is a real member", []string{"completion", "audio"}, llm.CapabilityAudio, true, true},
	}
	for _, tc := range cases {
		supported, known := llm.EngineCapability(tc.caps, tc.want)
		if supported != tc.supported || known != tc.known {
			t.Errorf("%s: EngineCapability(%v, %q) = (%v, %v), want (%v, %v)",
				tc.name, tc.caps, tc.want, supported, known, tc.supported, tc.known)
		}
	}
}

func TestP12687ShowModelResponseDecodesTheCapabilitiesField(t *testing.T) {
	t.Parallel()
	// The struct-level half, and the one that would silently regress: removing
	// the field leaves this package compiling and every handler answering, and
	// only a decode of a real payload notices.
	const body = `{"license":"gemma","template":"{{ .Prompt }}",` +
		`"capabilities":["completion","vision","audio","tools","thinking"],` +
		`"details":{"family":"gemma4","parameter_size":"12B"}}`
	var got llm.ShowModelResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Capabilities) != 5 {
		t.Fatalf("Capabilities = %v, want the five names /api/show returned; the field is being dropped on decode", got.Capabilities)
	}
	if supported, known := llm.EngineCapability(got.Capabilities, llm.CapabilityVision); !known || !supported {
		t.Errorf("vision from the decoded payload = (%v, %v), want (true, true)", supported, known)
	}
}
