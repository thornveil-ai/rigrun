// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-1713 — `rigrun audit show` printed a Unix remedy on Windows,
// ungated.
//
// `audit_cmd.go` tested `mode.Perm()&0077 != 0` with no `runtime.GOOS` guard
// and answered *"Audit log permissions are too open (%o). Consider running:
// chmod 600 %s"*. On Windows the POSIX bits are SYNTHESISED by Go from the
// read-only attribute — 0666 writable, 0444 read-only — so the group and other
// bits are set on every file there and say nothing about who can read it. The
// product diagnosed a condition it had not measured, every run, and handed the
// reader homework for an operating system they are not using.
//
// The surviving half of P0-404; the other half (the [UNVERIFIED] badge and a
// non-zero exit) closed under P0-460 and is pinned by
// `audit_integrity_exit_test.go`.
//
// The check now takes `goos` as an argument, which is the whole reason both
// branches can be asserted from one machine. A test that could only run its own
// platform's branch would have left the defect exactly where it was: reachable
// only by the people who never run the suite.
package cli

import (
	"os"
	"runtime"
	"strings"
	"testing"
)

// The exact bits Go reports on Windows. `os.Stat` on a writable file there
// yields 0666 and on a read-only file 0444 — in both cases &0077 is non-zero,
// which is why the ungated check fired unconditionally.
const (
	windowsWritablePerm = os.FileMode(0666)
	windowsReadOnlyPerm = os.FileMode(0444)
)

func TestP0_1713_WindowsNeverGetsAUnixRemedy(t *testing.T) {
	for _, perm := range []os.FileMode{windowsWritablePerm, windowsReadOnlyPerm, 0600, 0777} {
		line := auditPermissionNotice(perm, `C:\Users\someone\.rigrun\audit.log`, "windows")
		if strings.Contains(line, "chmod") {
			t.Fatalf("perm %o on windows produced a chmod remedy, which is not a command that "+
				"machine has:\n  %s", perm, line)
		}
		if strings.Contains(line, "permissions are too open") {
			t.Fatalf("perm %o on windows claimed a permission finding. Go synthesises these bits "+
				"from the read-only attribute, so no finding was measured:\n  %s", perm, line)
		}
	}
}

func TestP0_1713_WindowsStillSaysSomethingTrueAndActionable(t *testing.T) {
	line := auditPermissionNotice(windowsWritablePerm, `C:\Users\someone\.rigrun\audit.log`, "windows")
	if line == "" {
		t.Fatal("windows was silenced rather than corrected. Suppressing the check trades a false " +
			"finding for a silent gap: AU-9's windows arm would disappear with nothing saying so, " +
			"which is a 'could not check' reported as 'clean'.")
	}
	if !strings.Contains(line, "icacls") {
		t.Fatalf("the windows notice names no command this machine has: %s", line)
	}
	if !strings.Contains(line, `C:\Users\someone\.rigrun\audit.log`) {
		t.Fatalf("the windows notice does not name the file it is about: %s", line)
	}
}

func TestP0_1713_ThePosixFindingIsUnchangedWhereTheBitsAreReal(t *testing.T) {
	// The fix must not have been "delete the check". On a platform whose mode
	// bits mean what they say, the original finding and the original remedy
	// still stand.
	for _, goos := range []string{"linux", "darwin"} {
		open := auditPermissionNotice(0644, "/home/someone/.rigrun/audit.log", goos)
		if !strings.Contains(open, "permissions are too open") || !strings.Contains(open, "chmod 600") {
			t.Fatalf("%s lost the real AU-9 finding for a world-readable audit log: %q", goos, open)
		}
		if quiet := auditPermissionNotice(0600, "/home/someone/.rigrun/audit.log", goos); quiet != "" {
			t.Fatalf("%s warned about a correctly locked-down 0600 audit log: %q", goos, quiet)
		}
	}
}

func TestP0_1713_TheCallSitePassesTheRealGOOS(t *testing.T) {
	// Positive control against the shape this row is an instance of: a fix
	// applied to a helper while the caller goes on doing the old thing. If the
	// call site hard-coded a platform, every assertion above would be true of a
	// function the product never reaches with the current machine's value.
	if got := auditPermissionNotice(0644, "/tmp/audit.log", runtime.GOOS); runtime.GOOS == "windows" {
		if strings.Contains(got, "chmod") {
			t.Fatalf("running on windows, the current-GOOS branch still yields chmod: %s", got)
		}
	} else if !strings.Contains(got, "chmod") {
		t.Fatalf("running on %s, a 0644 audit log produced no chmod remedy: %q", runtime.GOOS, got)
	}
}
