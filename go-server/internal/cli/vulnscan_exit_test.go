// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// vulnscan_exit_test.go - P0-50, the command that mattered most.
//
// `rigrun vulnscan` found CRITICAL vulnerabilities, printed them in red under
// the heading "Discovered Vulnerabilities", and exited 0. It is the one command
// in the nineteen whose entire purpose is to be wired into a pipeline and
// believed, and it is the one that could not be caught by the marker helpers
// alone: nothing in its output says FAIL. The verdict is a NUMBER, and a number
// only becomes a verdict when somebody decides what counts as too many.
//
// That decision is in recordVulnScanVerdict: CRITICAL and HIGH fail, MEDIUM and
// below do not. It is a judgement, so it is tested from both sides -- a scan
// that finds a CRITICAL must fail, and a scan that finds nothing must not,
// because "always return an error" would pass half of these tests and is the
// obvious way to get this wrong.

package cli

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// vulnerableConfig is a config file the RA-5 scanner reports as CFG-001,
// CRITICAL: a credential written into the file instead of the environment.
// Deliberately not a plausible-looking real key -- the point is the shape.
const vulnerableConfig = "[cloud]\npassword = \"hunter2-not-a-real-secret\"\n"

// cleanConfig has nothing for the scanner to find.
const cleanConfig = "[cloud]\ndefault_model = \"local\"\n"

// vulnerableConfigLine is the same finding as a bare key, for appending to a
// config the CLI has already written: repeating a [section] header would be a
// TOML redefinition, and the binary would print a warning and fall back to
// defaults instead of scanning what the test put there.
const vulnerableConfigLine = "password = \"hunter2-not-a-real-secret\"\n"

// writeScannedConfig puts a config where security.findConfigFile will look.
func writeScannedConfig(t *testing.T, home, body string) {
	t.Helper()
	dir := filepath.Join(home, ".rigrun")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config.toml"), []byte(body), 0o600); err != nil {
		t.Fatalf("writing config.toml: %v", err)
	}
}

// appendScannedConfig adds to whatever config already exists, for the child
// process, where the CLI has written its own config first.
func appendScannedConfig(t *testing.T, home, body string) {
	t.Helper()
	path := filepath.Join(home, ".rigrun", "config.toml")
	existing, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading %s: %v", path, err)
	}
	if err := os.WriteFile(path, append(existing, []byte("\n"+body)...), 0o600); err != nil {
		t.Fatalf("appending to config.toml: %v", err)
	}
}

// freshScanner empties the process-wide scanner so findings from one test do not
// leak into the next. The scanner is a package-level singleton with no setter,
// and internal/security belongs to another wave in flight, so this clears the
// one there is rather than substituting a new one.
func freshScanner(t *testing.T) {
	t.Helper()
	security.GlobalVulnScanner().ClearVulnerabilities()
	t.Cleanup(func() { security.GlobalVulnScanner().ClearVulnerabilities() })
}

// TestVulnScanFailsWhenCriticalVulnerabilitiesAreFound is the defect, in
// process.
//
// Note what it asserts on. HandleVuln still returns nil here, and that is not
// an oversight -- it is the design. The handler is not required to remember;
// the verdict it produced is on the ledger, and main.go turns that into a
// non-zero exit. Asserting the ledger is asserting the thing that actually
// decides the exit status.
func TestVulnScanFailsWhenCriticalVulnerabilitiesAreFound(t *testing.T) {
	freshScanner(t)
	ResetFailureVerdicts()
	t.Cleanup(ResetFailureVerdicts)

	writeScannedConfig(t, os.Getenv("HOME"), vulnerableConfig)

	if err := HandleVuln(Args{Raw: []string{"scan", "--config"}}); err != nil {
		t.Fatalf("the scan itself must run: %v", err)
	}

	summary := security.GlobalVulnScanner().GetScanSummary()
	if summary[security.SeverityCritical] == 0 {
		t.Fatalf("fixture produced no CRITICAL finding, so this run proves nothing: %v", summary)
	}

	err := PrintedFailureVerdict()
	if err == nil {
		t.Fatal("rigrun vulnscan found CRITICAL vulnerabilities and reported success. " +
			"A CI job wired to this command gets a green build over a critical " +
			"vulnerability (P0-50).")
	}
	if code := GetExitCode(err); code != ExitSecurityError {
		t.Fatalf("GetExitCode = %d, want %d (ExitSecurityError)", code, ExitSecurityError)
	}
}

