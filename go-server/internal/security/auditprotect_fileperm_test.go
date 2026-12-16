// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// RealArtifactsEnvVar names a directory holding COPIES of a real install's
// ~/.rigrun artifacts, used by the startup smoke tests below.
//
// It is an explicit opt-in rather than a read of the live ~/.rigrun for two
// reasons. Those tests must never mutate the originals, and this package's
// test binary already redirects HOME and USERPROFILE to a temp directory from
// an init() in incident_test.go, so the real home is not reachable from here
// anyway.
const RealArtifactsEnvVar = "RIGRUN_P0SEC_REAL_ARTIFACTS"

// seedOpenFile creates a file the way a umask-022 process does: readable by
// group and other. This is the state ~/.rigrun/audit_chain.json and
// ~/.rigrun/audit_witness.txt were actually found in on the development
// machine.
func seedOpenFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0644); err != nil {
		t.Fatalf("seeding %s: %v", path, err)
	}
	// WriteFile's mode is masked by the umask, so a stricter umask would hand
	// the test a file that was already 0600 and make the tightening below
	// unobservable. Force the loose mode.
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatalf("loosening %s: %v", path, err)
	}
}

// TestAuditProtectorHardensChainAndWitnessOnWrite is the regression for P0-14.
//
// The HMAC chain and the external witness are the tamper-evidence, not merely
// records about it. A readable audit.log leaks what happened; a WRITABLE
// audit_chain.json lets an attacker edit the log and then re-derive every hash
// over the edited records, so VerifyLogIntegrity certifies the forgery. The
// witness is the independent anchor meant to catch exactly that wholesale
// replacement, so an appendable witness re-anchors the forged chain and closes
// the loop.
//
// Both were written with a 0600 argument that does nothing to a file which
// already exists, and audited with a mode.Perm()&0077 test that is a test of a
// constant on Windows. This drives the real entry points -- NewAuditProtector
// then SignLogEntry -- not the permission helper.
func TestAuditProtectorHardensChainAndWitnessOnWrite(t *testing.T) {
	// NOT parallel: setupTestHMACKey modifies environment variables.
	cleanup := setupTestHMACKey(t)
	defer cleanup()

	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")
	chainPath := filepath.Join(dir, "audit_chain.json")
	witnessPath := filepath.Join(dir, "audit_witness.txt")

	// Pre-existing, group/other-readable artifacts from an earlier run. An
	// empty array is a valid chain, so this exercises the upgrade path a real
	// install takes rather than a first-run path where the 0600 argument would
	// have been honoured anyway.
	seedOpenFile(t, logPath, "2026-01-01T00:00:00Z | seeded | active\n")
	seedOpenFile(t, chainPath, "[]\n")
	seedOpenFile(t, witnessPath, "2026-01-01T00:00:00Z|0|seeded\n")

	protector, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector against a pre-existing 0644 chain and witness: %v", err)
	}

	if err := protector.SignLogEntry(AuditEvent{
		Timestamp: time.Now(),
		EventType: "P0_14",
		SessionID: "session-p0-14",
		Success:   true,
	}); err != nil {
		t.Fatalf("SignLogEntry: %v", err)
	}

	assertOwnerOnly(t, chainPath, "the HMAC chain file")
	assertOwnerOnly(t, witnessPath, "the external witness file")

	// The staging copy must not be left behind holding chain contents.
	if _, err := os.Stat(chainPath + ".tmp"); err == nil {
		t.Error("saveChainLocked left its staging file on disk")
	}

	report, err := protector.DetectTampering()
	if err != nil {
		t.Fatalf("DetectTampering: %v", err)
	}
	joined := strings.Join(report.PermissionIssues, "\n")
	if strings.Contains(joined, "Chain file") {
		t.Errorf("DetectTampering still reports the hardened chain as open: %v", report.PermissionIssues)
	}
	if strings.Contains(joined, "Witness file") {
		t.Errorf("DetectTampering still reports the hardened witness as open: %v", report.PermissionIssues)
	}

	// The audit log is owned by AuditLogger, not by AuditProtector, and this
	// test deliberately seeded it at 0644 without going through
	// NewAuditLogger. Asserting that the protector NOTICES that is what proves
	// the report is live rather than vacuous: the mode.Perm()&0077 test this
	// replaced could not produce this line on Windows for any file in any
	// state, which is why AU-2 kept reporting "666 (should be 0600)" and could
	// never clear.
	if !strings.Contains(joined, "Audit log") {
		t.Errorf("DetectTampering certified a 0644 audit log as owner-only; the permission report is inert. Issues were: %v", report.PermissionIssues)
	}
}

