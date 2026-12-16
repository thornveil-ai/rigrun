// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package detect provides GPU detection utilities for rigrun.
//
// This package detects available GPUs on the system, retrieves their specifications,
// and provides diagnostic information for GPU acceleration setup.
//
// Supported GPU Types:
//   - NVIDIA (via nvidia-smi)
//   - AMD (via rocm-smi on Linux, WMI/Registry on Windows)
//   - Apple Silicon (via system_profiler on macOS)
//   - Intel Arc (via intel_gpu_top)
package detect

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// gpuDetectTimeout is the default timeout for GPU detection operations.
// CANCELLATION: Context enables timeout and cancellation
const gpuDetectTimeout = 10 * time.Second

// GPU TYPE DEFINITIONS

// GpuType represents the type of GPU detected on the system.
type GpuType int

const (
	// GpuTypeCPU indicates no dedicated GPU found, CPU-only mode.
	GpuTypeCPU GpuType = iota
	// GpuTypeNvidia indicates an NVIDIA GPU (CUDA-capable).
	GpuTypeNvidia
	// GpuTypeAmd indicates an AMD GPU (ROCm-capable).
	GpuTypeAmd
	// GpuTypeAppleSilicon indicates Apple Silicon with integrated GPU (Metal-capable).
	GpuTypeAppleSilicon
	// GpuTypeIntel indicates an Intel Arc discrete GPU.
	GpuTypeIntel
)

// String returns the string representation of the GPU type.
func (t GpuType) String() string {
	switch t {
	case GpuTypeNvidia:
		return "NVIDIA"
	case GpuTypeAmd:
		return "AMD"
	case GpuTypeAppleSilicon:
		return "Apple Silicon"
	case GpuTypeIntel:
		return "Intel Arc"
	case GpuTypeCPU:
		return "CPU"
	default:
		return "Unknown"
	}
}

// GPU INFO

// VramSource names WHERE a VramGB figure came from.
//
// P0-134: every detector in this file has a hardcoded fallback — `vramGB = 8`
// for AMD/Apple/Intel, `vramGB = 4` for CPU — and once assigned, a guess is
// indistinguishable from a reading. A consumer that cannot tell them apart
// renders "8 GB" as a measurement and stamps "Exceeds VRAM" on models the
// machine runs fine. The provenance travels with the number so a UI can say
// "unknown" instead of picking a plausible one.
type VramSource string

const (
	// VramSourceUnset means nothing recorded a provenance. Treated as unknown.
	VramSourceUnset VramSource = ""
	// VramSourceNvidiaSMI is `nvidia-smi --query-gpu=memory.total` — a reading.
	VramSourceNvidiaSMI VramSource = "nvidia-smi"
	// VramSourceRocmSMI is `rocm-smi --showmeminfo vram` — a reading.
	VramSourceRocmSMI VramSource = "rocm-smi"
	// VramSourceWindowsRegistry is HardwareInformation.qwMemorySize, the 64-bit
	// registry value. The only Windows source that survives cards over 4 GB.
	VramSourceWindowsRegistry VramSource = "windows-registry-qwMemorySize"
	// VramSourceWindowsWMI is Win32_VideoController.AdapterRAM — a uint32 that
	// saturates at 4,293,918,720 bytes, so it under-reports every modern card.
	VramSourceWindowsWMI VramSource = "windows-wmi-adapterRAM"
	// VramSourceModelTable is a lookup of the product SKU in a table of known
	// board configurations. Not a reading, but not a guess either: an RX 9070 XT
	// ships with 16 GB.
	VramSourceModelTable VramSource = "model-name-table"
	// VramSourceSystemRAM is derived from installed system memory. Correct for
	// unified-memory Apple Silicon and for the CPU-only budget.
	VramSourceSystemRAM VramSource = "system-ram"
	// VramSourceWindowsPerfCounter is the Windows `GPU Adapter Memory` PDH
	// counter set, keyed to a device by its DXGI adapter LUID. It is the only
	// instrument on Windows that reports VRAM *usage* rather than capacity, it
	// is vendor-neutral, and it needs no vendor SDK installed. P0-233.
	VramSourceWindowsPerfCounter VramSource = "windows-gpu-adapter-memory-counter"
	// VramSourceFallbackGuess is a hardcoded default that no probe produced.
	// NOT a measurement. Callers must render this as unknown.
	//
	// P0-163: nothing in this package EMITS this any more. Every site that used
	// to pair it with an invented number (4 for CPU, 8 for AMD/Apple/Intel) now
	// emits VramSourceProbeFailed and VramGB=0 instead, because tagging a guess
	// was only half the fix: `main.go` gated Elite mode on `VramGB > 0`, and a
	// tagged 4 passes that gate exactly as well as an untagged one. The constant
	// stays so that a persisted or in-flight report carrying the old string
	// still resolves to "not Known()" rather than to an unrecognised value.
	VramSourceFallbackGuess VramSource = "fallback-guess"
	// VramSourceProbeFailed means every probe for this device ran and none
	// returned a figure. There is NO number: VramGB is 0 and callers must say
	// "unknown". This is the honest replacement for a hardcoded default — it
	// keeps the diagnostic half ("we looked and could not tell") without the
	// fabricated half.
	VramSourceProbeFailed VramSource = "probe-failed"
)

// Known reports whether the VramGB figure carrying this source is something the
// machine actually told us, as opposed to a hardcoded default.
//
// This is the predicate a UI branches on. It is deliberately conservative: an
// unrecorded provenance counts as unknown, so a detector added later that
// forgets to set a source degrades to "we don't know" rather than to a
// confident wrong number.
func (s VramSource) Known() bool {
	switch s {
	case VramSourceNvidiaSMI, VramSourceRocmSMI, VramSourceWindowsRegistry,
		VramSourceWindowsWMI, VramSourceModelTable, VramSourceSystemRAM,
		VramSourceWindowsPerfCounter:
		return true
	default:
		return false
	}
}

// GpuInfo contains information about a detected GPU.
type GpuInfo struct {
	// Name of the GPU (e.g., "NVIDIA RTX 4090")
	Name string
	// VramGB is the available VRAM in gigabytes
	VramGB uint32
	// VramSource records where VramGB came from. See VramSource.Known() —
	// a figure whose source is not Known() must be rendered as unknown, never
	// as a number.
	VramSource VramSource
	// Driver version if available
	Driver string
	// Type is the type of GPU
	Type GpuType
}

// VramKnown reports whether VramGB is a figure this machine actually produced.
//
// P0-163: THIS IS THE JOIN. VramSource.Known() and the HardwareReport wire shape
// both existed before this method did, and neither was consumed by the code that
// decides whether Elite mode turns on — `cmd/serve/main.go` asked `VramGB > 0`,
// which a fabricated 4 satisfies. Every consumer of VramGB must ask this first.
// Zero VRAM and an unrecognised provenance both answer false, so a detector
// added later that forgets to set a source degrades to "we don't know".
func (g *GpuInfo) VramKnown() bool {
	return g != nil && g.VramGB > 0 && g.VramSource.Known()
}

