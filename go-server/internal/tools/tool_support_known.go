// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import "strings"

// LookupModelToolInfo is GetModelToolInfo with the answer to "was there an
// entry at all" KEPT rather than discarded.
//
// FINISH.md P3-2688 / P3-2689. GetModelToolInfo returns a zero-value
// ModelToolInfo carrying ToolSupportNone when the catalogue has never heard of
// a model, which makes "this model cannot call tools" and "nobody has
// catalogued this model" the same value -- and SupportsTools then published
// that as a confident `tools:false` on GET /v1/models/{name}/capabilities.
//
// GetModelToolInfo now delegates here rather than carrying its own copy of the
// lookup. A second copy of a two-branch lookup is this repository's dominant
// defect in miniature: the two would agree today and diverge the first time
// anybody touched one of them.
func LookupModelToolInfo(modelName string) (ModelToolInfo, bool) {
	normalized := normalizeModelName(modelName)

	if info, ok := toolSupportedModels[normalized]; ok {
		return info, true
	}

	for family, info := range toolSupportedModels {
		if strings.HasPrefix(normalized, family) {
			return info, true
		}
	}

	return ModelToolInfo{
		SupportLevel:           ToolSupportNone,
		RecommendedTemperature: 0.7,
		RecommendedContextSize: 4096,
		SupportsParallelCalls:  false,
		SupportsStreaming:      false,
		Notes:                  "Model not in supported tools list. Tool calling may not work correctly.",
	}, false
}

// ToolSupport reports whether a model supports tool calling, and whether this
// build knows the answer at all.
//
// The second return value is the point, and it is llm.VisionSupport's exact
// shape. An uncatalogued model is `(false, false)`: not a claim that it cannot
// call tools, which is what SupportsTools was forced to say.
//
// SupportsTools keeps its two-state signature and is unchanged in behaviour,
// because its callers are GATING -- deciding whether to offer a model a tool
// schema -- and for that question an uncatalogued model is correctly treated
// as "do not", exactly as the catalogue's own default Notes field says. What
// was wrong was publishing a gate's answer as a capability claim.
func ToolSupport(modelName string) (supported bool, known bool) {
	info, found := LookupModelToolInfo(modelName)
	if !found {
		return false, false
	}
	return info.SupportLevel != ToolSupportNone, true
}
