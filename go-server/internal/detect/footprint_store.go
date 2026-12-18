// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package detect

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"

	"github.com/thornveil-ai/rigrun/internal/envutil"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-237 — STOP SHIPPING OTHER PEOPLE'S VRAM NUMBERS.
//
// THE PROBLEM WITH MeasuredFootprintBytes
// ---------------------------------------
// `modelfit.go` carries three real readings, and they are honest about being
// readings: its header names the instrument, the Ollama version, the date and
// the card. But the map itself is keyed by TAG, and a tag is not what was
// measured. What was measured was a specific blob on a specific card with a
// specific runtime. Two consequences, both live:
//
//  1. THE ENTRY CAN GO STALE WITHOUT ANYTHING NOTICING, AND ONE ALREADY HAS.
//     The catalogue records `gemma4:26b` at 18,604,148,513 bytes with
//     SizeSource "ollama-local". GET /api/tags on the machine that source
//     names, 2026-09-13, reports 17,987,581,215 — a 616,567,298-byte
//     disagreement, 3.3%, with modified_at 2026-04-21 so the blob has not
//     changed since well before the reading was taken. A figure labelled with
//     this machine's own instrument does not match this machine.
//
//  2. NOTHING STOPS TWO INCOMMENSURABLE ROWS SITTING SIDE BY SIDE. A future
//     editor measuring gemma4:31b on a 48 GB NVIDIA card under a different
//     Ollama adds a row that looks exactly like the three taken on an RX 9070
//     XT, and the rule then compares them as if they were the same kind of
//     fact. The map has no place to record that they are not.
//
// WHAT THIS FILE DOES
// -------------------
// Records what THIS machine observed, keyed by DIGEST, and prefers it over the
// shipped table. The digest is the identity of the blob: it survives a retag,
// it distinguishes a requantised re-push from the tag it kept, and it is the
// only key under which "the same thing was measured twice" is a checkable
// claim.
//
// Every record carries the conditions it was taken under — device name, device
// VRAM, context length, runtime version, timestamp — so a reading is never
// separable from what it is a reading OF. A record whose device does not match
// the current device is NOT used; it is kept, because the machine may have two
// cards or the user may move a drive, but it does not silently answer a
// question about different silicon. That is the exact failure the row names,
// made structurally impossible rather than warned about.
//
// NOTHING IS ESTIMATED HERE. A model this machine has never loaded has no
// record, `Lookup` says so, and `RequiredVRAMBytes` falls through to the
// shipped table and then to the stated bound. The 8 bounded catalogue rows
// heal on the machines that load them, and stay bounded everywhere else.
// ---------------------------------------------------------------------------

// FootprintSourceLocalPS is the provenance string for a reading this machine
// took from its own backend's `GET /api/ps`.
const FootprintSourceLocalPS = "ollama-ps-local"

// FootprintRecord is one observation of one blob on one device.
type FootprintRecord struct {
	// Digest identifies the blob. This is the key; Tag is for humans.
	Digest string `json:"digest"`
	Tag    string `json:"tag"`
	// TotalBytes is `size` from /api/ps: everything the runtime allocated.
	TotalBytes int64 `json:"total_bytes"`
	// VRAMBytes is `size_vram`: how much of it landed on the GPU. It is less
	// than TotalBytes exactly when the runtime spilled, which is the signal
	// that the model did NOT really fit.
	VRAMBytes int64 `json:"vram_bytes"`
	// ContextLength is the num_ctx the observation was taken at. P3-387
	// measured under 0.4 GB of movement across a 12x context sweep, so this is
	// not a term in the rule — but a reading without it is not reproducible.
	ContextLength int `json:"context_length"`
	// DeviceName and DeviceVRAMGB are the conditions. A record is only
	// consulted when both match the machine asking.
	DeviceName   string `json:"device_name"`
	DeviceVRAMGB uint32 `json:"device_vram_gb"`
	// RuntimeVersion is the backend that produced the reading, when it said.
	RuntimeVersion string `json:"runtime_version,omitempty"`
	// Source names the instrument.
	Source string `json:"source"`
	// ObservedAt is when.
	ObservedAt time.Time `json:"observed_at"`
	// Sig is the AU-9 HMAC-SHA256 over every field above, hex-encoded, keyed
	// by this install's footprint key. See P0-272 below. `omitempty` so the
	// zero value round-trips as an ABSENT signature rather than an empty one:
	// "never signed" and "signed with nothing" must not look alike.
	Sig string `json:"sig,omitempty"`
}

