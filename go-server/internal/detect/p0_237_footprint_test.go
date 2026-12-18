// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package detect

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

// FINISH.md P0-237 — "Stop shipping other people's VRAM numbers."

func withDeviceForTest(t *testing.T, name string, vramGB uint32, ok bool) {
	t.Helper()
	prev := currentDevice
	currentDevice = func() (string, uint32, bool) { return name, vramGB, ok }
	t.Cleanup(func() { currentDevice = prev })
}

// withFreshStore points the store at an isolated home. hermetic_home_test.go
// already redirects HOME for this whole package (testhome.Isolate), so this
// only has to clear the process cache and the file.
func withFreshStore(t *testing.T) {
	t.Helper()
	ResetFootprintStoreForTest()
	if p, err := FootprintStorePath(); err == nil {
		_ = os.Remove(p)
	}
	t.Cleanup(func() {
		ResetFootprintStoreForTest()
		if p, err := FootprintStorePath(); err == nil {
			_ = os.Remove(p)
		}
	})
}

// TestRecordAndLookup_HealsABoundedRow is the row's promise: "the 8 currently
// bounded rows heal themselves on the machines that care."
//
// gemma4:31b has no entry in MeasuredFootprintBytes, so the shipped rule bounds
// it at download + 1 GiB overhead + 2.5 GiB reserve = 23,627,078,175 bytes
// (22.00 GiB), which is why it needs a 24 GB card. A machine that has actually
// loaded it knows better.
//
// REVERT CHECK: delete the `if digest != ""` block from
// RequiredVRAMBytesForBlob and this fails with
// "provenance = measured-on-reference-device, want measured-on-this-device".
func TestRecordAndLookup_HealsABoundedRow(t *testing.T) {
	withFreshStore(t)
	withDeviceForTest(t, "AMD Radeon RX 9070 XT", 16, true)

	const digest = "aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff6666aaaa7777bbbb8888"
	const tag = "gemma4:31b"

	bounded, prov := RequiredVRAMBytesForBlob(tag, "", CatalogueDownloadBytes(tag))
	if prov != FootprintBounded {
		t.Fatalf("premise moved: %s is no longer a bounded row (%s)", tag, prov)
	}

	// A real load, observed.
	if err := RecordFootprint(FootprintRecord{
		Digest:        digest,
		Tag:           tag,
		TotalBytes:    14_000_000_000,
		VRAMBytes:     14_000_000_000,
		ContextLength: 8192,
	}); err != nil {
		t.Fatalf("RecordFootprint: %v", err)
	}

	healed, prov := RequiredVRAMBytesForBlob(tag, digest, CatalogueDownloadBytes(tag))
	if prov != FootprintMeasuredHere {
		t.Errorf("provenance = %s, want %s", prov, FootprintMeasuredHere)
	}
	if healed != 14_000_000_000+DeviceReserveBytes {
		t.Errorf("required = %d, want %d", healed, 14_000_000_000+DeviceReserveBytes)
	}
	if healed >= bounded {
		t.Errorf("the measured requirement (%d) is not below the bound (%d) -- nothing healed", healed, bounded)
	}

	// And the verdict changes on a card the bound refused.
	card16 := VRAMBytesFromGB(16)
	if fits, known := ModelFitsVRAM(tag, CatalogueDownloadBytes(tag), card16); !known || fits {
		t.Fatalf("premise moved: the bound used to refuse %s on a 16 GiB card", tag)
	}
	fits, known, _ := ModelFitsVRAMForBlob(tag, digest, CatalogueDownloadBytes(tag), card16)
	if !known || !fits {
		t.Errorf("with a local reading of 14 GB the model still does not fit a 16 GiB card (fits=%v known=%v)", fits, known)
	}
}

