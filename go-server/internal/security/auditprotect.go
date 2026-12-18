// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// auditprotect.go - NIST 800-53 AU-9: Protection of Audit Information
//
// Implements cryptographic protection, integrity verification, and
// secure archival of audit logs for DoD IL5 compliance.
//
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	auditfile "github.com/thornveil-ai/rigrun/internal/security/audit"
	"github.com/thornveil-ai/rigrun/internal/security/auditrecord"
)

// CONSTANTS

// Default retention period for archived logs (7 years per DoD requirements)
const DefaultRetentionDays = 365 * 7

// LOG CHAIN ENTRY

// LogChainEntry represents a single entry in the audit log chain.
// Each entry includes a hash of the previous entry for tamper detection.
type LogChainEntry struct {
	Index        int       `json:"index"`
	Timestamp    time.Time `json:"timestamp"`
	EventHash    string    `json:"event_hash"`    // SHA-256 hash of event data
	PreviousHash string    `json:"previous_hash"` // Hash of previous entry
	ChainHash    string    `json:"chain_hash"`    // Hash of this entry

	// HashScheme names how EventHash was derived, and it is the field that
	// makes DELETION detectable. See chainHashSchemeLineHMAC.
	//
	// omitempty is load-bearing, not tidiness. ChainHash is the HMAC of
	// json.Marshal of this struct with ChainHash cleared, so any field that
	// renders for an existing entry changes that entry's bytes and invalidates
	// every historical hash. An empty string renders nothing, so entries
	// written before this field existed marshal to exactly the bytes they were
	// signed over and stay valid.
	HashScheme string `json:"hash_scheme,omitempty"`
}

// chainHashSchemeLineHMAC marks a chain entry whose EventHash is the HMAC of
// the audit record's own bytes -- the same value the record carries as its
// " | CHAIN=" suffix.
//
// P0-58: WHY A MARKER IS REQUIRED TO DETECT DELETION.
//
// A hash chain detects deletion only if something independent of the log knows
// which records should be in it. audit_chain.json is that something: it holds
// every EventHash in order, it lives beside the log, and deleting log records
// does not touch it. So "chain entry E has no record on disk whose bytes hash
// to E.EventHash" is exactly the statement "that record was deleted" --
// PROVIDED E.EventHash is the kind of hash a record can be checked against.
//
// It is not always that kind. Entries written before 2026-08-23 hashed
// json.Marshal(event), a value no line of audit.log can reproduce (see
// SignLogLine). Those entries can never be matched to a record, so requiring
// them to match would report every install's entire history as deleted, and
// treating an unmatched entry as legitimate-because-probably-legacy is the
// hole this constant closes: it made "I deleted the record" and "this entry
// predates re-derivable hashing" indistinguishable, and the verifier resolved
// that ambiguity in the attacker's favour every time.
//
// With the marker the two are distinct. A marked entry MUST be found; an
// unmarked entry is reported as unverifiable and makes no claim either way.
// The marker cannot be stripped by an attacker who is only editing the log,
// and cannot be stripped from the chain without invalidating that entry's
// ChainHash -- which VerifyLogIntegrity and the witness both check.
const chainHashSchemeLineHMAC = "line-hmac-v1"

// AUDIT PROTECTOR

// AuditProtector provides cryptographic protection for audit logs.
// Implements NIST 800-53 AU-9 (Protection of Audit Information).
// Also implements AU-5 (Response to Audit Processing Failures) with
// synchronous saves, retry logic, and halt-on-failure support.
type AuditProtector struct {
	auditLogPath string
	chainFile    string // Path to chain integrity file
	witnessFile  string // Path to external witness file (hash anchoring)
	chain        []LogChainEntry
	hmacKey      []byte // HMAC key for signing
	mu           sync.RWMutex

	// AU-9: Key manager for HMAC key rotation and multi-source loading
	keyManager *AuditHMACKeyManager

	// AU-5: Retry configuration for audit save operations
	maxRetries    int           // Maximum number of retry attempts (default: 3)
	retryBaseWait time.Duration // Base wait time for exponential backoff (default: 100ms)

	// AU-5: Strict mode - halt operations if audit log fails
	strictMode bool // When true, return errors to halt operations on audit failure
}

// NewAuditProtector creates a new audit protector.
// NIST 800-53 AU-9 COMPLIANCE: Requires explicit key configuration.
// Key sources (in priority order):
// 1. RIGRUN_AUDIT_HMAC_KEY environment variable
// 2. RIGRUN_AUDIT_HMAC_KEY_FILE environment variable pointing to key file
// 3. Default key file at <audit_dir>/.audit_hmac_key
// If no key is configured, returns an error (no fallback key generation).
func NewAuditProtector(auditLogPath string) (*AuditProtector, error) {
	dir := filepath.Dir(auditLogPath)
	chainFile := filepath.Join(dir, "audit_chain.json")
	witnessFile := filepath.Join(dir, "audit_witness.txt")

	// AU-9: Use the new key manager for multi-source key loading
	// CRITICAL: No auto-generation - fails if no key configured
	keyManager := NewAuditHMACKeyManager(dir)
	hmacKey, source, err := keyManager.LoadKey()
	if err != nil {
		return nil, fmt.Errorf("failed to initialize HMAC key: %w", err)
	}

	// AU-9 (P0-35): a key whose value is published in this repository may not
	// sign production audit evidence. Checked here rather than inside LoadKey
	// because the decision needs the LOG PATH as well as the key -- the same
	// key signing a scratch log under os.TempDir() is exactly what the test
	// suite does and must keep doing. See audit_writeguard.go.
	if err := GuardPublishedKey(auditLogPath, hmacKey); err != nil {
		return nil, err
	}

	// Log key source for audit trail
	fmt.Fprintf(os.Stderr, "[AU-9 INFO] Audit HMAC key loaded from: %s\n", source)

	p := &AuditProtector{
		auditLogPath:  auditLogPath,
		chainFile:     chainFile,
		witnessFile:   witnessFile,
		chain:         make([]LogChainEntry, 0),
		hmacKey:       hmacKey,
		keyManager:    keyManager,
		maxRetries:    3,                      // AU-5: Default 3 retry attempts
		retryBaseWait: 100 * time.Millisecond, // AU-5: Exponential backoff base
		strictMode:    true,                   // AU-5: Default to strict mode for compliance
	}

	// AU-9: harden what an earlier run left behind, before reading it.
	//
	// Hardening only on the write paths is not enough, and a live run of the
	// server against a copy of a real ~/.rigrun is what showed it: the process
	// reached SERVER_START with audit_chain.json and audit_witness.txt still
	// carrying the directory's inherited DACL, because nothing had signed an
	// entry yet. On a quiet host that state persists indefinitely, so the
	// tamper-evidence sits readable and writable for exactly as long as nobody
	// generates an audit event -- which is the window an attacker would choose.
	//
	// Fail closed. NewAuditProtector's caller already refuses to start without
	// the HMAC chain, and a chain another principal can rewrite is not a chain;
	// starting anyway would mean reporting AU-9 while the evidence is forgeable.
	// Note this REPAIRS before it judges, so an install whose files predate the
	// check is tightened rather than rejected -- verified against copies of the
	// real ~/.rigrun on Windows and on ext4.
	for _, path := range []string{p.chainFile, p.witnessFile} {
		if _, err := os.Stat(path); err != nil {
			// Not written yet; the write paths harden on creation.
			continue
		}
		if err := auditfile.SecureFile(path); err != nil {
			return nil, fmt.Errorf("AU-9: %s cannot be made owner-only: %w", path, err)
		}
	}

	// Load existing chain if present
	if err := p.loadChain(); err != nil && !os.IsNotExist(err) {
		return nil, fmt.Errorf("failed to load chain: %w", err)
	}

	return p, nil
}

// LOG SIGNING

// ErrAuditSaveFailed is returned when the audit save fails after all retries.
var ErrAuditSaveFailed = fmt.Errorf("AU-5: audit save failed after all retries - operations halted")

// SignLogEntry cryptographically signs a log entry and adds it to the chain.
// AU-5 COMPLIANCE: Saves are SYNCHRONOUS with retry logic.
// In strict mode, returns error to halt operations on failure.
//
// KNOWN SCALABILITY LIMITATION (tracked, PR#46 sweep #8): p.chain is an
// unbounded in-memory slice and saveChainLocked rewrites the ENTIRE
// audit_chain.json on every event — O(n) memory and O(n) I/O per event,
// O(n^2) cumulative over a long-lived process. audit.log rotates but the
// chain file does not. This is acceptable at RigRun's audit volumes (a few
// events per chat) but not for very high-throughput/long-uptime deployments.
// REMEDIATION (deliberately deferred, not rushed into tamper-evident
// persistence): move to an append-only chain journal (write only the new
// LogChainEntry per event; verify by streaming the file) plus a chain
// rotation that mirrors the audit.log rotation, keeping only a bounded recent
// window resident. The per-line content signatures already verify without the
// in-memory chain, so verification does not block this change.
func (p *AuditProtector) SignLogEntry(entry AuditEvent) error {
	canonical, err := entry.Render()
	if err != nil {
		return fmt.Errorf("AU-9: refusing to chain an audit record that cannot be rendered: %w", err)
	}
	return p.SignLogLine(entry, SanitizeLogLine(canonical))
}

