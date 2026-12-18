// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// TestComplianceAuditLoggingEnforcedOnAnOwnerOnlyLog closes the loop on P0-12
// from the endpoint an evaluator actually reads.
//
// checkAuditLogging runs the logger's VerifyIntegrity, and VerifyIntegrity
// refuses to certify a log with group/other access. Because os.OpenFile's mode
// argument only applies at creation and only after the umask, every audit log
// on disk was 0644 — so the AU-2 control could not report enforced no matter
// what else the audit subsystem did. This drives the real route through the
// real router and asserts the control now reports enforced, with the log it
// certifies genuinely owner-only.
func TestComplianceAuditLoggingEnforcedOnAnOwnerOnlyLog(t *testing.T) {
	path := filepath.Join(t.TempDir(), "audit.log")

	// Start from the state the machine was actually in: a log that already
	// exists, group- and other-readable. If the logger only sets permissions
	// on files it creates, this file stays open and AU-2 stays unenforceable.
	if err := os.WriteFile(path, []byte("2026-01-01T00:00:00Z | seeded | prior run\n"), 0644); err != nil {
		t.Fatalf("seeding the audit log: %v", err)
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatalf("loosening the audit log: %v", err)
	}

	logger, err := security.NewAuditLogger(path)
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	t.Cleanup(func() { logger.Close() })

	previous := security.GlobalAuditLogger()
	security.SetGlobalAuditLogger(logger)
	t.Cleanup(func() { security.SetGlobalAuditLogger(previous) })

	if err := logger.LogEvent("session-p0-12", "compliance_probe", nil); err != nil {
		t.Fatalf("writing an audit record: %v", err)
	}

	s := NewServer(0)
	got := getCompliance(t, s.router, nil)

	enforced, detail := control(t, got, "audit-logging")
	if !enforced {
		t.Errorf("audit-logging reported unenforced against a logger that is writing records: %s", detail)
	}
	if !contains(got.Capabilities, "audit-logging") {
		t.Errorf("audit-logging is enforced but is not advertised as a capability; capabilities: %v", got.Capabilities)
	}
	if contains(issueNames(got), "audit-logging") {
		t.Errorf("audit-logging is enforced but is still named in issues: %v", got.Issues)
	}
}
