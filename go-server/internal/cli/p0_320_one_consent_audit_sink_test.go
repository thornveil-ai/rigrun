// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-320 — ONE AUDIT SINK, AND IT REPORTS ITS OWN FAILURES
// ---------------------------------------------------------------------------
//
// consent.go had its own writeAuditLog: an os.OpenFile append to
// ~/.rigrun/audit/consent_YYYY-MM-DD.log, beside but not inside the product's
// HMAC-chained ~/.rigrun/audit.log. It returned bare on five separate failures
// and ignored both Write results, so an acceptance could be reported as
// recorded with no AU-12 entry anywhere.
//
// Two assertions, because the row is two defects:
//
//  1. the record goes to the ONE log (and nothing is written to a second file)
//  2. a failure to write it REACHES THE CALLER
//
// (1) is what makes the record verifiable at all; (2) is what makes
// handleConsentAccept's documented "fail LOUDLY" true.
// ---------------------------------------------------------------------------

// consentAuditHome redirects HOME for one test and installs a real audit logger
// under it, restoring whatever the process had afterwards. The global logger is
// process-wide, so leaving a test's logger installed would silently decide
// where every later test in this binary writes.
func consentAuditHome(t *testing.T) (home string, auditLog string) {
	t.Helper()
	// Read the existing logger BEFORE HOME moves. GlobalAuditLogger() lazily
	// CONSTRUCTS one if the process has none, and a construction that happened
	// after the redirect would open a second handle on this test's own
	// audit.log -- which Windows then refuses to delete, failing the test in
	// RemoveAll for a reason that has nothing to do with what it asserts.
	prev := security.GlobalAuditLogger()
	t.Cleanup(func() { security.SetGlobalAuditLogger(prev) })

	home = t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	auditLog = filepath.Join(home, ".rigrun", "audit.log")
	if err := security.InitGlobalAuditLogger(auditLog, true); err != nil {
		t.Fatalf("COULD NOT CHECK: cannot install an audit logger at %s: %v", auditLog, err)
	}
	// Registered AFTER t.TempDir's own cleanup, and cleanups run LIFO, so the
	// handle is released before Windows tries to delete the file. Without this
	// the test fails in RemoveAll with "used by another process" and the
	// failure looks like the assertion rather than like a held handle.
	installed := security.GlobalAuditLogger()
	t.Cleanup(func() {
		if installed != nil {
			_ = installed.Close()
		}
	})
	return home, auditLog
}

// TestP0320ConsentRecordGoesToTheOneAuditLog drives the real entry point the
// server uses -- cli.RecordConsentAcceptanceBy, called by
// POST /v1/system/consent -- and asserts where the record landed.
func TestP0320ConsentRecordGoesToTheOneAuditLog(t *testing.T) {
	home, auditLog := consentAuditHome(t)

	if _, err := RecordConsentAcceptanceBy("sgt.morgan"); err != nil {
		t.Fatalf("COULD NOT CHECK: RecordConsentAcceptanceBy returned %v", err)
	}

	// 1. The record is in the file the chain, the rotation and `rigrun audit
	//    show` all cover.
	body, err := os.ReadFile(auditLog)
	if err != nil {
		t.Fatalf("no audit.log at %s: the AU-12 record went somewhere else or nowhere: %v", auditLog, err)
	}
	if !strings.Contains(string(body), "CONSENT_ACCEPT") {
		t.Errorf("audit.log holds no CONSENT_ACCEPT record.\n%s", body)
	}
	if !strings.Contains(string(body), "sgt.morgan") {
		t.Errorf("the CONSENT_ACCEPT record does not name who accepted, which is the whole of AC-8.\n%s", body)
	}

	// 2. And NOTHING was written to the second sink. This is the half a test
	//    of the logger alone cannot see: the old writer aimed at a different
	//    file, so every assertion about audit.log passed while the records
	//    accumulated next door, unsigned and unchained.
	legacyDir := filepath.Join(home, ".rigrun", "audit")
	entries, err := os.ReadDir(legacyDir)
	if err == nil {
		var consentLogs []string
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), "consent_") {
				consentLogs = append(consentLogs, e.Name())
			}
		}
		if len(consentLogs) > 0 {
			t.Errorf("a SECOND audit sink is live again: %s holds %v. "+
				"Those records are outside the HMAC chain, outside rotation and invisible to "+
				"`rigrun audit show`, which is what P0-320 was filed for.", legacyDir, consentLogs)
		}
	}
}