// SignLogLine adds an entry to the chain whose EventHash is the HMAC of
// canonical — the exact record bytes the caller wrote to audit.log.
//
// THE DEFECT THIS REPLACES. SignLogEntry used to hash json.Marshal(entry),
// which includes Metadata; AuditEvent.ToLogLine rendered nine fields and never
// rendered Metadata at all. So the chain covered data the log did not contain,
// and nobody holding audit.log and the HMAC key could re-derive a single
// EventHash from it. Two ways out were available — write everything that is
// signed, or sign exactly what is written — and this is the second.
//
// Signing the written bytes is the better of the two because it is exact. The
// other direction requires the line to round-trip into a byte-identical
// AuditEvent before re-marshalling, and it cannot: json.Marshal renders
// time.Time at nanosecond precision while the record's timestamp column is
// whole seconds. Re-deriving the chain would then depend on reproducing a
// sub-second value the file does not carry. Hashing the line has no such
// dependency — the input to the hash IS the file.
//
// Existing chain entries are untouched. Their EventHash was computed the old
// way and stays valid: VerifyLogIntegrity re-derives ChainHash from the
// LogChainEntry struct and never recomputes EventHash from an event, so no
// historical record is invalidated by this change. Those records simply cannot
// be re-derived from the log, which is why they carry the legacy " | SIG="
// marker and VerifyChainAgainstLog reports them as legacy rather than missing.
func (p *AuditProtector) SignLogLine(entry AuditEvent, canonical string) error {
	p.mu.Lock()
	defer p.mu.Unlock()

	// The chain's EventHash IS the line's signature. Same key, same algorithm,
	// same input — so the hex on the line and the hex in audit_chain.json are
	// the same string, and either can be checked against the other.
	eventHash := hmacHex(p.hmacKey, canonical)

	// Get previous hash
	previousHash := ""
	if len(p.chain) > 0 {
		previousHash = p.chain[len(p.chain)-1].ChainHash
	}

	// Create chain entry.
	//
	// HashScheme records that this EventHash is re-derivable from the record's
	// own bytes, which is what lets VerifyChainAgainstLog demand the record be
	// present and call its absence a deletion. P0-58.
	chainEntry := LogChainEntry{
		Index:        len(p.chain),
		Timestamp:    entry.Timestamp,
		EventHash:    eventHash,
		PreviousHash: previousHash,
		HashScheme:   chainHashSchemeLineHMAC,
	}

	// Compute chain hash (hash of this entry including previous hash)
	chainData, err := json.Marshal(chainEntry)
	if err != nil {
		return fmt.Errorf("failed to marshal chain entry: %w", err)
	}
	chainEntry.ChainHash = p.computeHash(chainData)

	// Add to chain
	p.chain = append(p.chain, chainEntry)

	// AU-5 CRITICAL FIX: Synchronous save with retry logic
	// NO MORE fire-and-forget goroutines - this is a compliance requirement
	chainErr := p.saveChainWithRetry()
	if chainErr != nil {
		fmt.Fprintf(os.Stderr, "[AU-5 CRITICAL] Failed to save chain after %d retries: %v\n", p.maxRetries, chainErr)
		if p.strictMode {
			// Remove the entry we just added since save failed
			p.chain = p.chain[:len(p.chain)-1]
			return fmt.Errorf("%w: chain save error: %v", ErrAuditSaveFailed, chainErr)
		}
	}

	// AU-5 CRITICAL FIX: Synchronous witness write with retry logic
	witnessErr := p.writeWitnessWithRetry(chainEntry)
	if witnessErr != nil {
		fmt.Fprintf(os.Stderr, "[AU-5 WARNING] Failed to write witness after %d retries: %v\n", p.maxRetries, witnessErr)
		if p.strictMode {
			return fmt.Errorf("%w: witness write error: %v", ErrAuditSaveFailed, witnessErr)
		}
	}

	return nil
}

// saveChainWithRetry saves the chain with exponential backoff retry.
// AU-5: Returns error if all retries fail.
func (p *AuditProtector) saveChainWithRetry() error {
	var lastErr error
	for attempt := 0; attempt < p.maxRetries; attempt++ {
		if attempt > 0 {
			// Exponential backoff: 100ms, 200ms, 400ms...
			waitTime := p.retryBaseWait * time.Duration(1<<uint(attempt-1))
			fmt.Fprintf(os.Stderr, "[AU-5 INFO] Retrying chain save (attempt %d/%d) after %v\n",
				attempt+1, p.maxRetries, waitTime)
			time.Sleep(waitTime)
		}

		err := p.saveChainLocked()
		if err == nil {
			if attempt > 0 {
				fmt.Fprintf(os.Stderr, "[AU-5 INFO] Chain save succeeded on attempt %d\n", attempt+1)
			}
			return nil
		}
		lastErr = err
		fmt.Fprintf(os.Stderr, "[AU-5 ERROR] Chain save attempt %d failed: %v\n", attempt+1, err)
	}
	return fmt.Errorf("all %d retry attempts failed: %w", p.maxRetries, lastErr)
}

// writeWitnessWithRetry writes the witness with exponential backoff retry.
// AU-5: Returns error if all retries fail.
func (p *AuditProtector) writeWitnessWithRetry(entry LogChainEntry) error {
	var lastErr error
	for attempt := 0; attempt < p.maxRetries; attempt++ {
		if attempt > 0 {
			// Exponential backoff: 100ms, 200ms, 400ms...
			waitTime := p.retryBaseWait * time.Duration(1<<uint(attempt-1))
			fmt.Fprintf(os.Stderr, "[AU-5 INFO] Retrying witness write (attempt %d/%d) after %v\n",
				attempt+1, p.maxRetries, waitTime)
			time.Sleep(waitTime)
		}

		err := p.writeWitness(entry)
		if err == nil {
			if attempt > 0 {
				fmt.Fprintf(os.Stderr, "[AU-5 INFO] Witness write succeeded on attempt %d\n", attempt+1)
			}
			return nil
		}
		lastErr = err
		fmt.Fprintf(os.Stderr, "[AU-5 ERROR] Witness write attempt %d failed: %v\n", attempt+1, err)
	}
	return fmt.Errorf("all %d retry attempts failed: %w", p.maxRetries, lastErr)
}

// saveChainLocked saves the chain without acquiring lock (caller must hold lock).
// This is the internal implementation called by saveChainWithRetry.
func (p *AuditProtector) saveChainLocked() error {
	data, err := json.MarshalIndent(p.chain, "", "  ")
	if err != nil {
		return fmt.Errorf("failed to marshal chain: %w", err)
	}

	// Write to temporary file first
	tmpFile := p.chainFile + ".tmp"
	if err := os.WriteFile(tmpFile, data, 0600); err != nil {
		return fmt.Errorf("failed to write chain: %w", err)
	}

	// AU-9: the 0600 above is a request, not a result. os.WriteFile applies the
	// mode only when it creates the file and only after the umask, and on
	// Windows it does not touch the DACL at all -- so the staged chain can sit
	// group-readable for the width of the rename, and the rename then carries
	// those permissions onto the real chain file. Harden the staging copy
	// before it is published.
	if err := auditfile.SecureFile(tmpFile); err != nil {
		os.Remove(tmpFile)
		return fmt.Errorf("AU-9: staged audit chain %s cannot be made owner-only: %w", tmpFile, err)
	}

	// Atomic rename
	if err := os.Rename(tmpFile, p.chainFile); err != nil {
		os.Remove(tmpFile)
		return fmt.Errorf("failed to rename chain file: %w", err)
	}

	// AU-9: prove it on the published path too. A chain file another principal
	// can WRITE defeats tamper-evidence outright -- the HMAC chain is the thing
	// that detects edits to the log, so a forgeable chain means every other
	// audit control is reporting on evidence that can be rewritten. Fail
	// closed: a chain that cannot be protected is not evidence.
	if err := auditfile.SecureFile(p.chainFile); err != nil {
		return fmt.Errorf("AU-9: audit chain %s cannot be made owner-only: %w", p.chainFile, err)
	}

	return nil
}

// INTEGRITY VERIFICATION

