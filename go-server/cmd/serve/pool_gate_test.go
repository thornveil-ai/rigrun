// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/detect"
	"github.com/thornveil-ai/rigrun/internal/modelpool"
)

// P0-163: the Elite pool must not enable on a figure nobody measured.
//
// The measured behaviour these pin, from the real installed app:
//
//	Model pool: detected CPU Only (4 GB VRAM) - Elite mode ENABLED
//
// on a machine holding an RX 9070 XT with 16 GB, which GET /v1/system/hardware
// reported correctly at the same moment. The 4 was
// internal/detect.GetCPUInfo's hardcoded minimum, and `gpuInfo.VramGB > 0` --
// the condition that used to live in main.go -- cannot tell it from a reading.

// fixedDetector returns the same answer every call.
func fixedDetector(info *detect.GpuInfo, err error) gpuDetector {
	return func() (*detect.GpuInfo, error) { return info, err }
}

// TestResolveElitePoolVRAM_FabricatedFourDoesNotEnableThePool is the row.
//
// REVERT CHECK: change resolveElitePoolVRAM's `!gpu.VramKnown()` case back to
// `gpu.VramGB > 0` and this fails with "Known = true, want false".
func TestResolveElitePoolVRAM_FabricatedFourDoesNotEnableThePool(t *testing.T) {
	// Exactly what GetCPUInfo used to return when its system-RAM probe failed.
	guess := &detect.GpuInfo{
		Name:       "CPU Only",
		VramGB:     4,
		VramSource: detect.VramSourceFallbackGuess,
		Type:       detect.GpuTypeCPU,
	}

	// The condition that shipped. Documented here because the whole defect is
	// that it looks like a reasonable guard.
	if !(guess.VramGB > 0) {
		t.Fatal("precondition: the fabricated 4 satisfies the old `VramGB > 0` gate")
	}

	got := resolveElitePoolVRAM(fixedDetector(guess, nil))

	if got.Known {
		t.Errorf("Known = true, want false: a fabricated %d GB enabled Elite mode", guess.VramGB)
	}
	if got.TotalMB != 0 {
		t.Errorf("TotalMB = %d, want 0: an unknown machine gets no budget, not a small one", got.TotalMB)
	}

	cfg := modelpool.DefaultConfig()
	applyElitePoolVRAM(&cfg, got)
	if cfg.Enabled {
		t.Error("pool config Enabled = true on a guess, want false")
	}
	if cfg.TotalVRAMMB != 0 {
		t.Errorf("pool config TotalVRAMMB = %d, want 0 (this used to be 4096)", cfg.TotalVRAMMB)
	}
}

// TestResolveElitePoolVRAM_NeverEnablesOnAnyUnmeasuredSource sweeps every way a
// figure can fail to be a measurement. Each carries a plausible, positive
// number -- the point is that the number is not what makes it trustworthy.
func TestResolveElitePoolVRAM_NeverEnablesOnAnyUnmeasuredSource(t *testing.T) {
	unmeasured := []detect.VramSource{
		detect.VramSourceFallbackGuess,
		detect.VramSourceProbeFailed,
		detect.VramSourceUnset,
		detect.VramSource("a-source-added-next-year"),
	}
	for _, src := range unmeasured {
		info := &detect.GpuInfo{Name: "Plausible Device", VramGB: 16, VramSource: src, Type: detect.GpuTypeAmd}
		got := resolveElitePoolVRAM(fixedDetector(info, nil))
		if got.Known {
			t.Errorf("source %q: Known = true, want false", src)
		}
		cfg := modelpool.DefaultConfig()
		applyElitePoolVRAM(&cfg, got)
		if cfg.Enabled {
			t.Errorf("source %q: Elite mode enabled on an unmeasured 16 GB", src)
		}
	}
}

