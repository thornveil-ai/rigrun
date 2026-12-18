// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"os"
	"path/filepath"
	"testing"
)

// FINISH.md P3-3241 -- A MODE THAT DECLARES ITSELF READ-ONLY WRITES NOTHING,
// INCLUDING EVIDENCE ABOUT ITSELF.
//
// `p0126seal -readback` opens the sealed backup with the product's own
// ChatStore and loads every conversation. It mutates nothing and its whole
// purpose is to be the harmless half. Run against the owner's real profile it
// printed the AU-9 warning and appended to ~/.rigrun/audit.log -- four times,
// because it was run four times.
//
// The guard was working correctly; that is not the defect. The defect is that
// the lazy global logger is constructed by the FIRST AuditLogEvent call
// anywhere beneath that branch, and constructing it opens the production log
// O_CREATE|O_APPEND. So "read-only" was true of the backup and false of the
// process.
//
// WHAT THIS FILE PROVES, and what it does not. It proves the SINK: with the
// no-op logger installed, an audit call opens no file; without it, the same
// call creates one. That control arm matters -- a test that only asserted "no
// file appeared" would pass against a build where the audit path had been
// deleted outright, which is the opposite defect.
//
// It does NOT prove the wiring in cmd/p0126seal, because main() is not
// callable from a test. That half was driven end to end against a scratch
// profile and is recorded on the row: before, one -readback run created
// .rigrun/audit.log AND .rigrun/master.key; after, a sealed-with-no-key run
// exits COULD NOT CHECK and a plaintext run reports 1/1, and neither creates
// .rigrun at all.

// auditPathIn returns where the global logger would write under `home`.
func auditPathIn(home string) string {
	return filepath.Join(home, ".rigrun", "audit.log")
}

// withScratchHome points this process's home at t.TempDir() for the duration.
//
// The package is already hermetic through testhome.Isolate(); this narrows it
// further to ONE directory per test, because the subject here is whether a
// file appears at all and a shared isolated home would carry another test's.
func withScratchHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	for _, k := range []string{"HOME", "USERPROFILE"} {
		t.Setenv(k, home)
	}
	return home
}

// resetGlobalLogger drops the process-wide logger so the next call rebuilds it
// from the environment this test has set.
func resetGlobalLogger(t *testing.T) {
	t.Helper()
	globalLoggerMu.Lock()
	prev, prevErr := globalLogger, globalLoggerInitErr
	globalLogger, globalLoggerInitErr = nil, nil
	globalLoggerMu.Unlock()
	t.Cleanup(func() {
		globalLoggerMu.Lock()
		// Close whatever this test caused to be built before restoring the
		// previous one. On Windows an open handle makes t.TempDir()'s own
		// RemoveAll fail, which reports as a failure of the test that was
		// PROVING the file gets created -- the control arm failing for the
		// reason it succeeded.
		if globalLogger != nil && globalLogger != prev {
			_ = globalLogger.Close()
		}
		globalLogger, globalLoggerInitErr = prev, prevErr
		globalLoggerMu.Unlock()
	})
}

// TestReadOnlyModeAuditSinkOpensNoFile is the fix.
func TestReadOnlyModeAuditSinkOpensNoFile(t *testing.T) {
	home := withScratchHome(t)
	resetGlobalLogger(t)

	SetGlobalAuditLogger(NewNoOpAuditLogger())

	if err := AuditLogEvent("", "ENCRYPTION_INIT", map[string]string{"algorithm": "AES-256-GCM"}); err != nil {
		t.Fatalf("a no-op sink must swallow the event, not fail the caller: %v", err)
	}

	if _, err := os.Stat(auditPathIn(home)); !os.IsNotExist(err) {
		t.Fatalf("a read-only mode created %s (stat err = %v)", auditPathIn(home), err)
	}
	if _, err := os.Stat(filepath.Join(home, ".rigrun")); !os.IsNotExist(err) {
		t.Errorf("a read-only mode created the state directory itself at %s", filepath.Join(home, ".rigrun"))
	}
}

// TestLazyGlobalLoggerDoesCreateTheLog is the control arm.
//
// It is what makes the test above mean something: the same call, without the
// sink installed, really does reach a file. If this one ever stops creating
// the log, the fix test is passing for a reason that has nothing to do with
// the fix.
func TestLazyGlobalLoggerDoesCreateTheLog(t *testing.T) {
	home := withScratchHome(t)
	resetGlobalLogger(t)

	if err := AuditLogEvent("", "ENCRYPTION_INIT", map[string]string{"algorithm": "AES-256-GCM"}); err != nil {
		t.Fatalf("baseline audit call failed: %v", err)
	}

	if _, err := os.Stat(auditPathIn(home)); err != nil {
		t.Fatalf("the lazy global logger no longer writes an audit log at %s: %v — "+
			"the other test in this file is then proving nothing", auditPathIn(home), err)
	}
}

// TestNoOpAuditLoggerIsNotAnOffSwitchByDefault records the narrowness.
//
// The sink has to be INSTALLED. A build that never calls
// SetGlobalAuditLogger(NewNoOpAuditLogger()) audits exactly as before, and
// nothing in the environment can select it.
func TestNoOpAuditLoggerIsNotAnOffSwitchByDefault(t *testing.T) {
	sink := NewNoOpAuditLogger()
	if sink.IsEnabled() {
		t.Error("the no-op sink reports itself enabled; Log's first test would then reach for a file")
	}
	if sink.file != nil {
		t.Error("the no-op sink holds a file handle, which is the one thing it must never do")
	}
}