// VerifyLogIntegrity verifies the integrity of the audit log chain.
// Returns true if the chain is intact, false if tampering is detected.
// CRITICAL SECURITY FIX: Empty chain is now SUSPICIOUS, not valid.
//
// P0-28: each entry's ChainHash is checked against the KEY RING -- the current
// key plus every key this install has rotated away from -- and not against the
// current key alone.
//
// The single-key form was wrong in a way that inverted the control. Rotating
// .audit_hmac_key does not change one byte of audit_chain.json, so after a
// rotation every entry written before it recomputed to a different hash and
// the verifier called it tampering. On the development machine that was
// ok=false, issues=60, with entry 0 through entry 59 all reported as forged.
// A tamper check that cannot tell a key rotation from an edit does not report
// tampering; it reports rotations, and the operator learns to ignore it.
//
// verifyLine had already solved this for the per-line signatures. This is the
// same ring, applied to the chain, and it is deliberately NOT a relaxation: an
// entry that matches no key in the ring is still a failure, and the entry whose
// bytes were edited matches nothing, because it never matched anything but the
// key it was signed with.
//
// The ring is snapshotted BEFORE p.mu is taken. verifyKeys reads p.hmacKey
// under p.mu and the retained keys under the key manager's lock, and
// AuditHMACKeyManager.RotateKey holds ITS lock across resignChainEntries, which
// takes p.mu -- so taking the two in the other order here would be a lock-order
// inversion against a live rotation.
func (p *AuditProtector) VerifyLogIntegrity() (bool, []string, error) {
	keys := p.verifyKeys()

	p.mu.RLock()
	defer p.mu.RUnlock()

	issues := make([]string, 0)

	// FIXED: Empty chain is SUSPICIOUS
	// An audit log that has been initialized should have at least one entry
	if len(p.chain) == 0 {
		// Check if chain file exists
		if _, err := os.Stat(p.chainFile); os.IsNotExist(err) {
			// Chain file doesn't exist - this is acceptable for new systems
			return true, nil, nil
		}
		// Chain file exists but is empty - SUSPICIOUS
		issues = append(issues, "CRITICAL: Empty audit chain detected - possible tampering or deletion")
		return false, issues, nil
	}

	// Verify timestamp monotonicity
	var lastTimestamp time.Time
	for i := 0; i < len(p.chain); i++ {
		entry := p.chain[i]

		// Verify index sequence
		if entry.Index != i {
			issues = append(issues, fmt.Sprintf("Entry %d has incorrect index: expected %d, got %d", i, i, entry.Index))
		}

		// ADDED: Verify timestamp monotonicity (entries must be in order)
		if i > 0 {
			if entry.Timestamp.Before(lastTimestamp) {
				issues = append(issues, fmt.Sprintf("Entry %d has non-monotonic timestamp: %s before %s",
					i, entry.Timestamp.Format(time.RFC3339), lastTimestamp.Format(time.RFC3339)))
			}
			// Allow same timestamp for entries within same second, but flag if too many
			if entry.Timestamp.Equal(lastTimestamp) {
				// This is acceptable for high-frequency logging
			}
		}
		lastTimestamp = entry.Timestamp

		// Verify previous hash linkage (except for first entry)
		if i > 0 {
			expectedPrevHash := p.chain[i-1].ChainHash
			if entry.PreviousHash != expectedPrevHash {
				issues = append(issues, fmt.Sprintf("Entry %d has broken chain: previous hash mismatch", i))
			}
		} else {
			// First entry should have empty previous hash
			if entry.PreviousHash != "" {
				issues = append(issues, fmt.Sprintf("Entry 0 should have empty previous hash, got: %s", entry.PreviousHash))
			}
		}

		// Verify chain hash against the ring.
		tempEntry := entry
		tempEntry.ChainHash = "" // Clear chain hash for verification
		chainData, err := json.Marshal(tempEntry)
		if err != nil {
			return false, issues, fmt.Errorf("failed to marshal entry %d: %w", i, err)
		}
		matched := false
		for _, k := range keys {
			// SECURITY: Constant-time comparison prevents timing attacks.
			if hmac.Equal([]byte(entry.ChainHash), []byte(computeHMACWithKey(chainData, k))) {
				matched = true
				break
			}
		}
		if !matched {
			// Name the size of the ring the entry was checked against. "invalid
			// chain hash" alone cannot be acted on: it reads the same whether
			// the record was edited or the key that signed it was never
			// retained, and those need opposite responses.
			issues = append(issues, fmt.Sprintf(
				"Entry %d has invalid chain hash: it matches none of the %d audit key(s) this install holds (current + %d retained), so either the entry was altered or the key that signed it was rotated away without being retained",
				i, len(keys), len(keys)-1))
		}
	}

	valid := len(issues) == 0
	return valid, issues, nil
}

// PER-LINE CONTENT SIGNATURES (AU-9)
//
// The HMAC chain (SignLogEntry/VerifyLogIntegrity) proves the ORDERING and
// linkage of audit events. It does not prove that a given human-readable line
// in audit.log still matches what was written — the log is lossy, so a prior
// count-based cross-check could neither detect content substitution nor avoid
// false alarms on rotation/retention/race (it was removed).
//
// This is the sound replacement: every written line carries an HMAC over its
// own content (" | SIG=<hex>"). Because it is self-contained per line, it is
// immune to rotation, retention pruning, and the live-server race — each line
// verifies independently in whatever file it now lives in. It cryptographically
// detects (a) modification of any signed line, and (b) any line an attacker
// tries to forge with a signature but WITHOUT the HMAC key. It does NOT detect
// clean deletion of a whole line from the human-readable log (that event's
// existence is still attested by the separate chain + witness); unsigned lines
// (legacy, pre-signing) are reported for review, not called tampering.

// auditLineSigSep is the LEGACY per-line signature suffix. Records written
// before the chain and the line were unified carry it. It is still verified —
// those records must not be retroactively invalidated — but a line marked this
// way makes no claim about the chain.
const auditLineSigSep = auditrecord.LegacySignatureSuffix

// auditLineChainSep marks a record whose suffix is BOTH its per-line content
// signature AND the EventHash the chain stores for it. The two are the same
// bytes, because both are HMAC-SHA256 of the canonical record under the audit
// key, so one value serves both purposes — and that is what lets the chain be
// re-derived from audit.log alone: read a line, hash its content, and you have
// the chain's entry for it.
//
// A distinct marker rather than a reuse of " | SIG=" is deliberate. Without it,
// a legacy record and a record deleted from the chain look identical, and
// VerifyChainAgainstLog would have to treat every absence as "probably legacy".
// With it, every CHAIN= record is REQUIRED to be in the chain and a gap is a
// finding.
//
// Do not read "this source tree does not write SIG=" as "no live process writes
// it". On 2026-08-24 the real ~/.rigrun/audit.log was still GAINING SIG=
// records — AUTH_ATTEMPT/AUTH_LOCKOUT at 11:28 — because two rigrun-server.exe
// processes started on 2026-08-22 are still running, and the chain-linked
// change is newer than they are and is not yet committed. Chain coverage does
// not improve on its own until the live writers are rebuilt. P0-39.
const auditLineChainSep = auditrecord.ChainSuffix

// SplitAuditLogLine separates a written audit line into its canonical record
// content and its signature suffix. chainLinked reports whether that suffix is
// also the record's chain EventHash (CHAIN=) rather than a legacy per-line
// signature (SIG=). A line with neither is returned whole with an empty
// signature.
func SplitAuditLogLine(line string) (content, signature string, chainLinked bool) {
	return auditrecord.Split(line)
}

// hmacHex is the pure HMAC-SHA256 hex of line under key (no locking).
func hmacHex(key []byte, line string) string {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(line))
	return hex.EncodeToString(mac.Sum(nil))
}

// currentKey snapshots the current HMAC key under p.mu. The key is NOT truly
// immutable — RotateKey/Close mutate it under p.mu — so callers must snapshot
// rather than read the field directly (fixes an unsynchronized read). Only
// ever takes p.mu (never nests with the logger mutex).
func (p *AuditProtector) currentKey() []byte {
	p.mu.RLock()
	defer p.mu.RUnlock()
	k := make([]byte, len(p.hmacKey))
	copy(k, p.hmacKey)
	return k
}

// verifyKeys snapshots the current key plus any previous keys retained across
// rotation, so a line signed under an old key still verifies after RotateKey.
func (p *AuditProtector) verifyKeys() [][]byte {
	p.mu.RLock()
	cur := make([]byte, len(p.hmacKey))
	copy(cur, p.hmacKey)
	p.mu.RUnlock()

	keys := [][]byte{cur}
	if p.keyManager != nil {
		keys = append(keys, p.keyManager.GetPreviousKeys()...)
	}
	return keys
}

// SanitizeLogLine collapses embedded CR/LF so one logical audit event is always
// exactly one physical line. Without this a newline inside a field (query,
// error) would split a signed event across physical lines and poison per-line
// verification with a false CRITICAL (the SIG lands on the tail line).
func SanitizeLogLine(line string) string {
	if !strings.ContainsAny(line, "\r\n") {
		return line
	}
	line = strings.ReplaceAll(line, "\r\n", "\\n")
	line = strings.ReplaceAll(line, "\r", "\\n")
	return strings.ReplaceAll(line, "\n", "\\n")
}

// SignLine returns the hex HMAC-SHA256 of a canonical (pre-signature) log line
// under the current key.
func (p *AuditProtector) SignLine(line string) string {
	return hmacHex(p.currentKey(), line)
}

