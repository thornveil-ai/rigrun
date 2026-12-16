// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package detect

import (
	"context"
	"errors"
	"os/exec"
	"runtime"
	"strings"
	"testing"
)

// FINISH.md P0-233 — "AMD users are told their VRAM usage is ZERO."
//
// The assertion that matters throughout is the same one P0-163's tests made
// about capacity: NO NUMBER EXISTS when nothing measured one. A test that only
// checked `MemoryUsageKnown` would pass against a report carrying
// known:false alongside MemoryUsed:512, and `memory_used_mb` is serialized
// straight to two endpoints.

func setAdapterMemoryProbeForTest(t *testing.T, fn func(context.Context) ([]AdapterMemory, error)) {
	t.Helper()
	prev := adapterMemoryProbe
	adapterMemoryProbe = fn
	t.Cleanup(func() { adapterMemoryProbe = prev })
}

func setNvidiaMemoryProbeForTest(t *testing.T, fn func() *GpuMemoryUsage) {
	t.Helper()
	prev := nvidiaMemoryUsageProbe
	nvidiaMemoryUsageProbe = fn
	t.Cleanup(func() { nvidiaMemoryUsageProbe = prev })
}

// TestGpuMemoryStatus_AmdProbeFailureInventsNoUsage is the row, exactly.
//
// REVERT CHECK: restore the old AMD arm —
//
//	case GpuTypeAmd:
//		totalMB = int(gpu.VramGB * 1024)
//
// with no usage read and no `known` return, and this fails on the
// MemoryUsageKnown assertion, because the old code had no way to say it had
// not looked.
func TestGpuMemoryStatus_AmdProbeFailureInventsNoUsage(t *testing.T) {
	setAdapterMemoryProbeForTest(t, func(context.Context) ([]AdapterMemory, error) {
		return nil, ErrAdapterMemoryUnavailable
	})

	gpu := &GpuInfo{
		Name:       "AMD Radeon RX 9070 XT",
		Type:       GpuTypeAmd,
		VramGB:     16,
		VramSource: VramSourceWindowsRegistry,
	}

	used, total, percent, source, known := gpuMemoryStatus(context.Background(), gpu)

	if known {
		t.Fatal("known = true after the usage instrument refused to answer, want false")
	}
	if used != 0 {
		t.Errorf("usedMB = %d with no instrument, want 0 -- a figure nothing produced", used)
	}
	if percent != 0 {
		t.Errorf("percent = %v with no instrument, want 0", percent)
	}
	if source != VramSourceUnset {
		t.Errorf("source = %q with no instrument, want %q", source, VramSourceUnset)
	}
	// Capacity is a DIFFERENT question and this machine can still answer it.
	// Losing the total would be a regression in the other direction.
	if total != 16*1024 {
		t.Errorf("totalMB = %d, want %d -- capacity is measured even when usage is not", total, 16*1024)
	}
}

