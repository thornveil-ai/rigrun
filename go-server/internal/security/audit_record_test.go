// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// P0-23: the audit record format, and the chain's relationship to it.
//
// Two separate defects are covered here.
//
//  1. The record did not record what happened. AuditEvent.ToLogLine rendered
//     nine fields and never touched Metadata, so an AC-4 block landed on disk
//     with no classification and no tier, and `grep -c classification
//     ~/.rigrun/audit.log` returned 0 across 24,878 records.
//
//  2. The chain covered bytes the file did not contain. SignLogEntry hashed
//     json.Marshal(entry) — Metadata included — so no holder of audit.log and
//     the HMAC key could re-derive a single EventHash from it. The chain was
//     unverifiable from the evidence it was supposed to protect.

package security

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const testHMACKeyHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// newProtectedLogger returns a logger with an HMAC chain over its own temp dir.
func newProtectedLogger(t *testing.T) (*AuditLogger, *AuditProtector, string) {
	t.Helper()
	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")
	t.Setenv("RIGRUN_AUDIT_HMAC_KEY", testHMACKeyHex)

	logger, err := NewAuditLogger(logPath)
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	protector, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	logger.WithProtector(protector)
	t.Cleanup(func() { _ = logger.Close() })
	return logger, protector, logPath
}

func readLogLines(t *testing.T, path string) []string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading %s: %v", path, err)
	}
	var out []string
	for _, line := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(line) != "" {
			out = append(out, line)
		}
	}
	return out
}

// =============================================================================
// DEFECT 1: the record must record what happened
// =============================================================================

// TestAuditRecordCarriesItsMetadata is the minimal statement of the defect: an
// event whose entire payload is Metadata must not land on disk as a row of
// empty columns.
//
// Reverting ToLogLine to the nine-field fmt.Sprintf fails this immediately —
// that is precisely the record shape the real log is full of.
func TestAuditRecordCarriesItsMetadata(t *testing.T) {
	logger, _, logPath := newProtectedLogger(t)

	if err := logger.LogEvent("route-request", "AC4_BLOCK", map[string]string{
		"classification": "CUI",
		"requested_tier": "Cloud",
		"enforced_tier":  "Local",
		"control":        "NIST 800-53 AC-4",
	}); err != nil {
		t.Fatalf("LogEvent: %v", err)
	}

	lines := readLogLines(t, logPath)
	if len(lines) != 1 {
		t.Fatalf("expected exactly 1 record, got %d: %v", len(lines), lines)
	}
	record := lines[0]

	// Greppable: these are the questions a human asks of this file.
	for _, want := range []string{"AC4_BLOCK", "route-request", "classification", "CUI", "NIST 800-53 AC-4"} {
		if !strings.Contains(record, want) {
			t.Errorf("audit record does not contain %q.\nrecord: %s", want, record)
		}
	}
}

