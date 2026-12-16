// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// audit_integrity_exit_test.go - P0-47.
//
// THE DEFECT. `rigrun audit verify-integrity` printed
// "[FAIL] Audit log integrity chain is BROKEN", listed 253 invalid entries and
// 3 CRITICAL findings, and returned exit status 0. handleAuditVerifyIntegrity
// computed valid, printed it, and then returned nil unconditionally: the only
// error returns were for OPERATIONAL failures (verification could not run),
// never for the chain being broken. Wire that into CI and a broken audit chain
// is a green build.
//
// WHY THESE TESTS ARE SHAPED LIKE THIS. The bug is not in the verifier -- the
// verifier was right, it said BROKEN. The bug is in the boundary between the
// verifier and the operating system, so a test that asserts on the verifier's
// return value cannot see it. What has to be asserted is the EXIT STATUS, which
// is why the last test compiles the real binary and reads the real exit code
// rather than trusting that a non-nil error becomes a non-zero exit. The first
// tests cover the same requirement in-process so the regression is caught in a
// one-second unit run and not only in the slow one.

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

// testAuditHMACKey is a throwaway 32-byte key for scratch logs under the
// isolated test home. It is deliberately NOT the key in audit_writeguard.go:
// that one is refused on production paths, and a test that borrowed it would be
// testing the guard instead of the verifier.
const testAuditHMACKey = "5b1d9d0a7c3e4f8021a6b4c8d5e2f9038471a2b3c4d5e6f708192a3b4c5d6e7f"

// writeBrokenChain lays down an audit log and an audit_chain.json whose second
// entry does not link to the first -- the same class of finding the real run
// reported 253 of.
func writeBrokenChain(t *testing.T, dir string) {
	t.Helper()

	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}

	logPath := filepath.Join(dir, "audit.log")
	body := "2026-01-01 00:00:00|sess-1|CLI|STARTUP\n2026-01-01 00:00:01|sess-1|CLI|QUERY\n"
	if err := os.WriteFile(logPath, []byte(body), 0o600); err != nil {
		t.Fatalf("writing audit log: %v", err)
	}

	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	chain := []security.LogChainEntry{
		{
			Index:        0,
			Timestamp:    base,
			EventHash:    "aaaa",
			PreviousHash: "",
			ChainHash:    "1111",
		},
		{
			Index: 1,
			// Links to nothing: entry 0's ChainHash is "1111".
			Timestamp:    base.Add(time.Second),
			EventHash:    "bbbb",
			PreviousHash: "deadbeef",
			ChainHash:    "2222",
		},
	}
	data, err := json.Marshal(chain)
	if err != nil {
		t.Fatalf("marshalling chain: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "audit_chain.json"), data, 0o600); err != nil {
		t.Fatalf("writing chain file: %v", err)
	}
}

// installBrokenChainProtector points the global protector at a broken chain in
// the isolated test home and restores whatever was there afterwards.
func installBrokenChainProtector(t *testing.T) {
	t.Helper()
	t.Setenv(security.AuditHMACKeyEnvVar, testAuditHMACKey)

	auditPath, err := security.DefaultAuditPath()
	if err != nil {
		t.Fatalf("DefaultAuditPath: %v", err)
	}
	writeBrokenChain(t, filepath.Dir(auditPath))

	protector, err := security.NewAuditProtector(auditPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}

	// Confirm the fixture really is broken, so a green result later cannot be
	// explained by the fixture having quietly become valid.
	valid, issues, verr := protector.VerifyLogIntegrity()
	if verr != nil {
		t.Fatalf("VerifyLogIntegrity: %v", verr)
	}
	if valid {
		t.Fatalf("fixture is not broken: VerifyLogIntegrity reported valid, issues=%v", issues)
	}

	previous := security.GlobalAuditProtector()
	security.SetGlobalAuditProtector(protector)
	t.Cleanup(func() { security.SetGlobalAuditProtector(previous) })
}

