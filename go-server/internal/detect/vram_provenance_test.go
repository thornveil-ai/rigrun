// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package detect

import (
	"context"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"
)

// P0-163 regression tests.
//
// P0-134 shipped the provenance vocabulary (VramSource, VramSource.Known, the
// null-carrying HardwareReport) and left the fabricated numbers in place,
// tagged. This is the half that was missing: the numbers are GONE, and the
// predicate that says so is the one the pool gate consults.
//
// The assertion that matters in every test below is that NO NUMBER EXISTS when
// nothing measured one. A test that only checked a boolean would pass against a
// struct carrying VramKnown:false alongside VramGB:4 -- and `VramGB > 0` was
// the condition that turned Elite mode on.

// setSystemRAMProbeForTest replaces the CPU-mode memory probe.
//
// The failing branch -- "the probe ran and returned nothing" -- is not
// reachable on a healthy machine, which is why the fabricated 4 survived in it
// for as long as it did.
func setSystemRAMProbeForTest(t *testing.T, fn func(context.Context) uint32) {
	t.Helper()
	prev := systemRAMProbe
	systemRAMProbe = fn
	t.Cleanup(func() { systemRAMProbe = prev })
}

// TestGetCPUInfo_ProbeFailureInventsNoNumber is the row, exactly.
//
// REVERT CHECK: restore `vramGB = 4 // Minimum fallback` in
// GetCPUInfoWithContext and this fails on the first assertion with
// "VramGB = 4, want 0".
func TestGetCPUInfo_ProbeFailureInventsNoNumber(t *testing.T) {
	setSystemRAMProbeForTest(t, func(context.Context) uint32 { return 0 })

	info := GetCPUInfoWithContext(context.Background())

	if info == nil {
		t.Fatal("GetCPUInfoWithContext returned nil")
	}
	if info.VramGB != 0 {
		t.Errorf("VramGB = %d, want 0 -- the RAM probe returned nothing, so there is no figure", info.VramGB)
	}
	if info.VramKnown() {
		t.Error("VramKnown() = true after a failed probe, want false")
	}
	if info.VramSource != VramSourceProbeFailed {
		t.Errorf("VramSource = %q, want %q", info.VramSource, VramSourceProbeFailed)
	}
	// The gate the old code used. This is the line that made the fabricated 4
	// dangerous rather than merely wrong, and the line whose else branch was
	// unreachable while the 4 existed.
	if info.VramGB > 0 {
		t.Errorf("VramGB > 0 is still true -- cmd/serve's Elite gate would enable the pool on %d GB of nothing", info.VramGB)
	}
}

// TestGetCPUInfo_MeasuredRAMIsKnown is the other direction: a probe that DOES
// answer produces a Known figure, so deleting the fallback did not delete the
// CPU-mode budget.
func TestGetCPUInfo_MeasuredRAMIsKnown(t *testing.T) {
	setSystemRAMProbeForTest(t, func(context.Context) uint32 { return 32 })

	info := GetCPUInfoWithContext(context.Background())

	if !info.VramKnown() {
		t.Fatalf("VramKnown() = false for a measured 32 GB (source %q), want true", info.VramSource)
	}
	if info.VramGB != 32 {
		t.Errorf("VramGB = %d, want 32", info.VramGB)
	}
	if info.VramSource != VramSourceSystemRAM {
		t.Errorf("VramSource = %q, want %q", info.VramSource, VramSourceSystemRAM)
	}
}

