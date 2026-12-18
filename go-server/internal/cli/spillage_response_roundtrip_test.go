// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// spillage_response_roundtrip_test.go - FINISH.md P0-221.
//
// SpillageManager.SecureDelete had no callers, and neither did the two
// functions above it: SanitizeFile and SpillageManager.SpillageResponse. So
// `rigrun data scan --spillage` could report that a file on disk carried SECRET
// markings and nothing in the product could act on it -- the erasure primitive
// existed, three levels down, with no path to it.
//
// These tests drive the CLI entry point, not the helper. A capability is proven
// by a completed round trip: the command runs, the classified marker is gone
// from the file afterwards, and the DoD 5220.22-M overwrite recorded itself in
// the audit log.

package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// installScratchAuditLogger points the global audit logger at a temp file and
// returns a function that reads it back. The overwrite pass is only observable
// through its audit record, so the test needs the log.
func installScratchAuditLogger(t *testing.T) func() string {
	t.Helper()

	logPath := filepath.Join(t.TempDir(), "audit.log")
	logger, err := security.NewAuditLogger(logPath)
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	security.SetGlobalAuditLogger(logger)
	t.Cleanup(func() {
		security.SetGlobalAuditLogger(nil)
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

// TestSpillageScanRespondErasesTheSpilledFile is the round trip.
func TestSpillageScanRespondErasesTheSpilledFile(t *testing.T) {
	ResetFailureVerdicts()
	t.Cleanup(ResetFailureVerdicts)
	readAudit := installScratchAuditLogger(t)

	dir := t.TempDir()
	spilled := filepath.Join(dir, "notes.txt")
	const marker = "SECRET"
	body := "meeting notes\nclassification: " + marker + "\ntrailing line\n"
	if err := os.WriteFile(spilled, []byte(body), 0o600); err != nil {
		t.Fatalf("seeding the spilled file: %v", err)
	}

	_, err := captureStdout(t, func() error {
		return HandleData(Args{
			Subcommand: "scan",
			Raw:        []string{"scan", dir, "--respond", "--confirm"},
		})
	})
	if err != nil {
		t.Fatalf("rigrun data scan --respond --confirm: %v", err)
	}

	after, err := os.ReadFile(spilled)
	if err != nil {
		t.Fatalf("the spilled file is gone after the response; it should have been "+
			"rewritten with the marker redacted: %v", err)
	}
	if strings.Contains(string(after), "classification: "+marker) {
		t.Fatalf("the IR-9 response ran and %s still carries the marking. The response is "+
			"wired to nothing.\nfile:\n%s", spilled, after)
	}
	if !strings.Contains(string(after), "[REDACTED-"+marker+"]") {
		t.Fatalf("the marking was not replaced with a redaction marker.\nfile:\n%s", after)
	}
	if !strings.Contains(string(after), "meeting notes") {
		t.Fatalf("the response destroyed content that was not the spill.\nfile:\n%s", after)
	}

	// The property that matters, checked the way an operator would: re-scan.
	// A sanitized file must scan clean -- and it did not before this session,
	// because the redaction marker was itself detected as the marking.
	residual, scanErr := security.GlobalSpillageManager().DetectInFile(spilled)
	if scanErr != nil {
		t.Fatalf("re-scanning the sanitized file: %v", scanErr)
	}
	if len(residual) != 0 {
		t.Fatalf("the sanitized file still scans dirty (%d markers); the response cannot "+
			"confirm its own work.\nfile:\n%s", len(residual), after)
	}

	// The overwrite itself: SecureDeleteFile logs DATA_SANITIZED with
	// action=secure_delete. Without the join this event never appears, because
	// the old code path wrote over the file with os.WriteFile and the classified
	// bytes stayed in the original blocks.
	log := readAudit()
	if !strings.Contains(log, "secure_delete") {
		t.Fatalf("no secure_delete was recorded, so the spilled bytes were replaced "+
			"rather than overwritten and remain recoverable on the device.\n"+
			"audit log:\n%s", log)
	}
	if !strings.Contains(log, "SPILLAGE_SANITIZED") {
		t.Fatalf("the response did not record SPILLAGE_SANITIZED.\naudit log:\n%s", log)
	}
}

// TestSpillageScanRespondRefusesWithoutConfirm pins the refusal. The response
// securely erases and rewrites files; there is no smaller thing it can safely
// do when the operator has not confirmed, so it must refuse and say why rather
// than degrade to a scan.
func TestSpillageScanRespondRefusesWithoutConfirm(t *testing.T) {
	ResetFailureVerdicts()
	t.Cleanup(ResetFailureVerdicts)
	installScratchAuditLogger(t)

	dir := t.TempDir()
	spilled := filepath.Join(dir, "notes.txt")
	body := "classification: SECRET\n"
	if err := os.WriteFile(spilled, []byte(body), 0o600); err != nil {
		t.Fatalf("seeding the spilled file: %v", err)
	}

	_, err := captureStdout(t, func() error {
		return HandleData(Args{
			Subcommand: "scan",
			Raw:        []string{"scan", dir, "--respond"},
		})
	})
	if err == nil {
		t.Fatalf("--respond without --confirm returned success; it must refuse")
	}
	if !strings.Contains(err.Error(), "--confirm") {
		t.Fatalf("the refusal does not tell the operator how to proceed: %v", err)
	}

	after, readErr := os.ReadFile(spilled)
	if readErr != nil {
		t.Fatalf("the unconfirmed run touched the file: %v", readErr)
	}
	if string(after) != body {
		t.Fatalf("the unconfirmed run modified the file.\nwant: %q\ngot:  %q", body, after)
	}
}

// TestSpillageScanRecordsAFailureVerdict is the P0-50 half: a scan that finds
// classification markers printed "SPILLAGE DETECTED" in red and exited 0.
func TestSpillageScanRecordsAFailureVerdict(t *testing.T) {
	ResetFailureVerdicts()
	t.Cleanup(ResetFailureVerdicts)
	installScratchAuditLogger(t)

	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("classification: SECRET\n"), 0o600); err != nil {
		t.Fatalf("seeding the spilled file: %v", err)
	}

	if _, err := captureStdout(t, func() error {
		return HandleData(Args{Subcommand: "scan", Raw: []string{"scan", dir}})
	}); err != nil {
		t.Fatalf("rigrun data scan: %v", err)
	}

	if PrintedFailureVerdict() == nil {
		t.Fatalf("a spillage scan found classification markers, printed SPILLAGE DETECTED, " +
			"and the process would have exited 0")
	}
}
