// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package detect

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

// P0-134 regression tests.
//
// The defect these pin: a hardcoded fallback VRAM figure was indistinguishable
// from a measured one, so the desktop rendered `8` on a 16 GB machine and
// stamped "Exceeds VRAM" on models the user already had installed.
//
// The load-bearing assertion is the NULL: when provenance is a guess, the wire
// shape must carry no number at all. A test that only checked a boolean would
// still pass against a struct that shipped both `vram_known:false` and
// `vram_gb:8`, which is precisely the shape a careless consumer misreads.

// setGPUCacheForTest installs a fixed detection result so the report can be
// exercised without depending on the machine running the test. Restores the
// previous cache when the test ends.
func setGPUCacheForTest(t *testing.T, info *GpuInfo) {
	t.Helper()
	gpuCacheMu.Lock()
	prevCache, prevTime := gpuCache, gpuCacheTime
	gpuCache, gpuCacheTime = info, time.Now()
	gpuCacheMu.Unlock()
	t.Cleanup(func() {
		gpuCacheMu.Lock()
		gpuCache, gpuCacheTime = prevCache, prevTime
		gpuCacheMu.Unlock()
	})
}

func TestVramSource_Known(t *testing.T) {
	measured := []VramSource{
		VramSourceNvidiaSMI, VramSourceRocmSMI, VramSourceWindowsRegistry,
		VramSourceWindowsWMI, VramSourceModelTable, VramSourceSystemRAM,
	}
	for _, s := range measured {
		if !s.Known() {
			t.Errorf("VramSource(%q).Known() = false, want true", s)
		}
	}
	// A guess and an unrecorded provenance must BOTH read as unknown. The
	// second case is the one that matters for future detectors: forgetting to
	// set a source degrades to "we don't know", not to a confident wrong number.
	for _, s := range []VramSource{VramSourceFallbackGuess, VramSourceUnset, VramSource("something-new")} {
		if s.Known() {
			t.Errorf("VramSource(%q).Known() = true, want false", s)
		}
	}
}

func TestGetHardwareReport_MeasuredVramCarriesTheNumber(t *testing.T) {
	setGPUCacheForTest(t, &GpuInfo{
		Name:       "AMD Radeon RX 9070 XT",
		VramGB:     16,
		VramSource: VramSourceWindowsRegistry,
		Driver:     "32.0.11037.4004",
		Type:       GpuTypeAmd,
	})

	got := GetHardwareReport(context.Background())

	if !got.GPU.Present {
		t.Error("GPU.Present = false, want true for a real AMD card")
	}
	if got.GPU.Type != "amd" {
		t.Errorf("GPU.Type = %q, want %q", got.GPU.Type, "amd")
	}
	if !got.GPU.VramKnown {
		t.Error("GPU.VramKnown = false, want true — the registry is a measurement")
	}
	if got.GPU.VramGB == nil {
		t.Fatal("GPU.VramGB is nil, want 16")
	}
	if *got.GPU.VramGB != 16 {
		t.Errorf("GPU.VramGB = %d, want 16 — this is the halving defect", *got.GPU.VramGB)
	}
	if got.GPU.VramSource != string(VramSourceWindowsRegistry) {
		t.Errorf("GPU.VramSource = %q, want %q", got.GPU.VramSource, VramSourceWindowsRegistry)
	}
}

func TestGetHardwareReport_GuessedVramSerialisesAsNull(t *testing.T) {
	// The AMD Windows path's last-resort `vramGB = 8`. Before P0-134 this was
	// the number the onboarding banner printed as a fact.
	setGPUCacheForTest(t, &GpuInfo{
		Name:       "AMD Radeon Graphics",
		VramGB:     8,
		VramSource: VramSourceFallbackGuess,
		Type:       GpuTypeAmd,
	})

	got := GetHardwareReport(context.Background())

	if got.GPU.VramKnown {
		t.Error("GPU.VramKnown = true for a fallback guess, want false")
	}
	if got.GPU.VramGB != nil {
		t.Errorf("GPU.VramGB = %d, want nil — a guess must not travel as a number", *got.GPU.VramGB)
	}

	// And on the wire, which is what the desktop actually reads.
	blob, err := json.Marshal(got)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var wire struct {
		GPU struct {
			VramGB     *uint32 `json:"vram_gb"`
			VramKnown  bool    `json:"vram_known"`
			VramSource string  `json:"vram_source"`
		} `json:"gpu"`
	}
	if err := json.Unmarshal(blob, &wire); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if wire.GPU.VramGB != nil {
		t.Errorf("wire vram_gb = %d, want null. Body: %s", *wire.GPU.VramGB, blob)
	}
	if wire.GPU.VramKnown {
		t.Errorf("wire vram_known = true, want false. Body: %s", blob)
	}
	// The guess is still NAMED. "we fell back" is the useful half of the answer
	// and is what `rigrun doctor` prints.
	if wire.GPU.VramSource != string(VramSourceFallbackGuess) {
		t.Errorf("wire vram_source = %q, want %q", wire.GPU.VramSource, VramSourceFallbackGuess)
	}
}

func TestGetHardwareReport_CPUOnlyIsNotPresent(t *testing.T) {
	setGPUCacheForTest(t, &GpuInfo{
		Name:       "CPU Only",
		VramGB:     32,
		VramSource: VramSourceSystemRAM,
		Type:       GpuTypeCPU,
	})

	got := GetHardwareReport(context.Background())

	if got.GPU.Present {
		t.Error("GPU.Present = true for the CPU fallback, want false")
	}
	if got.GPU.Type != "cpu" {
		t.Errorf("GPU.Type = %q, want %q", got.GPU.Type, "cpu")
	}
	// System RAM IS a measurement, so the budget figure survives even though
	// there is no accelerator. "no GPU" and "unknown memory" are separate facts.
	if !got.GPU.VramKnown || got.GPU.VramGB == nil || *got.GPU.VramGB != 32 {
		t.Errorf("CPU budget lost: known=%v gb=%v", got.GPU.VramKnown, got.GPU.VramGB)
	}
}

func TestGetHardwareReport_PlatformAndTimestampAlwaysPresent(t *testing.T) {
	setGPUCacheForTest(t, &GpuInfo{Name: "x", VramSource: VramSourceUnset, Type: GpuTypeCPU})
	got := GetHardwareReport(context.Background())
	if got.Platform == "" {
		t.Error("Platform is empty — a pasted report must say which OS produced it")
	}
	if got.DetectedAt.IsZero() {
		t.Error("DetectedAt is zero — §2 rule 4, a result must carry when it was taken")
	}
}