// DescribeVram renders the VRAM figure for humans, or the word "unknown".
//
// The one formatter, so a log line and a terminal table cannot come to disagree
// about whether a number exists. Callers that print "%dGB" off VramGB directly
// print "0GB" on an unknown machine, which reads as a measurement of nothing.
func (g *GpuInfo) DescribeVram() string {
	if !g.VramKnown() {
		src := VramSourceUnset
		if g != nil {
			src = g.VramSource
		}
		if src == VramSourceUnset {
			return "VRAM unknown"
		}
		return fmt.Sprintf("VRAM unknown (%s)", src)
	}
	return fmt.Sprintf("%d GB VRAM", g.VramGB)
}

// String returns a formatted string representation of the GPU info.
func (g *GpuInfo) String() string {
	s := fmt.Sprintf("%s (%s)", g.Name, g.DescribeVram())
	if g.Driver != "" {
		s += fmt.Sprintf(" [Driver: %s]", g.Driver)
	}
	return s
}

// GPU CACHE

var (
	gpuCache     *GpuInfo
	gpuCacheTime time.Time
	gpuCacheMu   sync.Mutex
	// gpuCacheDuration is how long a KNOWN answer is reused. Hardware does not
	// change under a running process, so five minutes is free.
	gpuCacheDuration = 5 * time.Minute
	// gpuUnknownCacheDuration is how long an UNKNOWN answer is reused.
	//
	// P0-163: this is the difference between a bad moment and a bad session.
	// Detection at startup competes with a 7 GB model load for the CPU, and the
	// probe chain is cold PowerShell spawns; it loses, returns "unknown", and
	// the old code then pinned that unknown for five minutes — during which the
	// onboarding screen, the pool gate and /v1/system/hardware all read the same
	// stale failure. A failure is not a measurement and must not be cached like
	// one. Twenty seconds is long enough to stop a burst of callers re-spawning
	// PowerShell in a loop, and short enough that the answer is right by the
	// time a human has read the first screen.
	gpuUnknownCacheDuration = 20 * time.Second
)

// cacheTTL returns how long the given detection result may be reused.
func cacheTTL(info *GpuInfo) time.Duration {
	if info.VramKnown() {
		return gpuCacheDuration
	}
	return gpuUnknownCacheDuration
}

// DetectGPU detects available GPUs on the system.
//
// This function checks for various GPU types in the following order:
//  1. NVIDIA GPUs (via nvidia-smi)
//  2. AMD GPUs (via rocm-smi or Windows methods)
//  3. Apple Silicon (via system_profiler on macOS)
//  4. Intel Arc GPUs (via intel_gpu_top)
//
// If no GPU is found, returns a GpuInfo with Type=GpuTypeCPU.
func DetectGPU() (*GpuInfo, error) {
	return DetectGPUWithContext(context.Background())
}

// DetectGPUWithContext detects available GPUs with context support.
// CANCELLATION: Context enables timeout and cancellation
func DetectGPUWithContext(ctx context.Context) (*GpuInfo, error) {
	// Create timeout context if none is set
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, gpuDetectTimeout)
		defer cancel()
	}

	// Try NVIDIA first (most common for ML workloads)
	if info := detectNvidiaWithContext(ctx); info != nil {
		return info, nil
	}

	// Try AMD (ROCm on Linux, WMI/Registry on Windows)
	if info := detectAmdWithContext(ctx); info != nil {
		return info, nil
	}

	// Try Apple Silicon (macOS only)
	if info := DetectAppleSiliconWithContext(ctx); info != nil {
		return info, nil
	}

	// Try Intel Arc
	if info := detectIntelArcWithContext(ctx); info != nil {
		return info, nil
	}

	// No GPU found, fall back to CPU mode
	return GetCPUInfoWithContext(ctx), nil
}

// DetectGPUCached returns cached GPU detection result if available and fresh.
// Otherwise performs full detection and caches the result.
//
// Cache TTL is 5 minutes. This is the preferred function for hot paths
// where GPU detection may be called multiple times.
func DetectGPUCached() (*GpuInfo, error) {
	info, _, err := DetectGPUCachedAt()
	return info, err
}

// DetectGPUCachedAt is DetectGPUCached plus WHEN the returned figure was probed.
//
// The timestamp is the probe time, not the call time. GetHardwareReport used to
// stamp `DetectedAt: time.Now()` onto a result that could be five minutes old,
// which made a stale answer indistinguishable from a fresh one in exactly the
// report a user pastes into a bug (INFERENCE-DISCOVERY-DESIGN §2 rule 4).
//
// A result whose VRAM is not Known() expires after gpuUnknownCacheDuration
// rather than gpuCacheDuration, so a later correct answer replaces an earlier
// failure instead of being locked out by it.
func DetectGPUCachedAt() (*GpuInfo, time.Time, error) {
	gpuCacheMu.Lock()
	defer gpuCacheMu.Unlock()

	// Check if cache is still valid
	if gpuCache != nil && time.Since(gpuCacheTime) < cacheTTL(gpuCache) {
		return gpuCache, gpuCacheTime, nil
	}

	// Cache miss or expired - perform fresh detection
	info, err := DetectGPU()
	if err != nil {
		return nil, time.Time{}, err
	}

	// Update cache
	gpuCache = info
	gpuCacheTime = time.Now()

	return info, gpuCacheTime, nil
}

// ClearGPUCache clears the GPU detection cache, forcing fresh detection on next call.
// Useful when hardware configuration may have changed (e.g., driver update).
func ClearGPUCache() {
	gpuCacheMu.Lock()
	gpuCache = nil
	gpuCacheTime = time.Time{}
	gpuCacheMu.Unlock()
	clearAdapterMemoryCache()
}

// NVIDIA DETECTION

// detectNvidia detects NVIDIA GPUs using nvidia-smi.
func detectNvidia() *GpuInfo {
	return detectNvidiaWithContext(context.Background())
}

// detectNvidiaWithContext detects NVIDIA GPUs with context support.
// CANCELLATION: Context enables timeout and cancellation
func detectNvidiaWithContext(ctx context.Context) *GpuInfo {
	// Try nvidia-smi command locations in order
	paths := getNvidiaSmiPaths()

	var output []byte
	var err error

	for _, path := range paths {
		cmd := exec.CommandContext(ctx, path,
			"--query-gpu=name,memory.total,driver_version",
			"--format=csv,noheader,nounits")
		output, err = cmd.Output()
		if err == nil {
			break
		}
		// Check for context cancellation
		select {
		case <-ctx.Done():
			return nil
		default:
		}
	}

	if err != nil || len(output) == 0 {
		return nil
	}

	// Parse output
	stdout := strings.TrimSpace(string(output))
	line := strings.Split(stdout, "\n")[0]
	line = strings.TrimSpace(line)

	// nvidia-smi outputs CSV with ", " as delimiter
	parts := strings.Split(line, ", ")
	if len(parts) < 3 {
		return nil
	}

	name := "NVIDIA " + strings.TrimSpace(parts[0])

	// Memory is in MiB, convert to GB
	vramMB, err := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
	if err != nil {
		return nil
	}
	vramGB := uint32(vramMB/1024.0 + 0.5) // Round

	driver := strings.TrimSpace(parts[2])

	return &GpuInfo{
		Name:       name,
		VramGB:     vramGB,
		VramSource: VramSourceNvidiaSMI,
		Driver:     driver,
		Type:       GpuTypeNvidia,
	}
}