// TestGpuInfo_VramKnown pins both halves of the join: a plausible number with
// an unmeasured provenance is unknown, and a measured zero is unknown too.
func TestGpuInfo_VramKnown(t *testing.T) {
	cases := []struct {
		name string
		info *GpuInfo
		want bool
	}{
		{"nil", nil, false},
		{"the fabricated CPU four", &GpuInfo{Name: "CPU Only", VramGB: 4, VramSource: VramSourceFallbackGuess}, false},
		{"the fabricated AMD eight", &GpuInfo{Name: "AMD Radeon Graphics", VramGB: 8, VramSource: VramSourceFallbackGuess}, false},
		{"probe ran and failed", &GpuInfo{Name: "CPU Only", VramSource: VramSourceProbeFailed}, false},
		{"no provenance recorded", &GpuInfo{Name: "Mystery", VramGB: 24}, false},
		{"a source nobody has heard of", &GpuInfo{Name: "Mystery", VramGB: 24, VramSource: VramSource("vibes")}, false},
		{"measured but zero", &GpuInfo{Name: "CPU Only", VramGB: 0, VramSource: VramSourceSystemRAM}, false},
		{"nvidia-smi", &GpuInfo{Name: "NVIDIA RTX 4090", VramGB: 24, VramSource: VramSourceNvidiaSMI}, true},
		{"windows registry", &GpuInfo{Name: "AMD Radeon RX 9070 XT", VramGB: 16, VramSource: VramSourceWindowsRegistry}, true},
		{"system ram", &GpuInfo{Name: "CPU Only", VramGB: 32, VramSource: VramSourceSystemRAM}, true},
	}
	for _, tc := range cases {
		if got := tc.info.VramKnown(); got != tc.want {
			t.Errorf("%s: VramKnown() = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// TestNoDetectorFabricatesAVramFigure reads the source.
//
// A SOURCE-LEVEL ASSERTION, DELIBERATELY. Four of the five deleted defaults
// live behind nvidia-smi, rocm-smi, system_profiler and intel_gpu_top --
// hardware and binaries no CI runner has, so no behavioural test in this repo
// can reach them. They were tagged-but-present for a whole wave precisely
// because nothing could execute them. What CAN be checked is that the package
// no longer contains a line assigning the guess provenance.
//
// REVERT CHECK: restore any one of the deleted defaults together with its
// `vramSource = VramSourceFallbackGuess` and this fails naming the line.
func TestNoDetectorFabricatesAVramFigure(t *testing.T) {
	src, err := os.ReadFile("detect.go")
	if err != nil {
		t.Fatalf("read detect.go: %v", err)
	}

	// Assignments of VramSourceFallbackGuess. The constant itself still exists
	// (an old persisted report may carry the string and must still resolve to
	// "not Known"), but nothing in this package may EMIT it any more.
	emit := regexp.MustCompile(`^\s*vramSource\s*:?=\s*VramSourceFallbackGuess`)
	for i, line := range strings.Split(string(src), "\n") {
		if emit.MatchString(line) {
			t.Errorf("detect.go:%d emits VramSourceFallbackGuess: %s\n"+
				"A tagged guess still satisfies every VramGB>0 gate in the tree. "+
				"Use VramSourceProbeFailed and leave VramGB at 0.", i+1, strings.TrimSpace(line))
		}
	}
}

// TestCacheTTL_AFailureIsNotCachedLikeAMeasurement.
//
// REVERT CHECK: collapse cacheTTL to always return gpuCacheDuration and this
// fails -- a detection that lost its race at startup would again be the only
// answer for five minutes.
func TestCacheTTL_AFailureIsNotCachedLikeAMeasurement(t *testing.T) {
	known := &GpuInfo{Name: "AMD Radeon RX 9070 XT", VramGB: 16, VramSource: VramSourceWindowsRegistry}
	unknown := &GpuInfo{Name: "CPU Only", VramSource: VramSourceProbeFailed}

	if got := cacheTTL(known); got != gpuCacheDuration {
		t.Errorf("cacheTTL(known) = %v, want %v", got, gpuCacheDuration)
	}
	if got := cacheTTL(unknown); got != gpuUnknownCacheDuration {
		t.Errorf("cacheTTL(unknown) = %v, want %v", got, gpuUnknownCacheDuration)
	}
	if gpuUnknownCacheDuration >= gpuCacheDuration {
		t.Errorf("gpuUnknownCacheDuration (%v) must be shorter than gpuCacheDuration (%v): "+
			"a failure held as long as a measurement makes one bad moment last a session",
			gpuUnknownCacheDuration, gpuCacheDuration)
	}
	if gpuUnknownCacheDuration <= 0 {
		t.Error("gpuUnknownCacheDuration must be positive; zero would re-spawn the probe chain per call")
	}
}

// TestDetectGPUCachedAt_ReportsProbeTimeNotCallTime.
//
// REVERT CHECK: restore `DetectedAt: time.Now().UTC()` as the final value in
// GetHardwareReport and this fails -- a five-minute-old cached answer would
// again arrive stamped as freshly measured.
func TestDetectGPUCachedAt_ReportsProbeTimeNotCallTime(t *testing.T) {
	probed := time.Now().Add(-90 * time.Second)
	gpuCacheMu.Lock()
	prevCache, prevTime := gpuCache, gpuCacheTime
	gpuCache = &GpuInfo{Name: "AMD Radeon RX 9070 XT", VramGB: 16, VramSource: VramSourceWindowsRegistry, Type: GpuTypeAmd}
	gpuCacheTime = probed
	gpuCacheMu.Unlock()
	t.Cleanup(func() {
		gpuCacheMu.Lock()
		gpuCache, gpuCacheTime = prevCache, prevTime
		gpuCacheMu.Unlock()
	})

	info, at, err := DetectGPUCachedAt()
	if err != nil {
		t.Fatalf("DetectGPUCachedAt: %v", err)
	}
	if info == nil || info.VramGB != 16 {
		t.Fatal("cached entry was re-probed; a KNOWN answer 90s old must still be served")
	}
	if !at.Equal(probed) {
		t.Errorf("probe time = %v, want %v", at, probed)
	}

	report := GetHardwareReport(context.Background())
	if !report.DetectedAt.Equal(probed.UTC()) {
		t.Errorf("HardwareReport.DetectedAt = %v, want the PROBE time %v. "+
			"A stale answer presented as a live one is the rule-4 defect.",
			report.DetectedAt, probed.UTC())
	}
}

// TestParseAmdWindowsProbe covers the key=value block the single consolidated
// PowerShell spawn emits -- four spawns collapsed into one, which is the part
// of the startup-detection fix that is not a timeout.
func TestParseAmdWindowsProbe(t *testing.T) {
	got := parseAmdWindowsProbe("name=AMD Radeon RX 9070 XT\r\ndriver=32.0.11037.4004\r\nregistry_gb=16\r\nwmi_gb=4\r\n")
	if got.Name != "AMD Radeon RX 9070 XT" {
		t.Errorf("Name = %q", got.Name)
	}
	if got.Driver != "32.0.11037.4004" {
		t.Errorf("Driver = %q", got.Driver)
	}
	if got.RegistryGB != 16 {
		t.Errorf("RegistryGB = %d, want 16", got.RegistryGB)
	}
	if got.WmiGB != 4 {
		t.Errorf("WmiGB = %d, want 4 -- WMI's saturated uint32 is why registry wins", got.WmiGB)
	}

	// Nothing answered. No field may acquire a value.
	empty := parseAmdWindowsProbe("name=\ndriver=\nregistry_gb=0\nwmi_gb=0\n")
	if empty.Name != "" || empty.RegistryGB != 0 || empty.WmiGB != 0 {
		t.Errorf("empty probe produced %+v, want all zero", empty)
	}

	// Garbage in the numeric fields stays zero rather than becoming a number.
	junk := parseAmdWindowsProbe("name=X\nregistry_gb=\nwmi_gb=not-a-number\nunrelated line\n")
	if junk.RegistryGB != 0 || junk.WmiGB != 0 {
		t.Errorf("junk probe produced %+v, want zero VRAM fields", junk)
	}
}

// TestResolveAmdWindowsVram covers the precedence rules, including the one the
// P0-163 provenance audit added: a saturated WMI figure is not a measurement.
//
// REVERT CHECK: delete the amdWmiSaturationGB branch in resolveAmdWindowsVram
// and the "wmi saturated" case fails with source "windows-wmi-adapterRAM",
// which VramSource.Known() reports as true — enough for the Elite pool to size
// a 24 GB card at 4096 MB.
func TestResolveAmdWindowsVram(t *testing.T) {
	cases := []struct {
		name       string
		probe      amdWindowsProbe
		wantGB     uint32
		wantSource VramSource
	}{
		{
			"registry wins over WMI",
			amdWindowsProbe{Name: "AMD Radeon RX 9070 XT", RegistryGB: 16, WmiGB: 4},
			16, VramSourceWindowsRegistry,
		},
		{
			"WMI below saturation is a real reading",
			amdWindowsProbe{Name: "AMD Radeon Vega 3", WmiGB: 2},
			2, VramSourceWindowsWMI,
		},
		{
			"WMI saturated on a known SKU falls to the model table",
			amdWindowsProbe{Name: "AMD Radeon RX 7900 XTX", WmiGB: 4},
			24, VramSourceModelTable,
		},
		{
			"WMI saturated on an unknown SKU is NOT a reading",
			amdWindowsProbe{Name: "AMD Radeon Graphics", WmiGB: 4},
			0, VramSourceProbeFailed,
		},
		{
			"nothing answered and the SKU is unknown",
			amdWindowsProbe{Name: "AMD Radeon Graphics"},
			0, VramSourceProbeFailed,
		},
		{
			"nothing answered but the SKU is in the table",
			amdWindowsProbe{Name: "AMD Radeon RX 9070 XT"},
			16, VramSourceModelTable,
		},
	}
	for _, tc := range cases {
		gotGB, gotSource := resolveAmdWindowsVram(tc.probe)
		if gotGB != tc.wantGB || gotSource != tc.wantSource {
			t.Errorf("%s: got (%d, %q), want (%d, %q)", tc.name, gotGB, gotSource, tc.wantGB, tc.wantSource)
		}
		info := &GpuInfo{Name: tc.probe.Name, VramGB: gotGB, VramSource: gotSource}
		if info.VramKnown() != (tc.wantGB > 0) {
			t.Errorf("%s: VramKnown() = %v for (%d, %q)", tc.name, info.VramKnown(), gotGB, gotSource)
		}
	}
}