// AppendChainSignature sanitizes the record to a single physical line and
// appends the value that is simultaneously its content signature and its chain
// EventHash. Callers pass the SAME string they hand to SignLogLine.
func (p *AuditProtector) AppendChainSignature(line string) string {
	line = SanitizeLogLine(line)
	return line + auditLineChainSep + p.SignLine(line)
}

// NOTE: there is deliberately no AppendLineSignature any more, and nothing in
// this SOURCE TREE writes the legacy " | SIG=" marker. VerifyChainAgainstLog treats
// a record carrying that marker as predating chain linkage and EXCLUDES it from
// the "must be in the chain" requirement — so a convenience function that
// emitted it would have been a way to write records that quietly opt out of
// chain coverage. The marker is read, never written.

// verifyLine reports whether sig matches content under ANY valid key (current
// or a previous key retained across rotation), constant-time.
func (p *AuditProtector) verifyLine(content, sig string, keys [][]byte) bool {
	for _, k := range keys {
		if hmac.Equal([]byte(hmacHex(k, content)), []byte(sig)) {
			return true
		}
	}
	return false
}

// VerifyLogLineSignatures verifies the per-line content signatures in a log
// file. A missing log file is not a failure. Key rotation is handled: a line
// signed under a previous key still verifies via the retained key ring.
//
// Three outcomes, and the difference between them is the point (P0-31):
//
//   - A CHAIN= record that does not match its signature: CRITICAL, "modified or
//     forged". Chain-linked records are only written by a build that persists
//     its retired keys (P0-28), so every key one could have been signed under is
//     still on hand. Key loss is not an available explanation, which is what
//     makes the accusation safe to make.
//
//   - A legacy SIG= record that does not match: UNVERIFIABLE, not CRITICAL.
//     These predate both chain linkage and retained-key persistence, so the key
//     that signed them can simply be gone -- the same lost-key cause P0-28 found
//     behind sixty "invalid chain hash" reports on the real machine. From the
//     file alone that is indistinguishable from modification, and saying
//     "modified or forged" picks one of the two and states it as fact. On the
//     real ~/.rigrun/audit.log this is the difference between twenty-two
//     CRITICALs, which a reader learns to scroll past, and three.
//
//   - A record that verifies under a PUBLISHED key: UNTRUSTED (P0-35). It
//     verifies, which is exactly the problem -- the key is in this repository,
//     so the signature attests to nothing. Reported separately and excluded
//     from the verified count rather than counted as evidence.
//
//   - An unsigned record: ADVISORY. Pre-signing entries, unchanged.
//
// UNVERIFIABLE still makes valid=false. It is a weaker CLAIM, not a pass: a line
// carrying a signature that matches nothing is a hole in the evidence however it
// got there, and an attacker appending a forged record would naturally mark it
// SIG= precisely because that is the tolerated marker.
func (p *AuditProtector) VerifyLogLineSignatures(logPath string) (bool, []string, error) {
	data, err := os.ReadFile(logPath)
	if err != nil {
		if os.IsNotExist(err) {
			return true, nil, nil
		}
		return false, nil, fmt.Errorf("failed to read audit log: %w", err)
	}

	keys := p.verifyKeys() // snapshot once, verify all lines lock-free
	issues := make([]string, 0)
	var tampered, unsigned, signed int
	var unverifiable, untrusted []int

	// "Untrusted" is a statement about EVIDENCE, so it is only asked where the
	// log is evidence. A scratch log under os.TempDir() signed with the
	// published key is what most of this package's own AU-9 tests do
	// deliberately, and flagging those would say something false about them and
	// would leave the suite unable to test signing at all.
	isEvidence := IsProductionAuditPath(logPath)
	for i, line := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		if !strings.Contains(line, auditLineChainSep) && !strings.Contains(line, auditLineSigSep) {
			unsigned++
			continue
		}
		// A line that carries a marker but an empty or wrong signature is never
		// quietly demoted to "unsigned legacy" -- it is reported either way.
		content, sig, chainLinked := SplitAuditLogLine(line)
		switch {
		case isEvidence && verifiesUnderPublishedKey(content, sig):
			// P0-35. Checked BEFORE the verifyLine case, because these records
			// DO verify -- the published key is a retained key on this install
			// and they would otherwise be counted as evidence. A signature
			// anyone holding the repository can compute is not one, and
			// counting it as "signed" is how three forged records came to sit
			// in the production log looking exactly like the real ones.
			untrusted = append(untrusted, i+1)
		case p.verifyLine(content, sig, keys):
			signed++
		case chainLinked:
			tampered++
			issues = append(issues, fmt.Sprintf(
				"CRITICAL: audit-log line %d fails its content signature under every retained key — the record was modified or forged without the HMAC key", i+1))
		default:
			unverifiable = append(unverifiable, i+1)
		}
	}
	if len(unverifiable) > 0 {
		issues = append(issues, fmt.Sprintf(
			"UNVERIFIABLE: %d audit-log line(s) carry a legacy %s signature that matches no key now held (%s) — these predate chain-linked signing and retained-key persistence, so a key that is simply gone explains them as well as modification does, and the file cannot settle which; %d line(s) verified",
			len(unverifiable), strings.TrimPrefix(auditLineSigSep, auditrecord.FieldSep), summariseLines(unverifiable), signed))
	}
	if len(untrusted) > 0 {
		issues = append(issues, fmt.Sprintf(
			"UNTRUSTED: %d audit-log line(s) (%s) verify under an audit HMAC key whose value is PUBLISHED in this repository -- anyone holding the source could have written them, so they are worthless as evidence despite carrying a valid signature. They are excluded from the %d line(s) counted as verified. See internal/security/audit_writeguard.go",
			len(untrusted), summariseLines(untrusted), signed))
	}
	if unsigned > 0 {
		issues = append(issues, fmt.Sprintf(
			"ADVISORY: %d audit-log line(s) carry no per-line signature (legacy pre-signing entries); %d line(s) verified", unsigned, signed))
	}
	// UNTRUSTED fails the check for the same reason UNVERIFIABLE does, stated
	// in the doc comment above: a hole in the evidence is a hole however it got
	// there. A signature that matches a key anyone can read is a strictly wider
	// hole than one that matches nothing, so it cannot be the milder verdict.
	return tampered == 0 && len(unverifiable) == 0 && len(untrusted) == 0, issues, nil
}

// summariseLines renders line numbers for a finding without letting one finding
// become the whole report: a rotated archive can hold thousands of legacy
// records, and a reviewer needs enough line numbers to go and look, not all of
// them.
func summariseLines(lines []int) string {
	const show = 10
	parts := make([]string, 0, show+1)
	for i, n := range lines {
		if i == show {
			parts = append(parts, fmt.Sprintf("and %d more", len(lines)-show))
			break
		}
		parts = append(parts, fmt.Sprintf("line %d", n))
	}
	return strings.Join(parts, ", ")
}

