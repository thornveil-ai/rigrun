// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package detect

import (
	"context"
	"errors"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-233 — VRAM USAGE IS MEASURED OR IT IS ABSENT.
//
// WHAT THE ROW SAID, AND WHY IT IS ONLY HALF RIGHT
// -----------------------------------------------
// The row says `GetAMDDetailedMemory()` (amd.go) "does exactly this job via
// rocm-smi/PowerShell and has never been called". The never-called part is
// true. The "does exactly this job" part was tested on the owner's own card
// before anything was joined, and it is FALSE on Windows, which is the owner's
// platform. Measured on an AMD Radeon RX 9070 XT (16 GiB), Windows 11
// 26200, 2026-09-13:
//
//	instrument                                          total          used
//	-------------------------------------------------   ------------   ----------
//	GetAMDDetailedMemory() -> Win32_VideoController      4,095 MB       0  (literal)
//	  .AdapterRAM                                        (uint32, saturated)
//	HardwareInformation.qwMemorySize (registry, 64-bit)  17,095,983,104 n/a
//	DXGI DedicatedVideoMemory (DirectX registry)         16,974,905,344 n/a
//	GPU Adapter Memory\Dedicated Usage (PDH counter)     n/a            1,839,210,496
//
// Two independent defects in the function the row proposed joining:
//
//  1. `AdapterRAM` is a uint32. It saturates at 4,293,918,720 bytes, so it
//     reports 4,095 MB for a 16 GiB card — under by 3.98x. detect.go already
//     knows this (VramSourceWindowsWMI's own comment says so) and already
//     prefers the registry for capacity.
//  2. The `used` half is the literal `0` in the PowerShell string, with the
//     comment "Used is typically 0 on Windows". That is not a failed
//     measurement, it is a written-down constant. Joining it would have
//     satisfied the row's symptom ("an AMD owner sees a confident 0") by
//     shipping the same 0 from a longer code path.
//
// AND JOINING IT WOULD HAVE RESURRECTED P0-134. server.go's
// handleRecommendedModel reads `if report.MemoryTotal > 0 { vramMB =
// report.MemoryTotal }` — it PREFERS this field over VramGB*1024. Feeding it
// GetAMDDetailedMemory()'s 4,095 would have computed the whole model
// recommendation against a 4 GB budget on a 16 GB card. That is P0-134's
// symptom verbatim, arriving through the fix for P0-233.
//
// THE INSTRUMENT THAT DOES WORK
// -----------------------------
// Windows ships a PDH counter set, `GPU Adapter Memory`, whose instances are
// keyed by DXGI adapter LUID (`luid_0x00000000_0x00017ac9_phys_0`). It is
// vendor-neutral, present on stock Windows 10/11 with no SDK installed, and it
// reports USAGE, which no other Windows source here does. The LUID is resolved
// to a product name through the DirectX adapter registry, which also carries
// `DedicatedVideoMemory` — the DXGI capacity figure, and the one commensurable
// with the counter, so `used/total` is a ratio of two readings from the same
// instrument rather than a reading over a rounded whole-GB constant.
//
// Verified responsive, not merely present: loading gemma4:e4b into Ollama
// (`/api/ps` size_vram 3,367,921,253 at num_ctx 8192) moved Dedicated Usage on
// the same adapter from 1,839,210,496 to 7,206,313,984 bytes.
//
// WHAT IS DELIBERATELY NOT DONE HERE
// ----------------------------------
// No fallback. If the counter set does not answer, if the LUID does not
// resolve, or if the adapter cannot be identified UNAMBIGUOUSLY, this returns
// an error and the caller reports usage as absent. There is no "0% used" for a
// machine we could not measure, because 0% is a number a user acts on.
// ---------------------------------------------------------------------------

// ErrAdapterMemoryUnavailable means the usage instrument did not answer. It is
// the "could not check" outcome, distinct from a measured zero.
var ErrAdapterMemoryUnavailable = errors.New("detect: no GPU adapter memory instrument answered")

// AdapterMemory is a MEASURED reading of one display adapter's dedicated VRAM.
// Both figures come from the same instrument, so their ratio is meaningful.
type AdapterMemory struct {
	// Name is the adapter's product string as the instrument reported it.
	Name string
	// TotalBytes is dedicated video memory. Zero means the instrument did not
	// report it; it is never inferred from elsewhere.
	TotalBytes int64
	// UsedBytes is dedicated video memory currently committed.
	UsedBytes int64
	// Source names the instrument. Always a Known() source — this type is only
	// ever constructed from a reading.
	Source VramSource
}

// UsagePercent is used over total, 0-100. Callers must check the reading
// exists before rendering this; a zero-valued AdapterMemory yields 0, which is
// exactly the confident wrong answer P0-233 is about.
func (a AdapterMemory) UsagePercent() float64 {
	if a.TotalBytes <= 0 {
		return 0
	}
	return float64(a.UsedBytes) / float64(a.TotalBytes) * 100
}

// adapterMemoryProbe is the platform probe, indirected so tests can drive the
// caller's branches without a GPU. It returns every adapter the instrument
// could read, in no particular order.
var adapterMemoryProbe = probeAdapterMemory

// ReadAdapterMemory returns the dedicated-VRAM reading for the adapter whose
// product name is wantName, or ErrAdapterMemoryUnavailable.
//
// Matching is deliberately strict, because P0-134 was caused by picking the
// wrong adapter out of an enumeration — a phantom "Virtual Display Driver"
// outranked a real 16 GB card. The rules, in order:
//
//  1. Exact case-insensitive name match. This is the normal path: the name
//     comes from GpuInfo, which detect.go resolved from the same machine.
//  2. If wantName does not match and the instrument found EXACTLY ONE adapter,
//     that one. A single-GPU machine cannot be ambiguous.
//  3. Otherwise unavailable. Two candidates and no name match is a question we
//     cannot answer, and answering it anyway is how a 2 GB integrated part
//     gets reported as the user's discrete card.
func ReadAdapterMemory(ctx context.Context, wantName string) (*AdapterMemory, error) {
	readings, err := adapterMemoryProbe(ctx)
	if err != nil {
		return nil, err
	}
	if len(readings) == 0 {
		return nil, ErrAdapterMemoryUnavailable
	}

	want := strings.ToLower(strings.TrimSpace(wantName))
	if want != "" {
		for i := range readings {
			if strings.ToLower(strings.TrimSpace(readings[i].Name)) == want {
				r := readings[i]
				return &r, nil
			}
		}
	}

	if len(readings) == 1 {
		r := readings[0]
		return &r, nil
	}

	return nil, ErrAdapterMemoryUnavailable
}

const adapterMemCacheTTL = 5 * time.Second

var (
	adapterMemCacheMu   sync.Mutex
	adapterMemCache     []AdapterMemory
	adapterMemCacheTime time.Time
)

func clearAdapterMemoryCache() {
	adapterMemCacheMu.Lock()
	defer adapterMemCacheMu.Unlock()
	adapterMemCache = nil
	adapterMemCacheTime = time.Time{}
}

// probeAdapterMemory dispatches to the platform instrument, coalescing and
// caching live readings briefly so simultaneous /models/local/status and
// /models/local/recommended requests do not spawn duplicate PowerShell probes.
func probeAdapterMemory(ctx context.Context) ([]AdapterMemory, error) {
	adapterMemCacheMu.Lock()
	if adapterMemCache != nil && time.Since(adapterMemCacheTime) < adapterMemCacheTTL {
		cached := append([]AdapterMemory(nil), adapterMemCache...)
		adapterMemCacheMu.Unlock()
		return cached, nil
	}
	adapterMemCacheMu.Unlock()

	var (
		readings []AdapterMemory
		err      error
	)
	switch runtime.GOOS {
	case "windows":
		readings, err = probeWindowsAdapterMemory(ctx)
	case "linux":
		readings, err = probeRocmAdapterMemory(ctx)
	default:
		// macOS unified memory has no dedicated-VRAM usage counter to read.
		// Absent, not zero.
		return nil, ErrAdapterMemoryUnavailable
	}
	if err != nil {
		return nil, err
	}

	adapterMemCacheMu.Lock()
	adapterMemCache = append([]AdapterMemory(nil), readings...)
	adapterMemCacheTime = time.Now()
	adapterMemCacheMu.Unlock()
	return readings, nil
}

// windowsAdapterMemoryScript resolves DXGI adapters to PDH counter instances
// and emits one `name|totalBytes|usedBytes` line per adapter that answered.
//
// Only adapters with a live counter instance are emitted. The DirectX registry
// accumulates stale entries across driver installs and reboots — this machine
// carries two for the same RX 9070 XT — and requiring a live counter instance
// is what discards them without having to guess which is current.
const windowsAdapterMemoryScript = `
$ErrorActionPreference = 'Stop'
$adapters = @()
Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\DirectX' -ErrorAction SilentlyContinue | ForEach-Object {
    $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
    if ($p -and $p.Description -and $null -ne $p.AdapterLuid -and [int64]$p.DedicatedVideoMemory -gt 0) {
        $luid = [uint64]$p.AdapterLuid
        $lo = $luid -band 0xFFFFFFFF
        $hi = ($luid -shr 32) -band 0xFFFFFFFF
        $prefix = 'luid_0x{0:x8}_0x{1:x8}_' -f $hi, $lo
        $adapters += [PSCustomObject]@{ Desc = $p.Description; Prefix = $prefix; Total = [int64]$p.DedicatedVideoMemory }
    }
}
$samples = (Get-Counter '\GPU Adapter Memory(*)\Dedicated Usage').CounterSamples
foreach ($a in $adapters) {
    $matched = $samples | Where-Object { $_.InstanceName.StartsWith($a.Prefix) }
    if ($matched) {
        $used = 0
        foreach ($m in $matched) { $used += [int64]$m.CookedValue }
        Write-Output ("{0}|{1}|{2}" -f $a.Desc, $a.Total, $used)
    }
}
`

// probeWindowsAdapterMemory reads the GPU Adapter Memory counter set.
func probeWindowsAdapterMemory(ctx context.Context) ([]AdapterMemory, error) {
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, amdDetectTimeout)
		defer cancel()
	}

	cmd := exec.CommandContext(ctx, "powershell", "-NoProfile", "-NonInteractive",
		"-Command", windowsAdapterMemoryScript)
	out, err := cmd.Output()
	if err != nil {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		default:
		}
		return nil, err
	}

	readings := parseAdapterMemoryLines(string(out), VramSourceWindowsPerfCounter)
	if len(readings) == 0 {
		return nil, ErrAdapterMemoryUnavailable
	}
	return readings, nil
}