// TestVerifyIntegrityReturnsAnErrorWhenTheChainIsBroken is the in-process half.
//
// It asserts two separate things on purpose: that an error comes back at all,
// and that GetExitCode maps it to something non-zero. The second is not
// redundant -- GetExitCode categorises largely by message content, and an error
// phrased so that it fell through to ExitSuccess would restore the defect while
// leaving the first assertion green.
//
// Worth knowing while reading this: main.go's exitOnError hardcodes
// os.Exit(1) and does NOT consult GetExitCode, so the eight categorised exit
// codes in errors.go are currently unreachable from the CLI. Every failure is
// exit 1. That is still non-zero and still satisfies the acceptance criterion,
// but it means this assertion guards a property of the error VALUE rather than
// of the process today -- which is exactly why the process-level test below
// exists and is not optional.
func TestVerifyIntegrityReturnsAnErrorWhenTheChainIsBroken(t *testing.T) {
	installBrokenChainProtector(t)

	err := HandleAudit(Args{Raw: []string{"verify-integrity"}})
	if err == nil {
		t.Fatal("rigrun audit verify-integrity returned nil on a BROKEN chain. " +
			"The command prints [FAIL] and reports success to its caller, so wiring it " +
			"into CI gives a green build over a broken audit chain (P0-47).")
	}
	if code := GetExitCode(err); code == ExitSuccess {
		t.Fatalf("verify-integrity failed but GetExitCode returned %d (success) for %q", code, err)
	}
}

// TestVerifyIntegrityJSONModeAlsoFails covers the machine-readable path.
//
// --json is the mode a pipeline is most likely to use, and it took a DIFFERENT
// early return: it emitted a body containing "valid": false and returned
// outputJSON's nil. A consumer that checked the exit status rather than parsing
// the body saw success.
func TestVerifyIntegrityJSONModeAlsoFails(t *testing.T) {
	installBrokenChainProtector(t)

	if err := HandleAudit(Args{Raw: []string{"verify-integrity", "--json"}}); err == nil {
		t.Fatal("rigrun audit verify-integrity --json returned nil on a BROKEN chain (P0-47)")
	}
}