// Device returns the identity a record is only valid for.
func (r FootprintRecord) Device() string {
	return fmt.Sprintf("%s/%dGiB", strings.TrimSpace(r.DeviceName), r.DeviceVRAMGB)
}

// Spilled reports whether the runtime had to put part of this model somewhere
// other than the GPU. A spilled load is evidence the model does NOT fit, and
// must never be recorded as the footprint that proves it does.
func (r FootprintRecord) Spilled() bool {
	return r.VRAMBytes > 0 && r.VRAMBytes < r.TotalBytes
}

// ---------------------------------------------------------------------------
// FINISH.md P0-272 — THIS FILE IS LOCAL STATE THAT GATES A DECISION, SO IT IS
// SIGNED.
//
// THE PROBLEM. Everything above is about a reading being honest about WHAT it
// is a reading of. None of it says anything about whether the reading is OURS.
// Anything that can write this file could make Auto mode admit a model that
// will spill, or refuse one that fits, by typing a plausible number under a
// digest. A CORRUPT file was already discarded; a WELL-FORMED HOSTILE one was
// trusted, because a record carried a device and no signature — unlike the
// consent record next door, which is HMAC'd under AU-9.
//
// THE BLAST RADIUS TODAY IS MODEL CHOICE, NOT EXECUTION, and that is the
// honest size of it. It grows the moment anything else reads this store, which
// is exactly what [[P0-237]] intends.
//
// WHAT THE HMAC DOES AND DOES NOT DO — stated, because an overclaim here is
// worse than the gap. The key sits on the same disk as the file, so an
// attacker with write access to BOTH can forge a record and this cannot tell.
// What it does buy is everything short of that: a file dropped in by another
// process, restored from someone else's backup, synced in from another
// machine, or hand-edited by the user, no longer decides anything. That is the
// same bargain the consent record makes, and it is worth making for the same
// reason.
//
// WHERE THE KEY LIVES, AND WHY IT IS NOT NEXT TO THE DATA.
// `auth/footprints.key`, under the data dir, resolved through envutil.DataPath
// like the store itself (P5-26 — os.UserHomeDir() ignores RIGRUN_DATA_DIR).
// `auth/` is chosen deliberately: security.WipeCoverage declares that
// directory KEPT ("Accounts, API-key records and their sealing keys") while
// `vram-footprints.json` is declared WIPED. Both remain true after this
// change, and the asymmetry is the point — a data wipe removes the usage trail
// and leaves the key, so the next reading signs and verifies normally. A key
// inside the wiped set would make every legitimate sanitize look like
// tampering on the next start, which is the loudest possible false alarm in
// the one place a false alarm is most expensive.
//
// WHAT HAPPENS WHEN THE HMAC FAILS — the design question, answered.
//
// Silently discarding makes tampering invisible; refusing to start is absurd
// for a cache whose entire cost of loss is re-measurement. The answer in
// between is QUARANTINE:
//
//   - The record is NOT used. RequiredVRAMBytesForBlob falls through to the
//     shipped table and then to the stated bound, which errs UPWARD — the
//     conservative direction for an admission filter.
//   - The record is NOT deleted and NOT rewritten. The file is evidence; a
//     store that heals itself on read destroys the only copy of what was
//     there. Quarantined entries are carried through verbatim on the next
//     write, so a later save cannot quietly launder the file either.
//   - It is COUNTED AND NAMED. FootprintIntegrityReport reports how many
//     records were rejected, by digest, with the reason, and the load logs
//     each one. A verdict nobody can read is the same as no verdict.
//   - UNSIGNED is distinguished from BAD. A record written before this change
//     has no signature and is benign legacy; a record whose signature does not
//     verify is not. Both are refused — the cost of refusing legacy records is
//     one re-measurement each, and grandfathering them in would leave the
//     forgery path open under the label "legacy", which is how the consent
//     record's `if sig != "" && !verify` shape fails open.
//   - AND A KEY WE CANNOT READ IS "COULD NOT CHECK", NOT "PASSED". If the key
//     cannot be loaded or created, nothing verifies, so nothing is used and
//     the report says why. That is exit-2 semantics applied to a runtime
//     store: the third answer is not silently folded into the other two.
//
// OWED, NOT DONE, and named rather than made because it is outside this lane:
// `GetHardwareReport` is built entirely inside this package and is served by
// `GET /v1/system/hardware`, so surfacing this to a user is one field on
// HardwareReport plus its openapi entry plus `npm run generate:api`. The
// consent route already sets the precedent — its `valid` folds in the AU-9
// check and says so rather than reporting a tampered acceptance as an
// acceptance. Until then FootprintIntegrityReport is the reader.
// ---------------------------------------------------------------------------

