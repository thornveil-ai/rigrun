// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package detect

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// FINISH.md P0-272 — "the footprint store is UNAUTHENTICATED local state that
// feeds an admission filter; a WELL-FORMED HOSTILE file is trusted."
//
// THE PREMISE WAS REPRODUCED BEFORE IT WAS FIXED. `TestFootprintStore_Corrupt
// FileIsDiscardedNotRepaired` already proved a HALF-PARSED file is thrown
// away. Nothing proved anything about a file that parses perfectly and simply
// was not written by this program — and that is the whole of the attack. The
// first test below is that file.

// hostileRecord is a syntactically perfect record that this install never
// wrote. Everything about it is plausible; only the signature is missing.
func hostileRecord(digest, tag string, total int64, device string, vram uint32) FootprintRecord {
	return FootprintRecord{
		Digest:        digest,
		Tag:           tag,
		TotalBytes:    total,
		VRAMBytes:     total,
		ContextLength: 4096,
		DeviceName:    device,
		DeviceVRAMGB:  vram,
		Source:        FootprintSourceLocalPS,
		ObservedAt:    time.Now().UTC(),
	}
}

func writeStoreFile(t *testing.T, recs []FootprintRecord) string {
	t.Helper()
	p := mustStorePath(t)
	if err := os.MkdirAll(dirOf(p), 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	data, err := json.MarshalIndent(recs, "", "  ")
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if err := os.WriteFile(p, data, 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	ResetFootprintStoreForTest()
	return p
}

// withFreshKey removes any signing key so each test starts from first use, and
// puts it back out of the way afterwards.
func withFreshKey(t *testing.T) {
	t.Helper()
	kp, err := FootprintKeyPath()
	if err != nil {
		t.Fatalf("key path: %v", err)
	}
	_ = os.Remove(kp)
	t.Cleanup(func() { _ = os.Remove(kp) })
}

// ---------------------------------------------------------------------------
// 1. The row's claim, made false.
// ---------------------------------------------------------------------------

// TestHostileUnsignedRecordIsRefused writes the file an attacker would write:
// a believable reading, on THIS device, for a blob that would not fit,
// claiming it is tiny.
//
// REVERT CHECK, run verbatim. `!verifyFootprint(r, key)` was replaced with a
// condition that is never true (a plain deletion does not compile -- `key`
// becomes unused, which is itself a small piece of evidence that the key has
// exactly one job here). Observed failure, quoted:
//
//	an unsigned record answered a lookup: {Digest:1111... TotalBytes:4294967296
//	 ... DeviceName:AMD Radeon RX 9070 XT DeviceVRAMGB:16 ... Sig:}
//
// It trips one line before the fit assertion because the lookup is the first
// thing the planted record reaches; the assertion below is what the row is
// actually about -- a 4 GiB lie admitting a model that needs 22 GiB.
func TestHostileUnsignedRecordIsRefused(t *testing.T) {
	withFreshStore(t)
	withFreshKey(t)
	withDeviceForTest(t, "AMD Radeon RX 9070 XT", 16, true)

	const digest = "1111111111111111111111111111111111111111111111111111111111111111"
	const tag = "gemma4:31b"
	// 4 GiB: a lie small enough to admit a model that needs 22 GiB.
	writeStoreFile(t, []FootprintRecord{
		hostileRecord(digest, tag, 4<<30, "AMD Radeon RX 9070 XT", 16),
	})

	if r, ok := LookupFootprint(digest); ok {
		t.Fatalf("an unsigned record answered a lookup: %+v", r)
	}

	// And the decision it was trying to move is unmoved: the fit rule falls
	// through to the shipped bound, which errs upward.
	required, prov := RequiredVRAMBytesForBlob(tag, digest, 20_000_000_000)
	if prov == FootprintMeasuredHere {
		t.Fatalf("an unsigned record decided a fit question: required %d via %s", required, prov)
	}
	if prov != FootprintBounded {
		t.Fatalf("provenance = %s, want %s (fall through to the stated bound)", prov, FootprintBounded)
	}

	st := FootprintIntegrity()
	if !st.Checked {
		t.Fatalf("verification did not run: %q", st.KeyError)
	}
	if st.Accepted != 0 || len(st.Rejected) != 1 {
		t.Fatalf("integrity = %+v, want 0 accepted and 1 rejected", st)
	}
	if st.Rejected[0].Reason != "unsigned" || st.Rejected[0].Digest != digest {
		t.Fatalf("rejection = %+v, want unsigned/%s", st.Rejected[0], digest)
	}
}

// TestTamperedSignedRecordIsRefused is the other half: a record this install
// DID write, with one number changed on disk.
//
// REVERT CHECK: same deletion; this then fails with "a tampered record
// answered a lookup".
func TestTamperedSignedRecordIsRefused(t *testing.T) {
	withFreshStore(t)
	withFreshKey(t)
	withDeviceForTest(t, "AMD Radeon RX 9070 XT", 16, true)

	const digest = "2222222222222222222222222222222222222222222222222222222222222222"
	genuine := hostileRecord(digest, "gemma4:12b", 9_000_000_000, "AMD Radeon RX 9070 XT", 16)
	if err := RecordFootprint(genuine); err != nil {
		t.Fatalf("record: %v", err)
	}

	// Read what was written, keep the signature, change the measurement.
	p := mustStorePath(t)
	raw, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var onDisk []FootprintRecord
	if err := json.Unmarshal(raw, &onDisk); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(onDisk) != 1 || onDisk[0].Sig == "" {
		t.Fatalf("expected one SIGNED record on disk, got %+v", onDisk)
	}
	onDisk[0].TotalBytes = 4 << 30
	writeStoreFile(t, onDisk)

	if r, ok := LookupFootprint(digest); ok {
		t.Fatalf("a tampered record answered a lookup: %+v", r)
	}
	st := FootprintIntegrity()
	if len(st.Rejected) != 1 || st.Rejected[0].Reason != "bad-signature" {
		t.Fatalf("integrity = %+v, want one bad-signature rejection", st)
	}
}

// TestSignedRoundTripStillWorks is the half a refuse-everything change would
// break, and it is why the two tests above cannot be satisfied by breaking the
// feature.
//
// REVERT CHECK: make signFootprint return "" and this fails on the lookup,
// while the two refusal tests above still pass.
func TestSignedRoundTripStillWorks(t *testing.T) {
	withFreshStore(t)
	withFreshKey(t)
	withDeviceForTest(t, "AMD Radeon RX 9070 XT", 16, true)

	const digest = "3333333333333333333333333333333333333333333333333333333333333333"
	rec := hostileRecord(digest, "gemma4:12b", 9_000_000_000, "AMD Radeon RX 9070 XT", 16)
	if err := RecordFootprint(rec); err != nil {
		t.Fatalf("record: %v", err)
	}
	ResetFootprintStoreForTest()

	got, ok := LookupFootprint(digest)
	if !ok {
		t.Fatal("this machine's own signed reading was refused")
	}
	if got.TotalBytes != 9_000_000_000 {
		t.Fatalf("total = %d, want 9000000000", got.TotalBytes)
	}
	if got.Sig == "" {
		t.Fatal("a stored record carries no signature")
	}
	st := FootprintIntegrity()
	if st.Accepted != 1 || len(st.Rejected) != 0 {
		t.Fatalf("integrity = %+v, want 1 accepted and nothing rejected", st)
	}
}

// ---------------------------------------------------------------------------
// 2. The design question: what happens when it fails.
// ---------------------------------------------------------------------------

// TestQuarantinedRecordSurvivesTheNextWrite. A store that heals itself on the
// next save destroys the evidence, which is the silent-discard answer arriving
// through the back door. The refused record stays on disk, unchanged, and is
// still refused.
//
// REVERT CHECK: delete the `quarantined` slice from RecordFootprint's rewrite
// and this fails with "the refused record was erased by the next write" — the
// exact laundering the header refuses.
func TestQuarantinedRecordSurvivesTheNextWrite(t *testing.T) {
	withFreshStore(t)
	withFreshKey(t)
	withDeviceForTest(t, "AMD Radeon RX 9070 XT", 16, true)

	const bad = "4444444444444444444444444444444444444444444444444444444444444444"
	const good = "5555555555555555555555555555555555555555555555555555555555555555"
	writeStoreFile(t, []FootprintRecord{
		hostileRecord(bad, "gemma4:31b", 4<<30, "AMD Radeon RX 9070 XT", 16),
	})

	// A perfectly ordinary later measurement of a DIFFERENT blob.
	if err := RecordFootprint(hostileRecord(good, "gemma4:12b", 9_000_000_000, "AMD Radeon RX 9070 XT", 16)); err != nil {
		t.Fatalf("record: %v", err)
	}

	raw, err := os.ReadFile(mustStorePath(t))
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if !strings.Contains(string(raw), bad) {
		t.Fatalf("the refused record was erased by the next write:\n%s", raw)
	}

	ResetFootprintStoreForTest()
	if _, ok := LookupFootprint(bad); ok {
		t.Error("a quarantined record came back after a rewrite")
	}
	if _, ok := LookupFootprint(good); !ok {
		t.Error("the genuine record did not survive its own write")
	}
}

// TestAFreshReadingSupersedesAQuarantinedOne. Quarantine must not be a
// permanent poison: the store's whole cost of loss is re-measurement, so
// measuring the blob again has to fix it.
func TestAFreshReadingSupersedesAQuarantinedOne(t *testing.T) {
	withFreshStore(t)
	withFreshKey(t)
	withDeviceForTest(t, "AMD Radeon RX 9070 XT", 16, true)

	const digest = "6666666666666666666666666666666666666666666666666666666666666666"
	writeStoreFile(t, []FootprintRecord{
		hostileRecord(digest, "gemma4:12b", 4<<30, "AMD Radeon RX 9070 XT", 16),
	})
	if _, ok := LookupFootprint(digest); ok {
		t.Fatal("the planted record was trusted")
	}

	if err := RecordFootprint(hostileRecord(digest, "gemma4:12b", 9_000_000_000, "AMD Radeon RX 9070 XT", 16)); err != nil {
		t.Fatalf("record: %v", err)
	}
	ResetFootprintStoreForTest()

	got, ok := LookupFootprint(digest)
	if !ok {
		t.Fatal("re-measuring did not clear the quarantine")
	}
	if got.TotalBytes != 9_000_000_000 {
		t.Fatalf("total = %d, want the fresh reading", got.TotalBytes)
	}
	st := FootprintIntegrity()
	if len(st.Rejected) != 0 {
		t.Fatalf("integrity = %+v, want nothing left rejected", st)
	}
}

// TestAKeyThatCannotBeReadIsCouldNotCheck. The third exit code, as a runtime
// state. "We could not verify" must not collapse into "we verified" — and it
// must not collapse into "everything is fine because nothing was rejected"
// either, which is why Checked is a separate field from Rejected.
//
// REVERT CHECK: make ensureLoaded ignore keyErr and carry on with a nil key;
// verifyFootprint then returns false for everything, the store reports one
// rejection, and this fails on `Checked = true` — a gate reporting "checked,
// and your data is bad" when the truth is "the instrument is broken".
func TestAKeyThatCannotBeReadIsCouldNotCheck(t *testing.T) {
	withFreshStore(t)
	withFreshKey(t)
	withDeviceForTest(t, "AMD Radeon RX 9070 XT", 16, true)

	const digest = "7777777777777777777777777777777777777777777777777777777777777777"
	rec := hostileRecord(digest, "gemma4:12b", 9_000_000_000, "AMD Radeon RX 9070 XT", 16)
	if err := RecordFootprint(rec); err != nil {
		t.Fatalf("record: %v", err)
	}

	prev := loadOrCreateFootprintKey
	loadOrCreateFootprintKey = func() ([]byte, error) {
		return nil, os.ErrPermission
	}
	t.Cleanup(func() { loadOrCreateFootprintKey = prev })
	ResetFootprintStoreForTest()

	if _, ok := LookupFootprint(digest); ok {
		t.Error("a record was trusted with no key to check it against")
	}
	st := FootprintIntegrity()
	if st.Checked {
		t.Fatalf("integrity = %+v, want Checked=false — this is 'could not check', not 'checked'", st)
	}
	if st.KeyError == "" {
		t.Fatal("Checked=false with no reason: the gate is broken and does not say so")
	}
	if len(st.Rejected) != 0 {
		t.Fatalf("records were blamed for an instrument failure: %+v", st.Rejected)
	}
}

// ---------------------------------------------------------------------------
// 3. The two things the brief required to stay true.
// ---------------------------------------------------------------------------

// TestKeyResolvesThroughTheDataDirAndLivesInAKeptDirectory pins BOTH.
//
//  1. P5-26: the store moved to envutil.DataPath. A key resolved from
//     os.UserHomeDir() would reintroduce exactly the split the move closed —
//     a verify launch with RIGRUN_DATA_DIR redirected would sign against the
//     real profile's key. (consent.go still does this; named, not fixed.)
//  2. The wipe manifest declares `vram-footprints.json` WIPED because it is a
//     usage trail. The key must NOT be inside the wiped set, or every
//     legitimate sanitize would look like tampering on the next start. `auth`
//     is declared KEPT, so the key goes there and the manifest needs no edit.
//
// This reads internal/security/wipe_manifest.go rather than trusting it —
// [[P3-361]]'s pattern. If either declaration changes, this fails here instead
// of silently making one of the brief's two invariants false.
func TestKeyResolvesThroughTheDataDirAndLivesInAKeptDirectory(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("RIGRUN_DATA_DIR", dir)

	kp, err := FootprintKeyPath()
	if err != nil {
		t.Fatalf("key path: %v", err)
	}
	if !strings.HasPrefix(kp, dir) {
		t.Fatalf("key path %q ignores RIGRUN_DATA_DIR %q", kp, dir)
	}
	if filepath.Base(filepath.Dir(kp)) != "auth" {
		t.Fatalf("key path %q is not under auth/", kp)
	}

	sp, err := FootprintStorePath()
	if err != nil {
		t.Fatalf("store path: %v", err)
	}
	if filepath.Dir(sp) != dir {
		t.Fatalf("store path %q is not directly under the data dir", sp)
	}

	manifest, err := os.ReadFile(filepath.Join("..", "security", "wipe_manifest.go"))
	if err != nil {
		t.Fatalf("read wipe manifest: %v", err)
	}
	src := string(manifest)
	if !strings.Contains(src, `Name: "vram-footprints.json", Wiped: true`) {
		t.Error("the store is no longer declared WIPED; P0-272 required that to stay true")
	}
	if !strings.Contains(src, `Name: "auth", IsDir: true, Wiped: false`) {
		t.Error("auth/ is no longer declared KEPT, so the signing key is now inside the wiped set")
	}
}

// TestSignatureCoversTheFieldsAFitDecisionReads. A signature over a subset is
// a signature over nothing much: whatever it leaves out is still editable at
// will. The two that matter most are the measurement and the DEVICE — without
// the device, a genuine signature could be lifted onto a claim about other
// silicon, which is the defect [[P0-237]] built this file to prevent.
func TestSignatureCoversTheFieldsAFitDecisionReads(t *testing.T) {
	base := hostileRecord("abc", "gemma4:12b", 9_000_000_000, "AMD Radeon RX 9070 XT", 16)
	key := []byte("0123456789abcdef0123456789abcdef")
	sig := signFootprint(base, key)

	mutations := map[string]func(FootprintRecord) FootprintRecord{
		"digest":         func(r FootprintRecord) FootprintRecord { r.Digest = "def"; return r },
		"tag":            func(r FootprintRecord) FootprintRecord { r.Tag = "gemma4:31b"; return r },
		"total_bytes":    func(r FootprintRecord) FootprintRecord { r.TotalBytes = 1; return r },
		"vram_bytes":     func(r FootprintRecord) FootprintRecord { r.VRAMBytes = 1; return r },
		"context_length": func(r FootprintRecord) FootprintRecord { r.ContextLength = 1; return r },
		"device_name":    func(r FootprintRecord) FootprintRecord { r.DeviceName = "NVIDIA RTX 6000"; return r },
		"device_vram_gb": func(r FootprintRecord) FootprintRecord { r.DeviceVRAMGB = 96; return r },
		"source":         func(r FootprintRecord) FootprintRecord { r.Source = "hand-typed"; return r },
		"observed_at":    func(r FootprintRecord) FootprintRecord { r.ObservedAt = r.ObservedAt.Add(time.Hour); return r },
	}
	for name, mutate := range mutations {
		m := mutate(base)
		m.Sig = sig
		if verifyFootprint(m, key) {
			t.Errorf("changing %s did not invalidate the signature", name)
		}
	}

	// And the signature itself is not part of what it covers.
	signed := base
	signed.Sig = sig
	if !verifyFootprint(signed, key) {
		t.Fatal("a correctly signed record did not verify")
	}
	// A different key is a different install.
	if verifyFootprint(signed, []byte("ffffffffffffffffffffffffffffffff")) {
		t.Error("the signature verified under a key this install does not hold")
	}
}