// TestDetectTamperingReportsAnOpenChainAndWitness is the fail-closed half.
// Tightening permissions is only half a control: the auditor must still refuse
// to certify a chain or witness it finds open, or the next regression is
// silent.
//
// Unix only. Loosening a file on Windows means writing a DACL that grants
// Everyone access to a real file on the developer's disk; the positive
// direction there is covered by the allowlist walk in the test above.
func TestDetectTamperingReportsAnOpenChainAndWitness(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("cannot loosen permissions on Windows without granting Everyone access to a real file")
	}

	cleanup := setupTestHMACKey(t)
	defer cleanup()

	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")
	chainPath := filepath.Join(dir, "audit_chain.json")
	witnessPath := filepath.Join(dir, "audit_witness.txt")

	protector, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	if err := protector.SignLogEntry(AuditEvent{
		Timestamp: time.Now(),
		EventType: "P0_14_BASELINE",
		SessionID: "session-p0-14",
		Success:   true,
	}); err != nil {
		t.Fatalf("SignLogEntry: %v", err)
	}

	baseline, err := protector.DetectTampering()
	if err != nil {
		t.Fatalf("baseline DetectTampering: %v", err)
	}
	for _, issue := range baseline.PermissionIssues {
		if strings.Contains(issue, "Chain file") || strings.Contains(issue, "Witness file") {
			t.Fatalf("baseline should be clean before anything is loosened: %v", baseline.PermissionIssues)
		}
	}

	// 0646 is the shape that matters: group and other can WRITE. A readable
	// chain leaks hashes; a writable one lets them be recomputed over edited
	// records.
	for _, path := range []string{chainPath, witnessPath} {
		if err := os.Chmod(path, 0646); err != nil {
			t.Fatalf("loosening %s: %v", path, err)
		}
	}

	report, err := protector.DetectTampering()
	if err != nil {
		t.Fatalf("DetectTampering: %v", err)
	}
	joined := strings.Join(report.PermissionIssues, "\n")
	if !strings.Contains(joined, "Chain file") {
		t.Errorf("a group/other-WRITABLE HMAC chain was certified clean; issues were: %v", report.PermissionIssues)
	}
	if !strings.Contains(joined, "Witness file") {
		t.Errorf("a group/other-WRITABLE witness was certified clean; issues were: %v", report.PermissionIssues)
	}
}

// TestProtectLogsHardensAllThreeArtifacts covers the operator-facing entry
// point. ProtectLogs previously called os.Chmod, which on Windows toggles the
// read-only attribute and leaves the DACL -- the actual access control --
// untouched, so it reported success while changing nothing. It also never
// mentioned the witness file at all.
func TestProtectLogsHardensAllThreeArtifacts(t *testing.T) {
	cleanup := setupTestHMACKey(t)
	defer cleanup()

	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")
	chainPath := filepath.Join(dir, "audit_chain.json")
	witnessPath := filepath.Join(dir, "audit_witness.txt")

	seedOpenFile(t, logPath, "seeded\n")
	seedOpenFile(t, chainPath, "[]\n")
	seedOpenFile(t, witnessPath, "2026-01-01T00:00:00Z|0|seeded\n")

	protector, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}

	if err := protector.ProtectLogs(); err != nil {
		t.Fatalf("ProtectLogs: %v", err)
	}

	assertOwnerOnly(t, logPath, "the audit log after ProtectLogs")
	assertOwnerOnly(t, chainPath, "the HMAC chain after ProtectLogs")
	assertOwnerOnly(t, witnessPath, "the witness file after ProtectLogs")
}

// TestAuditProtectorStartsAgainstRealInstallArtifacts guards the direction that
// breaks a machine rather than a control: a fail-closed permission sweep that
// refuses to start against the files a real install already has on disk.
//
// Point RIGRUN_P0SEC_REAL_ARTIFACTS at a directory holding COPIES of
// ~/.rigrun/audit_chain.json and ~/.rigrun/audit_witness.txt. The test copies
// again into its own temp directory, so even the copies are not modified.
func TestAuditProtectorStartsAgainstRealInstallArtifacts(t *testing.T) {
	src := os.Getenv(RealArtifactsEnvVar)
	if src == "" {
		t.Skipf("set %s to a directory of copied ~/.rigrun artifacts to run this", RealArtifactsEnvVar)
	}

	cleanup := setupTestHMACKey(t)
	defer cleanup()

	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")

	copied := 0
	for _, name := range []string{"audit_chain.json", "audit_witness.txt"} {
		data, err := os.ReadFile(filepath.Join(src, name))
		if err != nil {
			continue
		}
		dst := filepath.Join(dir, name)
		if err := os.WriteFile(dst, data, 0644); err != nil {
			t.Fatalf("copying %s: %v", name, err)
		}
		if err := os.Chmod(dst, 0644); err != nil {
			t.Fatalf("loosening %s: %v", dst, err)
		}
		copied++
	}
	if copied == 0 {
		t.Fatalf("%s=%s holds neither audit_chain.json nor audit_witness.txt", RealArtifactsEnvVar, src)
	}

	protector, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector refused to start against copies of a real install's artifacts: %v", err)
	}
	if err := protector.SignLogEntry(AuditEvent{
		Timestamp: time.Now(),
		EventType: "P0_14_REAL_INSTALL",
		SessionID: "session-p0-14",
		Success:   true,
	}); err != nil {
		t.Fatalf("SignLogEntry against copies of a real install's artifacts: %v", err)
	}

	for _, name := range []string{"audit_chain.json", "audit_witness.txt"} {
		path := filepath.Join(dir, name)
		if _, err := os.Stat(path); err != nil {
			continue
		}
		assertOwnerOnly(t, path, "the copied real "+name)
	}
}