// FootprintRejection is one record this machine refused to trust.
type FootprintRejection struct {
	// Digest is the blob the rejected record claimed to describe. Empty when
	// the record was too malformed to name one.
	Digest string
	// Reason is why it was refused: "unsigned" or "bad-signature".
	Reason string
}

// FootprintIntegrityStatus is the load-time verdict on the whole store.
type FootprintIntegrityStatus struct {
	// Checked is false when no verification could be performed at all — no key
	// could be read or created. Nothing is trusted in that state, and it is
	// NOT reported as "everything verified".
	Checked bool
	// KeyError is why verification could not run, when Checked is false.
	KeyError string
	// Accepted counts records whose signature verified against this install.
	Accepted int
	// Rejected lists what was refused, in file order.
	Rejected []FootprintRejection
}

// footprintStore is the process-wide cache over the on-disk file.
type footprintStore struct {
	mu      sync.RWMutex
	loaded  bool
	records map[string]FootprintRecord // by digest, VERIFIED ONLY
	// quarantine holds the raw JSON of every record that failed verification,
	// keyed by the digest it claimed (or a positional key when it named none).
	// Kept verbatim so a rewrite cannot silently launder the file, and so the
	// bytes an investigator would want are still the bytes on disk.
	quarantine map[string]json.RawMessage
	// quarantineOrder preserves file order for a stable rewrite.
	quarantineOrder []string
	integrity       FootprintIntegrityStatus
	path            string
}

var footprints = &footprintStore{
	records:    map[string]FootprintRecord{},
	quarantine: map[string]json.RawMessage{},
}

// FootprintStorePath is where observations are persisted. Resolved per call
// rather than cached, so testhome.Isolate() redirection is honoured.
func FootprintStorePath() (string, error) {
	// P5-26. This resolved from os.UserHomeDir() and so ignored
	// RIGRUN_DATA_DIR -- which is the exact defect the feedback store had,
	// where a verify launch with the data dir redirected wrote feedback.db
	// into the real profile. envutil.DataPath is the one resolver.
	return envutil.DataPath("vram-footprints.json")
}

// FootprintKeyPath is where the AU-9 signing key for this store lives.
// Resolved per call for the same reason FootprintStorePath is: testhome
// redirection has to be honoured, and a cached path is a cached home.
func FootprintKeyPath() (string, error) {
	return envutil.DataPath("auth", "footprints.key")
}

// loadOrCreateFootprintKey returns this install's 32-byte signing key,
// creating it on first use.
//
// Indirected so a test can make key access fail without breaking the user's
// home directory permissions. Production always uses the real one.
var loadOrCreateFootprintKey = realLoadOrCreateFootprintKey