// TestLookupFootprint_RefusesAReadingFromOtherSilicon is the row's core
// complaint made structural.
//
// "Nothing stops a future editor adding a row measured on different silicon, a
// different Ollama or a different quantisation and letting the two sit side by
// side as if commensurable." A record carries its device and is not consulted
// off it.
//
// REVERT CHECK: delete the DeviceName/DeviceVRAMGB comparison from
// LookupFootprint and this fails with "a reading taken on an
// NVIDIA GeForce RTX 4090 answered a question about an AMD Radeon RX 9070 XT".
func TestLookupFootprint_RefusesAReadingFromOtherSilicon(t *testing.T) {
	withFreshStore(t)

	const digest = "1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff"

	// Recorded on a 4090.
	withDeviceForTest(t, "NVIDIA GeForce RTX 4090", 24, true)
	if err := RecordFootprint(FootprintRecord{
		Digest: digest, Tag: "gemma4:31b", TotalBytes: 20_000_000_000, VRAMBytes: 20_000_000_000,
	}); err != nil {
		t.Fatalf("RecordFootprint: %v", err)
	}
	if _, ok := LookupFootprint(digest); !ok {
		t.Fatal("the recording device cannot read its own record")
	}

	// Asked on the RX 9070 XT.
	withDeviceForTest(t, "AMD Radeon RX 9070 XT", 16, true)
	if r, ok := LookupFootprint(digest); ok {
		t.Errorf("a reading taken on %s answered a question about an AMD Radeon RX 9070 XT", r.DeviceName)
	}
	// Same card name, different capacity — a 16 GB and a 24 GB part can share
	// a marketing name, and they are not the same device for this purpose.
	withDeviceForTest(t, "NVIDIA GeForce RTX 4090", 16, true)
	if _, ok := LookupFootprint(digest); ok {
		t.Error("a reading from a 24 GiB device answered for a 16 GiB device of the same name")
	}
}

// TestRecordFootprint_RefusesASpilledLoad.
//
// P3-387 measured gemma4:26b on a 16 GiB card: Ollama placed 14,445,518,518
// bytes and spilled the rest, reporting "24%/76% CPU/GPU". Recording that as
// the model's footprint would teach the rule that a 20 GiB model fits in
// 14.4 GB — the fit rule learning from its own failure.
//
// REVERT CHECK: delete the `if r.Spilled()` guard and this fails with
// "a spilled load was recorded".
func TestRecordFootprint_RefusesASpilledLoad(t *testing.T) {
	withFreshStore(t)
	withDeviceForTest(t, "AMD Radeon RX 9070 XT", 16, true)

	const digest = "5571076f3d70050487b26b341705799e0ab29b808164f90d20d4cf84f699d251"
	err := RecordFootprint(FootprintRecord{
		Digest:     digest,
		Tag:        "gemma4:26b",
		TotalBytes: 18_803_096_286,
		VRAMBytes:  14_445_518_518, // what actually landed on the GPU
	})
	if err == nil {
		t.Fatal("a spilled load was recorded")
	}
	if !strings.Contains(err.Error(), "spilled") {
		t.Errorf("refusal did not name the reason: %v", err)
	}
	if _, ok := LookupFootprint(digest); ok {
		t.Error("the spilled reading is in the store anyway")
	}
}

// TestRecordFootprint_RefusesAnUnattributableReading.
//
// A footprint with no device is precisely the artefact P0-237 is about. It is
// refused rather than stored with a blank or a plausible device name.
func TestRecordFootprint_RefusesAnUnattributableReading(t *testing.T) {
	withFreshStore(t)
	withDeviceForTest(t, "", 0, false)

	err := RecordFootprint(FootprintRecord{
		Digest: "abc123", Tag: "gemma4:e4b", TotalBytes: 3_401_475_685, VRAMBytes: 3_401_475_685,
	})
	if err == nil {
		t.Fatal("a footprint with no device was accepted")
	}
	if _, statErr := os.Stat(mustStorePath(t)); statErr == nil {
		t.Error("a store file was written for a reading that could not be attributed")
	}
}

func mustStorePath(t *testing.T) string {
	t.Helper()
	p, err := FootprintStorePath()
	if err != nil {
		t.Fatalf("FootprintStorePath: %v", err)
	}
	return p
}

// TestRequiredVRAMBytes_TagOnlyPathIsUNCHANGED is the compatibility gate.
//
// `src/app/__tests__/p0-136-model-catalogue-provenance.test.ts` reads
// modelfit.go as TEXT and requires the constants, the measured table and the
// resulting 13-row x 6-card-size verdict grid to match two TypeScript copies.
// TypeScript has no access to this machine's footprint store, so the tag-only
// entry point must be byte-for-byte the same answer it always gave, even with
// a local store full of readings that would change it.
//
// REVERT CHECK: change RequiredVRAMBytes to pass a digest through and this
// fails on the first row whose digest is in the store.
func TestRequiredVRAMBytes_TagOnlyPathIsUNCHANGED(t *testing.T) {
	withFreshStore(t)
	withDeviceForTest(t, "AMD Radeon RX 9070 XT", 16, true)

	// Capture the grid BEFORE anything is recorded.
	before := verdictGrid()

	// Now record an aggressive reading for every catalogue tag, under a digest
	// derived from the tag. If the tag-only path ever consults the store, this
	// will move the grid.
	for _, e := range LocalModelCatalogue {
		if err := RecordFootprint(FootprintRecord{
			Digest:     fmt.Sprintf("deadbeef%040x", len(e.Tag)) + e.Tag,
			Tag:        e.Tag,
			TotalBytes: 1_000_000_000,
			VRAMBytes:  1_000_000_000,
		}); err != nil {
			t.Fatalf("RecordFootprint(%s): %v", e.Tag, err)
		}
	}

	after := verdictGrid()
	if before != after {
		t.Errorf("the tag-only fit grid moved once a local store existed.\nbefore:\n%s\nafter:\n%s", before, after)
	}
}

