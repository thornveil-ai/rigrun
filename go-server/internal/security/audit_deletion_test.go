// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// audit_deletion_test.go - AU-9 (P0-58): deleting audit records must fail
// verification.
//
// THE DEFECT THESE TESTS PIN. Reproduced 2026-08-25 against a build of the
// module root, run as `rigrun audit verify-integrity` on a scratch profile
// holding six chain-linked records:
//
//	=== delete unique record (QUERY) ===
//	  [PASS] Audit chain intact (HMAC-linked + witness) and line signatures valid
//	  exit: 0
//	=== delete one of duplicate pair (SPILLAGE_DETECTED) ===
//	  [PASS] Audit chain intact (HMAC-linked + witness) and line signatures valid
//	  exit: 0
//	=== delete the FIRST record ===
//	  [PASS] Audit chain intact (HMAC-linked + witness) and line signatures valid
//	  exit: 0
//	=== truncate to ZERO BYTES ===
//	  [PASS] Audit chain intact (HMAC-linked + witness) and line signatures valid
//	  exit: 0
//
// audit_chain.json and audit_witness.txt were untouched beside the erased log
// in all four cases. Modification was, and is, caught correctly -- so an
// attacker who edited a record was reported and an attacker who deleted it was
// not, which is the wrong way round: deletion is the cheaper attack and the one
// that removes the evidence rather than replacing it.
//
// WHAT EACH TEST HERE WOULD CATCH IF THE FIX WERE REVERTED:
//
//   - Drop the VerifyChainAgainstLog call from handleAuditVerifyIntegrity and
//     TestTheVerifyIntegrityCommandRunsTheChainVsLogCheck fails.
//   - Restore the `if len(linked) == 0 { return !critical, ... }` free pass and
//     the zero-byte case fails.
//   - Remove HashScheme from the chain entry and every deletion case fails,
//     because an unmatched entry becomes indistinguishable from a legacy one.
//   - Weaken the multiset in accountForDeletedRecords to a set and
//     TestAccountingCountsOccurrencesRatherThanMembership fails. That case gets
//     its own test rather than relying on the duplicate-pair subtest below,
//     because the ordering walk ALSO fires there and would keep the subtest
//     green over a broken accounting.
//
// All four verified by reverting each change in turn and watching the named
// test go red (2026-08-25).

package security

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// auditDeletionFixture writes six chain-linked records, two of which are
// deliberately BYTE-IDENTICAL.
//
// The duplicate pair is not a contrivance. The real ~/.rigrun/audit.log emits
// two identical consecutive SPILLAGE_DETECTED records for a single request, and
// because a record's CHAIN= suffix is the HMAC of that record's own bytes and
// nothing else -- no sequence number, no previous hash -- the two carry the
// SAME CHAIN= value. Verified on a scratch profile:
//
//	... | SPILLAGE_DETECTED | s2 | - | ... | CHAIN=ac72eebd72c43a08de7e5095e10d55290534c9c7dbf69f32c254a02b743ddc5f
//	... | SPILLAGE_DETECTED | s2 | - | ... | CHAIN=ac72eebd72c43a08de7e5095e10d55290534c9c7dbf69f32c254a02b743ddc5f
//
// That is why the accounting has to count occurrences rather than test set
// membership: with a set, deleting one of the pair leaves the survivor to vouch
// for both and the deletion is invisible.
func auditDeletionFixture(t *testing.T) (dir, logPath string, pristine []byte) {
	t.Helper()
	logger, _, logPath := newProtectedLogger(t)

	// One fixed timestamp for the pair so their rendered bytes are identical.
	stamp := time.Now()
	events := []AuditEvent{
		{EventType: "SERVER_START", SessionID: "s0", Success: true, Timestamp: stamp},
		{EventType: "AUTH_LOGIN", SessionID: "s1", UserID: "jesse", Success: true, Timestamp: stamp},
		{EventType: "SPILLAGE_DETECTED", SessionID: "s2", Success: true, Timestamp: stamp},
		{EventType: "SPILLAGE_DETECTED", SessionID: "s2", Success: true, Timestamp: stamp},
		{EventType: "QUERY", SessionID: "s3", UserID: "jesse", Query: "hello", Success: true, Timestamp: stamp},
		{EventType: "SERVER_STOP", SessionID: "s4", Success: true, Timestamp: stamp},
	}
	for i, e := range events {
		if err := logger.Log(e); err != nil {
			t.Fatalf("Log %d: %v", i, err)
		}
	}
	if err := logger.Close(); err != nil {
		t.Fatalf("closing the logger: %v", err)
	}

	dir = filepath.Dir(logPath)
	data, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("reading the pristine log: %v", err)
	}

	// The fixture is only meaningful if the pair really did collide.
	lines := splitAuditRecords(string(data))
	if len(lines) != len(events) {
		t.Fatalf("expected %d records on disk, got %d", len(events), len(lines))
	}
	_, sig2, ok2 := SplitAuditLogLine(lines[2])
	_, sig3, ok3 := SplitAuditLogLine(lines[3])
	if !ok2 || !ok3 || sig2 != sig3 {
		t.Fatalf("the duplicate pair did not collide, so this fixture does not test what it claims: %q vs %q", sig2, sig3)
	}
	return dir, logPath, data
}

