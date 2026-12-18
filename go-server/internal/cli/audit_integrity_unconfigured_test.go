// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-63(1) — "nobody gave me a key" must not be reported as "somebody
// forged this record".
//
// THE DEFECT, MEASURED. On a profile holding two ordinary chain-linked records,
// `rigrun audit verify-integrity` was run twice: once under a key that had not
// signed them, and once with no key configured at all. The two runs printed the
// same lines and exited with the same code.
//
//	[FAIL] Audit log integrity chain is BROKEN
//	- CRITICAL: audit-log line 1 fails its content signature under every retained
//	  key — the record was modified or forged without the HMAC key
//	exit 6
//
// The second run had read no signatures at all.
// security.ensureGlobalProtectorLocked installs a STUB protector with a nil key
// when the key cannot be loaded, so the command's `protector == nil` guard
// passed and every check below it ran against nothing.
//
// WHY THIS IS A SUBPROCESS TEST. The global protector is process-wide and
// resolved once; a same-process test would depend on whether some earlier test
// in this package had already built it, which is exactly the kind of
// order-dependence that makes a suite unreadable. The sibling
// audit_integrity_exit_test.go makes the same choice for the same reason, and
// this reuses its module-root and fixture helpers so there is one description of
// "a chain that fails".
//
// WHAT IS ASSERTED, AND WHY BOTH HALVES. A different MESSAGE, so a human can
// tell the two apart, and a different EXIT CODE, so a script can. The three
// documents that cite this command consume the exit code.
package cli

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

func TestVerifyIntegrityRefusesToAccuseWhenItHoldsNoKey(t *testing.T) {
	if testing.Short() {
		t.Skip("compiles the rigrun binary; skipped under -short")
	}

	root := moduleRootForExitTest(t)
	bin := filepath.Join(t.TempDir(), "rigrun-p0-63.exe")
	build := exec.Command("go", "build", "-o", bin, ".")
	build.Dir = root
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("building the rigrun binary: %v\n%s", err, out)
	}

	// A scratch profile under os.TempDir(), so nothing here can reach a real
	// ~/.rigrun and the audit write guard stays out of the way.
	home := t.TempDir()
	rigrunDir := filepath.Join(home, ".rigrun")

	// AC-8 blocks every command until consent is recorded, and it blocks with a
	// non-zero exit that would make this test pass for the wrong reason. Consent
	// is recorded WITH a key; the verification below runs WITHOUT one, which is
	// the difference under test.
	consent := exec.Command(bin, "consent", "accept")
	consent.Env = append(os.Environ(),
		"HOME="+home,
		"USERPROFILE="+home,
		security.AuditHMACKeyEnvVar+"="+testAuditHMACKey,
	)
	if out, err := consent.CombinedOutput(); err != nil {
		t.Fatalf("recording consent in the scratch home: %v\n%s", err, out)
	}

	// A chain that genuinely does not verify. With a key, this is the case that
	// SHOULD be reported as broken — which is what makes the assertion below
	// mean something: the refusal is not "there was nothing to find", it is
	// "there was something to look at and I could not look at it".
	writeBrokenChain(t, rigrunDir)

	// Now take the key away. Empty values are treated as unset by the loader,
	// and there is no key file in this profile.
	cmd := exec.Command(bin, "audit", "verify-integrity")
	cmd.Env = append(os.Environ(),
		"HOME="+home,
		"USERPROFILE="+home,
		security.AuditHMACKeyEnvVar+"=",
		security.AuditHMACKeyFileEnvVar+"=",
	)
	out, _ := cmd.CombinedOutput()
	text := string(out)
	code := cmd.ProcessState.ExitCode()

	if strings.Contains(text, "forged") {
		t.Errorf("with NO key configured, the command still accused the records of being "+
			"forged. It had not read a single signature.\noutput:\n%s", text)
	}
	if strings.Contains(text, "BROKEN") {
		t.Errorf("with NO key configured, the command still reported the chain BROKEN — a "+
			"finding it was not in a position to make.\noutput:\n%s", text)
	}
	if !strings.Contains(text, "could not be evaluated") {
		t.Errorf("the command did not say the check could not be evaluated.\noutput:\n%s", text)
	}
	if !strings.Contains(text, security.AuditHMACKeyEnvVar) {
		t.Errorf("the message never names the variable that would let the check run.\noutput:\n%s", text)
	}
	if code != ExitConfigError {
		t.Errorf("exit code %d, want %d (ExitConfigError). While this exits %d a script "+
			"cannot tell a missing key from a forged record.\noutput:\n%s",
			code, ExitConfigError, ExitSecurityError, text)
	}
}
