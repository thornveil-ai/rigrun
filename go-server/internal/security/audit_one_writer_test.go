// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestEveryAuditRecordWrittenTodayIsInTheChain is the P0-29 regression.
//
// ~/.rigrun/audit.log had three writers. security.AuditLogger, which has a
// protector and signs; audit.Logger in internal/security/audit, which had no
// protector and could not be given one, reached from seventeen production call
// sites; and writeAuditLog in banner.go, which was a bare os.OpenFile append.
// Each was correct about its own records, so a test of any one of them passed
// while the file as a whole was 3,002 records that no verification can cover.
//
// So the assertion is about the FILE, not about a logger: drive the production
// entry points, then require every physical line in audit.log to be
// chain-linked. A second writer reappearing anywhere -- a new one, or one of
// the two that were removed -- shows up here as an unsigned line, whichever
// package it lives in.
//
// It deliberately includes the banner calls. Nothing in production reaches them
// today, which is exactly why writeAuditLog survived three audit sweeps.
func TestEveryAuditRecordWrittenTodayIsInTheChain(t *testing.T) {
	// NOT parallel: installs a process-wide audit logger.
	// HOME is redirected to the test's own tree and the log put where the
	// product actually puts it, so that ANY writer resolving
	// ~/.rigrun/audit.log for itself -- the way banner.go's writeAuditLog did
	// -- lands in the same file this test reads back. A test that only
	// watches a temp path the other writer never resolves to cannot see it.
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	dir := filepath.Join(home, ".rigrun")
	if err := SecureStateDir(dir); err != nil {
		t.Fatalf("creating %s: %v", dir, err)
	}
	logPath := filepath.Join(dir, "audit.log")
	seedFileBackedAuditKey(t, dir)

	lg, err := NewAuditLogger(logPath)
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	pr, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	lg.WithProtector(pr)

	// Closed via t.Cleanup, which is LIFO: it was registered after t.TempDir's
	// cleanup, so the handle is released before Windows tries to delete the file.
	t.Cleanup(func() { _ = lg.Close() })

	// Deliberately NOT capturing GlobalAuditLogger() first: the lazy getter
	// would construct a logger against the redirected HOME and hold that file
	// handle open for the rest of the process. Clearing the global instead
	// leaves it to be rebuilt on next use, which is the same state as before
	// this test ran.
	SetGlobalAuditLogger(lg)
	t.Cleanup(func() { SetGlobalAuditLogger(nil) })

	// The shapes production actually uses. AuditLogEvent is what
	// auditid.LogEvent bottoms out in, and auditid.LogEvent is what all
	// seventeen former audit.Logger call sites now call.
	if err := AuditLogEvent("", "conversation.search", map[string]string{
		"query":        "who | wrote this",
		"result_count": "3",
	}); err != nil {
		t.Fatalf("AuditLogEvent: %v", err)
	}
	if err := AuditLog(AuditEvent{
		EventType: "file.upload",
		SessionID: "session",
		UserID:    "user-1",
		Success:   true,
		Metadata:  map[string]string{"file_id": "f1"},
	}); err != nil {
		t.Fatalf("AuditLog: %v", err)
	}
	if err := LogBannerAcknowledgment("session"); err != nil {
		t.Fatalf("LogBannerAcknowledgment: %v", err)
	}
	if err := LogBannerSkipped("CI environment"); err != nil {
		t.Fatalf("LogBannerSkipped: %v", err)
	}
	if err := lg.Sync(); err != nil {
		t.Fatalf("Sync: %v", err)
	}

	data, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("reading %s: %v", logPath, err)
	}
	var unsigned []string
	total := 0
	for _, line := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		total++
		if _, _, chainLinked := SplitAuditLogLine(line); !chainLinked {
			unsigned = append(unsigned, line)
		}
	}
	if total == 0 {
		t.Fatal("nothing was written to the audit log; the test proves nothing")
	}
	if len(unsigned) > 0 {
		t.Errorf("%d of %d audit records were written OUTSIDE the HMAC chain — a second writer is appending to audit.log:\n  %s",
			len(unsigned), total, strings.Join(unsigned, "\n  "))
	}

	// And the chain has to agree with the file, not merely exist alongside it.
	ok, issues, err := pr.VerifyChainAgainstLog(logPath)
	if err != nil {
		t.Fatalf("VerifyChainAgainstLog: %v", err)
	}
	if !ok {
		t.Errorf("the chain does not cover the log it was built from:\n  %s", strings.Join(issues, "\n  "))
	}
	for _, issue := range issues {
		if strings.Contains(issue, "predate chain-linked signing") {
			t.Errorf("records written by THIS test are being reported as legacy, which means they were written without a chain signature: %s", issue)
		}
	}
}

// TestOnlyTheAuditLoggerOpensTheAuditLogForWriting is the structural half.
//
// The behavioural test above can only see a writer something calls. This one
// sees a writer that exists, which is the state banner.go's writeAuditLog was
// in for the whole life of the product: zero callers, zero BANNER_ACK records
// on the real machine, and one import away from putting unsigned lines into a
// tamper-evident file.
//
// An allowlist rather than a pattern, and every entry carries the reason it is
// allowed. Adding an append-mode open somewhere new fails this test and the
// failure asks the right question -- is this the audit log, and if so why is it
// not going through the logger.
func TestOnlyTheAuditLoggerOpensTheAuditLogForWriting(t *testing.T) {
	t.Parallel()

	root, err := moduleRoot()
	if err != nil {
		t.Skipf("module root not reachable from the test working directory: %v", err)
	}

	// path (module-relative, slashes) -> why an append-mode open is legitimate.
	allowed := map[string]string{
		"internal/security/audit.go":        "AuditLogger — THE audit log writer, the one with the protector",
		"internal/security/auditprotect.go": "the witness file, not the audit log",
		"internal/cli/consent.go":           "the per-day consent log under ~/.rigrun/audit/, a different file",
		"cmd/installer/installer.go":        "the user's ~/.bashrc during install",
		"internal/security/audit_failure_notify.go": "the AU-5 sidecar alert file (audit-failure.alert), " +
			"deliberately NOT the audit log: it exists to be writable when the audit log is not, so " +
			"routing it through security.AuditLog would send the alert into the thing that is failing",
	}

	var found []string
	err = filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			switch d.Name() {
			case ".git", "node_modules", "vendor", "testdata":
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		body, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		if !strings.Contains(string(body), "os.O_APPEND") {
			return nil
		}
		rel, relErr := filepath.Rel(root, path)
		if relErr != nil {
			rel = path
		}
		found = append(found, filepath.ToSlash(rel))
		return nil
	})
	if err != nil {
		t.Fatalf("walking the module: %v", err)
	}

	if len(found) == 0 {
		t.Fatal("no append-mode file opens found anywhere in the module; the scan is broken, not the code")
	}
	for _, rel := range found {
		if _, ok := allowed[rel]; !ok {
			t.Errorf("%s opens a file in append mode and is not on the allowlist. If it is appending to ~/.rigrun/audit.log, that is a second writer: its records land in a tamper-evident file outside the HMAC chain and no verification can ever cover them. Route it through security.AuditLog / security.AuditLogEvent (or auditid.LogEvent to carry the user). If it is a different file, add it here with the reason.", rel)
		}
	}
	for rel := range allowed {
		if _, statErr := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); statErr != nil {
			t.Errorf("the allowlist names %s, which does not exist; a stale entry is an exemption nobody is checking", rel)
		}
	}
}