// VerifyChainAgainstLog re-derives the audit chain from the log FILE and
// checks it against audit_chain.json.
//
// This is the property the chain was missing. Previously an EventHash was the
// HMAC of json.Marshal(event) — a value no reader of audit.log could ever
// reproduce, because the line did not contain the event. Now the EventHash of
// a CHAIN=-marked record is the HMAC of that record's own bytes, so anyone
// holding the log and the key can recompute every hash and check the chain
// against them. Nothing here consults the in-memory events; it reads the file.
//
// What it reports, and why each severity is what it is:
//
//   - A CHAIN= record whose content does not match its own hash: CRITICAL. The
//     line was edited, or forged without the key.
//   - CHAIN= records that are not consecutive entries of the chain, in order:
//     CRITICAL. That is a record deleted from the middle of the log, or one
//     inserted, or the file reordered.
//   - Chain entries left over AFTER the log's last record: CRITICAL. A record
//     is always written before it is chained, so the chain can only run past
//     the end of the log if records were removed from that end. (Chain entries
//     BEFORE the log's first record are normal — audit.log rotates and the
//     chain does not.)
//   - Log records the chain has not caught up with yet: ADVISORY. Log() writes
//     the line, releases the file lock, then signs; a verification that lands
//     inside that window legitimately sees the log one record ahead.
//   - Legacy SIG= or unsigned records: ADVISORY. They predate this linkage and
//     must not be retroactively called tampering.
func (p *AuditProtector) VerifyChainAgainstLog(logPath string) (bool, []string, error) {
	data, err := os.ReadFile(logPath)
	if err != nil {
		if os.IsNotExist(err) {
			return true, nil, nil
		}
		return false, nil, fmt.Errorf("failed to read audit log: %w", err)
	}

	// Snapshot the chain AFTER reading the log, so the only skew possible is
	// the benign one (the chain having caught up), never a false CRITICAL.
	p.mu.RLock()
	chain := make([]LogChainEntry, len(p.chain))
	copy(chain, p.chain)
	p.mu.RUnlock()

	keys := p.verifyKeys()
	issues := make([]string, 0)

	// Recompute each chain-linked record's hash from the file itself.
	var linked []auditChainRecord
	var legacy int
	critical := false
	for i, line := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		content, sig, chainLinked := SplitAuditLogLine(line)
		if !chainLinked {
			legacy++
			continue
		}
		if !p.verifyLine(content, sig, keys) {
			issues = append(issues, fmt.Sprintf(
				"CRITICAL: audit-log line %d does not match the hash it carries — the record was modified or forged without the HMAC key", i+1))
			critical = true
			continue
		}
		linked = append(linked, auditChainRecord{lineNo: i + 1, hash: sig})
	}

	if legacy > 0 {
		issues = append(issues, fmt.Sprintf(
			"ADVISORY: %d audit-log record(s) predate chain-linked signing and cannot be re-derived from the file; %d record(s) can", legacy, len(linked)))
	}
	// P0-58: a log with no chain-linked records used to return here, and that
	// single line was the whole of the zero-byte-truncation hole -- an empty
	// audit.log produced len(linked) == 0 and a clean PASS while every one of
	// its records sat named in audit_chain.json beside it. The accounting pass
	// below is exactly the check that must still run in that case, so this
	// returns only AFTER it, and only the anchor/ordering walk (which needs a
	// record to anchor on) is skipped.
	if len(linked) == 0 {
		accountCriticals, accountAdvisories := p.accountForDeletedRecords(chain, logPath, keys, nil)
		issues = append(issues, accountCriticals...)
		issues = append(issues, accountAdvisories...)
		return !critical && len(accountCriticals) == 0, issues, nil
	}

	// Anchor: where in the chain does the log's first chain-linked record sit?
	// Identical events inside the same second render identical bytes and so
	// hash identically, which means the anchor can be ambiguous; try every
	// candidate and accept the first that yields a clean consecutive walk.
	starts := make([]int, 0, 4)
	for i := range chain {
		if hmac.Equal([]byte(chain[i].EventHash), []byte(linked[0].hash)) {
			starts = append(starts, i)
		}
	}
	if len(starts) == 0 {
		issues = append(issues, fmt.Sprintf(
			"CRITICAL: the record on audit-log line %d is chain-linked but appears nowhere in the chain (%d entries) — the chain has been truncated or replaced",
			linked[0].lineNo, len(chain)))
		// The accounting still runs: "which records are gone" is the question a
		// reviewer has to answer next, and it is answerable here.
		accountCriticals, accountAdvisories := p.accountForDeletedRecords(chain, logPath, keys, linked)
		issues = append(issues, accountCriticals...)
		issues = append(issues, accountAdvisories...)
		return false, issues, nil
	}

	var firstCriticals, firstAdvisories []string
	matched := false
	start := starts[0]
	for n, candidate := range starts {
		criticals, advisories := walkChainAgainstRecords(chain, candidate, linked)
		if len(criticals) == 0 {
			matched = true
			start = candidate
			issues = append(issues, advisories...)
			break
		}
		if n == 0 {
			firstCriticals, firstAdvisories = criticals, advisories
		}
	}
	if !matched {
		issues = append(issues, firstCriticals...)
		issues = append(issues, firstAdvisories...)
		// P0-58: the walk has established that the log does not sit where the
		// chain says, and it reports that as a POSITION -- "line 5 does not
		// match chain entry 4". That is the wrong noun for a reviewer holding
		// an incident. Run the accounting on this path too so the finding names
		// the records that are actually GONE, by chain index and timestamp,
		// rather than the first line at which the mismatch became visible.
		accountCriticals, accountAdvisories := p.accountForDeletedRecords(chain, logPath, keys, linked)
		issues = append(issues, accountCriticals...)
		issues = append(issues, accountAdvisories...)
		return false, issues, nil
	}

	// Chain entries past the log's last record mean records were removed from
	// the end of the log. The reverse skew (log ahead of chain) is handled
	// inside the walk as an advisory.
	if tail := len(chain) - (start + len(linked)); tail > 0 {
		issues = append(issues, fmt.Sprintf(
			"CRITICAL: the chain holds %d entr(ies) after the last record in %s — record(s) were removed from the end of the log",
			tail, logPath))
		critical = true
	}

	// P0-58: and finally, the check the walk above cannot make.
	//
	// The walk asks whether the records that ARE in the log sit where the chain
	// says they should. That question has a clean answer for the deletions the
	// walk was built to catch and no answer at all for the ones it was not: a
	// record removed from the FRONT just moves the anchor, and chain entries
	// before the anchor are excused as rotation. accountForDeletedRecords asks
	// the other question -- for every record the chain says exists, is it still
	// on disk anywhere -- and that one has no such escape.
	accountCriticals, accountAdvisories := p.accountForDeletedRecords(chain, logPath, keys, linked)
	issues = append(issues, accountCriticals...)
	issues = append(issues, accountAdvisories...)
	if len(accountCriticals) > 0 {
		critical = true
	}

	return !critical, issues, nil
}

// accountForDeletedRecords requires every chain entry that claims a
// re-derivable EventHash to still have a record on disk that hashes to it.
//
// P0-58. THIS IS THE DELETION DETECTOR. Everything else in this file asks
// questions ABOUT the records that are present; only this asks whether the
// records that should be present still are.
//
// The asset it uses is the one that already survives the attack. Deleting log
// records -- one line, one of a duplicated pair, the first line, or the whole
// file -- leaves audit_chain.json and audit_witness.txt untouched, and the
// chain names every record that was ever signed, in order, by a hash the record
// itself reproduces. The gap is visible the moment anyone looks from the
// chain's side rather than the log's.
//
// SCOPE, stated plainly because the previous claim was not:
//
//   - COVERED: every record whose chain entry carries HashScheme. Its deletion
//     is a CRITICAL finding naming the chain index and the record's timestamp.
//   - NOT COVERED: records that never entered the chain -- legacy " | SIG="
//     records and unsigned records. Nothing independent of the log ever
//     recorded that they existed, so nothing can notice they are gone. On the
//     reference install that is the overwhelming majority of the file, and
//     MeasureAuditCoverage is what quantifies it.
//
// ROTATION, not a loophole. A record legitimately leaves audit.log when the log
// rotates, so a chain entry unmatched in the active log is re-checked against
// every rotated archive beside it before it is called a deletion. The archives
// are read only when something is actually unmatched, so the common case does
// not pay for them.
//
// A record found in an archive is COUNTED ONLY IF ITS SIGNATURE VERIFIES. That
// closes the obvious forgery: an attacker who deletes a record from the active
// log could otherwise paste the chain's own EventHash onto a junk line in an
// archive and satisfy the accounting. The hash has to be the HMAC of the bytes
// that carry it, and producing that needs the key.
func (p *AuditProtector) accountForDeletedRecords(chain []LogChainEntry, logPath string, keys [][]byte, linked []auditChainRecord) (criticals, advisories []string) {
	// Which entries make a claim that can be checked at all.
	required := make([]LogChainEntry, 0, len(chain))
	unmarked := 0
	for _, e := range chain {
		if e.HashScheme == chainHashSchemeLineHMAC {
			required = append(required, e)
			continue
		}
		unmarked++
	}
	if len(required) == 0 {
		if unmarked > 0 {
			advisories = append(advisories, fmt.Sprintf(
				"ADVISORY: %d chain entr(ies) predate re-derivable EventHashes, so the deletion of their records cannot be detected; 0 entr(ies) can", unmarked))
		}
		return nil, advisories
	}

	// A multiset, not a set. Two byte-identical records inside the same second
	// render identical bytes and therefore hash identically -- the real log
	// contains exactly that, a duplicated SPILLAGE_DETECTED pair -- so deleting
	// ONE of them must still be a finding. Counting occurrences is what makes
	// that true; a set membership test would let the survivor stand as proof of
	// both.
	have := make(map[string]int, len(linked))
	for _, rec := range linked {
		have[rec.hash]++
	}

	missing := make([]LogChainEntry, 0)
	for _, e := range required {
		if have[e.EventHash] > 0 {
			have[e.EventHash]--
			continue
		}
		missing = append(missing, e)
	}

	// Only now, and only if something is unaccounted for, pay for the archives.
	if len(missing) > 0 {
		archived, err := p.countArchivedChainRecords(logPath, keys)
		if err != nil {
			criticals = append(criticals, fmt.Sprintf(
				"CRITICAL: %d chain entr(ies) have no record in %s and the rotated archives could not be read to rule out rotation: %v",
				len(missing), logPath, err))
			return criticals, advisories
		}
		stillMissing := make([]LogChainEntry, 0, len(missing))
		for _, e := range missing {
			if archived[e.EventHash] > 0 {
				archived[e.EventHash]--
				continue
			}
			stillMissing = append(stillMissing, e)
		}
		missing = stillMissing
	}

	if len(missing) > 0 {
		criticals = append(criticals, fmt.Sprintf(
			"CRITICAL: %d of %d chain-attested audit record(s) are GONE — the chain names them but no record in %s or its rotated archives hashes to them, which is deletion or truncation of the audit log (%s)",
			len(missing), len(required), logPath, summariseMissingEntries(missing)))
	}
	if unmarked > 0 {
		advisories = append(advisories, fmt.Sprintf(
			"ADVISORY: %d chain entr(ies) predate re-derivable EventHashes, so the deletion of their records cannot be detected; %d entr(ies) can", unmarked, len(required)))
	}
	return criticals, advisories
}