// TestResolveElitePoolVRAM_DetectionFailureIsReachableAndDistinct.
//
// The else arm of the old gate -- "GPU detection unavailable" -- could not
// execute, because the CPU fallback it was meant to catch always returned a
// positive number. A branch written for a real condition that cannot occur is
// not a fallback; it is dead code that makes the code look safe.
func TestResolveElitePoolVRAM_DetectionFailureIsReachableAndDistinct(t *testing.T) {
	cases := []struct {
		name string
		fn   gpuDetector
		want string
	}{
		{"detector errored", fixedDetector(nil, errors.New("nvidia-smi: context deadline exceeded")), "GPU detection failed"},
		{"detector returned nothing", fixedDetector(nil, nil), "no result"},
		{"probe ran and found nothing", fixedDetector(&detect.GpuInfo{
			Name: "CPU Only", VramSource: detect.VramSourceProbeFailed, Type: detect.GpuTypeCPU,
		}, nil), "CPU Only"},
	}
	for _, tc := range cases {
		got := resolveElitePoolVRAM(tc.fn)
		if got.Known {
			t.Errorf("%s: Known = true, want false", tc.name)
		}
		if got.Describe == "" {
			t.Errorf("%s: Describe is empty -- an unknown with no reason is not diagnosable", tc.name)
		}
		if !contains(got.Describe, tc.want) {
			t.Errorf("%s: Describe = %q, want it to mention %q", tc.name, got.Describe, tc.want)
		}
	}
}

// TestResolveElitePoolVRAM_MeasuredVramEnables is the other direction: the
// ground truth on the test box still turns Elite mode on, with the RIGHT
// budget. Deleting the fallback must not cost a correctly-detected machine
// its pool.
func TestResolveElitePoolVRAM_MeasuredVramEnables(t *testing.T) {
	real := &detect.GpuInfo{
		Name:       "AMD Radeon RX 9070 XT",
		VramGB:     16,
		VramSource: detect.VramSourceWindowsRegistry,
		Driver:     "32.0.11037.4004",
		Type:       detect.GpuTypeAmd,
	}

	got := resolveElitePoolVRAM(fixedDetector(real, nil))

	if !got.Known {
		t.Fatal("Known = false for a registry reading, want true")
	}
	if got.TotalMB != 16*1024 {
		t.Errorf("TotalMB = %d, want %d", got.TotalMB, 16*1024)
	}

	cfg := modelpool.DefaultConfig()
	applyElitePoolVRAM(&cfg, got)
	if !cfg.Enabled {
		t.Error("Elite mode not enabled on a measured 16 GB card")
	}
	if cfg.TotalVRAMMB != 16*1024 {
		t.Errorf("TotalVRAMMB = %d, want %d (the 4096 in the shipped log line is the defect)", cfg.TotalVRAMMB, 16*1024)
	}
}

// TestRetryElitePoolVRAM_ALaterCorrectAnswerReplacesAnEarlierFailure.
//
// The retry is the half of the startup fix that a longer timeout cannot buy.
// Detection loses a race against a 7 GB model load; asking again once the
// machine is quiet wins it, and the answer is the same one
// GET /v1/system/hardware already returns correctly seconds later.
//
// REVERT CHECK: delete the `go retryElitePoolVRAM(...)` call in main.go and
// this test still passes (it calls the function directly), but delete the
// function's EnableWithVRAM call and it fails with "pool still disabled".
func TestRetryElitePoolVRAM_ALaterCorrectAnswerReplacesAnEarlierFailure(t *testing.T) {
	restore := shortenRetryForTest(t)
	defer restore()

	calls := 0
	detector := func() (*detect.GpuInfo, error) {
		calls++
		if calls < 3 {
			return &detect.GpuInfo{Name: "CPU Only", VramSource: detect.VramSourceProbeFailed, Type: detect.GpuTypeCPU}, nil
		}
		return &detect.GpuInfo{
			Name: "AMD Radeon RX 9070 XT", VramGB: 16,
			VramSource: detect.VramSourceWindowsRegistry, Type: detect.GpuTypeAmd,
		}, nil
	}

	// Startup: unknown, so the pool starts off.
	cfg := modelpool.DefaultConfig()
	first := resolveElitePoolVRAM(detector)
	applyElitePoolVRAM(&cfg, first)
	pool := modelpool.New(nil, cfg)
	if pool.IsEnabled() {
		t.Fatal("pool enabled at startup on an unknown machine")
	}

	if !retryElitePoolVRAM(context.Background(), pool, detector) {
		t.Fatal("retry reported failure, want success on the third detection")
	}
	if !pool.IsEnabled() {
		t.Error("pool still disabled after a correct detection arrived")
	}
	// And with the RIGHT budget. Asserted through EnableWithVRAM idempotency
	// rather than Status(), which needs a live backend: a repeat call with the
	// same figure reports no change, while a different figure would report one.
	if pool.EnableWithVRAM(16 * 1024) {
		t.Error("re-enabling with 16384 MB reported a change; the stored budget is not 16384")
	}
	if !pool.EnableWithVRAM(4096) {
		t.Error("enabling with 4096 MB reported no change; the stored budget was already 4096")
	}
}

