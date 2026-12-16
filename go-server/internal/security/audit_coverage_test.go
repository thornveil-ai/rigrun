// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// publishedKeyHex is the audit HMAC key whose value ships in this repository
// (internal/security/audit_linesig_test.go:20). Using it here is deliberate:
// these tests are about what happens to records signed with a public key.
const publishedKeyHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// writeMixedAuditLog builds a log with the same shape as the real one: a long
// unsigned prefix, then legacy SIG= records, then chain-linked CHAIN= records.
// Returns the path and a protector over it.
func writeMixedAuditLog(t *testing.T, unsigned, legacy, chained int) (string, *AuditProtector) {
	t.Helper()
	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")

	t.Setenv(AuditHMACKeyEnvVar, publishedKeyHex)
	p, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}

	var b strings.Builder
	n := 0
	emit := func(content string) string {
		n++
		return fmt.Sprintf("2026-08-23 01:%02d:%02d | SERVER_STARTUP |  | -system- |  |  |  |  | SUCCESS | %s", n%60, n%60, content)
	}
	for i := 0; i < unsigned; i++ {
		b.WriteString(emit(`{"seq":"u"}`) + "\n")
	}
	for i := 0; i < legacy; i++ {
		line := emit(`{"seq":"l"}`)
		// A legacy marker whose signature matches nothing -- the real log's
		// legacy records were signed under keys that were never retained.
		b.WriteString(line + auditLineSigSep + strings.Repeat("ab", 32) + "\n")
	}
	for i := 0; i < chained; i++ {
		b.WriteString(p.AppendChainSignature(emit(`{"seq":"c"}`)) + "\n")
	}
	if err := os.WriteFile(logPath, []byte(b.String()), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	return logPath, p
}

// TestAuditCoverageReportsTheProportionWithoutArithmetic is P0-39's acceptance
// criterion: a reader of the verifier's output learns what share of the log is
// covered without counting markers by hand.
//
// The ratio here is deliberately the real one's shape -- overwhelmingly
// unsigned -- so that a statement which only named the covered records would
// visibly be the misleading one.
func TestAuditCoverageReportsTheProportionWithoutArithmetic(t *testing.T) {
	logPath, p := writeMixedAuditLog(t, 994, 4, 2)

	cov, err := p.MeasureAuditCoverage(logPath)
	if err != nil {
		t.Fatalf("MeasureAuditCoverage: %v", err)
	}

	if cov.Total != 1000 || cov.Unsigned != 994 || cov.LegacySigned != 4 || cov.ChainLinked != 2 {
		t.Fatalf("counts wrong: total=%d unsigned=%d legacy=%d chain=%d", cov.Total, cov.Unsigned, cov.LegacySigned, cov.ChainLinked)
	}
	if cov.Total != cov.Unsigned+cov.LegacySigned+cov.ChainLinked {
		t.Fatalf("buckets do not sum to the total: %+v", cov)
	}
	if got := cov.UnsignedPercent(); got < 99.35 || got > 99.45 {
		t.Fatalf("UnsignedPercent() = %v, want ~99.4", got)
	}

	// The chain-linked records were appended last, so coverage begins there.
	if cov.CoverageBeginsLine != 999 {
		t.Errorf("CoverageBeginsLine = %d, want 999 (the first CHAIN= record)", cov.CoverageBeginsLine)
	}
	if cov.CoverageBeginsAt.IsZero() {
		t.Errorf("CoverageBeginsAt is zero; the date a claim can be scoped to was not recovered")
	}

	statement := strings.Join(cov.Statement(), "\n")
	for _, want := range []string{
		"99.4%",               // the number the reader must not have to compute
		"NO integrity marker", // stated as an absence, not implied by subtraction
		"1000",                // the denominator
		"begins at line 999",  // where the claim starts being true
	} {
		if !strings.Contains(statement, want) {
			t.Errorf("coverage statement omits %q, so the reader still has to do the arithmetic:\n%s", want, statement)
		}
	}
}