// TestGpuMemoryStatus_AmdMeasuredUsageIsReported is the other direction: the
// join actually happened, so the AMD arm is no longer dead.
//
// REVERT CHECK: delete the `default:` arm's ReadAdapterMemory call and this
// fails with "known = false".
func TestGpuMemoryStatus_AmdMeasuredUsageIsReported(t *testing.T) {
	// The owner's RX 9070 XT, as the PDH counter and the DirectX registry
	// reported it on 2026-09-13 with nothing loaded.
	setAdapterMemoryProbeForTest(t, func(context.Context) ([]AdapterMemory, error) {
		return []AdapterMemory{{
			Name:       "AMD Radeon RX 9070 XT",
			TotalBytes: 16_974_905_344,
			UsedBytes:  1_839_210_496,
			Source:     VramSourceWindowsPerfCounter,
		}}, nil
	})

	gpu := &GpuInfo{
		Name:       "AMD Radeon RX 9070 XT",
		Type:       GpuTypeAmd,
		VramGB:     16,
		VramSource: VramSourceWindowsRegistry,
	}

	used, total, percent, source, known := gpuMemoryStatus(context.Background(), gpu)

	if !known {
		t.Fatal("known = false for a measured AMD reading -- the AMD arm is still dead")
	}
	if used == 0 {
		t.Error("usedMB = 0 for a measured 1,839,210,496 bytes -- this is the row's symptom")
	}
	if want := int(int64(1_839_210_496) / (1024 * 1024)); used != want {
		t.Errorf("usedMB = %d, want %d", used, want)
	}
	if want := int(int64(16_974_905_344) / (1024 * 1024)); total != want {
		t.Errorf("totalMB = %d, want %d", total, want)
	}
	if percent < 10.5 || percent > 11.0 {
		t.Errorf("percent = %v, want ~10.8 (1,839,210,496 / 16,974,905,344)", percent)
	}
	if source != VramSourceWindowsPerfCounter {
		t.Errorf("source = %q, want %q", source, VramSourceWindowsPerfCounter)
	}
}

// TestGpuMemoryStatus_TotalAndUsedComeFromOneInstrument.
//
// The percentage is a ratio, so its two operands must be commensurable. The
// tempting shortcut — measured usage over the rounded whole-GB VramGB — is
// what this pins shut: the reading's own total is used, not 16*1024.
//
// REVERT CHECK: change the default arm to return `int(gpu.VramGB)*1024` as the
// total and this fails with "totalMB = 16384, want 16188".
func TestGpuMemoryStatus_TotalAndUsedComeFromOneInstrument(t *testing.T) {
	setAdapterMemoryProbeForTest(t, func(context.Context) ([]AdapterMemory, error) {
		return []AdapterMemory{{
			Name:       "AMD Radeon RX 9070 XT",
			TotalBytes: 16_974_905_344, // 16188 MB, NOT 16 * 1024
			UsedBytes:  1_839_210_496,
			Source:     VramSourceWindowsPerfCounter,
		}}, nil
	})

	gpu := &GpuInfo{Name: "AMD Radeon RX 9070 XT", Type: GpuTypeAmd, VramGB: 16, VramSource: VramSourceWindowsRegistry}
	_, total, _, _, _ := gpuMemoryStatus(context.Background(), gpu)

	if total == 16*1024 {
		t.Fatalf("totalMB = %d -- that is the rounded whole-GB capacity, not the instrument's own total", total)
	}
	if total != 16188 {
		t.Errorf("totalMB = %d, want 16188 (16,974,905,344 bytes)", total)
	}
}

// TestReadAdapterMemory_AmbiguousAdaptersRefuseToGuess.
//
// P0-134 was caused by picking the wrong entry out of a display-adapter
// enumeration. This machine has three: the discrete RX 9070 XT, an integrated
// Radeon part, and MikeTheTech's "Virtual Display Driver". Two live adapters
// with no name match is a question that cannot be answered, and answering it
// anyway is how a 2 GB integrated part gets reported as a 16 GB card.
//
// REVERT CHECK: replace the final `return nil, ErrAdapterMemoryUnavailable`
// in ReadAdapterMemory with `r := readings[0]; return &r, nil` and this fails
// with "want an error, got AMD Radeon(TM) Graphics".
func TestReadAdapterMemory_AmbiguousAdaptersRefuseToGuess(t *testing.T) {
	setAdapterMemoryProbeForTest(t, func(context.Context) ([]AdapterMemory, error) {
		return []AdapterMemory{
			{Name: "AMD Radeon(TM) Graphics", TotalBytes: 2_119_966_720, UsedBytes: 1_871_872, Source: VramSourceWindowsPerfCounter},
			{Name: "AMD Radeon RX 9070 XT", TotalBytes: 16_974_905_344, UsedBytes: 1_839_210_496, Source: VramSourceWindowsPerfCounter},
		}, nil
	})

	got, err := ReadAdapterMemory(context.Background(), "Some Card Nobody Enumerated")
	if err == nil {
		t.Fatalf("want an error for an unmatched name among 2 adapters, got %q", got.Name)
	}
	if !errors.Is(err, ErrAdapterMemoryUnavailable) {
		t.Errorf("err = %v, want ErrAdapterMemoryUnavailable", err)
	}

	// And the normal path still resolves the right one out of the same set.
	got, err = ReadAdapterMemory(context.Background(), "AMD Radeon RX 9070 XT")
	if err != nil {
		t.Fatalf("exact name match failed: %v", err)
	}
	if got.TotalBytes != 16_974_905_344 {
		t.Errorf("matched the wrong adapter: %q / %d bytes", got.Name, got.TotalBytes)
	}
}