func splitAuditRecords(s string) []string {
	out := make([]string, 0, 8)
	for _, line := range strings.Split(s, "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		out = append(out, line)
	}
	return out
}

// verifyLikeTheCLI runs the three checks `rigrun audit verify-integrity` runs,
// on a protector built FRESH from the files on disk.
//
// Freshness is the point. A protector that has been writing this log all along
// holds the chain in memory, so a test using it proves only that the process
// remembers what it wrote. An auditor arriving afterwards has the log, the
// chain file, the witness and the key -- nothing else -- and that is the
// position this reconstructs.
func verifyLikeTheCLI(t *testing.T, logPath string) (bool, []string) {
	t.Helper()
	p, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	t.Cleanup(p.Close)

	valid := true
	var issues []string

	chainOK, chainIssues, err := p.VerifyLogIntegrity()
	if err != nil {
		t.Fatalf("VerifyLogIntegrity: %v", err)
	}
	valid = valid && chainOK
	issues = append(issues, chainIssues...)

	lineOK, lineIssues, err := p.VerifyLogLineSignatures(logPath)
	if err != nil {
		t.Fatalf("VerifyLogLineSignatures: %v", err)
	}
	valid = valid && lineOK
	issues = append(issues, lineIssues...)

	derivedOK, derivedIssues, err := p.VerifyChainAgainstLog(logPath)
	if err != nil {
		t.Fatalf("VerifyChainAgainstLog: %v", err)
	}
	valid = valid && derivedOK
	issues = append(issues, derivedIssues...)

	return valid, issues
}

func hasCritical(issues []string) bool {
	for _, i := range issues {
		if strings.HasPrefix(i, "CRITICAL") {
			return true
		}
	}
	return false
}

// TestDeletingAuditRecordsFailsVerification is the acceptance test for P0-58.
// All four of these cases returned a clean PASS and exit 0 before the fix.
func TestDeletingAuditRecordsFailsVerification(t *testing.T) {
	cases := []struct {
		name string
		// mutate returns the new contents of audit.log given the pristine
		// records, one per element.
		mutate func(records []string) string
	}{
		{
			// The simplest erasure: one record, unique in the file, gone.
			name: "a unique record is deleted",
			mutate: func(r []string) string {
				return strings.Join(append(append([]string{}, r[:4]...), r[5:]...), "\n") + "\n"
			},
		},
		{
			// The case a set-based check cannot see. Records 2 and 3 are
			// byte-identical and share a CHAIN= value; removing one leaves the
			// other to answer for both unless occurrences are counted.
			name: "one of a byte-identical duplicate pair is deleted",
			mutate: func(r []string) string {
				return strings.Join(append(append([]string{}, r[:3]...), r[4:]...), "\n") + "\n"
			},
		},
		{
			// The case the anchored walk cannot see. Deleting from the FRONT
			// just moves the anchor, and chain entries before the anchor were
			// excused as log rotation.
			name: "the first record is deleted",
			mutate: func(r []string) string {
				return strings.Join(r[1:], "\n") + "\n"
			},
		},
		{
			// The whole log erased. The chain and the witness still name every
			// record that was in it.
			name: "the log is truncated to zero bytes",
			mutate: func(r []string) string {
				return ""
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir, logPath, pristine := auditDeletionFixture(t)

			if ok, issues := verifyLikeTheCLI(t, logPath); !ok {
				t.Fatalf("the UNMODIFIED log did not verify, so this test proves nothing: %v", issues)
			}

			records := splitAuditRecords(string(pristine))
			if err := os.WriteFile(logPath, []byte(tc.mutate(records)), 0o600); err != nil {
				t.Fatalf("rewriting the log: %v", err)
			}

			// The tamper-evidence must still be sitting there. If the attack
			// also removed these, the test would be measuring something else.
			for _, name := range []string{"audit_chain.json", "audit_witness.txt"} {
				if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
					t.Fatalf("%s is missing, so this is not the attack under test: %v", name, err)
				}
			}

			ok, issues := verifyLikeTheCLI(t, logPath)
			if ok {
				t.Fatalf("DELETION WAS NOT DETECTED: verification passed after %s.\nissues: %v", tc.name, issues)
			}
			if !hasCritical(issues) {
				t.Errorf("deletion was reported without a CRITICAL finding; an advisory does not fail a gate: %v", issues)
			}
			t.Logf("detected: %v", issues)
		})
	}
}