// countArchivedChainRecords tallies the VERIFIED chain-linked record hashes in
// every rotated archive beside logPath. An unverifiable record is not counted:
// it cannot stand in for a record the chain attests, because anyone can write a
// line and anyone can copy a hash out of audit_chain.json, but only the key
// holder can make the second be the HMAC of the first.
func (p *AuditProtector) countArchivedChainRecords(logPath string, keys [][]byte) (map[string]int, error) {
	archives, err := DiscoverRotatedAuditLogs(logPath)
	if err != nil {
		return nil, err
	}

	// ArchiveLogs MOVES rotated logs into <dir>/archive/ and deletes the
	// originals, so DiscoverRotatedAuditLogs -- which looks only at siblings of
	// the active log -- stops seeing them the moment archival runs.
	//
	// Without this, running `rigrun audit archive` would make every archived
	// record read as DELETED. That is the failure mode that kills a control:
	// a check that screams on a routine, documented, product-initiated
	// operation gets switched off, and the real deletion goes with it. The
	// archived copy is byte-verified against the original before the original
	// is removed (verifyArchive), so the records are genuinely still there.
	archived, err := DiscoverArchivedAuditLogs(logPath)
	if err != nil {
		return nil, err
	}
	archives = append(archives, archived...)

	counts := make(map[string]int)
	for _, a := range archives {
		data, err := os.ReadFile(a)
		if err != nil {
			// A rotated archive that cannot be read must not be silently
			// skipped: skipping it would make the log look MORE deleted, and
			// reporting a deletion that did not happen trains the reader to
			// ignore the finding that did.
			return nil, fmt.Errorf("reading rotated archive %s: %w", a, err)
		}
		for _, line := range strings.Split(string(data), "\n") {
			if strings.TrimSpace(line) == "" {
				continue
			}
			content, sig, chainLinked := SplitAuditLogLine(line)
			if !chainLinked || !p.verifyLine(content, sig, keys) {
				continue
			}
			counts[sig]++
		}
	}
	return counts, nil
}

// DiscoverArchivedAuditLogs returns the audit logs that ArchiveLogs has moved
// into <dir>/archive/, oldest first.
//
// The name pattern is the same one DiscoverRotatedAuditLogs derives from
// rotateLocked, because archival copies the rotated file under its existing
// name -- it renames the directory the record lives in, not the record.
// A missing archive directory is not an error: most installs have never run
// `rigrun audit archive`.
func DiscoverArchivedAuditLogs(logPath string) ([]string, error) {
	dir := filepath.Join(filepath.Dir(logPath), "archive")
	ext := filepath.Ext(logPath)
	base := strings.TrimSuffix(filepath.Base(logPath), ext)

	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("reading audit archive directory %s: %w", dir, err)
	}

	var found []string
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if !strings.HasPrefix(name, base+"_") || !strings.HasSuffix(name, ext) {
			continue
		}
		stamp := strings.TrimSuffix(strings.TrimPrefix(name, base+"_"), ext)
		if _, err := time.Parse("20060102_150405", stamp); err != nil {
			continue
		}
		found = append(found, filepath.Join(dir, name))
	}
	sort.Strings(found)
	return found, nil
}

// summariseMissingEntries names the deleted records without letting one finding
// become the whole report. A reviewer needs the chain index and the timestamp:
// the index locates the entry in audit_chain.json, the timestamp says which
// window of activity was erased.
func summariseMissingEntries(missing []LogChainEntry) string {
	const show = 10
	parts := make([]string, 0, show+1)
	for i, e := range missing {
		if i == show {
			parts = append(parts, fmt.Sprintf("and %d more", len(missing)-show))
			break
		}
		parts = append(parts, fmt.Sprintf("chain entry %d at %s", e.Index, e.Timestamp.Format(time.RFC3339)))
	}
	return strings.Join(parts, ", ")
}

// auditChainRecord is one chain-linked record recovered from the log file: the
// physical line it sits on and the hash that line carries for itself.
type auditChainRecord struct {
	lineNo int
	hash   string
}

// walkChainAgainstRecords requires the log's chain-linked records to be
// chain[start], chain[start+1], ... in order and with no gaps. Criticals
// invalidate the anchor; advisories do not.
func walkChainAgainstRecords(chain []LogChainEntry, start int, linked []auditChainRecord) (criticals, advisories []string) {
	for i, rec := range linked {
		idx := start + i
		if idx >= len(chain) {
			// The log is ahead of the chain: Log() writes the line, releases
			// the file lock, then signs. This is that window, not tampering.
			advisories = append(advisories, fmt.Sprintf(
				"ADVISORY: audit-log line %d is written but not yet in the chain (%d entries) — signing is in flight",
				rec.lineNo, len(chain)))
			continue
		}
		if !hmac.Equal([]byte(chain[idx].EventHash), []byte(rec.hash)) {
			criticals = append(criticals, fmt.Sprintf(
				"CRITICAL: audit-log line %d does not match chain entry %d — a record was deleted from, inserted into, or reordered within the log",
				rec.lineNo, idx))
		}
	}
	return criticals, advisories
}

// DetectTampering checks for any signs of log tampering.
// Returns a detailed report of any anomalies detected.
func (p *AuditProtector) DetectTampering() (*TamperReport, error) {
	valid, issues, err := p.VerifyLogIntegrity()
	if err != nil {
		return nil, err
	}

	report := &TamperReport{
		Timestamp:   time.Now(),
		Verified:    valid,
		ChainLength: len(p.chain),
		Issues:      issues,
	}

	// Additional tampering checks
	p.checkFilePermissions(report)
	p.checkFileTimestamps(report)

	// ADDED: Verify external witness
	witnessValid, witnessIssues, err := p.VerifyWitness()
	if err != nil {
		report.Issues = append(report.Issues, fmt.Sprintf("Witness verification error: %v", err))
		report.Verified = false
	} else if !witnessValid {
		report.Issues = append(report.Issues, witnessIssues...)
		report.Verified = false
	}

	// AU-9: per-line content signatures (detects modified/forged lines in the
	// current audit.log; advisory for unsigned legacy lines).
	lineValid, lineIssues, lerr := p.VerifyLogLineSignatures(p.auditLogPath)
	if lerr != nil {
		report.Issues = append(report.Issues, fmt.Sprintf("Line-signature verification error: %v", lerr))
		report.Verified = false
	} else {
		report.Issues = append(report.Issues, lineIssues...)
		if !lineValid {
			report.Verified = false
		}
	}

	return report, nil
}

// TamperReport contains the results of tampering detection.
type TamperReport struct {
	Timestamp          time.Time `json:"timestamp"`
	Verified           bool      `json:"verified"`
	ChainLength        int       `json:"chain_length"`
	Issues             []string  `json:"issues"`
	PermissionIssues   []string  `json:"permission_issues"`
	TimestampAnomalies []string  `json:"timestamp_anomalies"`
}

// checkFilePermissions verifies that the audit log, the HMAC chain, and the
// external witness are owner-only.
//
// The mode-bit test this replaced (mode.Perm()&0077 != 0) was inert on Windows:
// os.Stat there synthesises 0666 for every writable file regardless of the NTFS
// DACL, so the expression tested the same constant whether the file was locked
// down or shared with Everyone. It could neither pass for a hardened file nor
// fail for an open one. auditfile.VerifyFileSecurity reads the mode on Unix and
// walks the DACL against an allowlist of principals on Windows, so it answers
// the question on both platforms.
//
// The chain and the witness are checked, not just the log, because they are the
// tamper-evidence itself: a readable log leaks records, but a WRITABLE chain
// lets an attacker re-derive the hashes over edited records and hand back a log
// that verifies clean.
func (p *AuditProtector) checkFilePermissions(report *TamperReport) {
	report.PermissionIssues = make([]string, 0)

	for _, target := range []struct{ label, path string }{
		{"Audit log", p.auditLogPath},
		{"Chain file", p.chainFile},
		{"Witness file", p.witnessFile},
	} {
		if _, err := os.Stat(target.path); err != nil {
			// A file that does not exist yet is not an exposure.
			continue
		}
		if err := auditfile.VerifyFileSecurity(target.path); err != nil {
			report.PermissionIssues = append(report.PermissionIssues,
				fmt.Sprintf("%s is not owner-only: %v", target.label, err))
		}
	}
}

