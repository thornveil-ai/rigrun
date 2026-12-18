// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// P0-31, second half. VerifyLogLineSignatures called every failing signature
// "modified or forged without the HMAC key". On the real ~/.rigrun/audit.log
// that produced twenty-two CRITICALs, nineteen of which are legacy SIG=
// records whose signing key is simply gone -- the same cause P0-28 found behind
// sixty "invalid chain hash" reports.
//
// Two different claims are being made and only one of them is safe:
//
//   - A CHAIN= record can only have been written by a build that persists its
//     retired keys, so every key it could have been signed under is still on
//     hand. A mismatch there IS modification or forgery, and stays CRITICAL.
//   - A legacy SIG= record predates that persistence. A mismatch is equally
//     consistent with a lost key, and the file cannot tell you which.
//
// Both remain failures. This is about what the finding CLAIMS, not about
// letting anything through -- TestAuditLineSignatures_Forged still requires a
// key-less forged SIG= line to make the verification fail.

// severityFixture builds a log with a live protector, one genuine chain-linked
// record, one legacy SIG= record signed under a key nobody holds, and one
// chain-linked record whose content has been edited under its own hash.
func severityFixture(t *testing.T) (*AuditProtector, string) {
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

	for _, name := range []string{"GENUINE_ONE", "TO_BE_EDITED"} {
		if err := logger.Log(AuditEvent{
			Timestamp: time.Now(), EventType: name, SessionID: "s", UserID: "jesse", Success: true,
		}); err != nil {
			t.Fatalf("Log %s: %v", name, err)
		}
	}
	if err := logger.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("reading the log: %v", err)
	}
	lines := []string{}
	for _, l := range strings.Split(string(raw), "\n") {
		if strings.TrimSpace(l) != "" {
			lines = append(lines, l)
		}
	}
	if len(lines) != 2 {
		t.Fatalf("fixture wrote %d records, want 2", len(lines))
	}

	// Edit the second record's content, leaving its CHAIN= hash in place. The
	// hash no longer covers the bytes: modification, provably.
	lines[1] = strings.Replace(lines[1], "TO_BE_EDITED", "EDITED_XXXXXX", 1)

	// A legacy record whose SIG= was produced under a key this process does not
	// have -- exactly the shape of the nineteen on the real machine.
	lines = append(lines,
		"2026-08-16 23:13:09 | SPILLAGE_DETECTED |  | - |  |  |  |  | SUCCESS"+
			auditLineSigSep+"9b8c0a3a0105f5a3dc5b46ad03206c44c149c0d0bd5757af8bf16d642ed99f44")

	if err := os.WriteFile(logPath, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatalf("rewriting the log: %v", err)
	}
	return protector, logPath
}

// TestLineSignatureSeverityDistinguishesLostKeyFromTampering is the assertion.
func TestLineSignatureSeverityDistinguishesLostKeyFromTampering(t *testing.T) {
	protector, logPath := severityFixture(t)

	ok, issues, err := protector.VerifyLogLineSignatures(logPath)
	if err != nil {
		t.Fatalf("VerifyLogLineSignatures: %v", err)
	}
	if ok {
		t.Fatal("a log holding an edited chain-linked record verified clean; the weaker wording must not have become a weaker check")
	}

	var criticals, legacyFindings []string
	for _, issue := range issues {
		switch {
		case strings.HasPrefix(issue, "CRITICAL"):
			criticals = append(criticals, issue)
		case strings.HasPrefix(issue, "UNVERIFIABLE"):
			legacyFindings = append(legacyFindings, issue)
		}
	}

	if len(criticals) != 1 {
		t.Errorf("got %d CRITICAL finding(s), want exactly 1 (the edited chain-linked record).\nissues: %v", len(criticals), issues)
	}
	if len(legacyFindings) != 1 {
		t.Fatalf("got %d finding(s) for the legacy SIG= record, want exactly 1.\nissues: %v", len(legacyFindings), issues)
	}

	// The whole point of the item: the legacy record must not be accused.
	for _, issue := range criticals {
		if strings.Contains(issue, "SIG=") {
			t.Errorf("a legacy SIG= record produced a CRITICAL finding: %s", issue)
		}
	}
	legacy := legacyFindings[0]
	if !strings.Contains(legacy, "no key now held") {
		t.Errorf("the legacy finding does not say the signature matches no key now held: %s", legacy)
	}
	if !strings.Contains(legacy, "gone") {
		t.Errorf("the legacy finding does not offer the lost-key explanation, so it still reads as an accusation: %s", legacy)
	}
	if !strings.Contains(legacy, "line 3") {
		t.Errorf("the legacy finding does not say WHICH line, so a reviewer cannot go and look: %s", legacy)
	}
}

// TestLineSignatureSeverityStillFailsAKeylessForgery guards the direction the
// wording change could have gone wrong in: an attacker appending a record with
// a made-up SIG= must still make verification fail. SIG= is the tolerated
// marker now, which is exactly why an attacker would reach for it.
func TestLineSignatureSeverityStillFailsAKeylessForgery(t *testing.T) {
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
	if err := logger.Log(AuditEvent{Timestamp: time.Now(), EventType: "REAL", SessionID: "s", Success: true}); err != nil {
		t.Fatalf("Log: %v", err)
	}
	logger.Close()

	f, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatalf("opening the log: %v", err)
	}
	if _, err := f.WriteString("2099-01-01 00:00:00 | FORGED | attacker | - |  |  |  |  | SUCCESS" +
		auditLineSigSep + "deadbeef\n"); err != nil {
		t.Fatalf("appending the forged record: %v", err)
	}
	f.Close()

	ok, issues, err := protector.VerifyLogLineSignatures(logPath)
	if err != nil {
		t.Fatalf("VerifyLogLineSignatures: %v", err)
	}
	if ok {
		t.Fatalf("a key-less forged SIG= line verified clean.\nissues: %v", issues)
	}
}