// TestModifyingAnAuditRecordStillFailsVerification is the control. Modification
// was already caught before this change and must stay caught: a fix for
// deletion that regressed the case that worked would be a net loss.
func TestModifyingAnAuditRecordStillFailsVerification(t *testing.T) {
	_, logPath, pristine := auditDeletionFixture(t)

	records := splitAuditRecords(string(pristine))
	content, sig, ok := SplitAuditLogLine(records[4])
	if !ok {
		t.Fatalf("record 4 is not chain-linked: %s", records[4])
	}
	// Same signature, different content -- an in-place edit.
	records[4] = strings.Replace(content, "hello", "hellp", 1) + auditLineChainSep + sig
	if err := os.WriteFile(logPath, []byte(strings.Join(records, "\n")+"\n"), 0o600); err != nil {
		t.Fatalf("rewriting the log: %v", err)
	}

	valid, issues := verifyLikeTheCLI(t, logPath)
	if valid {
		t.Fatalf("an edited record was not detected: %v", issues)
	}
	if !hasCritical(issues) {
		t.Errorf("an edited record produced no CRITICAL finding: %v", issues)
	}
}

// TestChainEntriesWrittenBeforeThisChangeKeepTheirHashes pins the reason
// HashScheme carries omitempty.
//
// ChainHash is the HMAC of json.Marshal of the entry with ChainHash cleared, so
// a new field that RENDERS for an old entry rewrites the bytes that hash was
// taken over and retroactively invalidates every record in every install's
// history. An empty HashScheme must marshal to exactly the bytes a
// pre-P0-58 entry was signed over.
func TestChainEntriesWrittenBeforeThisChangeKeepTheirHashes(t *testing.T) {
	legacy := LogChainEntry{
		Index:        7,
		Timestamp:    time.Date(2026, 8, 23, 1, 55, 59, 0, time.UTC),
		EventHash:    "abc123",
		PreviousHash: "def456",
	}
	blob, err := json.Marshal(legacy)
	if err != nil {
		t.Fatalf("marshalling: %v", err)
	}
	if strings.Contains(string(blob), "hash_scheme") {
		t.Fatalf("an entry with no HashScheme rendered the field, which invalidates every historical ChainHash: %s", blob)
	}

	marked := legacy
	marked.HashScheme = chainHashSchemeLineHMAC
	markedBlob, err := json.Marshal(marked)
	if err != nil {
		t.Fatalf("marshalling: %v", err)
	}
	if !strings.Contains(string(markedBlob), chainHashSchemeLineHMAC) {
		t.Fatalf("a marked entry did not render its scheme, so deletion detection has nothing to key on: %s", markedBlob)
	}
}