// TestUntrustedRecordsAreNamedNotCountedAsEvidence is P0-35's annotation.
//
// A record signed with the published key VERIFIES. That is the trap: without
// this, it is indistinguishable from a genuine one and is counted as evidence.
// The annotation is a property of the record's own bytes, so it survives log
// rotation and renumbering -- unlike the line numbers 31460-31462, which name
// the same records only until the log next rotates.
func TestUntrustedRecordsAreNamedNotCountedAsEvidence(t *testing.T) {
	// A production-classified path, because "untrusted" is a claim about
	// evidence and is only made where the log is evidence.
	logPath := filepath.Join(productionLikeDir(t), "audit.log")

	// Reproduces Jesse's actual situation: the install holds a PRIVATE key, and
	// the contaminated records verify under the published one. The record is
	// therefore forged from this install's point of view, not merely signed
	// with a key it happens to hold.
	key, err := hexKey(publishedKeyHex)
	if err != nil {
		t.Fatal(err)
	}
	content := `2026-08-23 01:55:59 | SERVER_STARTUP |  | -system- |  |  |  |  | SUCCESS | {"port":"8899"}`
	line := content + auditLineChainSep + hmacHex(key, content)
	if err := os.WriteFile(logPath, []byte(line+"\n"), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	t.Setenv(AuditHMACKeyEnvVar, "feed"+strings.Repeat("c0de", 15))
	p, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}

	cov, err := p.MeasureAuditCoverage(logPath)
	if err != nil {
		t.Fatalf("MeasureAuditCoverage: %v", err)
	}
	if cov.Untrusted != 1 || len(cov.UntrustedLines) != 1 || cov.UntrustedLines[0] != 1 {
		t.Fatalf("a record signed with the published key was not flagged untrusted: %+v", cov)
	}
	if !strings.Contains(strings.Join(cov.Statement(), "\n"), "PUBLISHED in this repository") {
		t.Errorf("coverage statement does not name the untrusted records:\n%s", strings.Join(cov.Statement(), "\n"))
	}

	// And the verifier must not count it as verified, nor pass.
	valid, issues, err := p.VerifyLogLineSignatures(logPath)
	if err != nil {
		t.Fatalf("VerifyLogLineSignatures: %v", err)
	}
	if valid {
		t.Errorf("VerifyLogLineSignatures passed a log whose only record is signed with a key anyone can read")
	}
	joined := strings.Join(issues, "\n")
	if !strings.Contains(joined, "UNTRUSTED:") {
		t.Errorf("no UNTRUSTED finding was reported:\n%s", joined)
	}
	if strings.Contains(joined, "modified or forged") {
		t.Errorf("an untrusted record was reported as tampering, which is a different and unsupported accusation:\n%s", joined)
	}
}

// TestGenuineRecordsAreNotFlaggedUntrusted is the false-positive guard. The
// untrusted check must key on the published key specifically, not on "is
// chain-linked".
func TestGenuineRecordsAreNotFlaggedUntrusted(t *testing.T) {
	// Production-classified, so the untrusted check is switched on and a false
	// positive would actually show up.
	logPath := filepath.Join(productionLikeDir(t), "audit.log")
	t.Setenv(AuditHMACKeyEnvVar, "feed"+strings.Repeat("c0de", 15))

	p, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	line := p.AppendChainSignature(`2026-08-23 01:55:59 | SERVER_STARTUP |  | -system- |  |  |  |  | SUCCESS | {"port":"8899"}`)
	if err := os.WriteFile(logPath, []byte(line+"\n"), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	cov, err := p.MeasureAuditCoverage(logPath)
	if err != nil {
		t.Fatalf("MeasureAuditCoverage: %v", err)
	}
	if cov.Untrusted != 0 {
		t.Fatalf("a record signed with a private key was flagged untrusted: %+v", cov)
	}
	if cov.ChainLinked != 1 {
		t.Fatalf("ChainLinked = %d, want 1", cov.ChainLinked)
	}
}

// TestScratchLogSignedWithPublishedKeyIsNotFlagged is the regression that the
// first version of this change actually caused: marking every published-key
// record untrusted regardless of location broke TestAuditLineSignatures,
// TestAuditLineSignatures_Newline and TestAuditLineSignatures_KeyRotation,
// which sign scratch logs with that key on purpose. A scratch log is not
// evidence, so nothing about it can be untrustworthy evidence.
func TestScratchLogSignedWithPublishedKeyIsNotFlagged(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "audit.log")
	t.Setenv(AuditHMACKeyEnvVar, publishedKeyHex)

	p, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	line := p.AppendChainSignature(`2026-08-23 01:55:59 | SERVER_STARTUP |  | -system- |  |  |  |  | SUCCESS | {"port":"8899"}`)
	if err := os.WriteFile(logPath, []byte(line+"\n"), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	cov, err := p.MeasureAuditCoverage(logPath)
	if err != nil {
		t.Fatalf("MeasureAuditCoverage: %v", err)
	}
	if cov.Untrusted != 0 {
		t.Errorf("a scratch log was flagged untrusted (%+v); the suite signs scratch logs with this key by design", cov)
	}
	valid, issues, err := p.VerifyLogLineSignatures(logPath)
	if err != nil {
		t.Fatalf("VerifyLogLineSignatures: %v", err)
	}
	if !valid {
		t.Errorf("a correctly signed scratch log did not verify: %v", issues)
	}
}

// TestAuditCoverageOnMissingLogIsNotAnError -- a log with no records has zero
// coverage over zero records, which is a fact, not a failure.
func TestAuditCoverageOnMissingLogIsNotAnError(t *testing.T) {
	dir := t.TempDir()
	t.Setenv(AuditHMACKeyEnvVar, publishedKeyHex)
	p, err := NewAuditProtector(filepath.Join(dir, "audit.log"))
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	cov, err := p.MeasureAuditCoverage(filepath.Join(dir, "nothing-here.log"))
	if err != nil {
		t.Fatalf("MeasureAuditCoverage on a missing file: %v", err)
	}
	if cov.Total != 0 {
		t.Fatalf("Total = %d, want 0", cov.Total)
	}
	if len(cov.Statement()) == 0 {
		t.Fatalf("an empty log still has to produce a statement")
	}
}
