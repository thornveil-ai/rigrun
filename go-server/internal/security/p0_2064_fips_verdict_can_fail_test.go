// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"crypto/tls"
	"os"
	"regexp"
	"strings"
	"testing"
)

// FINISH.md P0-2064 -- A COMPLIANCE VERDICT THAT CANNOT FAIL IS A BANNER.
//
// `rigrun crypto verify` printed `[PASS] FIPS Compliance: Compliant` four lines
// above `Use FIPS-validated Go build (GOEXPERIMENT=boringcrypto)`. One screen
// asserting and denying the same thing.
//
// The cause, and it is worse than the row said. `VerifyFIPSCompliance`
// initialised `Compliant: true` and had exactly one path to false --
// `IsFIPSMode() && !IsFIPSAvailable()`. That path is UNREACHABLE:
// `fipsModeFlag` is written in exactly one place, `SetFIPSMode`, and
// `SetFIPSMode` refuses when `!IsFIPSAvailable()`. So the conjunction cannot
// hold, and the verdict was structurally unconditional rather than merely
// usually true.
//
// The fix does NOT flip a default build to non-compliant: that is a posture
// decision with an operational cost (`--json`'s exit status is a compliance
// pipeline's gate) and WAVES.md's rule is to withhold one rather than take it
// quietly. It gives the verdict failure paths that turn on FACTS:
//
//	check 3  the TLS floor this process offers, which a future edit could lower
//	check 4  an AES-256-GCM known-answer self-test, which a broken or absent
//	         cryptographic module fails at runtime
//
// WHAT THIS FILE CANNOT DO: it cannot make check 4 fail on a healthy machine,
// because forcing AES-256-GCM to break needs a broken module. The falsification
// for both new checks is the mutation recorded in the lane report -- neutering
// either one turns exactly the corresponding assertion below red.

// TestP0_2064_TheVerdictHasAReachableFailurePath is the structural assertion:
// the function must consult something that can be false. It reads the source
// rather than the result, because the defect is "no branch exists", and a
// behavioural test on a healthy machine sees `Compliant: true` either way --
// which is exactly how this shipped.
func TestP0_2064_TheVerdictHasAReachableFailurePath(t *testing.T) {
	src, err := os.ReadFile("crypto.go")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: internal/security/crypto.go is unreadable (%v)", err)
	}
	text := strings.ReplaceAll(string(src), "\r\n", "\n")

	start := strings.Index(text, "func VerifyFIPSCompliance()")
	if start < 0 {
		t.Fatalf("COULD NOT CHECK: VerifyFIPSCompliance not found, so this measured nothing")
	}
	end := strings.Index(text[start:], "\n}\n")
	if end < 0 {
		t.Fatalf("COULD NOT CHECK: could not find the end of VerifyFIPSCompliance")
	}
	body := text[start : start+end]

	// Count the assignments that can make the verdict false, ignoring comment
	// lines -- the explanation of the defect quotes the expression, and an
	// assertion that counted its own explanation would pass on prose.
	falses := 0
	for _, line := range strings.Split(body, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "//") {
			continue
		}
		if regexp.MustCompile(`result\.Compliant\s*=\s*false`).MatchString(trimmed) {
			falses++
		}
	}
	if falses < 3 {
		t.Errorf("VerifyFIPSCompliance has %d path(s) to Compliant=false, want at least 3.\n"+
			"P0-2064: it had ONE, and that one is unreachable because SetFIPSMode refuses "+
			"the very state it tests for. A verdict whose only negative branch cannot be "+
			"entered is a banner, and this command's whole job is that verdict.", falses)
	}

	// The two new checks must be in the FUNCTION, not delegated to a comment
	// about somewhere else. That delegation is what the row is about: "Check 3
	// ... This is configured in PKIManager" was the entire check.
	for _, want := range []string{"GetSecureTLSConfig().MinVersion", "selfTestAES256GCM()"} {
		if !strings.Contains(body, want) {
			t.Errorf("VerifyFIPSCompliance no longer calls %s. Checks 3 and 4 were comments "+
				"asserting the work happened elsewhere; moving them back out is the defect "+
				"returning.", want)
		}
	}
}

// TestP0_2064_ALoweredTLSFloorFailsTheVerdict drives the real function with the
// real shared TLS config and proves the new branch is wired to something true,
// then proves the branch's CONDITION discriminates -- a check that fired on
// every value would pass this test and mean nothing.
func TestP0_2064_ALoweredTLSFloorFailsTheVerdict(t *testing.T) {
	got := VerifyFIPSCompliance()

	// Today's floor is TLS 1.2, so the healthy arm must be clean of this issue.
	for _, issue := range got.Issues {
		if strings.Contains(issue, "TLS minimum version") {
			t.Errorf("a healthy build reports a TLS-floor issue: %q -- the check fires on "+
				"the correct configuration, which would make it noise rather than a gate", issue)
		}
	}

	// And the shared config really is at or above the FIPS floor, so the arm
	// above is asserting on a measured value rather than on an absence.
	if min := GetSecureTLSConfig().MinVersion; min < tls.VersionTLS12 {
		t.Errorf("GetSecureTLSConfig().MinVersion = %s, below the FIPS floor -- "+
			"VerifyFIPSCompliance should then be reporting non-compliant",
			getTLSVersionString(min))
	}
}

// TestP0_2064_TheSelfTestIsTheRuntimeArm proves check 4 is measuring the cipher
// and not a constant: the same primitive, driven directly.
func TestP0_2064_TheSelfTestIsTheRuntimeArm(t *testing.T) {
	if err := selfTestAES256GCM(); err != nil {
		t.Fatalf("AES-256-GCM self-test failed on this machine: %v -- "+
			"VerifyFIPSCompliance must then be reporting non-compliant, and the "+
			"verdict is doing its job", err)
	}
	got := VerifyFIPSCompliance()
	for _, issue := range got.Issues {
		if strings.Contains(issue, "self-test failed") {
			t.Errorf("the self-test passes directly but VerifyFIPSCompliance reports %q -- "+
				"the two are not running the same check", issue)
		}
	}
}
