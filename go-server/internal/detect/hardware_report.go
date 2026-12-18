// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package detect

import (
	"context"
	"runtime"
	"time"
)

// HARDWARE REPORT — the single source of hardware truth
//
// P0-134 / P3-33: RigRun shipped two GPU detectors. This package read
// HardwareInformation.qwMemorySize from the registry and logged
// "detected AMD Radeon RX 9070 XT (16 GB VRAM) — Elite mode ENABLED", while
// the Electron main process independently enumerated display adapters, picked
// a phantom "Virtual Display Driver", clamped WMI's saturated uint32 to a
// hardcoded 8, and told the user their installed models did not fit.
//
// Two detectors cannot disagree if there is only one. This file is the shape
// that detector publishes: JSON-tagged, served over HTTP by
// GET /v1/system/hardware, and consumed by both the desktop onboarding step
// and `rigrun doctor --json`. The Electron-side enumeration is gone.
//
// The one design rule the shape enforces: VramGB is a POINTER. When provenance
// is a guess, it serialises as `null` and there is no number for a client to
// render as a measurement. A struct that made it a plain uint32 would force
// every consumer to re-derive "is this real?" from a second field, and the
// consumer that forgot is exactly the defect this replaces.

// GPUReport describes one detected graphics device.
type GPUReport struct {
	// Present is true when a real accelerator was identified. False means the
	// CPU-only fallback — inference will run, slowly, on the CPU.
	Present bool `json:"present"`
	// Name as the driver reports it, e.g. "AMD Radeon RX 9070 XT".
	Name string `json:"name"`
	// Type is one of: nvidia, amd, apple, intel, cpu, unknown.
	Type string `json:"type"`
	// Driver version when the platform exposes one.
	Driver string `json:"driver,omitempty"`

	// VramGB is null when VramKnown is false. Never render a null as a number.
	VramGB *uint32 `json:"vram_gb"`
	// VramKnown is false when the figure would be a hardcoded default rather
	// than something the machine reported. See VramSource.Known().
	VramKnown bool `json:"vram_known"`
	// VramSource names the probe that produced VramGB, or the guess that would
	// have. Always populated, including when VramKnown is false — "we fell back
	// to a guess" is the useful half of the answer.
	VramSource string `json:"vram_source"`
}

// HardwareReport is the whole answer to "what is this machine".
type HardwareReport struct {
	// DetectedAt is when the underlying probe ran. Detection is cached for five
	// minutes (DetectGPUCached), so this can legitimately be older than the
	// request — §2 rule 4: never present a stale answer as a live one.
	DetectedAt time.Time `json:"detected_at"`
	// Platform is GOOS/GOARCH, so a report pasted into a bug says which OS
	// produced it without the reader having to ask.
	Platform string `json:"platform"`
	// GPU is the primary accelerator.
	GPU GPUReport `json:"gpu"`
	// Error is set when detection itself failed. GPU.Present is false and
	// GPU.VramKnown is false in that case; both halves say "unknown", which is
	// the point.
	Error string `json:"error,omitempty"`
}

// gpuTypeSlug maps GpuType to the stable lowercase string used on the wire.
// Deliberately NOT GpuType.String(): that renders "Apple Silicon" with a space
// and "NVIDIA" in caps for human logs, and a wire enum that changes when
// somebody improves a log line is not an enum.
func gpuTypeSlug(t GpuType) string {
	switch t {
	case GpuTypeNvidia:
		return "nvidia"
	case GpuTypeAmd:
		return "amd"
	case GpuTypeAppleSilicon:
		return "apple"
	case GpuTypeIntel:
		return "intel"
	case GpuTypeCPU:
		return "cpu"
	default:
		return "unknown"
	}
}

// GetHardwareReport runs (or reuses the cache of) GPU detection and renders it
// in the wire shape.
//
// It never returns an error: a failure to detect is itself a reportable state,
// and a caller that has to handle both an error AND an "unknown" report will
// eventually handle only one of them.
func GetHardwareReport(ctx context.Context) HardwareReport {
	report := HardwareReport{
		// Overwritten below with the PROBE time. Stamped here only so a report
		// that never reaches a probe still carries a timestamp.
		DetectedAt: time.Now().UTC(),
		Platform:   runtime.GOOS + "/" + runtime.GOARCH,
		GPU: GPUReport{
			Type:       "unknown",
			Name:       "",
			VramSource: string(VramSourceUnset),
		},
	}

	gpu, probedAt, err := DetectGPUCachedAt()
	if err != nil || gpu == nil {
		if err != nil {
			report.Error = err.Error()
		} else {
			report.Error = "GPU detection returned no result"
		}
		return report
	}
	_ = ctx // detection is cached and self-timeboxed; ctx is accepted for symmetry

	// P0-163: the PROBE time, not the call time. This field's own doc comment
	// already said "this can legitimately be older than the request", and the
	// code stamped time.Now() — so a five-minute-old cached answer arrived
	// looking freshly measured, in the exact report a user pastes into a bug.
	if !probedAt.IsZero() {
		report.DetectedAt = probedAt.UTC()
	}

	report.GPU.Name = gpu.Name
	report.GPU.Type = gpuTypeSlug(gpu.Type)
	report.GPU.Driver = gpu.Driver
	report.GPU.Present = gpu.Type != GpuTypeCPU
	report.GPU.VramSource = string(gpu.VramSource)
	// GpuInfo.VramKnown(), not a second copy of the predicate. This line used
	// to re-derive `gpu.VramSource.Known() && gpu.VramGB > 0` locally, and the
	// Elite pool gate in cmd/serve re-derived its own `VramGB > 0` — two
	// derivations, one of them wrong, which is P0-163.
	report.GPU.VramKnown = gpu.VramKnown()
	if report.GPU.VramKnown {
		v := gpu.VramGB
		report.GPU.VramGB = &v
	}
	return report
}

// SetGPUCacheForTest installs a fixed detection result and returns a restore
// func.
//
// EXPORTED BECAUSE THE HTTP HANDLER TESTS LIVE IN ANOTHER PACKAGE, the same
// reason discovery.SetGPUObserverForTest is exported. internal/server's tests
// for GET /v1/models/local/recommended and GET /v1/models/local/status have to
// be able to force the UNKNOWN-VRAM branch, and that branch is unreachable on
// any machine whose GPU the detector can read — which is every machine those
// tests run on. P0-163 shipped because the failing branch could not be
// executed; a hook that makes it executable is the fix, not a convenience.
//
// Not safe for concurrent use. Callers must not t.Parallel().
func SetGPUCacheForTest(info *GpuInfo) (restore func()) {
	gpuCacheMu.Lock()
	prevCache, prevTime := gpuCache, gpuCacheTime
	gpuCache, gpuCacheTime = info, time.Now()
	gpuCacheMu.Unlock()
	return func() {
		gpuCacheMu.Lock()
		gpuCache, gpuCacheTime = prevCache, prevTime
		gpuCacheMu.Unlock()
	}
}
