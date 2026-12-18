// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"os"
	"regexp"
	"strings"
	"testing"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-226 — the call sites, gated.
//
// WHAT THIS CAN AND CANNOT PROVE, stated up front because the distinction is
// the whole reason this file is shaped the way it is.
//
// The RULE is tested behaviourally, in internal/detect/modelfit_test.go: the
// per-row requirements, the 13x6 fit grid, the round trip at six card sizes,
// and a positive control that re-runs the historical pair and requires it to
// disagree. None of that needs hardware.
//
// The CALL SITES cannot be tested that way. `selectModelForQuery` calls
// `detect.DetectGPU()` directly — a package function with no seam — so there is
// no way to drive it at a simulated 48 GB without either real hardware or a
// refactor of a function a peer agent is editing this wave. So these are TEXT
// assertions over the call sites, and they are honest about being that: they
// prove the sites call the one rule and compute no cap of their own. They do
// not prove the whole path end to end. What remains unproven, precisely: that
// `DetectGPU` reports the VRAM a 48 GB card actually has.
// ---------------------------------------------------------------------------

func readServerGo(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("server.go")
	if err != nil {
		// Exit 2 territory: the gate could not read its own input. Fatal, not
		// a failed assertion, so nobody reads it as "the code is wrong".
		t.Fatalf("could not read server.go, so nothing below was checked: %v", err)
	}
	return string(b)
}

// executableLines strips whole-line comments, so a rule QUOTED in prose (all
// three files that carry this rule quote the 55% cap they replaced) is not
// mistaken for a rule still being applied.
func executableLines(src string) string {
	var b strings.Builder
	for _, line := range strings.Split(src, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		b.WriteString(line)
		b.WriteString("\n")
	}
	return b.String()
}

func TestAdmissionFilterUsesTheOneRule(t *testing.T) {
	src := readServerGo(t)

	start := strings.Index(src, "func selectModelForQuery(")
	if start < 0 {
		t.Fatal("selectModelForQuery not found in server.go; nothing was checked")
	}
	end := strings.Index(src[start:], "\n}\n")
	if end < 0 {
		t.Fatal("could not find the end of selectModelForQuery; nothing was checked")
	}
	body := src[start : start+end]

	// P0-237 widened this to the digest-keyed form so Auto mode admits on this
	// machine's own /api/ps reading where it has one. Still ONE rule:
	// ModelFitsVRAMForBlob and ModelFitsVRAM share RequiredVRAMBytesForBlob,
	// and the tag-only pair are thin wrappers over it.
	if !strings.Contains(body, "detect.ModelFitsVRAMForBlob(m.Name, m.Digest, m.Size, vramBytes)") {
		t.Error("selectModelForQuery no longer asks detect's fit rule — Auto mode has its own again, which is P0-226")
	}
	if strings.Contains(body, "detect.ModelFitsVRAM(") {
		t.Error("Auto mode dropped the digest; it can now refuse a model the model-list endpoint " +
			"says fits, on the same machine, from the same blob")
	}
	// The `known` return must be honoured. A site that drops it collapses
	// "could not tell" into "does not fit", which is P0-163's defect.
	if !strings.Contains(body, "known && !fits") {
		t.Error("selectModelForQuery does not honour the `known` return; an unanswerable question is being read as a refusal")
	}
}

func TestNoCallSiteComputesItsOwnVRAMCap(t *testing.T) {
	src := executableLines(readServerGo(t))

	// The historical cap, in the form it actually had. Prose citations of it
	// survive in the comments above both call sites and are not matched.
	cap55 := regexp.MustCompile(`\*\s*55\s*/\s*100`)
	if loc := cap55.FindString(src); loc != "" {
		t.Errorf("a 55%%-of-VRAM cap is back in executable code: %q", loc)
	}
	if strings.Contains(src, "vramCapBytes") {
		t.Error("vramCapBytes is back; the admission filter is computing its own budget again")
	}

	// And the model list handler, which publishes `fits_vram`, must use the
	// same rule rather than a parameter count parsed out of the tag.
	//
	// P0-237 widened the call to carry the blob's DIGEST, so a machine that has
	// actually loaded the model answers from its own /api/ps reading instead of
	// from a footprint measured on somebody else's card. The rule is still one
	// rule -- ModelFitsVRAMForBlob delegates to RequiredVRAMBytesForBlob, of
	// which the tag-only RequiredVRAMBytes is now a thin wrapper -- so what this
	// gate protects is unchanged and the expression it matches is not.
	if !strings.Contains(src, "detect.ModelFitsVRAMForBlob(m.Name, m.Digest, m.Size, int64(availableVRAMMB)*1024*1024)") {
		t.Error("GET /v1/models/local no longer derives fits_vram from the one rule")
	}
	// No executable call may use the tag-only form. That entry point still
	// exists -- the TypeScript catalogues have no access to a local footprint
	// store and the transcription gate compares its answers -- but inside this
	// server every caller holds a real blob and must say which one.
	if strings.Contains(src, "detect.ModelFitsVRAM(") {
		t.Error("a call site dropped the digest; it is answering from the reference machine's " +
			"footprint for a blob this machine may have measured itself")
	}
	if strings.Contains(src, "detect.RequiredVRAMBytes(") {
		t.Error("a call site is asking for a requirement by tag alone")
	}
	if strings.Contains(src, "detect.WillModelFit(m.Name, availableVRAMMB)") {
		t.Error("GET /v1/models/local is estimating VRAM from the model name again")
	}

	// And the number it PUBLISHES must be the number it COMPARED. P0-134 was
	// a screen that rendered one figure and compared another; this endpoint had
	// the same shape one level up, publishing `vram_estimate_mb` from the
	// parameter-count estimator beside a `fits_vram` computed from something
	// else. The Settings tab renders both in one row.
	if !strings.Contains(src, "requiredBytes, vramProv := detect.RequiredVRAMBytesForBlob(m.Name, m.Digest, m.Size)") ||
		!strings.Contains(src, "vramEst := int(requiredBytes / (1024 * 1024))") {
		t.Error("vram_estimate_mb is no longer the quantity fits_vram is computed from")
	}

	// P0-237: the two calls must be asked about the SAME blob. Publishing a
	// requirement read from this machine's own measurement beside a verdict
	// computed from the reference table -- or the reverse -- is P0-134's shape
	// again, one argument over: one figure rendered, another compared.
	perBlob := regexp.MustCompile(`detect\.(RequiredVRAMBytesForBlob|ModelFitsVRAMForBlob)\(m\.Name, ([A-Za-z.]+),`)
	seen := map[string]bool{}
	for _, m := range perBlob.FindAllStringSubmatch(src, -1) {
		seen[m[2]] = true
	}
	if len(seen) != 1 || !seen["m.Digest"] {
		t.Errorf("the published requirement and the fit verdict are keyed differently: %v", seen)
	}
	if strings.Contains(src, "detect.EstimateModelVRAM(m.Name)") {
		t.Error("EstimateModelVRAM is back in the model list handler; it parses a parameter count out of the tag and never sees a byte of the model")
	}
}
