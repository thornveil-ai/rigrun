// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"testing"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

// FINISH.md P3-154, the hole it uncovered — a local model holding CUI must not
// be handed a tool that sends its arguments off the machine.
//
// FilterToolsByClassification returned ALL tools for cui/fouo on a local tier,
// under a comment reading "CUI is always local-only by AC-4 enforcement". That
// sentence is true about the MODEL and says nothing about the TOOLS.
// DuckDuckGoSearchExecutor.Execute gates on offline mode and never looks at a
// classification, so the loop could call WebSearch with CUI in the query and
// the AC-4 control it was supposedly covered by never saw the request.
//
// The neighbouring path has refused this since P0-83: webSearchEgressAllowed in
// internal/server rejects anything above UNCLASSIFIED, and 30A made the
// classification a REQUIRED parameter of performWebSearch so the ordering could
// not regress into a review question. This is the same ceiling, applied where
// the tool loop reads it.
//
// Filed as an out-of-scope finding of P3-154 and fixed with it because P3-154
// widens it: attachments now reach the agentic path, so the document the user
// dragged in sits in the message the model could quote into a search query.
func TestCUIKeepsItsToolsButNotItsEgress(t *testing.T) {
	r := NewRegistry()

	for _, classification := range []string{"cui", "fouo", "CUI", "Controlled Unclassified Information"} {
		t.Run(classification, func(t *testing.T) {
			names := FilteredToolNames(r, classification, false)
			if len(names) == 0 {
				t.Fatalf("no tools at all for %q on a local tier; CUI keeps its LOCAL tools", classification)
			}
			for _, n := range names {
				if n == "WebSearch" || n == "WebFetch" {
					t.Errorf("%q on a local tier was offered %s, which sends its arguments to an external service (NIST AC-4)",
						classification, n)
				}
			}
			// The local tools are the point of still having tools at all.
			if !contains(names, "Read") || !contains(names, "Grep") {
				t.Errorf("%q lost its local tools too; got %v", classification, names)
			}

			if IsToolAllowedForClassification("WebSearch", classification, false) {
				t.Errorf("IsToolAllowedForClassification(WebSearch, %q, local) = true", classification)
			}
			if !IsToolAllowedForClassification("Read", classification, false) {
				t.Errorf("IsToolAllowedForClassification(Read, %q, local) = false", classification)
			}
		})
	}
}

// UNCLASSIFIED is unaffected: the ceiling is "above UNCLASSIFIED", exactly as
// webSearchEgressAllowed states it.
func TestUnclassifiedKeepsWebSearch(t *testing.T) {
	r := NewRegistry()

	names := FilteredToolNames(r, "unclassified", false)
	if !contains(names, "WebSearch") {
		t.Errorf("unclassified lost WebSearch on a local tier; got %v", names)
	}
	if !IsToolAllowedForClassification("WebSearch", "unclassified", false) {
		t.Error("IsToolAllowedForClassification(WebSearch, unclassified, local) = false")
	}
}

// And the levels that get no tools at all still get none.
func TestClassifiedStillGetsNoTools(t *testing.T) {
	r := NewRegistry()

	for _, c := range []string{"secret", "top_secret", "confidential", "classified"} {
		if names := FilteredToolNames(r, c, false); names != nil {
			t.Errorf("%q was offered tools: %v", c, names)
		}
	}
}

func contains(hay []string, needle string) bool {
	for _, h := range hay {
		if h == needle {
			return true
		}
	}
	return false
}

func TestAirGappedOffersNoEgressOrHostTools(t *testing.T) {
	prev := offline.IsOfflineMode()
	offline.SetOfflineMode(true)
	t.Cleanup(func() { offline.SetOfflineMode(prev) })

	r := NewRegistry()
	names := FilteredToolNames(r, "unclassified", false)
	if !contains(names, "Read") {
		t.Fatalf("expected Read to stay available when Air-gapped, got %v", names)
	}
	for _, forbidden := range []string{"WebSearch", "WebFetch", "Bash", "CodeInterpreter"} {
		if contains(names, forbidden) {
			t.Errorf("Air-gapped mode offered %s in FilteredToolNames: %v", forbidden, names)
		}
	}
	if IsToolAllowedForClassification("WebFetch", "unclassified", false) {
		t.Error("IsToolAllowedForClassification(WebFetch, unclassified, false) = true while Air-gapped")
	}
	if IsToolAllowedForClassification("WebSearch", "unclassified", false) {
		t.Error("IsToolAllowedForClassification(WebSearch, unclassified, false) = true while Air-gapped")
	}
}