// TestRetryElitePoolVRAM_GivesUpWithoutInventingABudget. A machine this build
// genuinely cannot read stays off. It does not get a "reasonable default".
func TestRetryElitePoolVRAM_GivesUpWithoutInventingABudget(t *testing.T) {
	restore := shortenRetryForTest(t)
	defer restore()

	alwaysUnknown := fixedDetector(&detect.GpuInfo{
		Name: "CPU Only", VramSource: detect.VramSourceProbeFailed, Type: detect.GpuTypeCPU,
	}, nil)

	cfg := modelpool.DefaultConfig()
	applyElitePoolVRAM(&cfg, resolveElitePoolVRAM(alwaysUnknown))
	pool := modelpool.New(nil, cfg)

	if retryElitePoolVRAM(context.Background(), pool, alwaysUnknown) {
		t.Error("retry reported success against a detector that never knows")
	}
	if pool.IsEnabled() {
		t.Error("pool enabled after exhausting retries -- unknown must stay off")
	}
}

// TestRetryElitePoolVRAM_StopsOnContextCancel keeps the goroutine from
// outliving the process it was started for.
func TestRetryElitePoolVRAM_StopsOnContextCancel(t *testing.T) {
	restore := shortenRetryForTest(t)
	defer restore()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	pool := modelpool.New(nil, modelpool.DefaultConfig())
	detector := func() (*detect.GpuInfo, error) {
		t.Error("detector ran after the context was cancelled")
		return nil, nil
	}
	if retryElitePoolVRAM(ctx, pool, detector) {
		t.Error("retry reported success on a cancelled context")
	}
}

// TestEnableWithVRAM_RefusesANonPositiveBudget. The last door: even a caller
// that decided to enable the pool cannot pass it a fabricated zero.
func TestEnableWithVRAM_RefusesANonPositiveBudget(t *testing.T) {
	pool := modelpool.New(nil, modelpool.DefaultConfig())
	for _, mb := range []int64{0, -1, -4096} {
		if pool.EnableWithVRAM(mb) {
			t.Errorf("EnableWithVRAM(%d) = true, want false", mb)
		}
		if pool.IsEnabled() {
			t.Fatalf("pool enabled by a %d MB budget", mb)
		}
	}
	if !pool.EnableWithVRAM(16 * 1024) {
		t.Error("EnableWithVRAM(16384) = false, want true")
	}
	if !pool.IsEnabled() {
		t.Error("pool not enabled by a real budget")
	}
}

// shortenRetryForTest collapses the retry cadence so the tests run in
// milliseconds rather than minutes.
func shortenRetryForTest(t *testing.T) func() {
	t.Helper()
	prevInterval, prevAttempts := vramRetryInterval, vramRetryAttempts
	vramRetryInterval = time.Millisecond
	vramRetryAttempts = 5
	return func() {
		vramRetryInterval, vramRetryAttempts = prevInterval, prevAttempts
	}
}

func contains(haystack, needle string) bool {
	return len(needle) == 0 || (len(haystack) >= len(needle) && indexOf(haystack, needle) >= 0)
}

func indexOf(haystack, needle string) int {
	for i := 0; i+len(needle) <= len(haystack); i++ {
		if haystack[i:i+len(needle)] == needle {
			return i
		}
	}
	return -1
}
