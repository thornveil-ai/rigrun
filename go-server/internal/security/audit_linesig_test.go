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

// TestAuditLineSignatures proves AU-9 per-line content integrity: real audited
// writes verify clean; modifying a signed line's content is detected; and a
// key-less forged line is detected.
func TestAuditLineSignatures(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")
	t.Setenv("RIGRUN_AUDIT_HMAC_KEY", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")

	newLog := func() (*AuditLogger, *AuditProtector) {
		lg, err := NewAuditLogger(logPath)
		if err != nil {
			t.Fatalf("NewAuditLogger: %v", err)
		}
		pr, err := NewAuditProtector(logPath)
		if err != nil {
			t.Fatalf("NewAuditProtector: %v", err)
		}
		lg.WithProtector(pr)
		return lg, pr
	}

	readLines := func() []string {
		b, e := os.ReadFile(logPath)
		if e != nil {
			t.Fatalf("read: %v", e)
		}
		var out []string
		for _, l := range strings.Split(string(b), "\n") {
			if strings.TrimSpace(l) != "" {
				out = append(out, l)
			}
		}
		return out
	}
	writeLines := func(lines []string) {
		if e := os.WriteFile(logPath, []byte(strings.Join(lines, "\n")+"\n"), 0o600); e != nil {
			t.Fatalf("write: %v", e)
		}
	}

	// --- clean signed log verifies ---
	logger, protector := newLog()
	for i := 0; i < 4; i++ {
		if err := logger.LogEvent("test", "LINESIG_EVENT", map[string]string{"n": string(rune('0' + i))}); err != nil {
			t.Fatalf("LogEvent %d: %v", i, err)
		}
	}
	_ = logger.Close()
	if ok, issues, err := protector.VerifyLogLineSignatures(logPath); err != nil || !ok {
		t.Fatalf("clean signed log reported tampered (ok=%v err=%v): %v", ok, err, issues)
	}

	// --- content tamper on a signed line is detected ---
	lines := readLines()
	sep := strings.LastIndex(lines[1], auditLineChainSep)
	if sep < 0 {
		t.Fatalf("expected a signed line, got %q", lines[1])
	}
	lines[1] = strings.Replace(lines[1][:sep], "LINESIG_EVENT", "FORGED_ACTION", 1) + lines[1][sep:]
	writeLines(lines)
	if ok, issues, _ := protector.VerifyLogLineSignatures(logPath); ok {
		t.Fatal("content tamper NOT detected — line signature check is ineffective")
	} else {
		t.Logf("content tamper detected: %v", issues)
	}

	// --- key-less forged line is detected (fresh path, clean log + one forged append) ---
	dir2 := t.TempDir()
	logPath2 := filepath.Join(dir2, "audit.log")
	logger2, err := NewAuditLogger(logPath2)
	if err != nil {
		t.Fatalf("NewAuditLogger2: %v", err)
	}
	protector2, err := NewAuditProtector(logPath2)
	if err != nil {
		t.Fatalf("NewAuditProtector2: %v", err)
	}
	logger2.WithProtector(protector2)
	for i := 0; i < 3; i++ {
		_ = logger2.LogEvent("test", "LINESIG_EVENT", nil)
	}
	_ = logger2.Close()

	b, _ := os.ReadFile(logPath2)
	clean := []string{}
	for _, l := range strings.Split(string(b), "\n") {
		if strings.TrimSpace(l) != "" {
			clean = append(clean, l)
		}
	}
	// A clean, entirely-signed log must verify.
	if ok, issues, _ := protector2.VerifyLogLineSignatures(logPath2); !ok {
		t.Fatalf("fresh clean log reported tampered: %v", issues)
	}
	// Append a forged line signed WITHOUT the real key.
	forged := append(clean, "2099-01-01 00:00:00 | FORGED | attacker | - |  |  |  |  | SUCCESS"+auditLineSigSep+"deadbeef")
	if e := os.WriteFile(logPath2, []byte(strings.Join(forged, "\n")+"\n"), 0o600); e != nil {
		t.Fatalf("write forged: %v", e)
	}
	if ok, issues, _ := protector2.VerifyLogLineSignatures(logPath2); ok {
		t.Fatal("key-less forged line NOT detected")
	} else {
		t.Logf("forged line detected: %v", issues)
	}
}

// TestAuditLineSignatures_Newline proves a newline embedded in a logged field
// does not split the record or poison verification (finding #11).
func TestAuditLineSignatures_Newline(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")
	t.Setenv("RIGRUN_AUDIT_HMAC_KEY", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	lg, _ := NewAuditLogger(logPath)
	pr, _ := NewAuditProtector(logPath)
	lg.WithProtector(pr)
	// Log an event whose query field contains a newline.
	_ = lg.Log(AuditEvent{Timestamp: time.Now(), EventType: "NEWLINE_EVT", SessionID: "s", Query: "line1\nline2\rline3", Success: true})
	_ = lg.Close()
	b, _ := os.ReadFile(logPath)
	physical := 0
	for _, l := range strings.Split(string(b), "\n") {
		if strings.TrimSpace(l) != "" {
			physical++
		}
	}
	if physical != 1 {
		t.Fatalf("newline in field produced %d physical lines, want 1 (record split)", physical)
	}
	if ok, issues, _ := pr.VerifyLogLineSignatures(logPath); !ok {
		t.Fatalf("newline-containing event failed signature verification: %v", issues)
	}
}

// TestAuditLineSignatures_KeyRotation proves lines signed under the old key
// still verify after RotateKey via the retained key ring (finding #2).
func TestAuditLineSignatures_KeyRotation(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")
	t.Setenv("RIGRUN_AUDIT_HMAC_KEY", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	lg, _ := NewAuditLogger(logPath)
	pr, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	lg.WithProtector(pr)
	for i := 0; i < 3; i++ {
		_ = lg.Log(AuditEvent{Timestamp: time.Now(), EventType: "PRE_ROTATE", SessionID: "s", Success: true})
	}
	_ = lg.Close()

	// Clean before rotation.
	if ok, issues, _ := pr.VerifyLogLineSignatures(logPath); !ok {
		t.Fatalf("pre-rotation verify failed: %v", issues)
	}
	// Rotate the key. The pre-rotation lines were signed with the old key.
	if _, err := pr.RotateKey(false); err != nil {
		t.Skipf("RotateKey unavailable in this env: %v", err)
	}
	// After rotation the old lines must STILL verify (retained key ring),
	// not report false CRITICAL tampering.
	ok, issues, _ := pr.VerifyLogLineSignatures(logPath)
	if !ok {
		t.Fatalf("post-rotation verify reported tampering for legitimately old-key lines: %v", issues)
	}
}