// parseAdapterMemoryLines parses `name|totalBytes|usedBytes` lines. A line that
// does not parse is DROPPED rather than contributing a zero — a malformed
// reading is not a reading.
func parseAdapterMemoryLines(out string, source VramSource) []AdapterMemory {
	var readings []AdapterMemory
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.Split(line, "|")
		if len(parts) != 3 {
			continue
		}
		name := strings.TrimSpace(parts[0])
		total, errT := strconv.ParseInt(strings.TrimSpace(parts[1]), 10, 64)
		used, errU := strconv.ParseInt(strings.TrimSpace(parts[2]), 10, 64)
		if name == "" || errT != nil || errU != nil || total <= 0 || used < 0 {
			continue
		}
		readings = append(readings, AdapterMemory{
			Name:       name,
			TotalBytes: total,
			UsedBytes:  used,
			Source:     source,
		})
	}
	return readings
}

// probeRocmAdapterMemory reads VRAM usage from rocm-smi on Linux.
//
// This is the same instrument detect.go already trusts for AMD capacity
// (VramSourceRocmSMI), read through the repaired parser in amd.go.
func probeRocmAdapterMemory(ctx context.Context) ([]AdapterMemory, error) {
	usedMB, totalMB, err := GetAMDMemoryUsageWithContext(ctx)
	if err != nil {
		return nil, err
	}
	if totalMB <= 0 {
		return nil, ErrAdapterMemoryUnavailable
	}
	gpu, _ := DetectGPUCached()
	name := ""
	if gpu != nil {
		name = gpu.Name
	}
	return []AdapterMemory{{
		Name:       name,
		TotalBytes: int64(totalMB) * 1024 * 1024,
		UsedBytes:  int64(usedMB) * 1024 * 1024,
		Source:     VramSourceRocmSMI,
	}}, nil
}
