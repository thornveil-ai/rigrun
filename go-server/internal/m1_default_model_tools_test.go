// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package internal

import (
	"testing"

	"github.com/thornveil-ai/rigrun/internal/detect"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// TestRecommendedModelFor12And16GBSupportsTools enforces M1 (owner decision,
// 19 Nov 2026): 12 GB and 16 GB cards must recommend gemma4:12b rather than
// gemma3:12b, and the recommended model must support native tool calling.
func TestRecommendedModelFor12And16GBSupportsTools(t *testing.T) {
	if tools.SupportsTools("gemma3:12b") {
		t.Fatal("positive control failed: gemma3:12b must not be reported as tool-capable")
	}

	for _, gb := range []int{12, 16} {
		rec, ok := detect.RecommendModel(gb * 1024)
		if !ok {
			t.Fatalf("%d GB: RecommendModel returned ok=false", gb)
		}
		if rec.ModelName != "gemma4:12b" {
			t.Errorf("%d GB: RecommendModel = %q, want %q", gb, rec.ModelName, "gemma4:12b")
		}
		if !tools.SupportsTools(rec.ModelName) {
			t.Errorf("%d GB: recommended model %q does not support tool calling", gb, rec.ModelName)
		}
	}
}
