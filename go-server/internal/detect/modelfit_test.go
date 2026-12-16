// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package detect

import (
	"fmt"
	"testing"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-226 — the backend half of "one product, one answer".
//
// The TypeScript half is
// rigrun-desktop/src/app/__tests__/p0-226-one-fit-rule.test.ts. The two files
// pin the SAME grid, and a third test reads all of them as text and fails if
// the grids or the constants stop matching — which is the only way two
// implementations in two languages can be held to one rule when no file exists
// that both can import.
//
// The positive control at the bottom is the point. A gate that only pins
// today's answers passes any future rule that is internally consistent; this
// one re-runs the HISTORICAL pair — the wizard's hand-typed `minVram` column
// and `selectModelForQuery`'s 55%-of-VRAM cap — and requires them to disagree,
// so a revert of either half fails here by name.
// ---------------------------------------------------------------------------

const gib = int64(1024 * 1024 * 1024)

// cardSizesGB are the configurations the product cares about, from the row.
var cardSizesGB = []int{8, 12, 16, 24, 48, 96}

func TestRequiredVRAMBytesIsDerivedNotTyped(t *testing.T) {
	// Pinned per row. Not a restatement of the formula: these are the numbers
	// the formula produces over the MEASURED inputs, written down once, so a
	// change to either constant has to argue with a recorded expectation.
	want := map[string]int64{
		"llama3.2:3b":  5_777_489_012,
		"gemma4:e2b":   10_920_501_797,
		"gemma3:4b":    7_096_898_188,
		"gemma4:e4b":   6_085_830_245,
		"gemma4:12b":   11_090_830_294,
		"phi4:14b":     12_811_212_775,
		"gemma3:12b":   11_907_286_637,
		"gemma3:27b":   21_155_033_325,
		"gemma4:26b":   21_487_450_846,
		"gemma4:31b":   23_627_078_175,
		"llama3.3:70b": 46_278_510_300,
		"nemotron:70b": 46_278_508_957,
		"llama4:scout": 71_194_958_907,
	}
	if len(want) != len(LocalModelCatalogue) {
		t.Fatalf("catalogue has %d rows, %d are pinned", len(LocalModelCatalogue), len(want))
	}
	for _, e := range LocalModelCatalogue {
		got := RequiredVRAMBytes(e.Tag, e.DownloadBytes)
		w, ok := want[e.Tag]
		if !ok {
			t.Errorf("%s is in the catalogue but has no pinned requirement", e.Tag)
			continue
		}
		if got != w {
			t.Errorf("%s requires %d bytes, pinned at %d", e.Tag, got, w)
		}
	}
}

func TestMeasuredFootprintBeatsTheBound(t *testing.T) {
	// The whole reason the measured column exists. gemma4:e4b is a 9.61 GB
	// download that runs 100% on GPU in 3.4 GB; the bound would put it at
	// 14.4 GB and refuse it on a 12 GB card. Every rule the product used to
	// have got this backwards, which is P0-134's symptom.
	e4b := RequiredVRAMBytes("gemma4:e4b", 9_608_350_718)
	b12 := RequiredVRAMBytes("gemma4:12b", 7_556_508_396)
	if e4b >= b12 {
		t.Errorf("gemma4:e4b requires %d and gemma4:12b %d — measurement says e4b is the SMALLER one to run", e4b, b12)
	}
	bound := 9_608_350_718 + RuntimeOverheadBytes + DeviceReserveBytes
	if e4b >= bound {
		t.Errorf("gemma4:e4b used the bound (%d) rather than its measurement (%d)", bound, e4b)
	}

	// And the bound really is an upper bound on every measured row: no
	// measured footprint exceeded its download size by more than
	// RuntimeOverheadBytes.
	for _, e := range LocalModelCatalogue {
		m, ok := MeasuredFootprintBytes[e.Tag]
		if !ok {
			continue
		}
		if m > e.DownloadBytes+RuntimeOverheadBytes {
			t.Errorf("%s: measured %d exceeds download %d by more than the %d overhead the bound assumes",
				e.Tag, m, e.DownloadBytes, RuntimeOverheadBytes)
		}
	}
}

func TestHeadroomFloorSurvives(t *testing.T) {
	// P0-136 invariant 3, kept. The requirement must exceed the row's own
	// footprint by at least 2 GB — KV cache, activations and the compositor
	// have to go somewhere. P0-226 changed what "footprint" means (measured
	// where known) but did NOT relax the floor: measured rows clear it by
	// 2.5 GB and unmeasured rows by 3.5.
	const minHeadroom = int64(2) * gib
	for _, e := range LocalModelCatalogue {
		footprint := e.DownloadBytes
		if m, ok := MeasuredFootprintBytes[e.Tag]; ok {
			footprint = m
		}
		if got := RequiredVRAMBytes(e.Tag, e.DownloadBytes) - footprint; got < minHeadroom {
			t.Errorf("%s leaves only %d bytes of headroom over a %d-byte footprint", e.Tag, got, footprint)
		}
	}
}

func TestUnknownStaysUnknown(t *testing.T) {
	// P0-163. Unknown VRAM must not become a cap, and an unsized model must
	// not become a refusal. A caller that reads (false, false) as "does not
	// fit" re-introduces the defect; the second return exists so it cannot.
	if _, known := ModelFitsVRAM("gemma4:e4b", 9_608_350_718, 0); known {
		t.Error("unknown VRAM produced an answer")
	}
	if _, known := ModelFitsVRAM("some-model-nobody-measured", 0, 16*gib); known {
		t.Error("a model with no byte count produced an answer")
	}
	if _, ok := RecommendModel(0); ok {
		t.Error("RecommendModel answered for an unmeasured machine")
	}
	// A tag Ollama spells with the implicit tag is the same model.
	a := RequiredVRAMBytes("gemma4:e4b", 9_608_350_718)
	b := RequiredVRAMBytes("gemma4:e4b:latest", 9_608_350_718)
	if a != b {
		t.Errorf(":latest changed the answer: %d vs %d", a, b)
	}
}

// fitGrid renders the catalogue's verdicts as one string per card size. The
// TypeScript half pins the identical strings.
func fitGrid() []string {
	out := make([]string, 0, len(cardSizesGB))
	for _, gb := range cardSizesGB {
		vram := int64(gb) * gib
		line := fmt.Sprintf("%dGB:", gb)
		for _, e := range LocalModelCatalogue {
			fits, known := ModelFitsVRAM(e.Tag, e.DownloadBytes, vram)
			mark := "?"
			if known && fits {
				mark = "+"
			} else if known {
				mark = "-"
			}
			line += " " + e.Tag + mark
		}
		out = append(out, line)
	}
	return out
}

func TestFitGridIsPinned(t *testing.T) {
	want := []string{
		"8GB: llama3.2:3b+ gemma4:e2b- gemma3:4b+ gemma4:e4b+ phi4:14b- gemma3:12b- gemma4:12b- gemma3:27b- gemma4:26b- gemma4:31b- llama3.3:70b- nemotron:70b- llama4:scout-",
		"12GB: llama3.2:3b+ gemma4:e2b+ gemma3:4b+ gemma4:e4b+ phi4:14b+ gemma3:12b+ gemma4:12b+ gemma3:27b- gemma4:26b- gemma4:31b- llama3.3:70b- nemotron:70b- llama4:scout-",
		"16GB: llama3.2:3b+ gemma4:e2b+ gemma3:4b+ gemma4:e4b+ phi4:14b+ gemma3:12b+ gemma4:12b+ gemma3:27b- gemma4:26b- gemma4:31b- llama3.3:70b- nemotron:70b- llama4:scout-",
		"24GB: llama3.2:3b+ gemma4:e2b+ gemma3:4b+ gemma4:e4b+ phi4:14b+ gemma3:12b+ gemma4:12b+ gemma3:27b+ gemma4:26b+ gemma4:31b+ llama3.3:70b- nemotron:70b- llama4:scout-",
		"48GB: llama3.2:3b+ gemma4:e2b+ gemma3:4b+ gemma4:e4b+ phi4:14b+ gemma3:12b+ gemma4:12b+ gemma3:27b+ gemma4:26b+ gemma4:31b+ llama3.3:70b+ nemotron:70b+ llama4:scout-",
		"96GB: llama3.2:3b+ gemma4:e2b+ gemma3:4b+ gemma4:e4b+ phi4:14b+ gemma3:12b+ gemma4:12b+ gemma3:27b+ gemma4:26b+ gemma4:31b+ llama3.3:70b+ nemotron:70b+ llama4:scout+",
	}
	got := fitGrid()
	if len(got) != len(want) {
		t.Fatalf("grid has %d rows, %d pinned", len(got), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("grid row %d:\n got %s\nwant %s", i, got[i], want[i])
		}
	}
}

func TestRecommendationIsAlwaysAdmitted(t *testing.T) {
	// P0-226's acceptance, stated directly: whatever this product tells a user
	// to download, it must be willing to route to. Checked at every card size
	// rather than at the one that was reported.
	want := map[int]string{
		8: "gemma4:e4b", 12: "gemma4:12b", 16: "gemma4:12b",
		24: "gemma4:31b", 48: "nemotron:70b", 96: "llama4:scout",
	}
	for _, gb := range cardSizesGB {
		rec, ok := RecommendModel(gb * 1024)
		if !ok {
			t.Errorf("%d GB: no recommendation", gb)
			continue
		}
		if rec.ModelName != want[gb] {
			t.Errorf("%d GB: recommended %s, pinned %s", gb, rec.ModelName, want[gb])
		}
		fits, known := ModelFitsVRAM(rec.ModelName, CatalogueDownloadBytes(rec.ModelName), int64(gb)*gib)
		if !known || !fits {
			t.Errorf("%d GB: recommends %s, which the admission filter refuses (fits=%v known=%v)",
				gb, rec.ModelName, fits, known)
		}
		// And the list the UI renders as alternatives never contains a model
		// the filter would refuse either.
		for _, alt := range ListRecommendedModels(gb * 1024) {
			f, k := ModelFitsVRAM(alt.ModelName, CatalogueDownloadBytes(alt.ModelName), int64(gb)*gib)
			if !k || !f {
				t.Errorf("%d GB: offers %s as an alternative, which the filter refuses", gb, alt.ModelName)
			}
		}
	}
}

func TestTheGateDiscriminates(t *testing.T) {
	// THE POSITIVE CONTROL. Re-run the two historical halves against each
	// other and require them to disagree. If this ever passes, either the old
	// numbers have been restored or the test has stopped testing.
	oldMinVramGB := map[string]int{
		"gemma3:4b": 6, "gemma4:e4b": 12, "gemma4:12b": 12, "phi4:14b": 12,
		"gemma3:12b": 12, "gemma3:27b": 20, "gemma4:26b": 20, "gemma4:31b": 24,
		"llama3.3:70b": 48, "nemotron:70b": 48, "llama4:scout": 80,
	}
	// The wizard's array order, which it searched from the end.
	oldOrder := []string{
		"gemma3:4b", "gemma4:e4b", "gemma4:12b", "phi4:14b", "gemma3:12b",
		"gemma3:27b", "gemma4:26b", "gemma4:31b", "llama3.3:70b",
		"nemotron:70b", "llama4:scout",
	}

	// The row reported ONE broken card size (48 GB). It was four.
	wantBroken := map[int]string{
		12: "gemma3:12b",
		24: "gemma4:31b",
		48: "nemotron:70b",
		96: "llama4:scout",
	}
	broken := map[int]string{}
	for _, gb := range cardSizesGB {
		rec := ""
		for _, tag := range oldOrder {
			if oldMinVramGB[tag] <= gb {
				rec = tag
			}
		}
		if rec == "" {
			continue
		}
		cap55 := int64(gb) * gib * 55 / 100
		if CatalogueDownloadBytes(rec) > cap55 {
			broken[gb] = rec
		}
	}
	if len(broken) != len(wantBroken) {
		t.Fatalf("the historical pair disagreed at %v; the control expects %v", broken, wantBroken)
	}
	for gb, tag := range wantBroken {
		if broken[gb] != tag {
			t.Errorf("%d GB: the old wizard recommended %q, control expects %q", gb, broken[gb], tag)
		}
	}

	// And the same six card sizes under the CURRENT rule must break nowhere.
	for _, gb := range cardSizesGB {
		rec, ok := RecommendModel(gb * 1024)
		if !ok {
			continue
		}
		if fits, known := ModelFitsVRAM(rec.ModelName, CatalogueDownloadBytes(rec.ModelName), int64(gb)*gib); !known || !fits {
			t.Errorf("%d GB: the current rule disagrees with itself on %s", gb, rec.ModelName)
		}
	}
}