// getNvidiaSmiPaths returns possible paths for nvidia-smi based on OS.
func getNvidiaSmiPaths() []string {
	if runtime.GOOS == "windows" {
		return []string{
			"nvidia-smi",
			`C:\Windows\System32\nvidia-smi.exe`,
			`C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe`,
		}
	}
	return []string{"nvidia-smi"}
}

// AMD DETECTION

// detectAmd detects AMD GPUs.
func detectAmd() *GpuInfo {
	return detectAmdWithContext(context.Background())
}

// detectAmdWithContext detects AMD GPUs with context support.
// CANCELLATION: Context enables timeout and cancellation
func detectAmdWithContext(ctx context.Context) *GpuInfo {
	if runtime.GOOS == "windows" {
		return detectAmdWindowsWithContext(ctx)
	}
	return detectAmdLinuxWithContext(ctx)
}

// detectAmdLinux detects AMD GPUs using rocm-smi on Linux.
func detectAmdLinux() *GpuInfo {
	return detectAmdLinuxWithContext(context.Background())
}

// detectAmdLinuxWithContext detects AMD GPUs using rocm-smi with context support.
// CANCELLATION: Context enables timeout and cancellation
func detectAmdLinuxWithContext(ctx context.Context) *GpuInfo {
	cmd := exec.CommandContext(ctx, "rocm-smi", "--showproductname", "--showmeminfo", "vram")
	output, err := cmd.Output()
	if err != nil {
		return nil
	}

	stdout := string(output)

	// Parse GPU name
	name := "AMD GPU"
	for _, line := range strings.Split(stdout, "\n") {
		if strings.Contains(line, "Card series:") || strings.Contains(line, "GPU") {
			parts := strings.SplitN(line, ":", 2)
			if len(parts) > 1 {
				name = "AMD " + strings.TrimSpace(parts[1])
				break
			}
		}
	}

	// Parse VRAM using pre-compiled amdNumericRegex (defined in amd.go)
	// P0-134 tagged the 8 as a guess. P0-163 DELETES it: a tagged guess still
	// satisfies every `VramGB > 0` gate in the tree. No line parses, no number.
	vramGB := uint32(0)
	vramSource := VramSourceProbeFailed
	for _, line := range strings.Split(stdout, "\n") {
		if strings.Contains(line, "Total Memory") || strings.Contains(line, "VRAM Total") {
			// Extract numeric value using pre-compiled regex
			matches := amdNumericRegex.FindStringSubmatch(line)
			if len(matches) > 1 {
				val, err := strconv.ParseUint(matches[1], 10, 64)
				if err == nil {
					if val > 1_000_000_000 {
						// Bytes to GB
						vramGB = uint32(val / 1_073_741_824)
					} else if val > 1_000_000 {
						// MB to GB
						vramGB = uint32(val / 1024)
					} else {
						// Already in GB
						vramGB = uint32(val)
					}
					vramSource = VramSourceRocmSMI
				}
			}
			break
		}
	}

	// Try to get driver version
	driver := ""
	cmd = exec.CommandContext(ctx, "rocm-smi", "--showdriverversion")
	if output, err := cmd.Output(); err == nil {
		for _, line := range strings.Split(string(output), "\n") {
			if strings.Contains(line, "Driver version") {
				parts := strings.SplitN(line, ":", 2)
				if len(parts) > 1 {
					driver = strings.TrimSpace(parts[1])
				}
				break
			}
		}
	}

	return &GpuInfo{
		Name:       name,
		VramGB:     vramGB,
		VramSource: vramSource,
		Driver:     driver,
		Type:       GpuTypeAmd,
	}
}

// detectAmdWindows detects AMD GPUs on Windows using WMI and registry.
func detectAmdWindows() *GpuInfo {
	return detectAmdWindowsWithContext(context.Background())
}

// amdWindowsProbe is everything the single PowerShell spawn returns.
//
// RegistryGB and WmiGB are 0 when that source had nothing to say; the caller
// decides which wins. Separate fields rather than one resolved number, because
// WHICH source answered is the provenance that travels with the figure.
type amdWindowsProbe struct {
	Name       string
	Driver     string
	RegistryGB uint32
	WmiGB      uint32
}

// amdWmiSaturationGB is the value every card of this size or larger reports
// through Win32_VideoController.AdapterRAM, whose uint32 tops out at
// 4,293,918,720 bytes. At or above it, WMI has told us nothing.
const amdWmiSaturationGB uint32 = 4

// parseAmdWindowsProbe reads the key=value block emitted by amdWindowsProbeScript.
//
// Split out from the exec so it is testable without a Windows box or a shell —
// the detection bug this file exists for was never in the parsing, but a parser
// that only runs on one developer's machine is a parser nobody checks.
func parseAmdWindowsProbe(out string) amdWindowsProbe {
	var p amdWindowsProbe
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		value = strings.TrimSpace(value)
		switch strings.TrimSpace(key) {
		case "name":
			p.Name = value
		case "driver":
			p.Driver = value
		case "registry_gb":
			if v, err := strconv.ParseUint(value, 10, 32); err == nil {
				p.RegistryGB = uint32(v)
			}
		case "wmi_gb":
			if v, err := strconv.ParseUint(value, 10, 32); err == nil {
				p.WmiGB = uint32(v)
			}
		}
	}
	return p
}

