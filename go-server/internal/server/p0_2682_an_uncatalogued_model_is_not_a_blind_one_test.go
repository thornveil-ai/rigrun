// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

// FINISH.md P0-2682. GET /v1/models/{name}/capabilities published a confident
// `vision:false` for every model llm.VisionSupport marks UNKNOWN, which is
// [[P3-1835]]'s shape -- a value printed from a field the source explicitly
// marked as not known.
//
// The names below are not hypotheticals. mistral-small3.1 is the model P0-300
// narrowed the text-only entry FOR, because it is multimodal and the old
// substring rule was refusing it.
//
// P0-2765 REMOVED gemma4:12b from this list, and that is a closure rather than
// a loss. This row was filed because gemma4:12b -- measured reading a freshly
// minted nonce through this server's own /v1/chat/completions -- was published
// as a confident `vision:false` when the table had never heard of it. It is
// now IN the table, on that same measurement, so it is no longer an example of
// the unknown case. The unknown case still has two.

func capsFor(t *testing.T, name string) map[string]any {
	t.Helper()
	s := &Server{}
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
	return out
}

func TestP02682AnUncataloguedModelReportsVisionAsNullNotFalse(t *testing.T) {
	t.Parallel()
	for _, name := range []string{"mistral-small3.1", "some-model-nobody-has-catalogued"} {
		out := capsFor(t, name)
		v, present := out["vision"]
		if !present {
			t.Errorf("%s: the vision member is missing entirely; a consumer cannot tell that from a field it forgot to read", name)
			continue
		}
		if v != nil {
			t.Errorf("%s: vision = %v, want null -- llm.VisionSupport reports this model as not known, and false is a CLAIM that it cannot see", name, v)
		}
	}
}

func TestP02682AKnownAnswerIsStillABoolean(t *testing.T) {
	t.Parallel()
	// A three-state field is only an improvement while the two states that
	// were already right keep their wire shape: the sole consumer reads
	// `typeof res.vision === 'boolean' ? res.vision : null`.
	for name, want := range map[string]bool{
		// P0-2765: measured blind while consuming the image's tokens.
		"gemma4:e4b":  false,
		"gemma4:12b":  true,
		"gemma4:26b":  true,
		"gemma3:4b":   true,
		"llava:13b":   true,
		"sonnet":      true,
		"llama3.2:3b": false,
		"gemma3:1b":   false,
		"gemma4:e2b":  false,
	} {
		out := capsFor(t, name)
		got, ok := out["vision"].(bool)
		if !ok {
			t.Errorf("%s: vision = %v (%T), want the boolean %v", name, out["vision"], out["vision"], want)
			continue
		}
		if got != want {
			t.Errorf("%s: vision = %v, want %v", name, got, want)
		}
	}
}

// The endpoint must keep agreeing with the gate that actually refuses an
// image, because the picker this feeds exists to offer a model the gate will
// accept. A `null` here means "the gate will FORWARD and let the backend
// answer", which is what refuseImagesModelCannotSee does with an unknown --
// it is not a synonym for the `false` that produces a 400.
func TestP02682TheEndpointAndTheGateAnswerFromTheSameTable(t *testing.T) {
	t.Parallel()
	for _, name := range []string{
		"gemma4:e4b", "gemma4:12b", "gemma4:26b", "gemma3:4b", "gemma3:1b",
		"llama3.2:3b", "mistral-small3.1", "mistral:7b", "sonnet", "gpt-4o-mini",
		"never-heard-of-it",
	} {
		out := capsFor(t, name)
		supported, known := visionSupportForTest(name)
		switch v := out["vision"].(type) {
		case nil:
			if known {
				t.Errorf("%s: endpoint said null, table says known=%v supported=%v", name, known, supported)
			}
		case bool:
			if !known || v != supported {
				t.Errorf("%s: endpoint said %v, table says known=%v supported=%v", name, v, known, supported)
			}
		default:
			t.Errorf("%s: vision is %T, want bool or null", name, v)
		}
	}
}
