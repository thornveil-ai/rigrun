// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-263 -- ONE ACTION, ONE AUDIT RECORD.
//
// 47B saw `SPILLAGE_SANITIZED` written TWICE for one sanitized file while
// driving the real CLI, and reported rather than investigated because it is an
// audit-integrity question rather than a spillage one. The row asked the right
// follow-up: is the duplication SPECIFIC to this event, or does it affect the
// sink generally -- because the latter would inflate every count the compliance
// surface reports.
//
// ANSWERED: specific, and structural. There are two distinct emit sites.
// `Sanitize` emits `{location: "memory"}` whenever it changes the content, and
// `SanitizeFile` -- which CALLS `Sanitize` -- emits `{location: <path>, backup,
// secure_erased}` at the end. One file sanitize therefore wrote both. The sink
// is not attached twice: `AuditLogEvent` is a single passthrough to one global
// logger, so no other event type is inflated and no count elsewhere is wrong.
//
// AND THERE IS A WORSE CASE THE ROW DID NOT REACH. Between those two emits sit
// three operations that can fail: the backup, the DoD 5220.22-M secure erase,
// and the write-back. Each returns an error and leaves the file UNSANITIZED --
// and the inner `SPILLAGE_SANITIZED` had already been written. So the audit log
// asserted a sanitization that did not happen, which is the same class as
// P0-84's "an audit record asserting an action the code did not take is worse
// than no record at all", in the log that an assessor counts.
//
// THE FIX IS THE EMIT, NOT THE COUNTER. `Sanitize` keeps its record, because
// sanitizing a string in memory IS an action and the CLI's memory path is a
// real caller. `SanitizeFile` now uses a non-emitting `sanitizeContent`, so the
// only record for a file sanitize is the one written after the bytes are
// actually on disk.
// ---------------------------------------------------------------------------

func p0263Audit(t *testing.T) func() string {
	t.Helper()

	logPath := filepath.Join(t.TempDir(), "audit.log")
	logger, err := NewAuditLogger(logPath)
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	SetGlobalAuditLogger(logger)
	t.Cleanup(func() {
		SetGlobalAuditLogger(nil)
		_ = logger.Close()
	})

	return func() string {
		data, readErr := os.ReadFile(logPath)
		if readErr != nil {
			t.Fatalf("reading the scratch audit log: %v", readErr)
		}
		return string(data)
	}
}

func p0263Count(log, needle string) int {
	return strings.Count(log, needle)
}

// THE DEFECT. One file, one sanitize, one audit record.
func TestP0263_OneSanitizedFileWritesOneAuditRecord(t *testing.T) {
	readAudit := p0263Audit(t)

	dir := t.TempDir()
	path := filepath.Join(dir, "notes.txt")
	body := "meeting notes\nclassification: SECRET\ntrailing line\n"
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatalf("seeding: %v", err)
	}

	mgr := GlobalSpillageManager()
	if _, err := mgr.SanitizeFile(path); err != nil {
		t.Fatalf("SanitizeFile: %v", err)
	}

	log := readAudit()
	if n := p0263Count(log, "SPILLAGE_SANITIZED"); n != 1 {
		t.Fatalf("one sanitized file produced %d SPILLAGE_SANITIZED record(s), want 1.\n"+
			"The audit log is HMAC-chained and is the artefact an assessor counts, so a "+
			"duplicate is not cosmetic.\naudit log:\n%s", n, log)
	}

	// The record that survives must be the one that describes the FILE -- the
	// path and the backup are what an operator needs. A lone {location:"memory"}
	// record would be one record and still the wrong one.
	if !strings.Contains(log, "secure_erased") {
		t.Fatalf("the surviving record does not describe the file operation "+
			"(no secure_erased field).\naudit log:\n%s", log)
	}
	if strings.Contains(log, `"location":"memory"`) || strings.Contains(log, "location=memory") {
		t.Fatalf("a file sanitize still emitted the in-memory record.\naudit log:\n%s", log)
	}
}

// THE WORSE CASE. A sanitize that could not complete must leave NO record
// claiming it did.
func TestP0263_AFailedFileSanitizeRecordsNoSanitization(t *testing.T) {
	readAudit := p0263Audit(t)

	dir := t.TempDir()
	path := filepath.Join(dir, "notes.txt")
	body := "meeting notes\nclassification: SECRET\ntrailing line\n"
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatalf("seeding: %v", err)
	}

	// Make the backup step fail without touching the file: the backup goes to a
	// subdirectory of the file's own directory, so a REGULAR FILE occupying that
	// name makes MkdirAll fail. Nothing is mocked and no error is injected --
	// this is a real filesystem condition the product can meet.
	if err := os.WriteFile(filepath.Join(dir, SpillageBackupDir), []byte("x"), 0o600); err != nil {
		t.Fatalf("seeding the blocked backup dir: %v", err)
	}

	mgr := GlobalSpillageManager()
	if _, err := mgr.SanitizeFile(path); err == nil {
		t.Fatal("SanitizeFile succeeded with its backup directory blocked; " +
			"this test can no longer observe the failure path")
	}

	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading the file back: %v", err)
	}
	if !strings.Contains(string(after), "classification: SECRET") {
		t.Fatal("the file was modified despite the refusal; this test's premise is wrong")
	}

	log := readAudit()
	if n := p0263Count(log, "SPILLAGE_SANITIZED"); n != 0 {
		t.Fatalf("the sanitize FAILED, the marking is still in the file, and the audit "+
			"log carries %d SPILLAGE_SANITIZED record(s) claiming it succeeded. An audit "+
			"record asserting an action the code did not take is worse than no record at "+
			"all (P0-84).\naudit log:\n%s", n, log)
	}
}

// The in-memory path keeps its record: sanitizing a string IS an action, and
// the fix must not silence it.
func TestP0263_TheInMemorySanitizeStillRecordsItself(t *testing.T) {
	readAudit := p0263Audit(t)

	mgr := GlobalSpillageManager()
	out := mgr.Sanitize("classification: SECRET\n")
	if strings.Contains(out, "classification: SECRET") {
		t.Fatal("Sanitize did not redact; this test's premise is wrong")
	}

	log := readAudit()
	if n := p0263Count(log, "SPILLAGE_SANITIZED"); n != 1 {
		t.Fatalf("an in-memory sanitize produced %d record(s), want 1.\naudit log:\n%s", n, log)
	}
}

// And a sanitize that changes nothing records nothing, in either form.
func TestP0263_AContentFreeSanitizeRecordsNothing(t *testing.T) {
	readAudit := p0263Audit(t)

	mgr := GlobalSpillageManager()
	clean := "meeting notes\ntrailing line\n"
	if got := mgr.Sanitize(clean); got != clean {
		t.Fatalf("clean content was modified: %q", got)
	}

	dir := t.TempDir()
	path := filepath.Join(dir, "clean.txt")
	if err := os.WriteFile(path, []byte(clean), 0o600); err != nil {
		t.Fatalf("seeding: %v", err)
	}
	if _, err := mgr.SanitizeFile(path); err != nil {
		t.Fatalf("SanitizeFile on clean content: %v", err)
	}

	if n := p0263Count(readAudit(), "SPILLAGE_SANITIZED"); n != 0 {
		t.Fatalf("nothing was sanitized and %d record(s) were written", n)
	}
}