// amdWindowsProbeScript asks for the adapter name, the driver version, the
// registry VRAM and the WMI VRAM in ONE process.
//
// P0-163: it used to be four. `detectAmdWindows` spawned PowerShell for the
// name, again for the registry, again for WMI, and again for the driver
// version, all inside one 10-second budget shared with the NVIDIA probe that
// runs first. A cold PowerShell start is 1–3 seconds on a machine that is
// simultaneously loading a 7 GB model, so four of them overran the budget, the
// whole detection returned CPU-only, and the wrong answer was then cached. The
// fix that matters is not a longer timeout — it is not spending the budget four
// times over on process startup for data one process can return.
const amdWindowsProbeScript = `
$ErrorActionPreference = 'SilentlyContinue'
$name = ''
$driver = ''
$wmiGB = 0
$gpu = Get-CimInstance Win32_VideoController | Where-Object { $_.Name -like '*AMD*' -or $_.Name -like '*Radeon*' } | Select-Object -First 1
if ($gpu) {
    $name = $gpu.Name
    $driver = $gpu.DriverVersion
    if ($gpu.AdapterRAM) { $wmiGB = [Math]::Round($gpu.AdapterRAM / 1GB, 0) }
}
$regGB = 0
$paths = @(
    "HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0000",
    "HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0001",
    "HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0002"
)
foreach ($path in $paths) {
    if (Test-Path $path) {
        $desc = (Get-ItemProperty -Path $path -Name "DriverDesc").DriverDesc
        if ($desc -like "*AMD*" -or $desc -like "*Radeon*") {
            $mem = (Get-ItemProperty -Path $path -Name "HardwareInformation.qwMemorySize")."HardwareInformation.qwMemorySize"
            if ($mem) { $regGB = [Math]::Round($mem / 1GB, 0); break }
        }
    }
}
Write-Output ("name=" + $name)
Write-Output ("driver=" + $driver)
Write-Output ("registry_gb=" + $regGB)
Write-Output ("wmi_gb=" + $wmiGB)
`

// detectAmdWindowsWithContext detects AMD GPUs on Windows with context support.
// CANCELLATION: Context enables timeout and cancellation
func detectAmdWindowsWithContext(ctx context.Context) *GpuInfo {
	cmd := exec.CommandContext(ctx, "powershell", "-NoProfile", "-NonInteractive", "-Command", amdWindowsProbeScript)
	output, err := cmd.Output()
	if err != nil {
		return nil
	}

	probe := parseAmdWindowsProbe(string(output))
	if probe.Name == "" {
		return nil
	}

	vramGB, vramSource := resolveAmdWindowsVram(probe)

	return &GpuInfo{
		Name:       probe.Name,
		VramGB:     vramGB,
		VramSource: vramSource,
		Driver:     probe.Driver,
		Type:       GpuTypeAmd,
	}
}

// resolveAmdWindowsVram decides which of the probe's sources wins, and whether
// any of them counts as a measurement.
//
// SEPARATED FROM THE EXEC so the precedence rules are testable without a
// Windows box, an AMD card, or a PowerShell spawn. Every defect this function
// encodes was a precedence rule nobody could execute in a test.
func resolveAmdWindowsVram(probe amdWindowsProbe) (uint32, VramSource) {
	// Registry first: HardwareInformation.qwMemorySize is 64-bit and survives
	// cards over 4 GB. WMI's AdapterRAM is a uint32 that saturates at
	// 4,293,918,720 bytes, so it under-reports every modern card.
	vramGB := probe.RegistryGB
	vramSource := VramSourceWindowsRegistry
	if vramGB == 0 {
		vramGB = probe.WmiGB
		vramSource = VramSourceWindowsWMI
	}
	if vramGB == 0 {
		vramGB = inferAmdVramFromModel(probe.Name)
		vramSource = VramSourceModelTable
	}

	// Validate - if WMI returned 4GB or less for a high-end GPU, it's likely wrong
	if vramGB > 0 && vramGB <= 4 {
		if inferred := inferAmdVramFromModel(probe.Name); inferred > vramGB {
			return inferred, VramSourceModelTable
		}
	}

	// A SATURATED WMI READING IS NOT A READING.
	//
	// P0-163 audit of the other provenance values: Win32_VideoController's
	// AdapterRAM is a uint32 and tops out at 4,293,918,720 bytes, which rounds
	// to exactly 4 GB. Every card of 4 GB or more reports that same 4, so a WMI
	// 4 carries no information about anything above it — and VramSource.Known()
	// said true, which would have let the Elite pool enable on a 4096 MB budget
	// for a 24 GB card. The branch above rescues the case where the SKU is in
	// the model table; this one covers the SKU that is not. Smaller WMI figures
	// are left alone: a genuine 2 GB card really does report 2.
	if vramSource == VramSourceWindowsWMI && vramGB >= amdWmiSaturationGB {
		return 0, VramSourceProbeFailed
	}

	// NO DEFAULT FALLBACK.
	//
	// P0-134 left an 8 here "as a last-resort budget so callers that need SOME
	// figure still get one", tagged as a guess. P0-163 is what that cost: the
	// caller that needed SOME figure was the Elite pool gate, which asks
	// `VramGB > 0` and never looked at the tag. A last-resort budget is a
	// fabricated measurement with a disclaimer nobody reads. Unknown is 0.
	if vramGB == 0 {
		return 0, VramSourceProbeFailed
	}

	return vramGB, vramSource
}

// inferAmdVramFromModel infers VRAM size from AMD GPU model name.
func inferAmdVramFromModel(gpuName string) uint32 {
	name := strings.ToLower(gpuName)

	// RX 9000 series (RDNA 4) - 2025
	if strings.Contains(name, "9070 xt") {
		return 16
	} else if strings.Contains(name, "9070") {
		return 12
	}

	// RX 7000 series (RDNA 3)
	if strings.Contains(name, "7900 xtx") {
		return 24
	} else if strings.Contains(name, "7900 xt") || strings.Contains(name, "7900 gre") {
		return 20
	} else if strings.Contains(name, "7800 xt") {
		return 16
	} else if strings.Contains(name, "7700 xt") {
		return 12
	} else if strings.Contains(name, "7600 xt") {
		return 16
	} else if strings.Contains(name, "7600") {
		return 8
	}

	// Pro series (Workstation)
	if strings.Contains(name, "pro w7900") {
		return 48
	} else if strings.Contains(name, "pro w7800") {
		return 32
	} else if strings.Contains(name, "pro w7700") {
		return 16
	} else if strings.Contains(name, "pro w6800") {
		return 32
	}

	// RX 6000 series (RDNA 2)
	if strings.Contains(name, "6950 xt") || strings.Contains(name, "6900 xt") ||
		strings.Contains(name, "6800 xt") || strings.Contains(name, "6800") {
		return 16
	} else if strings.Contains(name, "6750 xt") || strings.Contains(name, "6700 xt") {
		return 12
	} else if strings.Contains(name, "6700") || strings.Contains(name, "6650 xt") {
		return 10
	} else if strings.Contains(name, "6600 xt") || strings.Contains(name, "6600") {
		return 8
	} else if strings.Contains(name, "6500 xt") || strings.Contains(name, "6400") {
		return 4
	}

	// RX 5000 series (RDNA 1)
	if strings.Contains(name, "5700 xt") || strings.Contains(name, "5700") {
		return 8
	} else if strings.Contains(name, "5600 xt") || strings.Contains(name, "5600") {
		return 6
	} else if strings.Contains(name, "5500 xt") {
		return 8
	}

	// Radeon VII / Vega
	if strings.Contains(name, "radeon vii") || strings.Contains(name, "radeon 7") {
		return 16
	}
	if strings.Contains(name, "vega 64") || strings.Contains(name, "vega 56") {
		return 8
	}

	return 0
}

