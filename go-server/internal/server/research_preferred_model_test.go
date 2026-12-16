// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// Research was handed the routing hint "auto" as its preferred model. No
// installed model is called "auto", so the pipeline took whichever model was
// loaded, which on a fresh start is the 4B classifier the server warms up
// itself, and the report was written by that model.
func TestResearchPreferredModelResolvesAuto(t *testing.T) {
	requireVRAMFor(t, "gemma3:4b", "gemma4:12b")

	installed := &backend.MockBackend{
		ListModelsFunc: func(context.Context) ([]llm.ModelInfo, error) {
			return []llm.ModelInfo{
				{
					Name: "gemma3:4b", Size: 3_338_801_804, ModifiedAt: time.Now(),
					Details: llm.ModelDetails{ParameterSize: "4.3B", QuantizationLevel: "Q4_K_M", Family: "gemma3"},
				},
				{
					Name: "gemma4:12b", Size: 7_556_508_396, ModifiedAt: time.Now(),
					Details: llm.ModelDetails{ParameterSize: "11.9B", QuantizationLevel: "Q4_K_M", Family: "gemma4"},
				},
			}, nil
		},
	}

	for _, hint := range []string{"auto", ""} {
		if got := researchPreferredModel(context.Background(), installed, hint); got != "gemma4:12b" {
			t.Errorf("hint %q resolved to %q, want the model chat would pick, gemma4:12b", hint, got)
		}
	}

	// A model the user named is never replaced.
	if got := researchPreferredModel(context.Background(), installed, "gemma3:4b"); got != "gemma3:4b" {
		t.Errorf("an explicit choice was replaced: got %q", got)
	}

	// Nothing to choose from: the hint goes through and the pipeline falls
	// back as it did before.
	none := &backend.MockBackend{
		ListModelsFunc: func(context.Context) ([]llm.ModelInfo, error) {
			return nil, errors.New("no backend")
		},
	}
	if got := researchPreferredModel(context.Background(), none, "auto"); got != "auto" {
		t.Errorf("with no models listed, got %q, want the hint unchanged", got)
	}
}