// checkFileTimestamps checks for anomalous file modification times.
func (p *AuditProtector) checkFileTimestamps(report *TamperReport) {
	report.TimestampAnomalies = make([]string, 0)

	// Check if file modification time is newer than last chain entry
	if len(p.chain) > 0 {
		lastEntry := p.chain[len(p.chain)-1]
		if info, err := os.Stat(p.auditLogPath); err == nil {
			modTime := info.ModTime()
			// Allow 1 minute grace period for clock skew
			if modTime.After(lastEntry.Timestamp.Add(1 * time.Minute)) {
				report.TimestampAnomalies = append(report.TimestampAnomalies,
					fmt.Sprintf("File modified after last chain entry: file=%s, chain=%s",
						modTime.Format(time.RFC3339), lastEntry.Timestamp.Format(time.RFC3339)))
			}
		}
	}
}

// LOG PROTECTION

// ProtectLogs applies protective measures to audit log files.
// Sets restrictive permissions and marks as system/immutable if supported.
func (p *AuditProtector) ProtectLogs() error {
	p.mu.Lock()
	defer p.mu.Unlock()

	// AU-9: os.Chmod is not enough. On Windows it only toggles the read-only
	// attribute and leaves the DACL -- the actual access control -- untouched,
	// so the two calls this replaced reported success while changing nothing.
	// auditfile.SecureFile enforces owner-only and then re-reads to prove it.
	for _, path := range []string{p.auditLogPath, p.chainFile, p.witnessFile} {
		if _, err := os.Stat(path); err != nil {
			// Nothing written there yet; the write paths harden on creation.
			continue
		}
		if err := auditfile.SecureFile(path); err != nil {
			return fmt.Errorf("AU-9: cannot protect %s: %w", path, err)
		}
	}

	// On Unix systems, try to make logs append-only (requires root)
	// This is a best-effort operation
	// chattr +a would be called here on Linux if running as root

	return nil
}

// GetLogHash returns the hash of the current log state.
func (p *AuditProtector) GetLogHash() (string, error) {
	p.mu.RLock()
	defer p.mu.RUnlock()

	if len(p.chain) == 0 {
		return "", nil
	}

	// Return the chain hash of the latest entry
	return p.chain[len(p.chain)-1].ChainHash, nil
}

// LOG ARCHIVAL

// ArchiveLogs archives old audit logs securely.
// Moves logs older than retentionDays to an archive directory.
func (p *AuditProtector) ArchiveLogs(retentionDays int) error {
	p.mu.Lock()
	defer p.mu.Unlock()

	if retentionDays <= 0 {
		retentionDays = DefaultRetentionDays
	}

	// Create archive directory, owner-only and non-inheriting.
	//
	// The container matters as much as the files: MkdirAll's mode applies only
	// on creation, and on Windows a fresh archive/ inherits ~/.rigrun's DACL
	// and stamps it onto every archived log copied into it.
	archiveDir := filepath.Join(filepath.Dir(p.auditLogPath), "archive")
	if err := SecureStateDir(archiveDir); err != nil {
		return fmt.Errorf("failed to create archive directory: %w", err)
	}

	// Find old log files to archive
	cutoffTime := time.Now().AddDate(0, 0, -retentionDays)

	// Look for rotated log files
	dir := filepath.Dir(p.auditLogPath)
	baseFile := filepath.Base(p.auditLogPath)
	ext := filepath.Ext(baseFile)
	baseName := strings.TrimSuffix(baseFile, ext)

	entries, err := os.ReadDir(dir)
	if err != nil {
		return fmt.Errorf("failed to read log directory: %w", err)
	}

	archivedCount := 0
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}

		// Check if this is a rotated log file
		name := entry.Name()
		if !strings.HasPrefix(name, baseName) || name == baseFile {
			continue
		}

		// Check file age
		info, err := entry.Info()
		if err != nil {
			continue
		}

		if info.ModTime().Before(cutoffTime) {
			// Archive this file
			srcPath := filepath.Join(dir, name)
			dstPath := filepath.Join(archiveDir, name)

			// Copy file to archive
			if err := copyFile(srcPath, dstPath); err != nil {
				fmt.Fprintf(os.Stderr, "[AU-9 WARN] Failed to archive %s: %v\n", name, err)
				continue
			}

			// Verify copy
			if err := p.verifyArchive(srcPath, dstPath); err != nil {
				fmt.Fprintf(os.Stderr, "[AU-9 WARN] Archive verification failed for %s: %v\n", name, err)
				// Don't delete source if verification fails
				continue
			}

			// Delete original after successful archive
			if err := os.Remove(srcPath); err != nil {
				fmt.Fprintf(os.Stderr, "[AU-9 WARN] Failed to remove archived file %s: %v\n", name, err)
			} else {
				archivedCount++
			}
		}
	}

	if archivedCount > 0 {
		// Log archival event
		AuditLogEvent("", "AUDIT_ARCHIVED", map[string]string{
			"count":     fmt.Sprintf("%d", archivedCount),
			"retention": fmt.Sprintf("%d days", retentionDays),
		})
	}

	return nil
}

// verifyArchive verifies that an archived file matches the original.
func (p *AuditProtector) verifyArchive(srcPath, dstPath string) error {
	// Compute hash of source file
	srcHash, err := hashFile(srcPath)
	if err != nil {
		return fmt.Errorf("failed to hash source: %w", err)
	}

	// Compute hash of destination file
	dstHash, err := hashFile(dstPath)
	if err != nil {
		return fmt.Errorf("failed to hash destination: %w", err)
	}

	// SECURITY: Constant-time comparison prevents timing attacks
	if !hmac.Equal([]byte(srcHash), []byte(dstHash)) {
		return fmt.Errorf("archive verification failed: hash mismatch")
	}

	return nil
}

// HELPER FUNCTIONS

// computeHash computes SHA-256 HMAC hash of data.
func (p *AuditProtector) computeHash(data []byte) string {
	mac := hmac.New(sha256.New, p.hmacKey)
	mac.Write(data)
	return hex.EncodeToString(mac.Sum(nil))
}

// loadChain loads the audit chain from disk.
func (p *AuditProtector) loadChain() error {
	data, err := os.ReadFile(p.chainFile)
	if err != nil {
		return err
	}

	return json.Unmarshal(data, &p.chain)
}

// saveChain saves the audit chain to disk (acquires lock).
// Note: For AU-5 compliance, use saveChainWithRetry instead which provides retry logic.
func (p *AuditProtector) saveChain() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.saveChainLocked()
}

// loadOrGenerateHMACKey is DEPRECATED - use AuditHMACKeyManager instead.
// This function is kept for backward compatibility during migration.
// SECURITY WARNING: This function auto-generates keys which violates AU-9.
// For NIST 800-53 AU-9 compliance, use AuditHMACKeyManager.LoadKey() which
// requires explicit key configuration and does not auto-generate keys.
//
// Deprecated: Use NewAuditHMACKeyManager(dir).LoadKey() instead.
func loadOrGenerateHMACKey(dir string) ([]byte, error) {
	// Delegate to the new key manager for proper multi-source loading
	keyManager := NewAuditHMACKeyManager(dir)
	key, _, err := keyManager.LoadKey()
	return key, err
}

// hashFile computes SHA-256 hash of a file.
func hashFile(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()

	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return "", err
	}

	return hex.EncodeToString(hash.Sum(nil)), nil
}

// copyFile copies a file from src to dst.
func copyFile(src, dst string) error {
	srcFile, err := os.Open(src)
	if err != nil {
		return err
	}
	defer srcFile.Close()

	dstFile, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return err
	}
	defer dstFile.Close()

	if _, err := io.Copy(dstFile, srcFile); err != nil {
		return err
	}

	if err := dstFile.Sync(); err != nil {
		return err
	}

	// AU-9: an archived audit record is still an audit record.
	//
	// The 0600 above is the same non-guarantee it is everywhere else -- masked
	// by the umask, ignored when the destination already exists, and not access
	// control at all on Windows, where the new file simply inherits the archive
	// directory's DACL. ArchiveLogs DELETES the source after this copy
	// verifies, so whatever this file lands as is the only remaining copy of
	// those records, permanently. Hardening the active log while its archive
	// stays group-readable moves the exposure rather than closing it.
	//
	// Fail closed: returning the error makes ArchiveLogs skip the delete, so
	// the record survives at its original permissions rather than being moved
	// to a worse one.
	if err := auditfile.SecureFile(dst); err != nil {
		return fmt.Errorf("AU-9: archived audit log %s cannot be made owner-only: %w", dst, err)
	}

	return nil
}

// EXTERNAL WITNESS (Hash Anchoring)