// APPLE SILICON DETECTION

// DetectAppleSilicon detects Apple Silicon GPU on macOS.
//
// Uses system_profiler to detect Apple Silicon chips and their unified memory.
// Returns nil if not on macOS or no Apple Silicon is detected.
func DetectAppleSilicon() *GpuInfo {
	return DetectAppleSiliconWithContext(context.Background())
}

// DetectAppleSiliconWithContext detects Apple Silicon GPU with context support.
// CANCELLATION: Context enables timeout and cancellation
func DetectAppleSiliconWithContext(ctx context.Context) *GpuInfo {
	if runtime.GOOS != "darwin" {
		return nil
	}

	cmd := exec.CommandContext(ctx, "system_profiler", "SPDisplaysDataType", "-json")
	output, err := cmd.Output()
	if err != nil {
		return nil
	}

	stdout := string(output)

	// Check if it's Apple Silicon
	if !strings.Contains(stdout, "Apple") {
		return nil
	}

	// Parse chip name
	name := "Apple Silicon"
	chipNames := []string{
		"M4 Ultra", "M4 Max", "M4 Pro", "M4",
		"M3 Ultra", "M3 Max", "M3 Pro", "M3",
		"M2 Ultra", "M2 Max", "M2 Pro", "M2",
		"M1 Ultra", "M1 Max", "M1 Pro", "M1",
	}
	for _, chip := range chipNames {
		if strings.Contains(stdout, chip) {
			name = "Apple " + chip
			break
		}
	}

	// Get unified memory using sysctl. No default: if sysctl does not answer we
	// do not know how much unified memory this Mac has (P0-163).
	vramGB := uint32(0)
	vramSource := VramSourceProbeFailed
	cmd = exec.CommandContext(ctx, "sysctl", "-n", "hw.memsize")
	if output, err := cmd.Output(); err == nil {
		if bytes, err := strconv.ParseUint(strings.TrimSpace(string(output)), 10, 64); err == nil {
			// Apple Silicon can use up to ~75% of unified memory for GPU
			// Report the full memory as it's shared
			vramGB = uint32(bytes / 1_073_741_824)
			vramSource = VramSourceSystemRAM
		}
	}

	// Get macOS version as "driver"
	driver := ""
	cmd = exec.CommandContext(ctx, "sw_vers", "-productVersion")
	if output, err := cmd.Output(); err == nil {
		driver = "macOS " + strings.TrimSpace(string(output))
	}

	return &GpuInfo{
		Name:       name,
		VramGB:     vramGB,
		VramSource: vramSource,
		Driver:     driver,
		Type:       GpuTypeAppleSilicon,
	}
}

// INTEL ARC DETECTION

// detectIntelArc detects Intel Arc GPUs.
func detectIntelArc() *GpuInfo {
	return detectIntelArcWithContext(context.Background())
}

// detectIntelArcWithContext detects Intel Arc GPUs with context support.
// CANCELLATION: Context enables timeout and cancellation
func detectIntelArcWithContext(ctx context.Context) *GpuInfo {
	cmd := exec.CommandContext(ctx, "intel_gpu_top", "-L")
	output, err := cmd.Output()
	if err != nil {
		return nil
	}

	stdout := strings.ToLower(string(output))

	// Check if it's an Arc GPU (discrete)
	if !strings.Contains(stdout, "arc") {
		return nil
	}

	// Parse GPU name and estimate VRAM. An Arc SKU we do not have in the table
	// gets no number rather than a plausible one (P0-163).
	name := "Intel Arc"
	vramGB := uint32(0)
	vramSource := VramSourceProbeFailed

	if strings.Contains(stdout, "a770") {
		name = "Intel Arc A770"
		vramGB = 16
		vramSource = VramSourceModelTable
	} else if strings.Contains(stdout, "a750") {
		name = "Intel Arc A750"
		vramGB = 8
		vramSource = VramSourceModelTable
	} else if strings.Contains(stdout, "a580") {
		name = "Intel Arc A580"
		vramGB = 8
		vramSource = VramSourceModelTable
	} else if strings.Contains(stdout, "a380") {
		name = "Intel Arc A380"
		vramGB = 6
		vramSource = VramSourceModelTable
	} else if strings.Contains(stdout, "a310") {
		name = "Intel Arc A310"
		vramGB = 4
		vramSource = VramSourceModelTable
	}

	return &GpuInfo{
		Name:       name,
		VramGB:     vramGB,
		VramSource: vramSource,
		Type:       GpuTypeIntel,
	}
}

// CPU FALLBACK

// systemRAMProbe measures the CPU-inference memory budget, in GB.
//
// A PACKAGE VARIABLE BECAUSE IT IS THE ONLY WAY TO FORCE THE FAILING BRANCH.
// The branch this seam exists to test is "the probe ran and returned nothing",
// which on Windows means a PowerShell spawn that did not answer and on Linux
// means /proc/meminfo was unreadable. Neither is producible on a healthy test
// machine, and the untestable branch is precisely where the fabricated 4 lived
// for as long as it did. Tests replace this; production never does.
var systemRAMProbe = measureSystemRAMBudgetGB

// systemRAMBudgetGB calls the current probe.
func systemRAMBudgetGB(ctx context.Context) uint32 {
	return systemRAMProbe(ctx)
}

// measureSystemRAMBudgetGB returns half of installed system memory in GB, or 0
// if it could not be read. Half, because CPU inference shares the machine.
func measureSystemRAMBudgetGB(ctx context.Context) uint32 {
	vramGB := uint32(0)
	switch runtime.GOOS {
	case "darwin":
		cmd := exec.CommandContext(ctx, "sysctl", "-n", "hw.memsize")
		if output, err := cmd.Output(); err == nil {
			if bytes, err := strconv.ParseUint(strings.TrimSpace(string(output)), 10, 64); err == nil {
				// Use 50% of system RAM as "available" for CPU inference
				vramGB = uint32(bytes / 1_073_741_824 / 2)
			}
		}
	case "linux":
		if data, err := os.ReadFile("/proc/meminfo"); err == nil {
			for _, line := range strings.Split(string(data), "\n") {
				if strings.HasPrefix(line, "MemTotal:") {
					parts := strings.Fields(line)
					if len(parts) >= 2 {
						if kb, err := strconv.ParseUint(parts[1], 10, 64); err == nil {
							// Convert KB to GB, use 50%
							vramGB = uint32(kb / 1024 / 1024 / 2)
						}
					}
					break
				}
			}
		}
	case "windows":
		cmd := exec.CommandContext(ctx, "powershell", "-NoProfile", "-Command",
			`[Math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB / 2, 0)`)
		if output, err := cmd.Output(); err == nil {
			if val, err := strconv.ParseUint(strings.TrimSpace(string(output)), 10, 32); err == nil {
				vramGB = uint32(val)
			}
		}
	}
	return vramGB
}

