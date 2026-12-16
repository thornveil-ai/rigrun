// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// A model has one quality tier, not one per endpoint.
//
// OBSERVED in the packaged build, Settings -> Models, both lists on screen at
// once:
//
//	Local Models      gemma3:4b   balanced   3.3 GB
//	Available Models  gemma3:4b   fast       3.3 GB
//
// The backend contradicted itself in the same process, for the same model:
//
//	GET /api/v1/models/local              gemma3:4b  "tier":"balanced"
//	GET /api/v1/models/local/recommended  gemma3:4b  "quality":"fast"
//	GET /api/v1/models/local              gemma4:12b "tier":"best"
//	GET /api/v1/models/local/recommended  gemma4:12b "quality":"balanced"
//
// CAUSE: GetModelTier consulted ModelTiers, a sparse map with no entry for
// gemma3:4b, and fell through to inferring a tier from the parsed parameter
// count -- overruling the curated Quality that LocalModelCatalogue carries for
// that exact tag. The heuristic was answering a question the catalogue had
// already answered by hand.
//
// This file gates the property rather than the two values: whatever the
// catalogue says about a tag is what GetModelTier says about it. Adding a model
// to the catalogue cannot reintroduce the split, and neither can editing a
// Quality.
package detect

import "testing"

// Revert the precedence in GetModelTier and this fails on gemma3:4b, gemma3:12b
// and gemma4:12b -- every catalogue entry ModelTiers does not name, which is
// most of them.
func TestGetModelTierAgreesWithTheCatalogue(t *testing.T) {
	if len(LocalModelCatalogue) == 0 {
		t.Fatal("LocalModelCatalogue is empty, so this test compared nothing")
	}
	checked := 0
	for _, e := range LocalModelCatalogue {
		if e.Quality == "" {
			continue // the catalogue has no opinion on this one
		}
		checked++
		if got := GetModelTier(e.Tag); got != e.Quality {
			t.Errorf("GetModelTier(%q) = %q, but the catalogue says %q.\n"+
				"Two answers for one model reach the same screen: Settings -> Models draws\n"+
				"Local Models from the first and Available Models from the second.",
				e.Tag, got, e.Quality)
		}
	}
	// A positive control. Every entry having an empty Quality would satisfy
	// the loop above without comparing anything.
	if checked == 0 {
		t.Fatal("no catalogue entry carries a Quality, so nothing was compared")
	}
}

// The two tables that disagree where they overlap. This does not force them to
// agree -- the catalogue wins by precedence now -- it records WHERE they
// disagree, so a change to either is a deliberate edit here rather than a
// silent shift in what the product says.
func TestTheTwoTierTablesDisagreeOnlyWhereRecorded(t *testing.T) {
	// phi4:14b: "best" in ModelTiers, "balanced" in the catalogue. The
	// catalogue wins, and that is what /recommended and the desktop already
	// showed; ModelTiers is the outlier.
	known := map[string]bool{"phi4:14b": true}

	surprises := []string{}
	for _, e := range LocalModelCatalogue {
		mt, inMap := ModelTiers[e.Tag]
		if !inMap || e.Quality == "" || mt == e.Quality {
			continue
		}
		if known[e.Tag] {
			continue
		}
		surprises = append(surprises,
			e.Tag+": ModelTiers says "+mt+", the catalogue says "+e.Quality)
	}
	if len(surprises) > 0 {
		t.Errorf("two tier tables disagree on models this test did not know about:\n  %v\n"+
			"The catalogue wins at runtime, so this is not a live defect -- but an\n"+
			"unrecorded disagreement means one of the two was edited without the other\n"+
			"being considered. Reconcile it, or add it to `known` with the reason.",
			surprises)
	}
}

func TestGetModelTierReturnsUnknownWhenNameCarriesNoSize(t *testing.T) {
	if got := GetModelTier("nomic-embed-text:latest"); got != "unknown" {
		t.Errorf("GetModelTier(%q) = %q, want %q", "nomic-embed-text:latest", got, "unknown")
	}
	if got := GetModelTier("examplemodel:2b"); got != "fast" {
		t.Errorf("GetModelTier(%q) = %q, want %q", "examplemodel:2b", got, "fast")
	}
	if got := GetModelTier("examplemodel:7b"); got != "balanced" {
		t.Errorf("GetModelTier(%q) = %q, want %q", "examplemodel:7b", got, "balanced")
	}
	if got := GetModelTier("examplemodel:30b"); got != "best" {
		t.Errorf("GetModelTier(%q) = %q, want %q", "examplemodel:30b", got, "best")
	}
}