// writeWitness writes a hash witness to an external file.
// This provides an independent integrity check - if someone replaces the entire
// audit chain, the witness file will reveal the discrepancy.
func (p *AuditProtector) writeWitness(entry LogChainEntry) error {
	// Open witness file for appending
	file, err := os.OpenFile(p.witnessFile, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return fmt.Errorf("failed to open witness file: %w", err)
	}
	defer file.Close()

	// AU-9: harden before the first anchor lands, not after. The mode above
	// applies only on creation and only after the umask, so a witness file
	// created under umask 022 -- or inherited from an earlier run -- stays
	// group/other-writable for good. The witness is the independent anchor that
	// catches wholesale replacement of the chain; if another principal can
	// append to it, they can re-anchor a forged chain and the check passes.
	if err := auditfile.SecureFile(p.witnessFile); err != nil {
		return fmt.Errorf("AU-9: audit witness %s cannot be made owner-only: %w", p.witnessFile, err)
	}

	// Write witness entry: timestamp|index|chain_hash
	witness := fmt.Sprintf("%s|%d|%s\n",
		entry.Timestamp.Format(time.RFC3339),
		entry.Index,
		entry.ChainHash)

	if _, err := file.WriteString(witness); err != nil {
		return fmt.Errorf("failed to write witness: %w", err)
	}

	return file.Sync()
}

// VerifyWitness verifies that the witness file matches the audit chain.
// This detects if the entire chain has been replaced.
func (p *AuditProtector) VerifyWitness() (bool, []string, error) {
	p.mu.RLock()
	defer p.mu.RUnlock()

	issues := make([]string, 0)

	// Read witness file
	data, err := os.ReadFile(p.witnessFile)
	if err != nil {
		if os.IsNotExist(err) {
			// No witness file - acceptable for new systems
			return true, nil, nil
		}
		return false, issues, fmt.Errorf("failed to read witness file: %w", err)
	}

	lines := strings.Split(string(data), "\n")
	witnessCount := 0

	for i, line := range lines {
		if line == "" {
			continue
		}

		parts := strings.Split(line, "|")
		if len(parts) != 3 {
			issues = append(issues, fmt.Sprintf("Witness line %d has invalid format", i))
			continue
		}

		// Parse witness entry
		witnessTime, err := time.Parse(time.RFC3339, parts[0])
		if err != nil {
			issues = append(issues, fmt.Sprintf("Witness line %d has invalid timestamp", i))
			continue
		}

		var witnessIndex int
		if _, err := fmt.Sscanf(parts[1], "%d", &witnessIndex); err != nil {
			issues = append(issues, fmt.Sprintf("Witness line %d has invalid index", i))
			continue
		}

		witnessHash := parts[2]

		// Verify against chain
		if witnessIndex >= len(p.chain) {
			issues = append(issues, fmt.Sprintf("Witness entry %d references non-existent chain index %d",
				i, witnessIndex))
			continue
		}

		chainEntry := p.chain[witnessIndex]
		// SECURITY: Constant-time comparison prevents timing attacks
		if !hmac.Equal([]byte(chainEntry.ChainHash), []byte(witnessHash)) {
			issues = append(issues, fmt.Sprintf("Witness entry %d hash mismatch: witness=%s, chain=%s",
				i, witnessHash, chainEntry.ChainHash))
		}

		if !chainEntry.Timestamp.Equal(witnessTime) {
			issues = append(issues, fmt.Sprintf("Witness entry %d timestamp mismatch: witness=%s, chain=%s",
				i, witnessTime.Format(time.RFC3339), chainEntry.Timestamp.Format(time.RFC3339)))
		}

		witnessCount++
	}

	// Check if witness has fewer entries than chain (suspicious)
	if witnessCount < len(p.chain) {
		issues = append(issues, fmt.Sprintf("Witness has fewer entries (%d) than chain (%d) - possible tampering",
			witnessCount, len(p.chain)))
	}

	valid := len(issues) == 0
	return valid, issues, nil
}

// AU-5 CONFIGURATION

// SetStrictMode enables or disables strict mode for AU-5 compliance.
// When enabled, operations will halt if audit logging fails.
func (p *AuditProtector) SetStrictMode(strict bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.strictMode = strict
}

// IsStrictMode returns whether strict mode is enabled.
func (p *AuditProtector) IsStrictMode() bool {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.strictMode
}

// SetRetryConfig configures the retry behavior for AU-5 compliance.
// maxRetries: Maximum number of retry attempts (default: 3)
// baseWait: Base wait time for exponential backoff (default: 100ms)
func (p *AuditProtector) SetRetryConfig(maxRetries int, baseWait time.Duration) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if maxRetries > 0 {
		p.maxRetries = maxRetries
	}
	if baseWait > 0 {
		p.retryBaseWait = baseWait
	}
}

// GetRetryConfig returns the current retry configuration.
func (p *AuditProtector) GetRetryConfig() (maxRetries int, baseWait time.Duration) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.maxRetries, p.retryBaseWait
}

// AU-9: KEY ROTATION

// RotateKey rotates the HMAC key and optionally re-signs existing entries.
// NIST 800-53 AU-9: Supports key rotation for audit log protection.
// Parameters:
//   - resignEntries: If true, all existing chain entries will be re-signed with the new key
//
// Returns RotationResult with details about the rotation operation.
func (p *AuditProtector) RotateKey(resignEntries bool) (*RotationResult, error) {
	if p.keyManager == nil {
		return nil, fmt.Errorf("key manager not initialized - cannot rotate key")
	}

	result, err := p.keyManager.RotateKey(p, resignEntries)
	if err != nil {
		return nil, fmt.Errorf("key rotation failed: %w", err)
	}

	// Update our local key reference
	p.mu.Lock()
	p.hmacKey = p.keyManager.GetCurrentKey()
	p.mu.Unlock()

	return result, nil
}

// GetKeyMetadata returns metadata about the current HMAC key.
// Returns nil if key manager is not initialized.
func (p *AuditProtector) GetKeyMetadata() *HMACKeyMetadata {
	if p.keyManager == nil {
		return nil
	}
	return p.keyManager.GetKeyMetadata()
}

// GetKeyManager returns the underlying key manager.
// Returns nil if key manager is not initialized.
func (p *AuditProtector) GetKeyManager() *AuditHMACKeyManager {
	return p.keyManager
}

// Close cleans up AuditProtector resources and zeros sensitive key material.
// SECURITY: Zero key material to prevent memory disclosure
func (p *AuditProtector) Close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	// Zero the HMAC key
	if p.hmacKey != nil {
		ZeroBytes(p.hmacKey)
		p.hmacKey = nil
	}
	// Close the key manager (which zeros its keys)
	if p.keyManager != nil {
		p.keyManager.Close()
	}
}

// GLOBAL INSTANCE

// All access to globalProtector goes through globalProtectorMu. The earlier
// sync.Once + lock-free getter read (mirroring the bug already fixed for the
// global logger) could return nil mid-install and raced the locked writer
// under -race; a single mutex with a lazy nil-check is the whole design.
var (
	globalProtector   *AuditProtector
	globalProtectorMu sync.Mutex
)

// globalProtectorInitErr holds initialization error for fail-secure checking
var globalProtectorInitErr error

// ensureGlobalProtectorLocked lazily constructs the default protector.
// Callers MUST hold globalProtectorMu.
func ensureGlobalProtectorLocked() {
	if globalProtector != nil {
		return
	}
	auditPath, err := DefaultAuditPath()
	if err != nil {
		// P1-31: no working-directory fallback. Without a home there is
		// nowhere legitimate to chain the audit log, and a protector
		// pointed at the current directory would report a healthy chain
		// over a file that is not the audit log.
		globalProtectorInitErr = fmt.Errorf("SECURITY CRITICAL: audit protector has no audit log path: %w", err)
		fmt.Fprintf(os.Stderr, "[SECURITY CRITICAL] %v\n", globalProtectorInitErr)
		return
	}
	globalProtector, err = NewAuditProtector(auditPath)
	if err != nil {
		globalProtectorInitErr = fmt.Errorf("SECURITY CRITICAL: audit protector init failed: %w", err)
		fmt.Fprintf(os.Stderr, "[SECURITY CRITICAL] Audit protector initialization failed: %v\n", err)
		globalProtector = &AuditProtector{
			auditLogPath: auditPath,
			chain:        make([]LogChainEntry, 0),
		}
	}
}

// GlobalAuditProtector returns the global audit protector instance.
// SECURITY CRITICAL: Check IsHealthy() before relying on audit protection.
func GlobalAuditProtector() *AuditProtector {
	globalProtectorMu.Lock()
	defer globalProtectorMu.Unlock()
	ensureGlobalProtectorLocked()
	return globalProtector
}

// GlobalAuditProtectorHealthy returns true if the global protector initialized successfully.
// SECURITY: Callers should check this before relying on audit integrity protection.
func GlobalAuditProtectorHealthy() bool {
	globalProtectorMu.Lock()
	defer globalProtectorMu.Unlock()
	ensureGlobalProtectorLocked()
	return globalProtectorInitErr == nil
}

// GlobalAuditProtectorError returns the initialization error, if any.
func GlobalAuditProtectorError() error {
	globalProtectorMu.Lock()
	defer globalProtectorMu.Unlock()
	ensureGlobalProtectorLocked()
	return globalProtectorInitErr
}

// SetGlobalAuditProtector sets the global audit protector instance.
func SetGlobalAuditProtector(protector *AuditProtector) {
	globalProtectorMu.Lock()
	defer globalProtectorMu.Unlock()
	globalProtector = protector
	globalProtectorInitErr = nil
}