// GetCPUInfo returns GpuInfo for CPU-only mode.
// Estimates "VRAM" based on system RAM.
func GetCPUInfo() *GpuInfo {
	return GetCPUInfoWithContext(context.Background())
}

// GetCPUInfoWithContext returns GpuInfo for CPU-only mode with context support.
// CANCELLATION: Context enables timeout and cancellation
func GetCPUInfoWithContext(ctx context.Context) *GpuInfo {
	vramGB := systemRAMBudgetGB(ctx)
	// P0-163, the row this whole change exists for. This used to read:
	//
	//	if vramGB == 0 { vramGB = 4; vramSource = VramSourceFallbackGuess }
	//
	// The 4 was invented when the system-RAM probe failed, and cmd/serve gated
	// Elite mode on `gpuInfo.VramGB > 0` — so the invented 4 turned the pool ON
	// with a 4096 MB budget and logged "detected CPU Only (4 GB VRAM) — Elite
	// mode ENABLED" on a machine with a 16 GB GPU. Worse, it made the `else`
	// branch of that gate unreachable: the CPU path could not return 0, so the
	// "GPU detection unavailable" arm was dead code written for a real
	// condition. Deleting the 4 is what makes that branch reachable.
	vramSource := VramSourceSystemRAM
	if vramGB == 0 {
		vramSource = VramSourceProbeFailed
	}

	return &GpuInfo{
		Name:       "CPU Only",
		VramGB:     vramGB,
		VramSource: vramSource,
		Type:       GpuTypeCPU,
	}
}

// GPU STATUS REPORT

// GPUStatusReport contains comprehensive GPU status information.
type GPUStatusReport struct {
	// GPU is the detected GPU information
	GPU *GpuInfo
	// MemoryUsed in MB. Meaningless unless MemoryUsageKnown — a zero here is
	// "nothing measured this", not "the card is empty". P0-233.
	MemoryUsed int
	// MemoryTotal in MB
	MemoryTotal int
	// MemoryPercent is the percentage of VRAM used (0-100). Same rule as
	// MemoryUsed: read MemoryUsageKnown first.
	MemoryPercent float64
	// MemoryUsageKnown reports whether an instrument produced MemoryUsed and
	// MemoryPercent on this machine.
	//
	// P0-233: before this field, AMD and every "default" GPU type fell through
	// to a branch that set MemoryTotal and left MemoryUsed at its zero value,
	// and two endpoints serialized that zero as `memory_used_mb: 0,
	// memory_percent: 0`. An AMD owner was told their card was empty with the
	// same confidence an NVIDIA owner is told a real figure. The provenance
	// rule VramSource established for CAPACITY now also covers USAGE.
	MemoryUsageKnown bool
	// MemoryUsageSource names the instrument behind MemoryUsed, or is empty.
	MemoryUsageSource VramSource
	// IsAvailable indicates if GPU acceleration is available
	IsAvailable bool
	// Warnings contains any issues detected with GPU setup
	Warnings []string
}

// GetGPUStatusReport returns a comprehensive GPU status report.
func GetGPUStatusReport() GPUStatusReport {
	gpu, _ := DetectGPUCached()
	if gpu == nil {
		gpu = GetCPUInfo()
	}

	report := GPUStatusReport{
		GPU:         gpu,
		IsAvailable: gpu.Type != GpuTypeCPU,
		Warnings:    make([]string, 0),
	}

	report.MemoryUsed, report.MemoryTotal, report.MemoryPercent,
		report.MemoryUsageSource, report.MemoryUsageKnown = gpuMemoryStatus(context.Background(), gpu)

	// Check for issues
	report.Warnings = append(report.Warnings, DiagnoseCPUFallback()...)

	// Check VRAM usage. P0-233: this warning was unreachable on AMD because
	// MemoryPercent was never populated there.
	if w, ok := vramNearlyFullWarning(report.MemoryUsageKnown, report.MemoryPercent); ok {
		report.Warnings = append(report.Warnings, w)
	}

	return report
}

// gpuMemoryStatus reads VRAM usage for one GPU.
//
// P0-233: every arm either produces a MEASURED usage figure and names the
// instrument that produced it, or returns known=false. The AMD arm used to
// read `report.MemoryTotal = int(gpu.VramGB * 1024)` under the comment "AMD
// memory usage is harder to get reliably", and two endpoints then serialized
// the untouched zero-valued MemoryUsed as `memory_used_mb: 0` — a confident
// claim that the card was empty, from a branch that measured nothing.
//
// totalMB may be present while known is false: capacity and usage are separate
// questions and this product can answer the first on machines where it cannot
// answer the second. The reverse never happens — a usage reading always brings
// its own commensurable total, because a percentage of two different
// instruments' numbers is not a measurement.
func gpuMemoryStatus(ctx context.Context, gpu *GpuInfo) (usedMB, totalMB int, percent float64, source VramSource, known bool) {
	if gpu == nil {
		return 0, 0, 0, VramSourceUnset, false
	}

	switch gpu.Type {
	case GpuTypeNvidia:
		if usage := nvidiaMemoryUsageProbe(); usage != nil && usage.TotalMB > 0 {
			return usage.UsedMB, usage.TotalMB,
				float64(usage.UsedMB) / float64(usage.TotalMB) * 100,
				VramSourceNvidiaSMI, true
		}
	default:
		// The adapter-memory instrument (Windows PDH `GPU Adapter Memory`
		// keyed by DXGI LUID; rocm-smi on Linux) is vendor-neutral, so this
		// arm serves AMD, Intel and anything else detect.go can name.
		if r, err := ReadAdapterMemory(ctx, gpu.Name); err == nil && r != nil {
			return int(r.UsedBytes / (1024 * 1024)),
				int(r.TotalBytes / (1024 * 1024)),
				r.UsagePercent(), r.Source, true
		}
	}

	// Capacity only. gpu.VramGB carries a figure only when VramKnown(), so
	// this is still a reading — but it is rounded to whole GB and comes from a
	// different instrument, so it is never paired with a usage percentage.
	if gpu.VramKnown() {
		return 0, int(gpu.VramGB) * 1024, 0, VramSourceUnset, false
	}
	return 0, 0, 0, VramSourceUnset, false
}

// nvidiaMemoryUsageProbe is indirected so tests can exercise the NVIDIA arm
// without an NVIDIA card.
var nvidiaMemoryUsageProbe = getNvidiaMemoryUsage

// vramNearlyFullWarning returns the "VRAM nearly full" alert, and whether it
// applies.
//
// P0-233: the guard on `known` is the whole point. Without it an unmeasurable
// machine reports percent 0, which is below the threshold, so the product
// issues a permanent silent all-clear for a condition it never looked at —
// and that silence is indistinguishable from a healthy card.
func vramNearlyFullWarning(known bool, percent float64) (string, bool) {
	if !known || percent <= 90 {
		return "", false
	}
	return fmt.Sprintf("VRAM is nearly full (%.1f%% used) - may cause slowdowns", percent), true
}