// TestP0320AnUnwritableAuditRecordFailsTheAcceptance is the second half.
//
// The failure is induced at the place the product's own fail-secure path
// already handles: ~/.rigrun/audit.log cannot be opened, so the lazy
// constructor records an init error and GlobalAuditLoggerHealthy() is false.
// Before the fix the acceptance returned a ConsentStatus and no error, so the
// desktop rendered "recorded" over a missing AU-12 entry.
func TestP0320AnUnwritableAuditRecordFailsTheAcceptance(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	// audit.log is a DIRECTORY, so os.OpenFile in NewAuditLogger cannot open
	// it. ~/.rigrun itself stays a normal directory, so config.Save still
	// succeeds -- otherwise this test would pass on the persistence error and
	// never reach the audit one.
	if err := os.MkdirAll(filepath.Join(home, ".rigrun", "audit.log"), 0o755); err != nil {
		t.Fatalf("COULD NOT CHECK: cannot build the fixture: %v", err)
	}

	prev := security.GlobalAuditLogger()
	t.Cleanup(func() { security.SetGlobalAuditLogger(prev) })
	// nil forces the next call to lazily construct against the home above,
	// which is the path that fails.
	security.SetGlobalAuditLogger(nil)

	if security.GlobalAuditLoggerHealthy() {
		t.Skipf("COULD NOT CHECK: the audit logger initialised successfully against %s, so this "+
			"platform does not refuse to open a directory as a file and the failure cannot be induced here",
			filepath.Join(home, ".rigrun", "audit.log"))
	}

	st, err := RecordConsentAcceptanceBy("sgt.morgan")
	if err == nil {
		t.Fatalf("RecordConsentAcceptanceBy reported success with NO AU-12 record written.\n"+
			"returned status: accepted=%v accepted_by=%q valid=%v\n"+
			"POST /v1/system/consent would have answered 200 and the desktop would have told the "+
			"user their acknowledgment was recorded.", st.Accepted, st.AcceptedBy, st.Valid)
	}
	for _, want := range []string{"AU-12", "audit"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("the failure does not say what failed (missing %q): %v", want, err)
		}
	}
	// And it says the acceptance itself WAS persisted, so nobody reads the
	// error as "nothing happened" and re-runs it.
	if !strings.Contains(err.Error(), "persisted") {
		t.Errorf("the error does not distinguish the persisted acceptance from the missing record: %v", err)
	}
}

// TestP0320ConsentHasNoSecondFileWriter is the structural half: the row was
// only ever found by reading the file, because a test of the LOGGER cannot see
// a writer aimed somewhere else. This reads consent.go.
//
// It does NOT forbid file writes outright -- consent.go legitimately writes the
// AU-9 HMAC key with os.WriteFile. It forbids the two things that made the old
// writer a second AUDIT sink: composing a path under the audit directory, and
// naming a consent_*.log file.
func TestP0320ConsentHasNoSecondFileWriter(t *testing.T) {
	src, err := os.ReadFile("consent.go")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: cannot read consent.go: %v", err)
	}
	lines := strings.Split(string(src), "\n")
	forbidden := map[string]string{
		".rigrun/audit":  "composes a path under the audit DIRECTORY",
		"consent_%s.log": "names a per-day consent log file",
		"consent_":       "names a consent_* artefact",
	}
	found := 0
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "//") {
			continue // the comments above quote the removed code on purpose
		}
		for needle, what := range forbidden {
			if strings.Contains(trimmed, needle) {
				found++
				t.Errorf("consent.go:%d %s (%q): %s\n"+
					"Consent events go through the one audit logger; a private sink here is P0-320 "+
					"returning, and by construction no test of audit.log can see it.",
					i+1, what, needle, trimmed)
			}
		}
	}
	if !strings.Contains(string(src), "security.GlobalAuditLogger()") {
		t.Errorf("consent.go no longer reaches the product's audit logger at all")
	}
	if found == 0 {
		t.Logf("MEASURED: 0 second-sink path constructions in consent.go (was 2: the audit dir and the consent_%%s.log name)")
	}
}