// TestVramNearlyFullWarning_UnmeasuredMachineGetsNoAllClear.
//
// The row's second half: "the 'VRAM nearly full' warning at detect.go:1152 is
// unreachable on AMD, so the one alert that would explain a stall never
// appears." Both directions matter — reachable when measured, and SILENT
// rather than reassuring when not.
//
// REVERT CHECK: drop the `!known ||` clause from vramNearlyFullWarning and the
// third subtest still passes but the FOURTH fails, because a 99% reading that
// nothing measured would then raise a real-looking alert.
func TestVramNearlyFullWarning_UnmeasuredMachineGetsNoAllClear(t *testing.T) {
	if _, ok := vramNearlyFullWarning(true, 95.0); !ok {
		t.Error("no warning at a MEASURED 95% -- the alert is still unreachable")
	}
	if _, ok := vramNearlyFullWarning(true, 40.0); ok {
		t.Error("warning at a measured 40%")
	}
	if _, ok := vramNearlyFullWarning(false, 0); ok {
		t.Error("warning from an unmeasured machine")
	}
	// The sharp one. An unmeasured machine reports percent 0, which is BELOW
	// the threshold, so without the `known` guard the product issues a
	// permanent silent all-clear for a condition it never looked at. Assert
	// the guard is what suppresses the alert, not the value.
	if _, ok := vramNearlyFullWarning(false, 99.0); ok {
		t.Error("warning raised from an unmeasured 99% -- the guard is on the value, not on the reading")
	}
}

// TestParseRocmMemInfo_UsedDoesNotOverwriteTotal.
//
// rocm-smi labels its two lines "VRAM Total Memory (B)" and "VRAM Total Used
// Memory (B)". The second contains BOTH "total" and "used". The old parser
// tested for "total" in an independent `if`, so the used figure landed in
// totalMB and then in usedMB — used == total == 100% on an idle card, which
// would have made the "VRAM nearly full" warning fire permanently the moment
// it was wired.
//
// REVERT CHECK: change the `switch` in parseRocmMemInfo back to two
// independent `if` blocks with "total" first, and this fails with
// "totalMB = 10, want 65520".
func TestParseRocmMemInfo_UsedDoesNotOverwriteTotal(t *testing.T) {
	// rocm-smi --showmeminfo vram, documented output shape.
	const out = `
======================= ROCm System Management Interface =======================
================================== Memory Usage ==================================
GPU[0]		: VRAM Total Memory (B): 68702699520
GPU[0]		: VRAM Total Used Memory (B): 10633216
================================================================================
`
	used, total := parseRocmMemInfo(out)

	if total != 65520 {
		t.Errorf("totalMB = %d, want 65520 (68,702,699,520 B) -- the used line overwrote the total", total)
	}
	if used != 10 {
		t.Errorf("usedMB = %d, want 10 (10,633,216 B)", used)
	}
	if used == total {
		t.Errorf("usedMB == totalMB == %d -- an idle card reported 100%% full", used)
	}
}