func realLoadOrCreateFootprintKey() ([]byte, error) {
	path, err := FootprintKeyPath()
	if err != nil {
		return nil, err
	}
	if data, err := os.ReadFile(path); err == nil {
		if len(data) != footprintKeyLen {
			// A key of the wrong length is not a key. Refusing beats padding
			// it: every signature it produced would verify against a value
			// nobody chose.
			return nil, fmt.Errorf("detect: footprint key at %s is %d bytes, want %d", path, len(data), footprintKeyLen)
		}
		return data, nil
	} else if !os.IsNotExist(err) {
		return nil, err
	}

	key := make([]byte, footprintKeyLen)
	if _, err := rand.Read(key); err != nil {
		// P3-456's rule, and it is the same rule here: there is no fallback
		// source of entropy. A key derived from a counter or a clock is a key
		// an attacker can also derive.
		return nil, fmt.Errorf("detect: no entropy for a footprint key: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, key, 0o600); err != nil {
		return nil, err
	}
	return key, nil
}

const footprintKeyLen = 32

// footprintSigningData is the canonical byte string a signature covers.
//
// Every field that a fit decision reads is in here, INCLUDING the device and
// the digest — without those, a genuine signature could be lifted onto another
// blob or another card, which is the whole attack restated. `Sig` itself is
// necessarily excluded. Field order and separators are fixed: a canonical form
// that depends on map iteration or JSON key order is not canonical.
func footprintSigningData(r FootprintRecord) []byte {
	return []byte(fmt.Sprintf(
		"digest=%s\ntag=%s\ntotal_bytes=%d\nvram_bytes=%d\ncontext_length=%d\ndevice_name=%s\ndevice_vram_gb=%d\nruntime_version=%s\nsource=%s\nobserved_at=%s",
		r.Digest, r.Tag, r.TotalBytes, r.VRAMBytes, r.ContextLength,
		r.DeviceName, r.DeviceVRAMGB, r.RuntimeVersion, r.Source,
		r.ObservedAt.UTC().Format(time.RFC3339Nano),
	))
}

func signFootprint(r FootprintRecord, key []byte) string {
	mac := hmac.New(sha256.New, key)
	mac.Write(footprintSigningData(r))
	return hex.EncodeToString(mac.Sum(nil))
}

// verifyFootprint reports whether r.Sig is this install's signature over r.
func verifyFootprint(r FootprintRecord, key []byte) bool {
	if r.Sig == "" {
		return false
	}
	got, err := hex.DecodeString(r.Sig)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, key)
	mac.Write(footprintSigningData(r))
	return hmac.Equal(mac.Sum(nil), got)
}

// FootprintIntegrity reports the load-time verdict on the on-disk store.
//
// DELIBERATE ZERO-CALLER IN PRODUCTION, registered here rather than left to be
// found. Nothing renders this yet, and deleting it would not fail a test — it
// would remove the only way a rejection can be read by anything other than the
// log. The named follow-on is one field on HardwareReport (built in this
// package, served by GET /v1/system/hardware) plus its openapi entry; that
// crosses into another agent's tree this wave, so it is named rather than
// made. See the P0-272 header above.
func FootprintIntegrity() FootprintIntegrityStatus {
	footprints.ensureLoaded()
	footprints.mu.RLock()
	defer footprints.mu.RUnlock()
	out := footprints.integrity
	out.Rejected = append([]FootprintRejection(nil), footprints.integrity.Rejected...)
	return out
}

// currentDevice returns the identity readings are attributed to, or false when
// this machine cannot say what its GPU is.
//
// A reading with no device is not stored. Storing one would produce exactly
// the artefact this row exists to remove: a footprint with no statement of
// what it is a footprint on.
// Indirected so tests can exercise the device-mismatch branches without two
// graphics cards. Production always uses detectCurrentDevice.
var currentDevice = detectCurrentDevice

func detectCurrentDevice() (name string, vramGB uint32, ok bool) {
	gpu, err := DetectGPUCached()
	if err != nil || gpu == nil || !gpu.VramKnown() {
		return "", 0, false
	}
	if strings.TrimSpace(gpu.Name) == "" {
		return "", 0, false
	}
	return gpu.Name, gpu.VramGB, true
}