// TestAuditRecordRoundTrips proves the record is not merely greppable but
// recoverable: every field written can be read back, including values chosen to
// break a pipe-delimited format.
func TestAuditRecordRoundTrips(t *testing.T) {
	cases := []struct {
		name  string
		event AuditEvent
	}{
		{
			name: "plain",
			event: AuditEvent{
				EventType: "QUERY", SessionID: "sess-1", UserID: "jesse",
				Tier: "local", Query: "what is rust", Tokens: 42, Cost: 1.25, Success: true,
			},
		},
		{
			name: "metadata only",
			event: AuditEvent{
				EventType: "AC4_BLOCK", SessionID: "route-request", Success: true,
				Metadata: map[string]string{"classification": "CUI", "enforced_tier": "Local"},
			},
		},
		{
			// The delimiter, inside every field that can hold arbitrary text.
			name: "values containing the delimiter",
			event: AuditEvent{
				EventType: "PIPE|EVENT", SessionID: "a | b", UserID: "user | name",
				Tier: "local|cloud", Query: "SELECT a | b FROM t", Success: false,
				Error:    "failed | badly",
				Metadata: map[string]string{"reason": "blocked | by | AC-4", "note": " | SIG=deadbeef"},
			},
		},
		{
			name: "values containing newlines, tabs, backslashes and quotes",
			event: AuditEvent{
				EventType: "MULTILINE", SessionID: "s", Success: false,
				Query:    "line1\nline2\r\nline3\ttabbed",
				Error:    "C:\\Users\\Jesse\\new\\path \"quoted\"",
				Metadata: map[string]string{"path": "C:\\a\\b", "text": "x\ny"},
			},
		},
		{
			name: "unicode",
			event: AuditEvent{
				EventType: "UNICODE", SessionID: "sess-ar", Success: true,
				Query:    "ما هو الصدأ؟",
				Metadata: map[string]string{"lang": "ar", "emoji-free": "日本語"},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			original := tc.event
			original.Timestamp = time.Date(2026, 8, 23, 10, 30, 15, 0, time.Local)

			line, err := original.Render()
			if err != nil {
				t.Fatalf("Render: %v", err)
			}

			// One event is one physical line, always.
			if strings.ContainsAny(line, "\r\n") {
				t.Fatalf("rendered record contains a raw line break, so it is not one record: %q", line)
			}

			parsed, err := ParseAuditLogLine(line)
			if err != nil {
				t.Fatalf("ParseAuditLogLine(%q): %v", line, err)
			}
			if !parsed.Timestamp.Equal(original.Timestamp) {
				t.Errorf("timestamp: got %v want %v", parsed.Timestamp, original.Timestamp)
			}
			parsed.Timestamp = original.Timestamp
			if !reflect.DeepEqual(*parsed, original) {
				t.Errorf("record does not round-trip.\n line:   %s\n parsed: %#v\n want:   %#v", line, *parsed, original)
			}
		})
	}
}

// TestAuditRecordDelimiterCannotForgeAColumn is the delimiter-safety statement
// on its own: a value carrying " | " must not become two columns, and a value
// carrying a signature suffix must not become a signature.
func TestAuditRecordDelimiterCannotForgeAColumn(t *testing.T) {
	benign := AuditEvent{
		Timestamp: time.Now(), EventType: "E", SessionID: "s", Success: true,
		Query: "harmless",
	}
	hostile := AuditEvent{
		Timestamp: time.Now(), EventType: "E", SessionID: "s", Success: true,
		Query: "harmless | INJECTED | SUCCESS",
		Metadata: map[string]string{
			"payload": "x | y | z | SIG=deadbeef",
		},
	}

	benignLine, err := benign.Render()
	if err != nil {
		t.Fatalf("Render benign: %v", err)
	}
	hostileLine, err := hostile.Render()
	if err != nil {
		t.Fatalf("Render hostile: %v", err)
	}

	benignCols := len(strings.Split(benignLine, auditFieldSep))
	hostileCols := len(strings.Split(hostileLine, auditFieldSep))
	// The hostile record has metadata and the benign one does not, so exactly
	// one extra column is expected — and not one more than that.
	if hostileCols != benignCols+1 {
		t.Errorf("delimiter-bearing values changed the column count: benign=%d hostile=%d\n benign:  %s\n hostile: %s",
			benignCols, hostileCols, benignLine, hostileLine)
	}

	// And the embedded " | SIG=" must not be mistaken for a real suffix.
	content, sig, _ := SplitAuditLogLine(hostileLine)
	if sig != "" {
		t.Errorf("an embedded signature suffix was read as a real one: sig=%q", sig)
	}
	if content != hostileLine {
		t.Errorf("SplitAuditLogLine truncated an unsigned record: %q", content)
	}
}