// TestParseRocmMemValue_StatedUnitBeatsMagnitudeGuess.
//
// The old code inferred units from magnitude: "> 1,000,000 means kilobytes".
// rocm-smi's own line says "(B)", so a genuine 10,633,216-byte reading was
// reported as 10,384 MB — a 1000x overstatement on the figure the fullness
// alert is computed from.
//
// REVERT CHECK: delete the `(b)`/`(kb)`/`(mb)` switch from parseRocmMemValue
// and this fails with "10384, want 10".
func TestParseRocmMemValue_StatedUnitBeatsMagnitudeGuess(t *testing.T) {
	const line = "GPU[0]		: VRAM Total Used Memory (B): 10633216"
	got, ok := parseRocmMemValue(line, strings.ToLower(line))
	if !ok {
		t.Fatal("parse failed")
	}
	if got != 10 {
		t.Errorf("got %d MB, want 10 -- the magnitude guess read bytes as kilobytes", got)
	}
}

// TestParseAdapterMemoryLines_MalformedLineIsDroppedNotZeroed.
//
// A line that does not parse must not contribute a reading. A zero-valued
// AdapterMemory in the slice would make ReadAdapterMemory's single-adapter
// rule return "0 used of 0 total" as a measurement.
func TestParseAdapterMemoryLines_MalformedLineIsDroppedNotZeroed(t *testing.T) {
	const out = `
AMD Radeon RX 9070 XT|16974905344|1839210496
Broken Adapter|not-a-number|123
Missing Fields|999
|16974905344|1839210496
Zero Total|0|5
`
	readings := parseAdapterMemoryLines(out, VramSourceWindowsPerfCounter)
	if len(readings) != 1 {
		for _, r := range readings {
			t.Logf("kept: %+v", r)
		}
		t.Fatalf("kept %d readings, want 1 -- a malformed line became a measurement", len(readings))
	}
	if readings[0].Name != "AMD Radeon RX 9070 XT" {
		t.Errorf("kept %q", readings[0].Name)
	}
}

// TestGpuMemoryStatus_NvidiaArmStillWorks guards against the refactor having
// broken the arm that was already correct.
func TestGpuMemoryStatus_NvidiaArmStillWorks(t *testing.T) {
	setNvidiaMemoryProbeForTest(t, func() *GpuMemoryUsage {
		return &GpuMemoryUsage{TotalMB: 24576, UsedMB: 12288}
	})
	gpu := &GpuInfo{Name: "NVIDIA GeForce RTX 4090", Type: GpuTypeNvidia, VramGB: 24, VramSource: VramSourceNvidiaSMI}

	used, total, percent, source, known := gpuMemoryStatus(context.Background(), gpu)
	if !known || used != 12288 || total != 24576 || percent != 50 || source != VramSourceNvidiaSMI {
		t.Errorf("nvidia arm: used=%d total=%d percent=%v source=%q known=%v", used, total, percent, source, known)
	}
}

// ---------------------------------------------------------------------------
// THE REFUTATION. The row prescribed joining GetAMDDetailedMemory(). This
// measures what that function actually returns on the owner's own card and
// asserts it is NOT fit to be joined, so a future editor reading the row does
// not undo this work by following it.
// ---------------------------------------------------------------------------

