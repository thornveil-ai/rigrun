// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"testing"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// FINISH.md P0-2663.
//
// The research pipeline carried its own copy of the model-size parser and the
// copy did not know about Gemma 4's effective-parameter tags. `gemma4:e4b` --
// the tag the first-run flow installs -- read 4 in the server and 0 in
// research, and 0 is the sentinel every downstream branch reads as "unknown".
//
// shippedTags is every local tag in detect.LocalModelCatalogue at the time of
// writing plus the decimal and MoE shapes the two parsers were each written to
// handle. It is a literal rather than an import because `internal/research`
// must not grow a dependency on the download catalogue to run a unit test; the
// cross-check that matters is against llm.ParseModelSizeB, which is the one
// copy.
var shippedTags = []string{
	"llama3.2:3b",
	"gemma4:e2b",
	"gemma3:4b",
	"gemma4:e4b",
	"gemma4:12b",
	"phi4:14b",
	"gemma3:12b",
	"gemma3:27b",
	"gemma4:26b",
	"gemma4:31b",
	"llama3.3:70b",
	"nemotron:70b",
	"llama4:scout",
	"qwen3:30b-a3b",
	"qwen3:0.6b",
	"qwen3:1.7b",
	"llava:13b",
	"minicpm-v:8b-2.6-q4_K_M",
	"gpt-4o",
	"sonnet",
}

func TestP0_2663_ResearchAndServerParseTheSameSizes(t *testing.T) {
	for _, tag := range shippedTags {
		want := llm.ParseModelSizeB(tag)
		got := parseResearchModelSize(tag)
		if got != want {
			t.Errorf("parseResearchModelSize(%q) = %d, llm.ParseModelSizeB(%q) = %d -- two copies of one parser disagree", tag, got, tag, want)
		}
	}
}

// The specific regression: a 0 here sends AdaptModelsToAvailable down the
// "the user's preferred model is unknown, use the biggest installed one"
// branch, which evicts a warm model to load a cold one.
func TestP0_2663_GemmaEffectiveTagsAreNotUnknown(t *testing.T) {
	cases := map[string]int{
		"gemma4:e4b": 4,
		"gemma4:e2b": 2,
	}
	for tag, want := range cases {
		if got := parseResearchModelSize(tag); got != want {
			t.Errorf("parseResearchModelSize(%q) = %d, want %d (0 means UNKNOWN and costs a 17 GB reload)", tag, got, want)
		}
	}
}
