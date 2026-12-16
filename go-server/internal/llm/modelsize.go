// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package llm

import (
	"strconv"
	"strings"
)

// ParseModelSizeB extracts the parameter count in billions from a model name.
//
// FINISH.md P0-2663. THIS IS THE ONE COPY. Until wave 69 there were two:
// server.parseModelSizeB carried `TrimPrefix(sizeStr, "e")` under the comment
// "Gemma 4 effective-parameter tags: e2b -> 2, e4b -> 4"; its near-identical
// twin research.parseResearchModelSize did not. They disagreed on exactly the
// tags the first-run flow installs -- `gemma4:e4b` read 4 in the server and 0
// in the research pipeline, and 0 is the "unknown" sentinel every caller
// branches on. `AdaptModelsToAvailable` gates its "use the user's model, it is
// already in VRAM" branch on `preferredSize >= 4`, so a 0 evicted a hot 9.6 GB
// model to load a cold 17 GB one on every research run.
//
// Both package-local names are now thin delegates to this function, so a new
// tag cannot be understood by one half of the product and not the other.
//
// Returns 0 for unknown models (cloud names, unrecognised formats). Zero means
// UNKNOWN, not "small" -- callers that treat it as a size will restrict cloud
// models, and callers that treat it as "large/capable" say so at the call site.
func ParseModelSizeB(model string) int {
	m := strings.ToLower(model)
	parts := strings.Split(m, ":")
	if len(parts) < 2 {
		return 0
	}
	tag := parts[len(parts)-1]
	// Strip quantization and MoE suffixes: "14b-q4_0" -> "14b", "30b-a3b" -> "30b".
	if dashIdx := strings.Index(tag, "-"); dashIdx >= 0 {
		tag = tag[:dashIdx]
	}
	if !strings.HasSuffix(tag, "b") {
		return 0
	}
	sizeStr := strings.TrimSuffix(tag, "b")
	// Gemma 4 effective-parameter tags: "e2b" -> 2, "e4b" -> 4.
	sizeStr = strings.TrimPrefix(sizeStr, "e")
	// Try integer first (most common: "8b", "14b").
	if size, err := strconv.Atoi(sizeStr); err == nil {
		return size
	}
	// Try float for sub-integer sizes ("0.6b", "1.7b", "1.5b").
	if f, err := strconv.ParseFloat(sizeStr, 64); err == nil {
		// Round: 0.6 -> 1, 1.5 -> 2, 1.7 -> 2 (treat as at least 1B).
		n := int(f + 0.5)
		if n < 1 && f > 0 {
			n = 1 // sub-1B models still return 1 to avoid the 0="unknown" path
		}
		return n
	}
	return 0
}