// TestGetAMDDetailedMemory_IsNotAnInstrument_Windows.
//
// Measured 2026-09-13 on an AMD Radeon RX 9070 XT (16 GiB), Windows 11 26200:
// GetAMDDetailedMemory() returns TotalMB 4095, UsedMB 0. The total is
// Win32_VideoController.AdapterRAM saturating its uint32 at 4,293,918,720
// bytes; the used is the literal `0` written into the PowerShell string.
//
// This matters beyond tidiness: server.go's handleRecommendedModel reads
// `if report.MemoryTotal > 0 { vramMB = report.MemoryTotal }` — it PREFERS
// that field over VramGB*1024 — so joining this function would have computed
// the entire model recommendation against a 4 GB budget on a 16 GB card.
// That is P0-134's symptom, arriving through the fix for P0-233.
//
// Skipped where the instrument does not exist. This is a "could not check",
// not a pass.
func TestGetAMDDetailedMemory_IsNotAnInstrument_Windows(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("AdapterRAM saturation is a Windows/WMI property")
	}
	if _, err := exec.LookPath("powershell"); err != nil {
		t.Skip("powershell not available; cannot check")
	}
	gpu, err := DetectGPUCached()
	if err != nil || gpu == nil || gpu.Type != GpuTypeAmd || !gpu.VramKnown() {
		t.Skip("no AMD GPU with a known capacity on this machine; cannot check")
	}

	info, err := GetAMDDetailedMemory()
	if err != nil || info == nil {
		t.Skipf("GetAMDDetailedMemory did not answer: %v", err)
	}

	t.Logf("GetAMDDetailedMemory: TotalMB=%d UsedMB=%d  |  detected capacity: %d MB",
		info.TotalMB, info.UsedMB, int(gpu.VramGB)*1024)

	// The saturation. 4,293,918,720 bytes / 1 MiB = 4095, and AdapterRAM
	// cannot report more than that for any card.
	if int(gpu.VramGB)*1024 > 4095 && info.TotalMB > 4095 {
		t.Errorf("AdapterRAM reported %d MB -- if this ever exceeds 4095 the saturation "+
			"claim in adaptermem.go's header is wrong and the refutation needs re-deriving", info.TotalMB)
	}
	if int(gpu.VramGB)*1024 > 4095 && info.TotalMB >= int(gpu.VramGB)*1024 {
		t.Errorf("AdapterRAM reported %d MB for a %d MB card -- expected it to under-report",
			info.TotalMB, int(gpu.VramGB)*1024)
	}
}

// TestLiveAdapterMemory_MeasuresThisMachine drives the REAL instrument.
//
// Exit 2 shape: it skips, loudly, where the instrument is absent. It never
// passes by measuring nothing.
func TestLiveAdapterMemory_MeasuresThisMachine(t *testing.T) {
	if testing.Short() {
		t.Skip("drives PowerShell / rocm-smi")
	}
	gpu, err := DetectGPUCached()
	if err != nil || gpu == nil || gpu.Type == GpuTypeCPU {
		t.Skip("no discrete GPU on this machine; cannot check")
	}

	r, err := ReadAdapterMemory(context.Background(), gpu.Name)
	if err != nil {
		t.Skipf("adapter-memory instrument did not answer on this machine: %v", err)
	}

	t.Logf("MEASURED %q: used=%d bytes of total=%d (%.1f%%) via %s",
		r.Name, r.UsedBytes, r.TotalBytes, r.UsagePercent(), r.Source)

	if r.TotalBytes <= 0 {
		t.Fatalf("total = %d", r.TotalBytes)
	}
	if !r.Source.Known() {
		t.Errorf("source %q is not a Known() provenance", r.Source)
	}
	// The capacity the usage instrument reports and the capacity detect.go
	// resolved independently must describe the same card. 12% covers whole-GB
	// rounding and the difference between qwMemorySize and DXGI's
	// DedicatedVideoMemory (on this machine 17,095,983,104 vs 16,974,905,344).
	if gpu.VramKnown() {
		declared := float64(gpu.VramGB) * 1024 * 1024 * 1024
		ratio := float64(r.TotalBytes) / declared
		if ratio < 0.88 || ratio > 1.12 {
			t.Errorf("adapter total %d bytes vs detected capacity %.0f bytes (ratio %.2f) -- "+
				"the two instruments are describing different devices", r.TotalBytes, declared, ratio)
		}
	}
	// Something is always resident on a display adapter that is driving a
	// desktop. A hard zero here is the row's symptom returning.
	if r.UsedBytes == 0 {
		t.Errorf("used = 0 bytes on an adapter with a %d-byte budget -- "+
			"that is P0-233's symptom, measured", r.TotalBytes)
	}
}
