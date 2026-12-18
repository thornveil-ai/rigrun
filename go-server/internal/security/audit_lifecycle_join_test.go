// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// audit_lifecycle_join_test.go - FINISH.md P0-220.
//
// Two joins, each proven by a round trip rather than by a call-site grep:
//
//  1. AU-5 alerting. The audit log is made to fail for real (its file handle is
//     closed underneath it), a write is attempted, and the alert is read back
//     out of the sidecar file and the incident store.
//  2. AU-2/AU-3 session lifecycle. A session is started and ended through
//     SessionManager and the records are read back out of the audit log.

package security

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// scratchAuditLogger installs a logger on a temp path and returns it with a
// reader for its file.
func scratchAuditLogger(t *testing.T) (*AuditLogger, string) {
	t.Helper()

	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")
	logger, err := NewAuditLogger(logPath)
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	t.Cleanup(func() {
		SetGlobalAuditLogger(&AuditLogger{enabled: false})
		_ = logger.Close()
	})
	return logger, dir
}

// TestAuditFailureReachesADestinationThatIsNotTheAuditLog is the AU-5 round
// trip. Before the join, l.onFailure was nil on every logger in the tree and
// handleFailureLocked returned (nil, nil): the failure was announced on stderr
// and recorded nowhere a later reader could find it.
func TestAuditFailureReachesADestinationThatIsNotTheAuditLog(t *testing.T) {
	logger, dir := scratchAuditLogger(t)

	if err := InstallAuditFailureNotifier(logger); err != nil {
		t.Fatalf("InstallAuditFailureNotifier: %v", err)
	}

	// Point the incident manager somewhere hermetic; Report writes a file.
	t.Setenv("RIGRUN_DATA_DIR", dir)
	incidents, err := NewIncidentManager()
	if err != nil {
		t.Fatalf("NewIncidentManager: %v", err)
	}
	SetGlobalIncidentManager(incidents)

	// Make the audit log genuinely unwritable: close the handle the logger
	// holds without telling the logger. The next write fails inside Log, which
	// is the path AU-5 exists for.
	logger.mu.Lock()
	if logger.file == nil {
		logger.mu.Unlock()
		t.Fatal("the scratch logger has no open file, so this test cannot make it fail")
	}
	_ = logger.file.Close()
	logger.mu.Unlock()

	writeErr := logger.LogEvent("test-session", "SOMETHING_AUDITABLE", nil)
	if writeErr == nil {
		t.Fatal("the audit write succeeded against a closed file; this test cannot " +
			"observe an audit failure and proves nothing")
	}

	alertPath := filepath.Join(dir, AuditFailureAlertFile)
	alert, readErr := os.ReadFile(alertPath)
	if readErr != nil {
		t.Fatalf("the audit log failed and no alert was written to %s. The AU-5 "+
			"notification callback is not installed, so the one event that says the "+
			"audit log is failing reaches nobody: %v", alertPath, readErr)
	}
	if !strings.Contains(string(alert), "AU-5") {
		t.Fatalf("the sidecar alert does not identify itself as an AU-5 audit failure:\n%s", alert)
	}

	found, listErr := incidents.List(IncidentFilter{})
	if listErr != nil {
		t.Fatalf("listing incidents: %v", listErr)
	}
	if len(found) == 0 {
		t.Fatal("the audit log failed and no incident was raised; the sidecar file is " +
			"the only record and nothing in the product surfaces it")
	}
	if found[0].Category != CategoryIntegrity {
		t.Fatalf("the audit-failure incident was filed under %q", found[0].Category)
	}
}

// TestAuditFailureNotifierDoesNotRecurseThroughTheIncidentLog pins the hazard
// that makes the second destination usable: IncidentManager.Report writes to
// the audit log while holding its own lock, and during an audit failure that
// write fails too.
func TestAuditFailureNotifierDoesNotRecurseThroughTheIncidentLog(t *testing.T) {
	logger, dir := scratchAuditLogger(t)
	SetGlobalAuditLogger(logger)

	if err := InstallAuditFailureNotifier(logger); err != nil {
		t.Fatalf("InstallAuditFailureNotifier: %v", err)
	}

	t.Setenv("RIGRUN_DATA_DIR", dir)
	incidents, err := NewIncidentManager()
	if err != nil {
		t.Fatalf("NewIncidentManager: %v", err)
	}
	SetGlobalIncidentManager(incidents)

	logger.mu.Lock()
	_ = logger.file.Close()
	logger.mu.Unlock()

	// Without the reentrancy guard this deadlocks on IncidentManager.mu and the
	// test times out rather than failing. The timeout IS the failure signal.
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = logger.LogEvent("test-session", "SOMETHING_AUDITABLE", nil)
	}()

	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the AU-5 notifier did not return within 10s: it re-entered itself " +
			"through the audit write inside IncidentManager.Report")
	}
}

// TestSessionLifecycleReachesTheAuditLog is the AU-2/AU-3 round trip. Session
// events went to log.Printf on stdout -- no rotation, no HMAC chain, and
// invisible to `rigrun audit show`, which is where they were being looked for.
func TestSessionLifecycleReachesTheAuditLog(t *testing.T) {
	logger, dir := scratchAuditLogger(t)
	SetGlobalAuditLogger(logger)

	mgr := NewDefaultSessionManager()
	session, err := mgr.StartSession()
	if err != nil {
		t.Fatalf("StartSession: %v", err)
	}
	mgr.EndSession()

	if err := logger.Close(); err != nil {
		t.Fatalf("closing the scratch logger: %v", err)
	}

	data, err := os.ReadFile(filepath.Join(dir, "audit.log"))
	if err != nil {
		t.Fatalf("reading the scratch audit log: %v", err)
	}
	log := string(data)

	for _, want := range []string{"SESSION_START", "SESSION_END"} {
		if !strings.Contains(log, want) {
			t.Fatalf("the session lifecycle produced no %s record in the audit log. "+
				"SessionManager logged it to stdout and AuditLogger.%s was never "+
				"called by anything.\naudit log:\n%s", want, want, log)
		}
	}
	if !strings.Contains(log, session.ID) {
		t.Fatalf("the session records do not carry the session id %s, so they cannot "+
			"be correlated.\naudit log:\n%s", session.ID, log)
	}
}
