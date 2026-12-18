// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// audit_deletion_exit_test.go - AU-9 (P0-58): `rigrun audit verify-integrity`
// must fail when audit records have been deleted.
//
// THIS IS WHERE THE DEFECT LIVED, and it was not in the crypto. The command ran
// two real checks and neither of them can see a deletion by construction:
// VerifyLogIntegrity walks audit_chain.json against ITSELF and never opens
// audit.log at all, and VerifyLogLineSignatures verifies each line that IS
// present and says nothing about one that is not. Nothing compared the log to
// the chain. VerifyChainAgainstLog -- the function that does exactly that, and
// the one docs/POAM.md cites as the evidence for the claim -- had a single
// non-test caller elsewhere in the tree and was never on this path.
//
// So on 2026-08-25, with audit.log truncated to zero bytes and
// audit_chain.json + audit_witness.txt untouched beside it:
//
//	[PASS] Audit chain intact (HMAC-linked + witness) and line signatures valid
//	exit: 0
//
// Built, tested, and never joined to the command that is supposed to run it.

package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// installProtectorOverAnErasedLog writes real chain-linked records into the
// isolated test home, then deletes some of them from audit.log while leaving
// the chain and the witness exactly as they were.
//
// keep is how many of the six records survive; 0 is the whole-file truncation.
func installProtectorOverAnErasedLog(t *testing.T, keep int) {
	t.Helper()
	t.Setenv(security.AuditHMACKeyEnvVar, testAuditHMACKey)

	auditPath, err := security.DefaultAuditPath()
	if err != nil {
		t.Fatalf("DefaultAuditPath: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(auditPath), 0o700); err != nil {
		t.Fatalf("creating the isolated audit dir: %v", err)
	}
	// Start from nothing so the record count is known.
	_ = os.Remove(auditPath)
	_ = os.Remove(filepath.Join(filepath.Dir(auditPath), "audit_chain.json"))
	_ = os.Remove(filepath.Join(filepath.Dir(auditPath), "audit_witness.txt"))

	protector, err := security.NewAuditProtector(auditPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	logger, err := security.NewAuditLogger(auditPath)
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	logger.WithProtector(protector)

	stamp := time.Now()
	for i := 0; i < 6; i++ {
		if err := logger.Log(security.AuditEvent{
			EventType: "EVENT",
			SessionID: "s",
			UserID:    string(rune('a' + i)),
			Success:   true,
			Timestamp: stamp,
		}); err != nil {
			t.Fatalf("Log %d: %v", i, err)
		}
	}
	if err := logger.Close(); err != nil {
		t.Fatalf("closing the logger: %v", err)
	}

	// The command must PASS on the intact log, or a failure afterwards proves
	// nothing about deletion.
	previous := security.GlobalAuditProtector()
	security.SetGlobalAuditProtector(protector)
	t.Cleanup(func() { security.SetGlobalAuditProtector(previous) })

	if err := HandleAudit(Args{Raw: []string{"verify-integrity"}}); err != nil {
		t.Fatalf("the INTACT log did not verify, so this fixture proves nothing: %v", err)
	}

	raw, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatalf("reading the log: %v", err)
	}
	records := make([]string, 0, 6)
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.TrimSpace(line) != "" {
			records = append(records, line)
		}
	}
	if len(records) != 6 {
		t.Fatalf("expected 6 records, got %d", len(records))
	}

	body := ""
	if keep > 0 {
		body = strings.Join(records[:keep], "\n") + "\n"
	}
	if err := os.WriteFile(auditPath, []byte(body), 0o600); err != nil {
		t.Fatalf("erasing records: %v", err)
	}

	// The tamper-evidence must still be there; otherwise this is a different
	// attack than the one under test.
	for _, name := range []string{"audit_chain.json", "audit_witness.txt"} {
		if _, err := os.Stat(filepath.Join(filepath.Dir(auditPath), name)); err != nil {
			t.Fatalf("%s is gone, so this is not the attack under test: %v", name, err)
		}
	}
}

// TestTheVerifyIntegrityCommandRunsTheChainVsLogCheck. Remove the
// VerifyChainAgainstLog call from handleAuditVerifyIntegrity and this fails,
// whatever else the security package can prove in isolation.
func TestTheVerifyIntegrityCommandRunsTheChainVsLogCheck(t *testing.T) {
	for _, tc := range []struct {
		name string
		keep int
	}{
		{"records deleted from the end", 2},
		{"the log truncated to zero bytes", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			installProtectorOverAnErasedLog(t, tc.keep)

			err := HandleAudit(Args{Raw: []string{"verify-integrity"}})
			if err == nil {
				t.Fatal("rigrun audit verify-integrity returned nil after audit records were DELETED. " +
					"It prints [PASS] and exits 0 over an erased audit log while audit_chain.json " +
					"and audit_witness.txt sit untouched beside it (P0-58).")
			}
			if code := GetExitCode(err); code == 0 {
				t.Errorf("the error maps to exit code 0, so CI stays green over an erased audit log: %v", err)
			}
			// And the report a reader sees must NAME the deletion. The
			// wrapped error carries only the first finding, so this asserts
			// against the finding list the command prints rather than against
			// err.Error() -- otherwise the assertion would pass or fail on
			// which finding happened to sort first.
			auditPath, perr := security.DefaultAuditPath()
			if perr != nil {
				t.Fatalf("DefaultAuditPath: %v", perr)
			}
			_, issues, verr := security.GlobalAuditProtector().VerifyChainAgainstLog(auditPath)
			if verr != nil {
				t.Fatalf("VerifyChainAgainstLog: %v", verr)
			}
			named := false
			for _, i := range issues {
				if strings.Contains(i, "GONE") {
					named = true
				}
			}
			if !named {
				t.Errorf("no finding says which records are missing, so a reader cannot tell "+
					"deletion from any other integrity failure: %v", issues)
			}
		})
	}
}

// TestTheVerifyIntegrityCommandStillPassesOnAnIntactLog is the false-alarm
// guard. A deletion check that fires on a healthy install would be turned off
// within a week, and then the real finding goes with it.
func TestTheVerifyIntegrityCommandStillPassesOnAnIntactLog(t *testing.T) {
	// keep == 6 leaves every record in place.
	installProtectorOverAnErasedLog(t, 6)

	if err := HandleAudit(Args{Raw: []string{"verify-integrity"}}); err != nil {
		t.Fatalf("an intact, fully chain-linked log was reported as broken: %v", err)
	}
}
