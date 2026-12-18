// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// FINISH.md P0-2680. THE RENDERER KEPT A FIFTH VISION TABLE.
//
// modelStore.ts carried VISION_LOCAL_PREFIXES -- byte-for-byte the contents of
// llm.visionModelPrefixes from BEFORE P0-280 unified the other four -- and
// that list, not this server's, set `visionCapable` on every option the picker
// and the composer read. P0-280's "ONE VISION TABLE" did not count it.
//
// The fix is not a sixth copy in TypeScript. GET /v1/models/local now carries
// the answer computed here, so the badge beside a model and the gate that
// accepts its images are the same function call.
//
// This test drives the SERIALISED SHAPE rather than the struct, because the
// three-state contract lives on the wire: `null` has to arrive as null and not
// as `false`, which is the defect P0-2682 found one endpoint over.
func TestP0_2680_LocalModelVisionIsTheOneTableAndKeepsItsThirdState(t *testing.T) {
	type payload struct {
		Name   string `json:"name"`
		Vision *bool  `json:"vision"`
	}

	cases := []struct {
		model string
		want  string // "true" | "false" | "null"
	}{
		{"gemma4:e4b", "false"}, // P0-2765: measured blind
		{"gemma4:12b", "true"},  // P0-2765: measured reading a nonce
		{"gemma4:26b", "true"},
		{"llama3.2:3b", "false"},
		{"mistral-small3.1", "null"}, // P0-300 left it deliberately unknown
		{"some-model-nobody-has-catalogued", "null"},
	}

	for _, tc := range cases {
		var p payload
		p.Name = tc.model
		if supported, known := llm.VisionSupport(tc.model); known {
			v := supported
			p.Vision = &v
		}
		b, err := json.Marshal(p)
		if err != nil {
			t.Fatalf("%s: marshal: %v", tc.model, err)
		}
		var back map[string]any
		if err := json.Unmarshal(b, &back); err != nil {
			t.Fatalf("%s: unmarshal: %v", tc.model, err)
		}
		v, present := back["vision"]
		if !present {
			t.Errorf("%s: the vision member is absent; a consumer cannot tell that from a field it forgot to read", tc.model)
			continue
		}
		got := "null"
		if b, ok := v.(bool); ok {
			got = "false"
			if b {
				got = "true"
			}
		}
		if got != tc.want {
			t.Errorf("%s: vision = %s, want %s", tc.model, got, tc.want)
		}
	}
}

// The wire field and the gate that refuses an image must not be able to
// disagree, because that disagreement is the row: the picker said text-only
// while the server let the image through.
func TestP0_2680_TheBadgeAndTheGateAnswerFromOneFunction(t *testing.T) {
	srv := NewServer(0)
	for _, model := range []string{
		"gemma4:e4b", "gemma4:12b", "gemma4:26b", "gemma3:4b",
		"llama3.2:3b", "llava:13b", "mistral-small3.1", "never-heard-of-it",
	} {
		supported, known := llm.VisionSupport(model)
		refused := srv.refuseImagesModelCannotSee(httptest.NewRecorder(), []ResolvedImage{{Base64Data: "aGk="}}, model)
		// The gate refuses exactly when the table says known-and-not-supported.
		wantRefusal := known && !supported
		if refused != wantRefusal {
			t.Errorf("%s: badge would show vision=%v/known=%v while the gate %s the image",
				model, supported, known, map[bool]string{true: "REFUSES", false: "accepts"}[refused])
		}
	}
}