// TestVerifyIntegrityOnAnEmptyLogSaysItCouldNotCheck was, until 2026-09-14,
// TestVerifyIntegrityStillSucceedsOnAnIntactChain -- and it was certifying the
// defect FINISH.md P0-460 is about.
//
// Its fixture is an EMPTY audit.log with NO audit_chain.json, and it asserted
// that `verify-integrity` returns nil over it. That is not an intact chain; it
// is no chain, over no records. VerifyLogIntegrity's "chain file doesn't exist
// - this is acceptable for new systems" branch returns (true, nil, nil), and
// the command turned that into
//
//	[PASS] Audit chain intact (HMAC-linked + witness), line signatures valid,
//	       and every chain-attested record still present
//
// which is three vacuous truths printed as a clean bill of health, at exit 0.
// A test named "still succeeds" was the thing holding it in place.
//
// The property the old test was REACHING for -- "the fix must not be 'always
// return an error'" -- is real and is preserved, but it needs a fixture with
// something in it: TestVerifyIntegrityStillPassesWhenItActuallyCheckedSomething
// in p0_460_a_pass_examined_something_test.go writes four real chain-linked
// records and asserts nil. The assertion here is retargeted rather than
// deleted, because the empty-log case still needs a pinned answer and that
// answer is "could not check", not "clean".
func TestVerifyIntegrityOnAnEmptyLogSaysItCouldNotCheck(t *testing.T) {
	t.Setenv(security.AuditHMACKeyEnvVar, testAuditHMACKey)

	auditPath, err := security.DefaultAuditPath()
	if err != nil {
		t.Fatalf("DefaultAuditPath: %v", err)
	}
	dir := filepath.Dir(auditPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	// No chain file at all is the documented "new system" case, which
	// VerifyLogIntegrity reports as valid.
	if err := os.Remove(filepath.Join(dir, "audit_chain.json")); err != nil && !os.IsNotExist(err) {
		t.Fatalf("removing chain file: %v", err)
	}
	if err := os.WriteFile(auditPath, []byte(""), 0o600); err != nil {
		t.Fatalf("writing empty audit log: %v", err)
	}

	protector, err := security.NewAuditProtector(auditPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	valid, issues, verr := protector.VerifyLogIntegrity()
	if verr != nil {
		t.Fatalf("VerifyLogIntegrity: %v", verr)
	}
	if !valid {
		t.Fatalf("fixture did not produce an intact chain: %v", issues)
	}

	previous := security.GlobalAuditProtector()
	security.SetGlobalAuditProtector(protector)
	t.Cleanup(func() { security.SetGlobalAuditProtector(previous) })

	err = HandleAudit(Args{Raw: []string{"verify-integrity"}})
	if err == nil {
		t.Fatal("verify-integrity returned nil over an EMPTY audit log with no chain file.\n" +
			"Nothing was examined, so 'clean' is not an answer this command is entitled to give (P0-460).")
	}
	if !IsCheckUnavailable(err) {
		t.Fatalf("expected 'could not check' over an empty log, got %T: %v", err, err)
	}
	if got := GetExitCode(err); got != ExitConfigError {
		t.Fatalf("exit code = %d, want %d", got, ExitConfigError)
	}
}

// TestVerifyIntegrityProcessExitsNonZeroOnBrokenChain is the acceptance
// criterion literally: a broken chain must fail the process.
//
// It compiles the real binary and reads the real exit status. The in-process
// tests above assert on a returned error, which is one link short of the thing
// that was actually wrong -- an exit code -- and every link that is assumed
// rather than asserted is where this class of defect lives.
//
// HOME and USERPROFILE are redirected at the child so the binary cannot reach
// the developer's real ~/.rigrun. That is not belt-and-braces: an orphaned
// build of this very command appended to the production audit log for two days.
func TestVerifyIntegrityProcessExitsNonZeroOnBrokenChain(t *testing.T) {
	if testing.Short() {
		t.Skip("compiles the rigrun binary; skipped under -short")
	}

	root := moduleRootForExitTest(t)

	bin := filepath.Join(t.TempDir(), "rigrun-p0-47.exe")
	build := exec.Command("go", "build", "-o", bin, ".")
	build.Dir = root
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("building the rigrun binary: %v\n%s", err, out)
	}

	home := t.TempDir()
	writeBrokenChain(t, filepath.Join(home, ".rigrun"))

	childEnv := append(os.Environ(),
		"HOME="+home,
		"USERPROFILE="+home,
		security.AuditHMACKeyEnvVar+"="+testAuditHMACKey,
	)

	// AC-8 blocks every command until consent is recorded, and it blocks with
	// exit 1 -- which would make this test pass for the wrong reason.
	consent := exec.Command(bin, "consent", "accept")
	consent.Env = childEnv
	if out, err := consent.CombinedOutput(); err != nil {
		t.Fatalf("recording consent in the scratch home: %v\n%s", err, out)
	}
	// Consent acceptance appends to the audit log, so the chain fixture has to
	// be the state the verifier sees, not the state it started in.
	writeBrokenChain(t, filepath.Join(home, ".rigrun"))

	cmd := exec.Command(bin, "audit", "verify-integrity")
	cmd.Env = childEnv
	out, _ := cmd.CombinedOutput()

	if !strings.Contains(string(out), "BROKEN") {
		t.Fatalf("the binary did not report a broken chain, so this run proves nothing about exit status.\noutput:\n%s", out)
	}
	if cmd.ProcessState.ExitCode() == 0 {
		t.Fatalf("rigrun audit verify-integrity printed a BROKEN chain and exited 0.\n"+
			"A CI job running this command gets a green build over a broken audit chain (P0-47).\noutput:\n%s", out)
	}
}

// moduleRootForExitTest walks up from the working directory to the directory
// holding go.mod, so the test does not depend on where go test was invoked
// from.
func moduleRootForExitTest(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("no go.mod above %s", dir)
		}
		dir = parent
	}
}