func verdictGrid() string {
	var sb strings.Builder
	for _, e := range LocalModelCatalogue {
		for _, gib := range CardSizesGiB {
			fits, known := ModelFitsVRAM(e.Tag, e.DownloadBytes, VRAMBytesFromGB(gib))
			fmt.Fprintf(&sb, "%s@%d=%v/%v ", e.Tag, gib, fits, known)
		}
		sb.WriteString("\n")
	}
	return sb.String()
}

// TestFootprintStore_CorruptFileIsDiscardedNotRepaired.
func TestFootprintStore_CorruptFileIsDiscardedNotRepaired(t *testing.T) {
	withFreshStore(t)
	withDeviceForTest(t, "AMD Radeon RX 9070 XT", 16, true)

	p := mustStorePath(t)
	if err := os.MkdirAll(dirOf(p), 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(p, []byte(`[{"digest":"aa","total_bytes":`), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	ResetFootprintStoreForTest()

	if _, ok := LookupFootprint("aa"); ok {
		t.Error("a half-parsed record answered a fit question")
	}
}

func dirOf(p string) string {
	if i := strings.LastIndexAny(p, `/\`); i > 0 {
		return p[:i]
	}
	return "."
}

// ---------------------------------------------------------------------------
// LIVE. These drive the owner's own Ollama through the same endpoint the
// server uses, and skip loudly when it is not there. They never pass by
// measuring nothing.
// ---------------------------------------------------------------------------

const liveOllama = "http://127.0.0.1:11434"

func liveOllamaOrSkip(t *testing.T, path string, out interface{}) {
	t.Helper()
	if testing.Short() {
		t.Skip("live Ollama probe")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, liveOllama+path, nil)
	if err != nil {
		t.Skipf("request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Skipf("no Ollama at %s; cannot check: %v", liveOllama, err)
	}
	defer func() { _ = resp.Body.Close() }()
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		t.Skipf("decode %s: %v", path, err)
	}
}

// TestCatalogueSizesAgreeWithThisMachine is the drift detector the row asked
// for, pointed at the catalogue rows that claim to have been measured HERE.
//
// A row whose SizeSource is "ollama-local" is claiming a reading from a
// machine holding the tag. This asks the machine.
//
// FINDING, 2026-09-13: gemma4:26b is recorded at 18,604,148,513 bytes with
// SizeSource "ollama-local"; GET /api/tags on this machine reports
// 17,987,581,215, a 3.31% disagreement, with modified_at 2026-04-21 — so the
// blob predates the reading and cannot have changed since. gemma4:e4b and
// gemma4:12b agree to the byte.
func TestCatalogueSizesAgreeWithThisMachine(t *testing.T) {
	var tags struct {
		Models []struct {
			Name   string `json:"name"`
			Size   int64  `json:"size"`
			Digest string `json:"digest"`
		} `json:"models"`
	}
	liveOllamaOrSkip(t, "/api/tags", &tags)
	if len(tags.Models) == 0 {
		t.Skip("no local models; cannot check")
	}

	local := map[string]int64{}
	for _, m := range tags.Models {
		local[normalizeTag(m.Name)] = m.Size
	}

	checked := 0
	for _, e := range LocalModelCatalogue {
		got, present := local[e.Tag]
		if !present {
			continue
		}
		checked++
		if got == e.DownloadBytes {
			continue
		}
		delta := got - e.DownloadBytes
		pct := float64(delta) / float64(e.DownloadBytes) * 100
		msg := fmt.Sprintf("%s: catalogue says %d (source %q), this machine says %d -- delta %d (%.2f%%)",
			e.Tag, e.DownloadBytes, e.SizeSource, got, delta, pct)
		if e.SizeSource == "ollama-local" {
			// The row claims a reading from a machine holding the tag, and
			// this IS such a machine.
			t.Errorf("%s -- a row sourced \"ollama-local\" does not match ollama-local", msg)
		} else {
			t.Logf("NOTE (registry-sourced row, not a failure): %s", msg)
		}
	}
	if checked == 0 {
		t.Skip("no catalogue tag is installed here; cannot check")
	}
	t.Logf("checked %d catalogue rows against this machine's ollama", checked)
}

// TestLiveFootprintRoundTrip loads nothing and downloads nothing: it reads
// whatever is ALREADY resident via /api/ps, records it, and proves the healing
// path end to end on real data.
func TestLiveFootprintRoundTrip(t *testing.T) {
	var ps struct {
		Models []struct {
			Name          string `json:"name"`
			Size          int64  `json:"size"`
			SizeVRAM      int64  `json:"size_vram"`
			Digest        string `json:"digest"`
			ContextLength int    `json:"context_length"`
		} `json:"models"`
	}
	liveOllamaOrSkip(t, "/api/ps", &ps)
	if len(ps.Models) == 0 {
		t.Skip("no model is resident right now; cannot check (load one and re-run)")
	}

	withFreshStore(t)
	// The REAL device, not a stub — this is the on-hardware half.
	if _, _, ok := currentDevice(); !ok {
		t.Skip("this machine cannot name its GPU; cannot check")
	}

	m := ps.Models[0]
	t.Logf("resident: %s digest=%.12s size=%d size_vram=%d ctx=%d",
		m.Name, m.Digest, m.Size, m.SizeVRAM, m.ContextLength)

	err := RecordFootprint(FootprintRecord{
		Digest: m.Digest, Tag: m.Name, TotalBytes: m.Size,
		VRAMBytes: m.SizeVRAM, ContextLength: m.ContextLength,
	})
	if err != nil {
		t.Fatalf("RecordFootprint on a real /api/ps reading: %v", err)
	}

	rec, ok := LookupFootprint(m.Digest)
	if !ok {
		t.Fatal("the reading this machine just took is not readable back")
	}
	if rec.TotalBytes != m.Size {
		t.Errorf("stored %d, /api/ps said %d", rec.TotalBytes, m.Size)
	}
	t.Logf("stored and attributed to %s", rec.Device())

	req, prov := RequiredVRAMBytesForBlob(m.Name, m.Digest, 0)
	if prov != FootprintMeasuredHere {
		t.Errorf("provenance = %s, want %s", prov, FootprintMeasuredHere)
	}
	t.Logf("required on THIS device: %d bytes (%.2f GiB), provenance %s",
		req, float64(req)/(1024*1024*1024), prov)

	// The store must survive a restart.
	ResetFootprintStoreForTest()
	if _, ok := LookupFootprint(m.Digest); !ok {
		t.Error("the reading did not persist across a store reload")
	}
}

// TestRecordFootprint_IsIdempotent. The status route is POLLED by the desktop,
// so re-observing an unchanged reading must not rewrite the file or reset the
// timestamp that says how long the reading has been stable.
func TestRecordFootprint_IsIdempotent(t *testing.T) {
	withFreshStore(t)
	withDeviceForTest(t, "AMD Radeon RX 9070 XT", 16, true)

	rec := FootprintRecord{
		Digest: "cafebabe", Tag: "gemma4:e4b",
		TotalBytes: 3_367_921_253, VRAMBytes: 3_367_921_253, ContextLength: 8192,
	}
	if err := RecordFootprint(rec); err != nil {
		t.Fatalf("first record: %v", err)
	}
	first, ok := LookupFootprint("cafebabe")
	if !ok {
		t.Fatal("not stored")
	}
	info1, err := os.Stat(mustStorePath(t))
	if err != nil {
		t.Fatalf("stat: %v", err)
	}

	for i := 0; i < 5; i++ {
		if err := RecordFootprint(rec); err != nil {
			t.Fatalf("re-record %d: %v", i, err)
		}
	}

	again, _ := LookupFootprint("cafebabe")
	if !again.ObservedAt.Equal(first.ObservedAt) {
		t.Errorf("ObservedAt moved on an unchanged reading: %v -> %v", first.ObservedAt, again.ObservedAt)
	}
	info2, err := os.Stat(mustStorePath(t))
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if !info2.ModTime().Equal(info1.ModTime()) {
		t.Errorf("the store file was rewritten by an unchanged re-observation")
	}

	// A CHANGED reading still lands.
	// Both figures move together: raising only TotalBytes would describe a
	// SPILL, which RecordFootprint correctly refuses.
	rec.TotalBytes = 3_401_475_685
	rec.VRAMBytes = 3_401_475_685
	rec.ContextLength = 24576
	if err := RecordFootprint(rec); err != nil {
		t.Fatalf("changed record: %v", err)
	}
	changed, _ := LookupFootprint("cafebabe")
	if changed.TotalBytes != 3_401_475_685 {
		t.Errorf("a changed reading was swallowed by the idempotence guard: %d", changed.TotalBytes)
	}
}
