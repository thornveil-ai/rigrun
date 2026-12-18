// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package llm

import "testing"

// FINISH.md P0-280 -- ONE TABLE ANSWERS "CAN THIS MODEL SEE".
//
// Four tables disagreed. The one that decided was router.DefaultCapabilityMatrix,
// keyed by TIER, whose TierLocal row hardcoded ModelName "llama-3-8b" -- a tag
// this product has never shipped -- with SupportsVision:false, and was read at
// request time with the literal constant router.TierLocal. So the refusal was a
// compile-time constant and no model name ever reached it.
//
// These assertions are the contract the other three tables now derive from:
// model.GetModelCapability fills SupportsVision from here, and
// server.refuseImagesModelCannotSee asks here with the SELECTED model.

func TestVisionSupportKnowsTheModelsThisProductRecommends(t *testing.T) {
	// Every tag here is sourced from this repository, not from memory:
	//   - the "sees" set: internal/detect/modelfit.go describes gemma3:4b/12b/27b
	//     as multimodal, and model.ModelCapabilities marks gemma4:26b/31b and
	//     the cloud families vision-capable. gemma4:12b is MEASURED (P0-2765).
	//
	// gemma4:e4b MOVED from "sees" to "cannot see" at wave 69. It was sourced
	// correctly -- every table in the repository said it sees -- and every table
	// was wrong; see P0-2765. A contract test encoding a false claim is how the
	// claim survives four fixes.
	//   - the "cannot see" set: model.ModelCapabilities SupportsVision:false.
	sees := []string{
		"gemma3:4b", "gemma3:12b", "gemma3:27b", "gemma3:4b-it-qat",
		"gemma4:12b", "gemma4:26b", "gemma4:31b",
		"llava:13b", "minicpm-v:8b-2.6-q4_K_M", "moondream",
		"haiku", "sonnet", "opus", "gpt-4o", "gpt-4o-mini",
		"claude-3-5-sonnet-20241022",
	}
	for _, m := range sees {
		supported, known := VisionSupport(m)
		if !known {
			t.Errorf("%q: the one vision table has never heard of a model this product recommends", m)
			continue
		}
		if !supported {
			t.Errorf("%q is refused images, but this repository describes it as multimodal", m)
		}
	}

	cannotSee := []string{"gemma3:1b", "gemma4:e4b", "gemma4:e2b", "llama3.2:1b", "llama3.2:3b", "mistral:7b"}
	for _, m := range cannotSee {
		supported, known := VisionSupport(m)
		if !known {
			t.Errorf("%q: no knowledge either way; a text-only model must be KNOWN text-only so it can be refused", m)
			continue
		}
		if supported {
			t.Errorf("%q is offered images and cannot read one", m)
		}
	}
}

// TestVisionSupportReportsUnknownAsUnknown is the reason the function returns
// two booleans.
//
// `supported == false` alone cannot distinguish "this model is text-only" from
// "nobody has catalogued this model", and a gate that treats them the same
// either refuses working setups or waves through broken ones. Both happened at
// once in this product: the non-streaming chat path refused EVERY image while
// the streaming path forwarded every image, and neither consulted the model.
func TestVisionSupportReportsUnknownAsUnknown(t *testing.T) {
	for _, m := range []string{"some-model-nobody-has-catalogued:7b", "qwen9000:1b"} {
		supported, known := VisionSupport(m)
		if known {
			t.Errorf("%q is not in either list and must report unknown, not a verdict", m)
		}
		if supported {
			t.Errorf("%q: unknown must not report supported=true", m)
		}
	}

	// The narrower negative wins over the family positive: gemma3 is a
	// multimodal family with one text-only member.
	if supported, known := VisionSupport("gemma3:1b"); !known || supported {
		t.Errorf("gemma3:1b resolved to supported=%v known=%v; the specific text-only entry must beat the gemma3 family prefix", supported, known)
	}
}

// TestNoVisionTableNamesAModelTheProductDoesNotShip pins the deleted tag.
//
// "llama-3-8b" was the ModelName on the capability matrix's TierLocal row. It
// is not an Ollama tag, it is not in the download catalog, and nothing in the
// product could ever have produced it -- it just sat there looking like the
// reason local vision was off.
func TestNoVisionTableNamesAModelTheProductDoesNotShip(t *testing.T) {
	for _, ghost := range []string{"llama-3-8b"} {
		for _, entry := range visionModelPrefixes {
			if entry.pattern == ghost {
				t.Errorf("the vision table names %q, which this product has never shipped", ghost)
			}
		}
		for _, entry := range textOnlyModelPrefixes {
			if entry.pattern == ghost {
				t.Errorf("the vision table names %q, which this product has never shipped", ghost)
			}
		}
	}
}