// GpuMemoryUsage contains real-time GPU memory usage.
type GpuMemoryUsage struct {
	TotalMB        int
	UsedMB         int
	FreeMB         int
	GPUUtilization int // 0-100
}

// getNvidiaMemoryUsage gets real-time VRAM usage from nvidia-smi.
func getNvidiaMemoryUsage() *GpuMemoryUsage {
	paths := getNvidiaSmiPaths()

	var output []byte
	var err error

	for _, path := range paths {
		cmd := exec.Command(path,
			"--query-gpu=memory.total,memory.used,memory.free,utilization.gpu",
			"--format=csv,noheader,nounits")
		output, err = cmd.Output()
		if err == nil {
			break
		}
	}

	if err != nil {
		return nil
	}

	line := strings.TrimSpace(string(output))
	line = strings.Split(line, "\n")[0]
	parts := strings.Split(line, ", ")

	if len(parts) < 3 {
		return nil
	}

	total, err := strconv.Atoi(strings.TrimSpace(parts[0]))
	if err != nil {
		total = 0
	}
	used, err := strconv.Atoi(strings.TrimSpace(parts[1]))
	if err != nil {
		used = 0
	}
	free, err := strconv.Atoi(strings.TrimSpace(parts[2]))
	if err != nil {
		free = 0
	}
	util := 0
	if len(parts) > 3 {
		util, err = strconv.Atoi(strings.TrimSpace(parts[3]))
		if err != nil {
			util = 0
		}
	}

	return &GpuMemoryUsage{
		TotalMB:        total,
		UsedMB:         used,
		FreeMB:         free,
		GPUUtilization: util,
	}
}

// CPU FALLBACK DIAGNOSIS

// DiagnoseCPUFallback returns reasons why GPU might not be detected.
// Checks for common issues that cause CPU fallback.
func DiagnoseCPUFallback() []string {
	warnings := make([]string, 0)

	gpu, _ := DetectGPUCached()
	if gpu != nil && gpu.Type != GpuTypeCPU {
		// GPU is detected, no fallback
		return warnings
	}

	// Check for NVIDIA
	if !checkNvidiaSmiAvailable() {
		// Check if NVIDIA driver might be installed but nvidia-smi not in PATH
		if runtime.GOOS == "windows" {
			nvidiaDriverPath := `C:\Windows\System32\nvidia-smi.exe`
			if _, err := os.Stat(nvidiaDriverPath); os.IsNotExist(err) {
				warnings = append(warnings, "NVIDIA: nvidia-smi not found - NVIDIA drivers may not be installed")
			} else {
				warnings = append(warnings, "NVIDIA: nvidia-smi found but not in PATH")
			}
		} else {
			warnings = append(warnings, "NVIDIA: nvidia-smi not in PATH - NVIDIA drivers may not be installed")
		}
	}

	// Check for AMD/ROCm
	//
	// FINISH.md P0-448 / P0-194. These two warnings are not log lines: they are
	// `report.Warnings`, which ships as the `warnings` key of
	// GET /v1/system/hardware AND of the Ollama-status payload, so both are
	// read by the renderer. They said "run 'amdgpu-install --usecase=rocm'"
	// and "download from AMD developer portal" -- a shell command and a
	// website, on a screen.
	//
	// RIGRUN WILL NOT INSTALL GPU DRIVERS, and this is the clearest "no" in
	// the whole dependency question. Vendor driver stacks are the one class of
	// software on this list that can leave a machine with no display if an
	// install goes wrong, and an application does not get to take that risk on
	// somebody's behalf without them going to the vendor deliberately. So the
	// warning states the READING and its CONSEQUENCE and stops -- which is all
	// a warning was ever for.
	if runtime.GOOS == "linux" {
		if !checkRocmInstalled() {
			warnings = append(warnings, "AMD: no ROCm runtime found, so an AMD GPU cannot be used for acceleration here")
		}
	} else if runtime.GOOS == "windows" {
		if !checkHipInstalled() {
			warnings = append(warnings, "AMD: no HIP SDK found, so an AMD GPU cannot be used for acceleration here")
		}
	}

	// Check for Intel Arc
	if runtime.GOOS == "linux" {
		if _, err := exec.LookPath("intel_gpu_top"); err != nil {
			warnings = append(warnings, "Intel: intel_gpu_top not found - Intel GPU tools may not be installed")
		}
	}

	if len(warnings) == 0 {
		warnings = append(warnings, "No GPU detected - ensure GPU drivers are properly installed")
	}

	return warnings
}

// checkNvidiaSmiAvailable checks if nvidia-smi is available and working.
func checkNvidiaSmiAvailable() bool {
	paths := getNvidiaSmiPaths()
	for _, path := range paths {
		cmd := exec.Command(path, "--version")
		if err := cmd.Run(); err == nil {
			return true
		}
	}
	return false
}

// checkRocmInstalled checks if ROCm is installed on Linux.
func checkRocmInstalled() bool {
	// Check for rocm-smi
	if _, err := exec.LookPath("rocm-smi"); err == nil {
		return true
	}
	// Check for ROCm directory
	if _, err := os.Stat("/opt/rocm"); err == nil {
		return true
	}
	return false
}

// checkHipInstalled checks if HIP SDK is installed on Windows.
func checkHipInstalled() bool {
	// Check HIP_PATH environment variable
	if hipPath := os.Getenv("HIP_PATH"); hipPath != "" {
		if _, err := os.Stat(hipPath); err == nil {
			return true
		}
	}
	// Check common installation paths
	hipPaths := []string{
		`C:\Program Files\AMD\ROCm`,
		`C:\Program Files\AMD\HIP SDK`,
	}
	for _, path := range hipPaths {
		if _, err := os.Stat(path); err == nil {
			return true
		}
	}
	return false
}

// OLLAMA INTEGRATION

// OllamaLoadedModel represents a model loaded in Ollama.
type OllamaLoadedModel struct {
	Name      string
	ID        string
	Size      string
	SizeBytes uint64
	Processor string
	Until     string
}

// GetOllamaLoadedModels retrieves models currently loaded in Ollama.
// Calls the Ollama API to get information about loaded models.
func GetOllamaLoadedModels() ([]string, error) {
	// Try using the API first (more reliable)
	models, err := getOllamaLoadedModelsFromAPI()
	if err == nil {
		return models, nil
	}

	// Fall back to CLI
	return getOllamaLoadedModelsFromCLI()
}

// getOllamaLoadedModelsFromAPI gets loaded models via Ollama HTTP API.
func getOllamaLoadedModelsFromAPI() ([]string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://127.0.0.1:11434/api/ps", nil)
	if err != nil {
		return nil, err
	}

	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("ollama API returned status %d", resp.StatusCode)
	}

	var result struct {
		Models []struct {
			Name string `json:"name"`
		} `json:"models"`
	}

	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, err
	}

	models := make([]string, len(result.Models))
	for i, m := range result.Models {
		models[i] = m.Name
	}

	return models, nil
}

