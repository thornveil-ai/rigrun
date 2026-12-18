// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package tools provides the agentic tool system for rigrun TUI.
// classification.go provides classification-aware tool filtering
// for IL5 compliance (NIST AC-4, DFARS 252.204-7012).
package tools

import (
	"strings"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

// CLASSIFICATION-AWARE TOOL FILTERING
//
// Feature 2: Agentic Tool Use
//
// Tools must be filtered based on the data classification level and the
// routing tier (cloud vs local) to prevent data spillage:
//
//   - UNCLASSIFIED + cloud:  Only WebSearch, WebFetch (no local file access)
//   - UNCLASSIFIED + local:  All tools available
//   - CUI / FOUO + local:   All tools available (must be local tier only)
//   - CLASSIFIED:            No tools (blocked entirely)
//
// This filtering is applied before building the tool list for the agentic
// loop to ensure the model never even sees tools that would violate
// classification boundaries.

// ClassificationTier represents the combination of classification level and routing tier.
type ClassificationTier struct {
	Classification string // "unclassified", "cui", "fouo", "classified", "secret", "top_secret"
	IsCloud        bool   // true if routing to cloud/OpenRouter, false if local/Ollama
}

// cloudSafeTools lists tools that are safe to expose when routing through cloud.
// These tools do NOT access the local filesystem or execute local commands.
var cloudSafeTools = map[string]bool{
	"WebSearch": true,
	"WebFetch":  true,
}

// networkEgressTools lists tools that send their arguments OFF the machine.
//
// The same two names as cloudSafeTools today, for the opposite reason, which is
// why they are two maps and not one. cloudSafeTools answers "the model is
// remote -- what can it be trusted with?" and the answer is "nothing that
// touches this disk". This answers "the content may not leave -- what may the
// model still call?" and the answer is "nothing that reaches the network". A
// tool can easily be one and not the other (a local calculator is safe to
// expose to a cloud model and is not egress), and merging them would make the
// next such tool a silent hole in whichever rule it did not fit.
//
// Found while fixing P3-154 and fixed with it. FilterToolsByClassification
// returned ALL tools for cui/fouo on a local tier, with a comment reading
// "CUI is always local-only by AC-4 enforcement" -- true about the MODEL and
// silent about the tools. WebSearch's executor gates on offline mode and not
// on classification, so a local model holding CUI could hand it to DuckDuckGo
// and the AC-4 control it was supposedly covered by never saw the request.
// The neighbouring path has always refused this: webSearchEgressAllowed in
// internal/server rejects anything above UNCLASSIFIED, and 30A made the
// classification a REQUIRED parameter of performWebSearch so the ordering
// could not regress. This is that same ceiling, applied to the tool loop.
//
// P3-154 is what forced the issue rather than what caused it: attachments now
// reach the agentic path, so the document the user dragged in sits in the
// message the model could otherwise quote into a search query.
var networkEgressTools = map[string]bool{
	"WebSearch": true,
	"WebFetch":  true,
}

// withoutEgressTools returns the tools that do not reach the network.
func withoutEgressTools(all []*Tool) []*Tool {
	kept := make([]*Tool, 0, len(all))
	for _, tool := range all {
		if !networkEgressTools[tool.Name] {
			kept = append(kept, tool)
		}
	}
	return kept
}

func withoutEgressOrHostTools(all []*Tool, allowSandboxedCode bool) []*Tool {
	kept := make([]*Tool, 0, len(all))
	for _, tool := range all {
		if networkEgressTools[tool.Name] {
			continue
		}
		if tool.RunsCodeOnHost && !(allowSandboxedCode && tool.Name == CodeInterpreterTool.Name) {
			continue
		}
		kept = append(kept, tool)
	}
	return kept
}

// FilterToolsByClassification returns a filtered list of tools based on the
// data classification level and routing tier.
//
// Rules:
//   - classified/secret/top_secret: returns nil (no tools allowed)
//   - unclassified + cloud: only WebSearch, WebFetch
//   - unclassified + local: all tools
//   - cui/fouo + local: every LOCAL tool; WebSearch and WebFetch are withheld,
//     because keeping the model on the machine is not the same as keeping the
//     content on it (see networkEgressTools)
//
// Returns nil if no tools should be available (classified data).
func FilterToolsByClassification(registry *Registry, classification string, isCloud bool) []*Tool {
	return FilterToolsForExecution(registry, classification, isCloud, offline.IsOfflineMode(), false)
}

// FilterToolsForExecution filters tools by classification, routing tier, and
// Air-gapped execution posture (T2). Under Air-gapped mode, network egress
// tools (WebSearch, WebFetch) and host-shell tools (Bash) remain withheld,
// while CodeInterpreter stays available when a container runtime is reachable
// because it runs locally inside a `--network none` read-only container. When
// no container runtime is reachable (`codeSandboxAvailable == false`),
// CodeInterpreter stays withheld so code cannot execute on the host network.
func FilterToolsForExecution(registry *Registry, classification string, isCloud bool, airGapped bool, codeSandboxAvailable bool) []*Tool {
	if registry == nil {
		return nil
	}

	normalized := strings.ToLower(strings.TrimSpace(classification))
	offlineActive := airGapped || offline.IsOfflineMode()

	// CLASSIFIED data: no tools allowed at all
	switch normalized {
	case "classified", "secret", "top_secret", "top secret", "confidential":
		return nil
	}

	allTools := registry.All()

	// CUI/FOUO: must be local (AC-4 enforces this upstream), and every tool
	// EXCEPT the ones that would carry the content back off the machine.
	if normalized == "cui" || normalized == "fouo" ||
		normalized == "controlled unclassified information" {
		if isCloud {
			// This should never happen (AC-4 blocks CUI from cloud), but
			// defense-in-depth: return no tools if somehow routed to cloud.
			return nil
		}
		if offlineActive {
			return withoutEgressOrHostTools(allTools, codeSandboxAvailable)
		}
		return withoutEgressTools(allTools)
	}

	if offlineActive {
		if isCloud {
			return []*Tool{}
		}
		return withoutEgressOrHostTools(allTools, codeSandboxAvailable)
	}

	// UNCLASSIFIED + local: all tools available
	if !isCloud {
		return allTools
	}

	// UNCLASSIFIED + cloud: only cloud-safe tools (no local file access)
	filtered := make([]*Tool, 0, len(cloudSafeTools))
	for _, tool := range allTools {
		if cloudSafeTools[tool.Name] {
			filtered = append(filtered, tool)
		}
	}
	return filtered
}

// FilteredToolNames returns just the names of the tools that pass the
// classification filter. Useful for logging and debugging.
func FilteredToolNames(registry *Registry, classification string, isCloud bool) []string {
	tools := FilterToolsByClassification(registry, classification, isCloud)
	if tools == nil {
		return nil
	}

	names := make([]string, len(tools))
	for i, t := range tools {
		names[i] = t.Name
	}
	return names
}

// IsToolAllowedForClassification checks if a specific tool is allowed given
// the classification and routing tier.
func IsToolAllowedForClassification(toolName string, classification string, isCloud bool) bool {
	normalized := strings.ToLower(strings.TrimSpace(classification))

	// CLASSIFIED: nothing allowed
	switch normalized {
	case "classified", "secret", "top_secret", "top secret", "confidential":
		return false
	}

	// CUI/FOUO + cloud: nothing allowed (defense-in-depth)
	if (normalized == "cui" || normalized == "fouo") && isCloud {
		return false
	}

	// UNCLASSIFIED + cloud: only cloud-safe tools
	if isCloud {
		return cloudSafeTools[toolName]
	}

	// Local + CUI/FOUO: every local tool, but nothing that reaches the network.
	// Keeping the MODEL on the machine does not keep the CONTENT on it, and
	// WebSearch's own executor gates on offline mode rather than on
	// classification -- so this is the only place the ceiling gets applied.
	if normalized == "cui" || normalized == "fouo" ||
		normalized == "controlled unclassified information" {
		return !networkEgressTools[toolName]
	}

	if offline.IsOfflineMode() && networkEgressTools[toolName] {
		return false
	}

	// Local + unclassified: all tools allowed.
	return true
}