// TestAuditRecordWithoutMetadataIsByteIdenticalToTheLegacyFormat is the
// backward-compatibility contract. Jesse's ~/.rigrun/audit.log and twelve
// rotated archives are in the nine-column form; adding metadata as a tenth
// column that only appears when there IS metadata is what keeps those records
// readable rather than orphaning them.
func TestAuditRecordWithoutMetadataIsByteIdenticalToTheLegacyFormat(t *testing.T) {
	event := AuditEvent{
		Timestamp: time.Date(2026, 8, 22, 20, 46, 42, 0, time.Local),
		EventType: "conversation.search",
		Success:   true,
	}
	line, err := event.Render()
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	const want = "2026-08-22 20:46:42 | conversation.search |  | - |  |  |  |  | SUCCESS"
	if line != want {
		t.Errorf("a metadata-free record no longer renders in the legacy shape.\n got:  %q\n want: %q", line, want)
	}
}

// TestLegacyRecordsRemainReadableAndValid pins that nothing done here
// retroactively invalidates what is already on disk. These three lines are
// verbatim records from the real ~/.rigrun/audit.log, including the eight-column
// shape the second logger used to write.
func TestLegacyRecordsRemainReadableAndValid(t *testing.T) {
	legacy := []string{
		"2026-08-16 23:13:09 | SPILLAGE_DETECTED |  | - |  |  |  |  | SUCCESS | SIG=9b8c0a3a0105f5a3dc5b46ad03206c44c149c0d0bd5757af8bf16d642ed99f44",
		"2026-08-22 21:10:32 | AUTH_LOGIN | 7a688e1d61c98b25 | - |  |  |  |  | FAILURE",
		"2026-08-22 20:46:41 | conversation.search |  |  |  |  |  | SUCCESS",
	}

	// The nine-column records must still parse.
	for _, line := range legacy[:2] {
		event, err := ParseAuditLogLine(line)
		if err != nil {
			t.Errorf("a real legacy record no longer parses: %v\n record: %s", err, line)
			continue
		}
		if event.EventType == "" {
			t.Errorf("legacy record parsed with no event type: %s", line)
		}
	}

	// The eight-column record predates the user column and is honestly
	// rejected rather than silently misread into the wrong fields. Being
	// unparseable is not the same as being invalidated: it stays in the file,
	// it stays in the chain, and verification below still covers it.
	if _, err := ParseAuditLogLine(legacy[2]); err == nil {
		t.Error("an eight-column legacy record parsed as if it had a user column; misreading a record is worse than refusing it")
	}

	// A log made entirely of legacy records must verify: unsigned and
	// SIG=-marked records are advisories, never tampering.
	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")
	if err := os.WriteFile(logPath, []byte(strings.Join(legacy, "\n")+"\n"), 0o600); err != nil {
		t.Fatalf("writing legacy log: %v", err)
	}
	t.Setenv("RIGRUN_AUDIT_HMAC_KEY", testHMACKeyHex)
	protector, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}

	// The first line's SIG was produced under Jesse's key, not the test key,
	// so it cannot verify here — but it must be reported as a signature
	// mismatch on a legacy line, not as a chain violation.
	ok, issues, err := protector.VerifyChainAgainstLog(logPath)
	if err != nil {
		t.Fatalf("VerifyChainAgainstLog: %v", err)
	}
	if !ok {
		t.Errorf("legacy-only log was reported as tampered: %v", issues)
	}
	for _, issue := range issues {
		if strings.HasPrefix(issue, "CRITICAL") {
			t.Errorf("a legacy record produced a CRITICAL finding: %s", issue)
		}
	}
}

// =============================================================================
// DEFECT 2: the chain must be derivable from the log file alone
// =============================================================================