func (s *footprintStore) ensureLoaded() {
	path, err := FootprintStorePath()
	if err != nil {
		return
	}

	s.mu.RLock()
	if s.loaded && s.path == path {
		s.mu.RUnlock()
		return
	}
	s.mu.RUnlock()

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.loaded && s.path == path {
		return
	}

	s.records = map[string]FootprintRecord{}
	s.quarantine = map[string]json.RawMessage{}
	s.quarantineOrder = nil
	s.integrity = FootprintIntegrityStatus{}
	s.path = path
	s.loaded = true

	data, err := os.ReadFile(path)
	if err != nil {
		// No file yet is the normal first-run state, not an error. Nothing was
		// checked because there was nothing to check, and an empty store with
		// no key read is still a store nobody has verified — but it also
		// cannot mislead a decision, so Checked stays true with zero records.
		s.integrity.Checked = true
		return
	}
	var raws []json.RawMessage
	if err := json.Unmarshal(data, &raws); err != nil {
		// A corrupt store is DISCARDED, not repaired. A partially-parsed
		// footprint file would feed half-readings into a fit decision.
		s.integrity.KeyError = ""
		s.integrity.Checked = true
		s.integrity.Rejected = append(s.integrity.Rejected, FootprintRejection{Reason: "unparseable-file"})
		return
	}

	// P0-272. The key is read ONCE per load. A key that cannot be read or
	// created is "could not check", not "checked and clean": nothing is
	// trusted, and the report says which of the two happened.
	key, keyErr := loadOrCreateFootprintKey()
	if keyErr != nil {
		s.integrity.Checked = false
		s.integrity.KeyError = keyErr.Error()
		log.Printf("detect: footprint store cannot be verified (%v); %d record(s) will be ignored and every fit decision falls back to the shipped bound", keyErr, len(raws))
		return
	}
	s.integrity.Checked = true

	for i, raw := range raws {
		var r FootprintRecord
		if err := json.Unmarshal(raw, &r); err != nil {
			s.quarantineAt(fmt.Sprintf("#%d", i), raw, FootprintRejection{Reason: "unparseable-record"})
			continue
		}
		if r.Digest == "" || r.TotalBytes <= 0 {
			continue
		}
		if !verifyFootprint(r, key) {
			reason := "bad-signature"
			if r.Sig == "" {
				reason = "unsigned"
			}
			s.quarantineAt(r.Digest, raw, FootprintRejection{Digest: r.Digest, Reason: reason})
			log.Printf("detect: refusing footprint for %s (%s): %s. It is kept in %s and ignored; the fit rule falls back to the shipped bound until this machine measures the blob again.",
				r.Digest, r.Tag, reason, path)
			continue
		}
		s.records[r.Digest] = r
		s.integrity.Accepted++
	}
}

// quarantineAt records a refused entry. Caller holds s.mu.
func (s *footprintStore) quarantineAt(key string, raw json.RawMessage, rej FootprintRejection) {
	if _, seen := s.quarantine[key]; !seen {
		s.quarantineOrder = append(s.quarantineOrder, key)
	}
	s.quarantine[key] = append(json.RawMessage(nil), raw...)
	s.integrity.Rejected = append(s.integrity.Rejected, rej)
}

// LookupFootprint returns this machine's own observation of a blob.
//
// The second return is false when there is no record, or when the only record
// was taken on a different device. A record from other silicon is deliberately
// NOT used: that is the whole defect this file exists to close.
func LookupFootprint(digest string) (FootprintRecord, bool) {
	digest = strings.TrimSpace(strings.ToLower(digest))
	if digest == "" {
		return FootprintRecord{}, false
	}
	footprints.ensureLoaded()

	footprints.mu.RLock()
	r, ok := footprints.records[digest]
	footprints.mu.RUnlock()
	if !ok {
		return FootprintRecord{}, false
	}

	name, vram, deviceKnown := currentDevice()
	if !deviceKnown {
		return FootprintRecord{}, false
	}
	if !strings.EqualFold(strings.TrimSpace(r.DeviceName), strings.TrimSpace(name)) || r.DeviceVRAMGB != vram {
		return FootprintRecord{}, false
	}
	return r, true
}

