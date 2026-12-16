// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package model

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// FINISH.md P2-2685 -- A TABLE WITH NO CALLERS IS DELETED, NOT REWIRED.
//
// `capabilities.go` declared a second per-model capability registry
// (`ModelCapabilities`, `GetModelCapability`, `VisionCapableModels`,
// `ToolCapableModels`). P0-280 found it had ZERO production callers and
// REWIRED it -- `GetModelCapability` began overwriting `SupportsVision` from
// `llm.VisionSupport`. That left the repository with a map literal still
// carrying hand-written `SupportsVision` values that the accessor discarded,
// reachable by anyone who indexed the map directly, and still called by
// nothing. P3-389's rule is one authority and the others DERIVE OR ARE
// DELETED; this is the second branch, taken.
//
// The live per-model answer is `llm.VisionSupport`, consumed by
// `server.handleModelCapabilities` and `server.refuseImagesModelCannotSee`.
// `router.DefaultCapabilityMatrix` keeps a `SupportsVision` field and is NOT
// in scope here: it is keyed by TIER, is a ceiling rather than a per-model
// verdict, and says so in its own header.
//
// WHAT THIS TEST CANNOT SEE, stated because a source scan proves a NAME and
// not a behaviour (WAVES.md, per-agent checklist item 8): it reads the bytes
// of this package's non-test sources. It cannot tell whether a per-model
// vision table has been re-grown in some OTHER package under a different
// field name, and it cannot tell whether `llm.VisionSupport` is right about
// any model -- that is `p0_280_one_vision_table_test.go`'s subject, and the
// measured entries it pins are what make this deletion safe.
func TestNoSecondPerModelCapabilityTableInThisPackage(t *testing.T) {
	t.Parallel()

	entries, err := os.ReadDir(".")
	if err != nil {
		// Exit 2 in this project's vocabulary: the check did not run.
		t.Fatalf("could not read the package directory, so nothing was checked: %v", err)
	}

	// The identifiers the deleted registry exported, plus the struct field
	// that made it a vision authority. A re-grown table brings back at least
	// one of these names.
	banned := []string{
		"SupportsVision",
		"ModelCapabilities",
		"GetModelCapability",
		"VisionCapableModels",
		"ToolCapableModels",
	}

	scanned := 0
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		body, err := os.ReadFile(filepath.Clean(name))
		if err != nil {
			t.Fatalf("could not read %s, so nothing was checked: %v", name, err)
		}
		scanned++
		text := string(body)
		for _, id := range banned {
			if strings.Contains(text, id) {
				t.Errorf("%s names %q: the per-model capability table this package exported had zero production callers and was deleted under P2-2685. The one per-model vision authority is llm.VisionSupport; adding a second one here is the state that row was filed for.", name, id)
			}
		}
	}

	if scanned == 0 {
		t.Fatal("no non-test Go source was scanned, so this assertion proved nothing")
	}
	t.Logf("scanned %d non-test Go file(s) in internal/model for a re-grown capability table", scanned)
}