// TestChainIsDerivableFromTheLogFileAlone is the load-bearing test for the
// second defect, and it deliberately uses NO protector object: it reads
// audit.log, audit_chain.json and the HMAC key from disk exactly as an
// independent auditor would, recomputes every EventHash from the record bytes,
// and requires the chain to match.
//
// Revert SignLogLine to hashing json.Marshal(entry) and every comparison here
// fails, because that hash covers Metadata the line never contained and a
// nanosecond timestamp the line cannot express.
func TestChainIsDerivableFromTheLogFileAlone(t *testing.T) {
	logger, _, logPath := newProtectedLogger(t)

	events := []AuditEvent{
		{EventType: "AC4_BLOCK", SessionID: "route-request", Success: true,
			Metadata: map[string]string{"classification": "CUI", "enforced_tier": "Local"}},
		{EventType: "QUERY", SessionID: "s2", UserID: "jesse", Tier: "local", Query: "hello | world", Success: true},
		{EventType: "AUTH_LOGIN", SessionID: "s3", Success: false, Error: "bad password"},
	}
	for i := range events {
		events[i].Timestamp = time.Now()
		if err := logger.Log(events[i]); err != nil {
			t.Fatalf("Log %d: %v", i, err)
		}
	}

	// --- from here on, only files and the key ---

	key, err := hex.DecodeString(testHMACKeyHex)
	if err != nil {
		t.Fatalf("decoding the key: %v", err)
	}
	mac := func(s string) string {
		h := hmac.New(sha256.New, key)
		h.Write([]byte(s))
		return hex.EncodeToString(h.Sum(nil))
	}

	chainRaw, err := os.ReadFile(filepath.Join(filepath.Dir(logPath), "audit_chain.json"))
	if err != nil {
		t.Fatalf("reading the chain file: %v", err)
	}
	var chain []LogChainEntry
	if err := json.Unmarshal(chainRaw, &chain); err != nil {
		t.Fatalf("parsing the chain file: %v", err)
	}

	lines := readLogLines(t, logPath)
	if len(lines) != len(events) {
		t.Fatalf("expected %d records on disk, got %d", len(events), len(lines))
	}
	if len(chain) != len(lines) {
		t.Fatalf("chain has %d entries for %d records", len(chain), len(lines))
	}

	previousHash := ""
	for i, line := range lines {
		content, sig, chainLinked := SplitAuditLogLine(line)
		if !chainLinked {
			t.Fatalf("record %d carries no chain-linked signature: %s", i, line)
		}

		// P0-58: and the entry must SAY its EventHash is that kind of hash.
		// Carrying chain[i].HashScheme across below would otherwise pass
		// vacuously if the field were dropped -- both sides would be empty and
		// the deletion detector would silently lose its anchor.
		if chain[i].HashScheme != chainHashSchemeLineHMAC {
			t.Errorf("chain entry %d does not declare a re-derivable EventHash (%q); deletion of its record could not be told apart from a legacy entry",
				i, chain[i].HashScheme)
		}

		// The hash of the bytes on the line IS the chain's EventHash.
		recomputed := mac(content)
		if recomputed != sig {
			t.Errorf("record %d does not match the hash it carries.\n line: %s", i, line)
		}
		if chain[i].EventHash != recomputed {
			t.Errorf("chain entry %d cannot be derived from the log.\n chain EventHash: %s\n from the file:   %s\n record: %s",
				i, chain[i].EventHash, recomputed, line)
		}

		// Re-derive the chain hash the same way, from what the file gives us.
		entry := LogChainEntry{
			Index:        i,
			Timestamp:    chain[i].Timestamp,
			EventHash:    recomputed,
			PreviousHash: previousHash,
			// P0-58: hash_scheme is part of what ChainHash is taken over, and
			// it is right there in audit_chain.json, so an independent auditor
			// re-deriving the chain carries it across like every other field.
			// It is the marker that lets a MISSING record be told apart from a
			// legacy one -- see chainHashSchemeLineHMAC.
			HashScheme: chain[i].HashScheme,
		}
		blob, err := json.Marshal(entry)
		if err != nil {
			t.Fatalf("marshalling entry %d: %v", i, err)
		}
		derived := mac(string(blob))
		if derived != chain[i].ChainHash {
			t.Errorf("chain entry %d's ChainHash does not follow from the log: got %s want %s", i, derived, chain[i].ChainHash)
		}
		previousHash = chain[i].ChainHash
	}

	// And the metadata survives the round trip through the file, which is what
	// makes the derivation meaningful rather than a hash of a hash.
	first, err := ParseAuditLogLine(lines[0])
	if err != nil {
		t.Fatalf("parsing the AC4_BLOCK record: %v", err)
	}
	if first.Metadata["classification"] != "CUI" {
		t.Errorf("the derived record lost its classification: %#v", first.Metadata)
	}
}

