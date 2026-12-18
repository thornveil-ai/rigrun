// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"context"
	"log"
	"time"

	"github.com/thornveil-ai/rigrun/internal/detect"
	"github.com/thornveil-ai/rigrun/internal/modelpool"
)

// ELITE POOL VRAM GATE (P0-163)
//
// ===========================================================================
// WHAT THIS REPLACES
// ===========================================================================
// main.go used to decide Elite mode inline:
//
//	gpuInfo, gpuErr := detect.DetectGPUCached()
//	if gpuErr == nil && gpuInfo != nil && gpuInfo.VramGB > 0 {
//	        poolCfg.TotalVRAMMB = int64(gpuInfo.VramGB) * 1024
//	        poolCfg.Enabled = true
//	        log.Printf("Model pool: detected %s (%d GB VRAM) — Elite mode ENABLED", ...)
//	} else {
//	        log.Printf("Model pool: GPU detection unavailable, using default VRAM config")
//	}
//
// Three defects, in one condition:
//
//  1. `VramGB > 0` is not "we measured this machine". detect.GetCPUInfo's
//     failure path assigned `vramGB = 4` and tagged it VramSourceFallbackGuess,
//     and a tagged 4 passes `> 0` exactly as well as a measured 4. So a machine
//     with a 16 GB RX 9070 XT enabled Elite mode with a 4096 MB budget and
//     logged "detected CPU Only (4 GB VRAM) — Elite mode ENABLED".
//
//  2. The else branch was unreachable. The CPU fallback could not return 0, so
//     "GPU detection unavailable" was dead code written for a real condition.
//     Deleting the fabricated 4 (internal/detect) is what makes it reachable;
//     this file is what makes it correct.
//
//  3. The decision was made exactly once, at startup, against the detection
//     most likely to fail — three to four cold PowerShell spawns inside one
//     10-second budget, on a machine simultaneously loading a 7 GB model. There
//     was no path by which a later, correct answer could replace it.
//
// ===========================================================================
// THE RULE
// ===========================================================================
// The pool never enables on a figure the machine did not produce. Unknown VRAM
// means Elite mode stays OFF and says why. There is deliberately no
// "enable with a conservative default" arm: a conservative default IS a
// fabricated measurement, and modelpool.EnableWithVRAM refuses a non-positive
// budget so the fabrication has nowhere to enter.

// elitePoolVRAM is the answer to "may Elite mode turn on, and with what budget".
type elitePoolVRAM struct {
	// Known is true only when a probe on this machine produced the figure.
	Known bool
	// TotalMB is the VRAM budget. Meaningful only when Known.
	TotalMB int64
	// Describe is the log-ready explanation, in both directions. Populated
	// whether or not Known, because "we do not know, and here is which probe
	// came back empty" is the half of the answer that makes this diagnosable.
	Describe string
}

// gpuDetector is the seam onto internal/detect. Tests replace it; production
// passes detect.DetectGPUCached.
type gpuDetector func() (*detect.GpuInfo, error)

// resolveElitePoolVRAM turns a detection result into the gate decision.
//
// It asks GpuInfo.VramKnown() — the single predicate — rather than re-deriving
// a "looks plausible" test locally. Re-derivation is what produced the defect:
// internal/detect knew the 4 was a guess, hardware_report.go knew, the desktop
// knew, and the one caller that decided whether to turn a subsystem on did not.
func resolveElitePoolVRAM(detectFn gpuDetector) elitePoolVRAM {
	gpu, err := detectFn()
	switch {
	case err != nil:
		return elitePoolVRAM{Describe: "GPU detection failed: " + err.Error()}
	case gpu == nil:
		return elitePoolVRAM{Describe: "GPU detection returned no result and no error"}
	case !gpu.VramKnown():
		// Name the device even when the size is unknown. "CPU Only, VRAM
		// unknown (probe-failed)" is a different bug report from "AMD Radeon
		// RX 9070 XT, VRAM unknown (probe-failed)".
		name := gpu.Name
		if name == "" {
			name = "unnamed device"
		}
		return elitePoolVRAM{Describe: name + ": " + gpu.DescribeVram()}
	default:
		return elitePoolVRAM{
			Known:    true,
			TotalMB:  int64(gpu.VramGB) * 1024,
			Describe: gpu.Name + ": " + gpu.DescribeVram(),
		}
	}
}

// applyElitePoolVRAM writes the decision into the pool config and logs it.
//
// On an unknown machine it leaves Enabled false and TotalVRAMMB at
// DefaultConfig's 0 — it does not write a placeholder budget, because a budget
// nobody measured is the thing being removed.
func applyElitePoolVRAM(cfg *modelpool.Config, v elitePoolVRAM) {
	if !v.Known {
		log.Printf("Model pool: VRAM unknown (%s) — Elite mode NOT enabled. "+
			"Detection will be retried; Elite mode turns on if a real figure arrives.", v.Describe)
		return
	}
	cfg.TotalVRAMMB = v.TotalMB
	cfg.Enabled = true
	log.Printf("Model pool: %s — Elite mode ENABLED (%d MB budget)", v.Describe, v.TotalMB)
}

// vramRetryInterval is how long to wait between re-consulting detection.
//
// Slightly longer than internal/detect's unknown-result cache TTL, so each
// attempt is a genuinely fresh probe rather than a re-read of the same cached
// failure. Shorter than that TTL would busy-poll a cache entry that cannot
// change yet — the retry would run and learn nothing.
var vramRetryInterval = 30 * time.Second

// vramRetryAttempts bounds the retry. Detection that has failed five times over
// two and a half minutes is not losing a race with model loading; it is a
// machine whose VRAM this build cannot read, and re-spawning PowerShell every
// thirty seconds for the life of the process is a cost with no upside.
var vramRetryAttempts = 5

// retryElitePoolVRAM re-consults detection until VRAM is known, then enables
// the pool. Returns true if it enabled the pool.
//
// THE POINT OF THIS FUNCTION. The proximate cause of the wrong answer is that
// startup detection loses a race: the probe chain is cold process spawns and it
// runs while the backend is loading a multi-gigabyte model. That race is not
// winnable by raising the timeout — a longer timeout makes startup slower on
// every machine to rescue the one moment it was contended, and it still pins
// one answer forever. Asking again once the machine is quiet is strictly
// better, and it is the same data the desktop already gets correctly from
// GET /v1/system/hardware a few seconds later.
//
// Intended to run in a goroutine. It is a no-op when VRAM was already known.
func retryElitePoolVRAM(ctx context.Context, pool *modelpool.Pool, detectFn gpuDetector) bool {
	for attempt := 1; attempt <= vramRetryAttempts; attempt++ {
		select {
		case <-ctx.Done():
			return false
		case <-time.After(vramRetryInterval):
		}

		v := resolveElitePoolVRAM(detectFn)
		if !v.Known {
			log.Printf("Model pool: VRAM still unknown after retry %d/%d (%s)",
				attempt, vramRetryAttempts, v.Describe)
			continue
		}
		if pool.EnableWithVRAM(v.TotalMB) {
			log.Printf("Model pool: %s on retry %d — Elite mode ENABLED (%d MB budget)",
				v.Describe, attempt, v.TotalMB)
		}
		return true
	}
	log.Printf("Model pool: VRAM never became known after %d retries — Elite mode stays off. "+
		"GET /v1/system/hardware reports what this build can and cannot read.", vramRetryAttempts)
	return false
}