// getOllamaLoadedModelsFromCLI gets loaded models via ollama ps command.
func getOllamaLoadedModelsFromCLI() ([]string, error) {
	cmd := exec.Command("ollama", "ps")
	output, err := cmd.Output()
	if err != nil {
		return nil, err
	}

	lines := strings.Split(string(output), "\n")
	models := make([]string, 0)

	// Skip header line
	for i := 1; i < len(lines); i++ {
		line := strings.TrimSpace(lines[i])
		if line == "" {
			continue
		}
		// First column is the model name
		parts := strings.Fields(line)
		if len(parts) > 0 {
			models = append(models, parts[0])
		}
	}

	return models, nil
}

// AMD ARCHITECTURE DETECTION

// AmdArchitecture represents AMD GPU architecture generation.
type AmdArchitecture int

const (
	AmdArchUnknown AmdArchitecture = iota
	AmdArchVega                    // Vega (gfx900/gfx906)
	AmdArchRdna1                   // RDNA 1 (RX 5000 series, gfx1010/gfx1011/gfx1012)
	AmdArchRdna2                   // RDNA 2 (RX 6000 series, gfx1030/gfx1031/gfx1032)
	AmdArchRdna3                   // RDNA 3 (RX 7000 series, gfx1100/gfx1101/gfx1102)
	AmdArchRdna4                   // RDNA 4 (RX 9000 series, gfx1200/gfx1201)
)

func (a AmdArchitecture) String() string {
	switch a {
	case AmdArchVega:
		return "Vega"
	case AmdArchRdna1:
		return "RDNA 1"
	case AmdArchRdna2:
		return "RDNA 2"
	case AmdArchRdna3:
		return "RDNA 3"
	case AmdArchRdna4:
		return "RDNA 4"
	default:
		return "Unknown"
	}
}

// DetectAmdArchitecture detects AMD GPU architecture from GPU name.
func DetectAmdArchitecture(gpuName string) AmdArchitecture {
	name := strings.ToLower(gpuName)

	// RDNA 4 (RX 9000 series)
	if strings.Contains(name, "9070") || strings.Contains(name, "9080") || strings.Contains(name, "9090") ||
		strings.Contains(name, "gfx1200") || strings.Contains(name, "gfx1201") {
		return AmdArchRdna4
	}

	// RDNA 3 (RX 7000 series)
	if strings.Contains(name, "7900") || strings.Contains(name, "7800") || strings.Contains(name, "7700") ||
		strings.Contains(name, "7600") || strings.Contains(name, "7500") ||
		strings.Contains(name, "gfx1100") || strings.Contains(name, "gfx1101") || strings.Contains(name, "gfx1102") {
		return AmdArchRdna3
	}

	// RDNA 2 (RX 6000 series)
	if strings.Contains(name, "6900") || strings.Contains(name, "6800") || strings.Contains(name, "6700") ||
		strings.Contains(name, "6600") || strings.Contains(name, "6500") || strings.Contains(name, "6400") ||
		strings.Contains(name, "gfx1030") || strings.Contains(name, "gfx1031") || strings.Contains(name, "gfx1032") {
		return AmdArchRdna2
	}

	// RDNA 1 (RX 5000 series)
	if strings.Contains(name, "5700") || strings.Contains(name, "5600") || strings.Contains(name, "5500") ||
		strings.Contains(name, "gfx1010") || strings.Contains(name, "gfx1011") || strings.Contains(name, "gfx1012") {
		return AmdArchRdna1
	}

	// Vega
	if strings.Contains(name, "vega") || strings.Contains(name, "radeon vii") ||
		strings.Contains(name, "gfx900") || strings.Contains(name, "gfx906") {
		return AmdArchVega
	}

	return AmdArchUnknown
}

// GetAmdSetupHint returns setup hints for AMD GPUs based on architecture.
func GetAmdSetupHint(gpuName string) string {
	arch := DetectAmdArchitecture(gpuName)

	switch arch {
	case AmdArchRdna4:
		// 54G / P3-780: P0-448 rewrote the RDNA 3/2 branch below and LEFT THIS
		// ONE, because homework-gate's envvar rule was case-sensitive on the
		// verb -- "Set OLLAMA_VULKAN=1" begins a sentence, so the capital S
		// made it invisible while its sibling two lines down was being fixed.
		// The gate holds this file at zero and reported clean over it for
		// every wave since.
		//
		// Same repair as the sibling: the reading is the useful half, the
		// imperative was not RigRun's to give. The env var is not named,
		// because RigRun starts Ollama itself and the honest fix is to pass
		// the variable when it does -- not to ask a person to export it.
		return "RDNA 4 GPU detected. Acceleration on this GPU comes from Vulkan rather than ROCm."
	case AmdArchRdna3, AmdArchRdna2:
		// P0-448: was "Ensure ROCm is installed for GPU acceleration." The
		// reading is the useful half; the imperative was not RigRun's to give.
		return "This GPU needs a ROCm runtime before it can be used for acceleration."
	case AmdArchRdna1, AmdArchVega:
		version := getHsaOverrideVersion(arch)
		if version != "" {
			return fmt.Sprintf("Try setting HSA_OVERRIDE_GFX_VERSION=%s for GPU support.", version)
		}
	}

	return ""
}

// getHsaOverrideVersion returns recommended HSA_OVERRIDE_GFX_VERSION for architecture.
func getHsaOverrideVersion(arch AmdArchitecture) string {
	switch arch {
	case AmdArchRdna4:
		return "11.0.0"
	case AmdArchRdna1:
		return "10.1.0"
	case AmdArchVega:
		return "9.0.0"
	default:
		return ""
	}
}

// HELPER FUNCTIONS

// CheckOllamaAvailable checks if Ollama CLI is available.
func CheckOllamaAvailable() bool {
	cmd := exec.Command("ollama", "--version")
	return cmd.Run() == nil
}

// CheckOllamaRunning checks if Ollama server is running.
func CheckOllamaRunning() bool {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	// Use explicit IPv4 address to avoid IPv6 resolution issues on Windows
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://127.0.0.1:11434", nil)
	if err != nil {
		return false
	}

	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()

	return resp.StatusCode == http.StatusOK
}

// GetNvidiaSmiPath returns the path to nvidia-smi if found.
func GetNvidiaSmiPath() string {
	paths := getNvidiaSmiPaths()
	for _, path := range paths {
		// Check if it's just a command name (will be found via PATH)
		if !filepath.IsAbs(path) {
			if foundPath, err := exec.LookPath(path); err == nil {
				return foundPath
			}
		} else {
			// It's an absolute path, check if file exists
			if _, err := os.Stat(path); err == nil {
				return path
			}
		}
	}
	return ""
}