// TestALogOfOnlyLegacyRecordsIsNotCalledDeleted keeps the fix honest in the
// other direction. An install whose chain predates re-derivable EventHashes has
// nothing that can be checked, and reporting that as tampering would be a false
// alarm on every such install -- which is how a real finding gets ignored.
func TestALogOfOnlyLegacyRecordsIsNotCalledDeleted(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")
	t.Setenv("RIGRUN_AUDIT_HMAC_KEY", testHMACKeyHex)

	// A chain of entries as they were written before this change: no
	// HashScheme, and EventHashes no line can reproduce.
	chain := []LogChainEntry{
		{Index: 0, Timestamp: time.Now().Add(-time.Hour), EventHash: "0f0f0f", PreviousHash: ""},
		{Index: 1, Timestamp: time.Now().Add(-time.Minute), EventHash: "1a1a1a", PreviousHash: "x"},
	}
	blob, err := json.MarshalIndent(chain, "", "  ")
	if err != nil {
		t.Fatalf("marshalling the chain: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "audit_chain.json"), blob, 0o600); err != nil {
		t.Fatalf("writing the chain: %v", err)
	}
	if err := os.WriteFile(logPath, []byte(
		"2026-08-22 21:10:32 | AUTH_LOGIN | 7a688e1d61c98b25 | - |  |  |  |  | FAILURE\n"), 0o600); err != nil {
		t.Fatalf("writing the log: %v", err)
	}

	p, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	t.Cleanup(p.Close)

	ok, issues, err := p.VerifyChainAgainstLog(logPath)
	if err != nil {
		t.Fatalf("VerifyChainAgainstLog: %v", err)
	}
	if !ok {
		t.Fatalf("a legacy-only install was reported as tampered: %v", issues)
	}
	// It must nonetheless SAY that it cannot speak for those records, rather
	// than passing in silence -- silence is what let this defect ship.
	found := false
	for _, i := range issues {
		if strings.Contains(i, "cannot be detected") {
			found = true
		}
	}
	if !found {
		t.Errorf("a legacy-only install passed without disclosing that deletion is undetectable for it: %v", issues)
	}
}

// TestRotatedRecordsAreNotMistakenForDeletedOnes. Rotation legitimately moves
// records out of audit.log and into a sibling archive; the chain does not
// rotate with it. If the accounting did not look in the archives, every
// rotation would report the whole pre-rotation history as deleted.
func TestRotatedRecordsAreNotMistakenForDeletedOnes(t *testing.T) {
	dir, logPath, pristine := auditDeletionFixture(t)

	records := splitAuditRecords(string(pristine))

	// Move the first three records into an archive named exactly as
	// rotateLocked names one, and leave the rest in the active log.
	archive := filepath.Join(dir, "audit_"+time.Now().Format("20060102_150405")+".log")
	if err := os.WriteFile(archive, []byte(strings.Join(records[:3], "\n")+"\n"), 0o600); err != nil {
		t.Fatalf("writing the archive: %v", err)
	}
	if err := os.WriteFile(logPath, []byte(strings.Join(records[3:], "\n")+"\n"), 0o600); err != nil {
		t.Fatalf("rewriting the active log: %v", err)
	}

	if ok, issues := verifyLikeTheCLI(t, logPath); !ok {
		t.Fatalf("a rotated log was reported as tampered: %v", issues)
	}

	// And deleting a record from the ARCHIVE is still deletion.
	if err := os.WriteFile(archive, []byte(strings.Join(records[:2], "\n")+"\n"), 0o600); err != nil {
		t.Fatalf("rewriting the archive: %v", err)
	}
	ok, issues := verifyLikeTheCLI(t, logPath)
	if ok {
		t.Fatalf("a record deleted from a ROTATED ARCHIVE was not detected: %v", issues)
	}
	t.Logf("archive deletion detected: %v", issues)
}

// TestForgedArchiveRecordCannotCoverADeletion. The accounting looks in the
// archives, so an attacker who deletes a record from the active log will try to
// satisfy it by pasting the chain's own EventHash -- which is sitting in
// audit_chain.json in plain hex -- onto a line in an archive. Only a record
// whose bytes actually HMAC to that value counts, and producing one needs the
// key.
func TestForgedArchiveRecordCannotCoverADeletion(t *testing.T) {
	dir, logPath, pristine := auditDeletionFixture(t)

	records := splitAuditRecords(string(pristine))
	_, deletedSig, ok := SplitAuditLogLine(records[4])
	if !ok {
		t.Fatalf("record 4 is not chain-linked")
	}
	if err := os.WriteFile(logPath, []byte(strings.Join(append(append([]string{}, records[:4]...), records[5:]...), "\n")+"\n"), 0o600); err != nil {
		t.Fatalf("rewriting the log: %v", err)
	}

	// The forgery: a line the attacker made up, wearing the deleted record's
	// signature copied out of the chain file.
	archive := filepath.Join(dir, "audit_"+time.Now().Format("20060102_150405")+".log")
	forged := "2026-08-25 00:00:00 | NOTHING_HAPPENED | s9 | - |  |  |  |  | SUCCESS" + auditLineChainSep + deletedSig
	if err := os.WriteFile(archive, []byte(forged+"\n"), 0o600); err != nil {
		t.Fatalf("writing the forged archive: %v", err)
	}

	valid, issues := verifyLikeTheCLI(t, logPath)
	if valid {
		t.Fatalf("a forged archive record covered up a deletion: %v", issues)
	}
	t.Logf("forgery rejected: %v", issues)
}

// TestAccountingCountsOccurrencesRatherThanMembership pins the multiset in
// accountForDeletedRecords directly, because the ordering walk ALSO fires on
// the duplicate-deletion case and would mask a regression here.
//
// Two byte-identical records share one CHAIN= value. If the accounting asked
// "is this hash present?" instead of "is it present often enough?", the
// surviving twin would answer for the deleted one and the erasure would pass.
func TestAccountingCountsOccurrencesRatherThanMembership(t *testing.T) {
	_, logPath, _ := auditDeletionFixture(t)
	p, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	t.Cleanup(p.Close)

	chain := make([]LogChainEntry, len(p.chain))
	copy(chain, p.chain)

	// Every record still present, in order.
	all := make([]auditChainRecord, 0, len(chain))
	for i, e := range chain {
		all = append(all, auditChainRecord{lineNo: i + 1, hash: e.EventHash})
	}
	if criticals, _ := p.accountForDeletedRecords(chain, logPath, p.verifyKeys(), all); len(criticals) != 0 {
		t.Fatalf("a complete log was reported as missing records: %v", criticals)
	}

	// Now drop ONE of the duplicated pair. Chain entries 2 and 3 are the two
	// identical SPILLAGE_DETECTED records, so the hash is still present once.
	if chain[2].EventHash != chain[3].EventHash {
		t.Fatalf("fixture no longer produces a duplicate chain hash at 2/3")
	}
	minusOne := append(append([]auditChainRecord{}, all[:3]...), all[4:]...)
	criticals, _ := p.accountForDeletedRecords(chain, logPath, p.verifyKeys(), minusOne)
	if len(criticals) == 0 {
		t.Fatal("deleting one of a byte-identical pair was not counted as missing; the accounting is testing set membership, not occurrences")
	}
	t.Logf("counted: %v", criticals)
}

// TestArchivedRecordsAreNotMistakenForDeletedOnes. `rigrun audit archive` MOVES
// rotated logs into <dir>/archive/ and deletes the originals after byte-
// verifying the copy. A deletion check that only looked at siblings of the
// active log would therefore report the entire archived history as erased the
// first time an operator ran a documented, product-initiated maintenance
// command -- and a control that fires on routine operations is a control that
// gets switched off.
func TestArchivedRecordsAreNotMistakenForDeletedOnes(t *testing.T) {
	dir, logPath, pristine := auditDeletionFixture(t)
	records := splitAuditRecords(string(pristine))

	archiveDir := filepath.Join(dir, "archive")
	if err := os.MkdirAll(archiveDir, 0o700); err != nil {
		t.Fatalf("creating the archive dir: %v", err)
	}
	name := "audit_" + time.Now().Format("20060102_150405") + ".log"
	if err := os.WriteFile(filepath.Join(archiveDir, name), []byte(strings.Join(records[:3], "\n")+"\n"), 0o600); err != nil {
		t.Fatalf("writing the archived log: %v", err)
	}
	// The originals are gone from beside the active log, exactly as ArchiveLogs
	// leaves them.
	if err := os.WriteFile(logPath, []byte(strings.Join(records[3:], "\n")+"\n"), 0o600); err != nil {
		t.Fatalf("rewriting the active log: %v", err)
	}

	if ok, issues := verifyLikeTheCLI(t, logPath); !ok {
		t.Fatalf("archived records were reported as deleted: %v", issues)
	}

	// And removing one from the archive is still deletion.
	if err := os.WriteFile(filepath.Join(archiveDir, name), []byte(strings.Join(records[:2], "\n")+"\n"), 0o600); err != nil {
		t.Fatalf("rewriting the archived log: %v", err)
	}
	ok, issues := verifyLikeTheCLI(t, logPath)
	if ok {
		t.Fatalf("a record deleted from <dir>/archive/ was not detected: %v", issues)
	}
	t.Logf("archive-dir deletion detected: %v", issues)
}
