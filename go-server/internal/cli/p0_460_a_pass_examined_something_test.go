// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// p0_460_a_pass_examined_something_test.go - FINISH.md P0-460 and P0-461.
//
// THE DEFECT, reproduced on a scratch profile 2026-09-14 with a valid audit
// HMAC key in the environment and five ordinary unsigned records in the log:
//
//	  [PASS] Audit chain intact (HMAC-linked + witness), line signatures valid,
//	         and every chain-attested record still present
//	  COVERAGE: 0 of 5 record(s) (0.0%) carry an integrity marker
//	  exit: 0
//
// Every clause of that [PASS] is true, and every clause is a statement about
// the empty set. VerifyLogIntegrity returns (true, nil, nil) as soon as the
// chain file is absent. VerifyLogLineSignatures buckets a marker-less line as
// `unsigned` and fails on nothing. VerifyChainAgainstLog cannot notice the
// absence of a record that never entered the chain. The command is the
// product's own integrity verifier -- the one surface whose entire job is to
// be trustworthy about whether records were tampered with -- and it was
// answering "clean" to a question it had not asked.
//
// This repository has filed twelve vacuous gates and every previous one was in
// test tooling. This is the first in the shipped product.
//
// WHAT IS ASSERTED HERE, and why each case exists:
//
//  1. zero marked records -> "could not check", exit 3, NOT exit 0.
//  2. real chain-linked records -> still exit 0. The fix must not buy honesty
//     by making the command useless, and it must not be a coverage threshold:
//     the reference install is 0.6% marked and that PASS is a true statement.
//  3. a BROKEN chain over zero marked records -> still exit 6. "Could not
//     check" must never outrank a finding.
//  4. P0-461: `--json` reaches the audit handler at all. It did not.
package cli

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// installProtectorOverAnUnmarkedLog puts `records` ordinary unsigned lines in
// the isolated test home and installs a healthy protector over them.
//
// Unsigned is the DEFAULT state of a record on a real install, not an exotic
// one: cmd/serve/main.go is the only place in this module that calls
// WithProtector, so every record the `rigrun` CLI itself writes -- including
// the AC-8 consent record it writes on first use -- carries no marker.
func installProtectorOverAnUnmarkedLog(t *testing.T, records int) string {
	t.Helper()
	t.Setenv(security.AuditHMACKeyEnvVar, testAuditHMACKey)

	auditPath, err := security.DefaultAuditPath()
	if err != nil {
		t.Fatalf("DefaultAuditPath: %v", err)
	}
	dir := filepath.Dir(auditPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("creating the isolated audit dir: %v", err)
	}
	// Start from nothing so the record count is known and no earlier test's
	// chain is in scope.
	for _, name := range []string{"audit.log", "audit_chain.json", "audit_witness.txt"} {
		_ = os.Remove(filepath.Join(dir, name))
	}

	var b strings.Builder
	for i := 0; i < records; i++ {
		b.WriteString("2026-09-14 10:0")
		b.WriteByte(byte('0' + i))
		b.WriteString(":00 | TEST_EVENT | sess | user | | | | | SUCCESS | {}\n")
	}
	if err := os.WriteFile(auditPath, []byte(b.String()), 0o600); err != nil {
		t.Fatalf("writing the unmarked log: %v", err)
	}

	protector, err := security.NewAuditProtector(auditPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	previous := security.GlobalAuditProtector()
	security.SetGlobalAuditProtector(protector)
	t.Cleanup(func() { security.SetGlobalAuditProtector(previous) })

	return auditPath
}

// installProtectorOverAChainLinkedLog writes `records` REAL chain-linked
// records through the logger, so the verifier has something to verify.
func installProtectorOverAChainLinkedLog(t *testing.T, records int) string {
	t.Helper()
	t.Setenv(security.AuditHMACKeyEnvVar, testAuditHMACKey)

	auditPath, err := security.DefaultAuditPath()
	if err != nil {
		t.Fatalf("DefaultAuditPath: %v", err)
	}
	dir := filepath.Dir(auditPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("creating the isolated audit dir: %v", err)
	}
	for _, name := range []string{"audit.log", "audit_chain.json", "audit_witness.txt"} {
		_ = os.Remove(filepath.Join(dir, name))
	}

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
	for i := 0; i < records; i++ {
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

	previous := security.GlobalAuditProtector()
	security.SetGlobalAuditProtector(protector)
	t.Cleanup(func() { security.SetGlobalAuditProtector(previous) })

	return auditPath
}

// TestVerifyIntegrityRefusesToPassOverZeroMarkedRecords is the row.
func TestVerifyIntegrityRefusesToPassOverZeroMarkedRecords(t *testing.T) {
	auditPath := installProtectorOverAnUnmarkedLog(t, 5)

	// The fixture must be the one under test: a HEALTHY protector (so the
	// existing no-key refusal is not what produces the error) over a log with
	// no markers at all.
	if !security.GlobalAuditProtectorHealthy() {
		t.Fatalf("the protector is unhealthy, so this test would pass via the P0-63 no-key refusal and prove nothing")
	}
	protector := security.GlobalAuditProtector()
	cov, err := protector.MeasureAuditCoverage(auditPath)
	if err != nil {
		t.Fatalf("MeasureAuditCoverage: %v", err)
	}
	if cov.Total == 0 {
		t.Fatalf("the fixture log is empty, so 'zero marked of five' is not what is being tested")
	}
	if cov.ChainLinked+cov.LegacySigned != 0 {
		t.Fatalf("the fixture has %d marked record(s); this test needs zero", cov.ChainLinked+cov.LegacySigned)
	}

	err = HandleAudit(Args{Raw: []string{"verify-integrity"}})
	if err == nil {
		t.Fatalf("rigrun audit verify-integrity returned nil over %d record(s) of which ZERO carry an integrity marker.\n"+
			"That is a [PASS] derived from nothing examined: the chain walk, the line signatures and the chain-vs-log\n"+
			"comparison were all questions about the empty set. An integrity verifier that answers 'clean' without\n"+
			"reading a single signature is the failure the three-exit-code rule exists to prevent (FINISH.md P0-460).", cov.Total)
	}
	if !IsCheckUnavailable(err) {
		t.Fatalf("expected a CheckUnavailableError ('the check could not run'), got %T: %v.\n"+
			"It must NOT be a VerificationFailedError: nothing was found tampered with, and accusing a profile\n"+
			"whose records simply predate signing is the P0-63 mistake with a new subject.", err, err)
	}
	if IsVerificationFailure(err) {
		t.Fatalf("a could-not-check result must not also read as a verification failure: %v", err)
	}
	if got := GetExitCode(err); got != ExitConfigError {
		t.Fatalf("exit code = %d, want %d (ExitConfigError).\n"+
			"The distinction has to live in the EXIT CODE and not only in the text, or a CI job keying on the\n"+
			"status gets the same green build it got before.", got, ExitConfigError)
	}
	if got := GetExitCode(err); got == ExitSuccess {
		t.Fatalf("could-not-check exited %d, which is indistinguishable from checked-and-clean", got)
	}
}

// TestVerifyIntegrityStillPassesWhenItActuallyCheckedSomething is the other
// direction, and it is the one that stops the fix from being a coverage
// threshold. One marked record is a real verified set.
func TestVerifyIntegrityStillPassesWhenItActuallyCheckedSomething(t *testing.T) {
	auditPath := installProtectorOverAChainLinkedLog(t, 4)

	protector := security.GlobalAuditProtector()
	cov, err := protector.MeasureAuditCoverage(auditPath)
	if err != nil {
		t.Fatalf("MeasureAuditCoverage: %v", err)
	}
	if cov.ChainLinked+cov.LegacySigned == 0 {
		t.Fatalf("the fixture produced no marked records, so a PASS here would prove nothing: %+v", cov)
	}

	if err := HandleAudit(Args{Raw: []string{"verify-integrity"}}); err != nil {
		t.Fatalf("verify-integrity must still exit 0 when it verified %d marked record(s) of %d: %v",
			cov.ChainLinked+cov.LegacySigned, cov.Total, err)
	}
}

// TestAVerificationFailureOutranksCouldNotCheck pins the ordering.
//
// The zero-byte truncation of P0-58 has BOTH properties -- the chain names
// records the log no longer holds, and the log now has zero marked records.
// It must report the finding, at exit 6, not the softer "could not check".
func TestAVerificationFailureOutranksCouldNotCheck(t *testing.T) {
	t.Setenv(security.AuditHMACKeyEnvVar, testAuditHMACKey)

	auditPath := installProtectorOverAChainLinkedLog(t, 4)
	if err := os.WriteFile(auditPath, nil, 0o600); err != nil {
		t.Fatalf("truncating the log: %v", err)
	}

	protector := security.GlobalAuditProtector()
	cov, err := protector.MeasureAuditCoverage(auditPath)
	if err != nil {
		t.Fatalf("MeasureAuditCoverage: %v", err)
	}
	if cov.ChainLinked+cov.LegacySigned != 0 {
		t.Fatalf("the truncated log still has %d marked record(s), so the ordering is not under test", cov.ChainLinked+cov.LegacySigned)
	}

	err = HandleAudit(Args{Raw: []string{"verify-integrity"}})
	if err == nil {
		t.Fatal("an erased log verified clean")
	}
	if !IsVerificationFailure(err) {
		t.Fatalf("a deleted-records finding was reported as %T: %v.\n"+
			"'Could not check' must never be allowed to mask a finding the checks DID make.", err, err)
	}
	if got := GetExitCode(err); got != ExitSecurityError {
		t.Fatalf("exit code = %d, want %d (ExitSecurityError)", got, ExitSecurityError)
	}
}

// TestJSONFlagReachesTheAuditHandler is P0-461, and it is asserted through the
// real binary because the defect lives in the boundary between two parsers and
// an in-process test constructs Args.Raw directly -- which is exactly why the
// existing suite could not see it.
//
// cli.go's global loop matches `--json`, sets Args.JSON, and does not pass the
// token into `remaining`. parseAuditArgs reads `remaining`. So every
// `if auditArgs.JSON` branch in audit_cmd.go was unreachable from the command
// line, including the one docs/compliance/CLAIMS-EVIDENCE.md cites for "in the human path
// and in --json alike".
func TestJSONFlagReachesTheAuditHandler(t *testing.T) {
	if testing.Short() {
		t.Skip("compiles the rigrun binary; skipped under -short")
	}

	root := moduleRootForExitTest(t)
	bin := filepath.Join(t.TempDir(), "rigrun-p0-461.exe")
	build := exec.Command("go", "build", "-o", bin, ".")
	build.Dir = root
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("building the rigrun binary: %v\n%s", err, out)
	}

	home := t.TempDir()
	childEnv := append(os.Environ(),
		"HOME="+home,
		"USERPROFILE="+home,
		security.AuditHMACKeyEnvVar+"="+testAuditHMACKey,
	)

	consent := exec.Command(bin, "consent", "accept")
	consent.Env = childEnv
	if out, err := consent.CombinedOutput(); err != nil {
		t.Fatalf("recording consent in the scratch home: %v\n%s", err, out)
	}

	cmd := exec.Command(bin, "audit", "verify-integrity", "--json")
	cmd.Env = childEnv
	var stdout strings.Builder
	cmd.Stdout = &stdout
	_ = cmd.Run()

	var doc map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(stdout.String())), &doc); err != nil {
		t.Fatalf("`audit verify-integrity --json` did not emit JSON on stdout; it printed the HUMAN report and the\n"+
			"flag was silently discarded between two parsers (FINISH.md P0-461).\nparse error: %v\nstdout:\n%s", err, stdout.String())
	}

	// And the verdict field is the point of the JSON path: `valid` alone is
	// true both when the checks found nothing wrong and when they had nothing
	// to run over, so a machine reader keying on it gets a green build over an
	// audit trail with no integrity at all.
	if _, ok := doc["verdict"]; !ok {
		t.Fatalf("--json output carries no `verdict`; keys: %v", keysOf(doc))
	}
	// The scratch profile's only records are the consent ones this test just
	// wrote through the CLI, which attaches no protector -- so this is the
	// could-not-check case, and `valid` disagreeing with `verdict` is the
	// conflation the field exists to expose.
	if doc["verdict"] != "could_not_check" {
		t.Fatalf("verdict = %v over a CLI-only profile whose records carry no marker; want could_not_check", doc["verdict"])
	}
	if doc["valid"] != true {
		t.Fatalf("valid = %v; the fixture is meant to be 'nothing failed, nothing was checked'", doc["valid"])
	}
}

func keysOf(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