// RecordFootprint stores one observation.
//
// REFUSALS, each of which would otherwise put a number into the fit rule that
// is not a measurement of what the rule thinks it is:
//
//   - no digest: nothing to key on.
//   - totalBytes <= 0: not a reading.
//   - the device is unknown: a footprint with no device is the row's defect.
//   - the load SPILLED (size_vram < size): the runtime could not fit it, so
//     this is a measurement of a failure, not of a requirement. Recording it
//     would teach the rule that an oversized model fits in the smaller
//     quantity the GPU happened to accept.
//
// A later observation of the same digest on the same device REPLACES the
// earlier one rather than being averaged into it. An average of two readings
// is not a reading.
func RecordFootprint(r FootprintRecord) error {
	if strings.TrimSpace(r.Digest) == "" {
		return fmt.Errorf("detect: footprint has no digest")
	}
	if r.TotalBytes <= 0 {
		return fmt.Errorf("detect: footprint for %s has no size", r.Tag)
	}
	if r.Spilled() {
		return fmt.Errorf("detect: %s spilled (%d of %d bytes on GPU); a spilled load measures a failure, not a requirement",
			r.Tag, r.VRAMBytes, r.TotalBytes)
	}

	name, vram, ok := currentDevice()
	if !ok {
		return fmt.Errorf("detect: this machine cannot name its GPU, so a footprint cannot be attributed to one")
	}
	r.Digest = strings.ToLower(strings.TrimSpace(r.Digest))
	r.DeviceName = name
	r.DeviceVRAMGB = vram
	if r.Source == "" {
		r.Source = FootprintSourceLocalPS
	}
	if r.ObservedAt.IsZero() {
		r.ObservedAt = time.Now().UTC()
	}

	footprints.ensureLoaded()

	// Idempotent. recordRunningFootprints is called from the status route,
	// which the desktop POLLS while a chat is open, so the common case is
	// re-observing a reading that has not changed. Rewriting the file on every
	// poll would turn a diagnostic into a disk-write loop — and would also
	// reset ObservedAt, losing the one thing that says how long this reading
	// has been stable.
	footprints.mu.RLock()
	prev, had := footprints.records[r.Digest]
	footprints.mu.RUnlock()
	if had && prev.TotalBytes == r.TotalBytes && prev.VRAMBytes == r.VRAMBytes &&
		prev.ContextLength == r.ContextLength && prev.DeviceName == r.DeviceName &&
		prev.DeviceVRAMGB == r.DeviceVRAMGB {
		return nil
	}

	// P0-272. Sign before it is stored or written. A record this process put
	// in memory unsigned would be trusted for the rest of the run and refused
	// on the next start, which is the worst of both.
	key, keyErr := loadOrCreateFootprintKey()
	if keyErr != nil {
		return fmt.Errorf("detect: cannot sign a footprint for %s: %w", r.Tag, keyErr)
	}
	r.Sig = signFootprint(r, key)

	footprints.mu.Lock()
	footprints.records[r.Digest] = r
	recs := make([]FootprintRecord, 0, len(footprints.records))
	for _, v := range footprints.records {
		recs = append(recs, v)
	}
	// A record we refused is carried through UNCHANGED, and a fresh reading of
	// the same digest supersedes it. Dropping quarantined entries here would
	// be the silent healing the P0-272 header refuses: the first successful
	// write after a tampered file appeared would erase the evidence of it.
	quarantined := make([]json.RawMessage, 0, len(footprints.quarantineOrder))
	for _, k := range footprints.quarantineOrder {
		if k == r.Digest {
			continue
		}
		if raw, ok := footprints.quarantine[k]; ok {
			quarantined = append(quarantined, raw)
		}
	}
	delete(footprints.quarantine, r.Digest)
	path := footprints.path
	footprints.mu.Unlock()

	sort.Slice(recs, func(i, j int) bool { return recs[i].Digest < recs[j].Digest })

	out := make([]json.RawMessage, 0, len(recs)+len(quarantined))
	for _, rec := range recs {
		b, err := json.Marshal(rec)
		if err != nil {
			return err
		}
		out = append(out, b)
	}
	out = append(out, quarantined...)

	data, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// ResetFootprintStoreForTest drops the in-process cache so a test can point at
// a fresh home. Not for production use.
func ResetFootprintStoreForTest() {
	footprints.mu.Lock()
	footprints.loaded = false
	footprints.path = ""
	footprints.records = map[string]FootprintRecord{}
	footprints.quarantine = map[string]json.RawMessage{}
	footprints.quarantineOrder = nil
	footprints.integrity = FootprintIntegrityStatus{}
	footprints.mu.Unlock()
}

// FootprintProvenance describes where a fit decision's footprint figure came
// from, so a UI can say "measured on your GPU" rather than "estimated".
type FootprintProvenance string

const (
	// FootprintMeasuredHere — this machine loaded this blob and read it.
	FootprintMeasuredHere FootprintProvenance = "measured-on-this-device"
	// FootprintMeasuredElsewhere — the shipped table. A real reading, but
	// taken on hardware that is not this user's. MUST NOT be rendered as
	// "measured on your GPU".
	FootprintMeasuredElsewhere FootprintProvenance = "measured-on-reference-device"
	// FootprintBounded — download size plus RuntimeOverheadBytes. An upper
	// bound, not knowledge.
	FootprintBounded FootprintProvenance = "upper-bound-from-download-size"
	// FootprintUnknown — nothing answered.
	FootprintUnknown FootprintProvenance = "unknown"
)

// ReferenceDevice names the hardware MeasuredFootprintBytes was read on. It is
// stated here so a UI can attribute the shipped table to a machine rather than
// to a model. See modelfit.go's header for the readings themselves.
const ReferenceDevice = "AMD Radeon RX 9070 XT (16 GiB), Ollama 0.34.0"

// ---------------------------------------------------------------------------
// P0-237's "cheap adjacent win", COSTED — NOT BUILT.
//
// The row: "range-fetch the first ~1 MB of a registry blob and parse the GGUF
// header for block_count/embedding_length/quant — enough to compute KV exactly
// and sanity-check a bound BEFORE a 40 GB pull."
//
// Measured 2026-09-13, not estimated. Target: the gemma4:26b model layer,
// sha256:dfd98d27…aab8da, 16,947,541,728 bytes.
//
//	GET  .../v2/library/gemma4/blobs/sha256:dfd98d27…  Content-Length 16,947,541,728
//	GET  same, Range: bytes=0-1048575                  HTTP 206, 1,048,576 bytes, 0.549 s
//
// So the registry honours byte ranges (206, exact length) even though its HEAD
// does not advertise `Accept-Ranges`. 1 MiB against a 16.9 GB layer is a
// 16,160x reduction, under a second.
//
// WHAT 1 MiB ACTUALLY YIELDS. Parsed: GGUF v3, 658 tensors, 60 KV pairs, of
// which 42 fit — and every architecture field the row names is among them,
// because the tokenizer token array is what overruns and it sorts after them:
//
//	general.architecture                gemma4
//	gemma4.block_count                  30
//	gemma4.embedding_length             2816
//	gemma4.context_length               262144
//	gemma4.feed_forward_length          2112
//	gemma4.attention.head_count         16
//	gemma4.attention.head_count_kv      <int32 array, n=30>   (PER LAYER)
//	gemma4.expert_count                 128
//	gemma4.expert_used_count            8
//
// THREE THINGS A BUILDER NEEDS TO KNOW, all of which cost time to find:
//
//  1. THE PARSER MUST TOLERATE TRUNCATION. A complete KV parse of this file
//     needs many MB because of the vocabulary array. A parser that requires
//     all 60 pairs fails on every real model. It must return what it read and
//     say it stopped early — which is the same shape as everything else here:
//     partial knowledge reported as partial, not as failure and not as fact.
//  2. head_count_kv IS AN ARRAY, one entry per layer. Gemma 4 varies KV heads
//     by layer, so the usual `layers * 2 * kv_heads * head_dim * ctx * bytes`
//     one-liner is WRONG for it. Summing the array is the correct form and a
//     scalar read would silently under-count.
//  3. IT ALSO ANSWERS P0-236's OPEN QUESTION. `expert_count` 128 and
//     `expert_used_count` 8 are exactly the inputs the MoE ranking adjustment
//     needed and that capability.go refused to invent a multiplier for. An
//     active-parameter figure derived from the header is a reading; the "3x
//     active" constant was not.
//
// NOT BUILT HERE because it is a second subsystem (registry auth for private
// models, a GGUF reader, a cache) and the row's primary fix — measure what
// this machine loads — does not depend on it. The numbers above are recorded
// so the next agent does not re-derive them.
// ---------------------------------------------------------------------------