// TestChainDetectsARecordDeletedFromTheMiddleOfTheLog: the chain now describes
// the file, so removing a record from the file contradicts it.
func TestChainDetectsARecordDeletedFromTheMiddleOfTheLog(t *testing.T) {
	logger, protector, logPath := newProtectedLogger(t)
	for i := 0; i < 5; i++ {
		if err := logger.LogEvent("s", "EVENT", map[string]string{"n": string(rune('0' + i))}); err != nil {
			t.Fatalf("LogEvent %d: %v", i, err)
		}
	}
	if ok, issues, err := protector.VerifyChainAgainstLog(logPath); err != nil || !ok {
		t.Fatalf("clean log did not verify (ok=%v err=%v): %v", ok, err, issues)
	}

	lines := readLogLines(t, logPath)
	kept := append(append([]string{}, lines[:2]...), lines[3:]...)
	if err := os.WriteFile(logPath, []byte(strings.Join(kept, "\n")+"\n"), 0o600); err != nil {
		t.Fatalf("rewriting the log: %v", err)
	}

	ok, issues, err := protector.VerifyChainAgainstLog(logPath)
	if err != nil {
		t.Fatalf("VerifyChainAgainstLog: %v", err)
	}
	if ok {
		t.Fatal("a record deleted from the middle of the log was NOT detected; the chain still does not describe the file")
	}
	t.Logf("deletion detected: %v", issues)
}

// TestChainDetectsRecordsRemovedFromTheEndOfTheLog. A record is always written
// before it is chained, so the chain running past the end of the log can only
// mean the tail was cut.
func TestChainDetectsRecordsRemovedFromTheEndOfTheLog(t *testing.T) {
	logger, protector, logPath := newProtectedLogger(t)
	for i := 0; i < 4; i++ {
		if err := logger.LogEvent("s", "EVENT", map[string]string{"n": string(rune('0' + i))}); err != nil {
			t.Fatalf("LogEvent %d: %v", i, err)
		}
	}

	lines := readLogLines(t, logPath)
	if err := os.WriteFile(logPath, []byte(strings.Join(lines[:2], "\n")+"\n"), 0o600); err != nil {
		t.Fatalf("truncating the log: %v", err)
	}

	ok, issues, err := protector.VerifyChainAgainstLog(logPath)
	if err != nil {
		t.Fatalf("VerifyChainAgainstLog: %v", err)
	}
	if ok {
		t.Fatal("records removed from the end of the log were NOT detected")
	}
	t.Logf("truncation detected: %v", issues)
}

// TestVerifyIntegrityFailsWhenTheLogContradictsTheChain drives the gate the
// compliance endpoint actually reads, not the helper underneath it.
func TestVerifyIntegrityFailsWhenTheLogContradictsTheChain(t *testing.T) {
	logger, _, logPath := newProtectedLogger(t)
	for i := 0; i < 3; i++ {
		if err := logger.LogEvent("s", "EVENT", map[string]string{"n": string(rune('0' + i))}); err != nil {
			t.Fatalf("LogEvent %d: %v", i, err)
		}
	}
	if err := logger.VerifyIntegrity(); err != nil {
		t.Fatalf("clean log failed VerifyIntegrity: %v", err)
	}

	lines := readLogLines(t, logPath)
	kept := append([]string{lines[0]}, lines[2:]...)
	if err := os.WriteFile(logPath, []byte(strings.Join(kept, "\n")+"\n"), 0o600); err != nil {
		t.Fatalf("rewriting the log: %v", err)
	}

	if err := logger.VerifyIntegrity(); err == nil {
		t.Fatal("VerifyIntegrity passed on a log with a record removed; the chain is not being checked against the file")
	}
}