// TestVulnScanJSONAlsoFails covers the mode a pipeline actually uses.
//
// It took a completely separate code path -- handleVulnScanJSON, which prints
// no badges and no summary table -- and that is exactly how `audit
// verify-integrity --json` stayed broken after its human path was fixed
// (P0-47). Same class, tested rather than assumed.
func TestVulnScanJSONAlsoFails(t *testing.T) {
	freshScanner(t)
	ResetFailureVerdicts()
	t.Cleanup(ResetFailureVerdicts)

	writeScannedConfig(t, os.Getenv("HOME"), vulnerableConfig)

	if err := HandleVuln(Args{Raw: []string{"scan", "--config", "--json"}}); err != nil {
		t.Fatalf("the scan itself must run: %v", err)
	}
	if PrintedFailureVerdict() == nil {
		t.Fatal("rigrun vulnscan --json exited 0 with CRITICAL vulnerabilities in its " +
			"own output body (P0-50)")
	}
}

// TestVulnScanSucceedsWhenNothingCriticalIsFound is the half that stops the fix
// from being "always fail".
func TestVulnScanSucceedsWhenNothingCriticalIsFound(t *testing.T) {
	freshScanner(t)
	ResetFailureVerdicts()
	t.Cleanup(ResetFailureVerdicts)

	writeScannedConfig(t, os.Getenv("HOME"), cleanConfig)

	if err := HandleVuln(Args{Raw: []string{"scan", "--config"}}); err != nil {
		t.Fatalf("the scan itself must run: %v", err)
	}

	summary := security.GlobalVulnScanner().GetScanSummary()
	if summary[security.SeverityCritical] != 0 || summary[security.SeverityHigh] != 0 {
		t.Skipf("clean fixture produced findings (%v); nothing to prove here", summary)
	}
	if err := PrintedFailureVerdict(); err != nil {
		t.Fatalf("a clean scan must exit 0, got: %v", err)
	}
}

// TestVulnScanProcessExitsNonZeroOnCriticalFindings is the acceptance criterion
// literally, and it is the one that cannot be satisfied by a mistake.
//
// It compiles the real binary and reads the real exit status, because every
// link that is assumed rather than asserted is where this class of defect
// lives: the in-process tests above assert a ledger entry, and between that
// entry and a process exit code sits main.go, which is precisely where `rigrun
// doctor` was broken while doctor.go was right.
//
// HOME and USERPROFILE are redirected at the child so the binary cannot reach
// the developer's real ~/.rigrun.
func TestVulnScanProcessExitsNonZeroOnCriticalFindings(t *testing.T) {
	if testing.Short() {
		t.Skip("compiles the rigrun binary; skipped under -short")
	}

	root := moduleRootForExitTest(t)

	bin := filepath.Join(t.TempDir(), "rigrun-p0-50.exe")
	build := exec.Command("go", "build", "-o", bin, ".")
	build.Dir = root
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("building the rigrun binary: %v\n%s", err, out)
	}

	home := t.TempDir()
	childEnv := append(os.Environ(), "HOME="+home, "USERPROFILE="+home)

	// AC-8 blocks every command until consent is recorded, and it blocks with a
	// non-zero exit -- which would make this test pass for the wrong reason.
	consent := exec.Command(bin, "consent", "accept")
	consent.Env = childEnv
	if out, err := consent.CombinedOutput(); err != nil {
		t.Fatalf("recording consent in the scratch home: %v\n%s", err, out)
	}

	// APPENDED, not written: `consent accept` rewrites config.toml through the
	// config marshaller, which drops any key the struct does not know about. A
	// fixture written before that call disappears, and the test then passes or
	// fails for a reason that has nothing to do with exit codes.
	appendScannedConfig(t, home, vulnerableConfigLine)

	cmd := exec.Command(bin, "vuln", "scan", "--config")
	cmd.Env = childEnv
	out, _ := cmd.CombinedOutput()

	if !strings.Contains(string(out), "CFG-001") {
		t.Fatalf("the binary did not report the CRITICAL finding, so this run proves "+
			"nothing about exit status.\noutput:\n%s", out)
	}
	code := cmd.ProcessState.ExitCode()
	if code == 0 {
		t.Fatalf("rigrun vuln scan printed a CRITICAL vulnerability and exited 0.\n"+
			"This is the command an assessor and a CI pipeline both trust (P0-50).\noutput:\n%s", out)
	}
	if code != ExitSecurityError {
		t.Fatalf("exit code %d, want %d (ExitSecurityError): a failed security control "+
			"is categorised, and P0-50 wired GetExitCode through exitOnError so a "+
			"caller can tell it from a usage error.\noutput:\n%s", code, ExitSecurityError, out)
	}
}
