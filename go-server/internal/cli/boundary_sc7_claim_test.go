// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// boundary_sc7_claim_test.go - FINISH.md P0-148.
//
// `rigrun boundary status` printed "SC-7 Boundary Protection Status", then
// "Egress Filtering: Enabled" in green and "Policy Mode: Default Deny (IL5)" in
// green, and exited 0 -- on a process where http.DefaultTransport had never
// been wrapped, so no outbound request was ever inspected by the policy those
// two lines describe. `rigrun boundary enforce on` printed
// "[OK] Egress filtering enabled (SC-7 compliant)" for setting one boolean.
//
// This is the compliance-question half of the zero-reference census: a dormant
// declaration whose name promises enforcement answers a compliance question
// falsely, and here the false answer had already reached a screen an assessor
// would read.
//
// The invariant, which holds either way round and does not assert a posture:
// the command must not report success while the enforcing transport is absent.

package cli

import (
	"net/http"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// TestBoundaryStatusWillNotClaimSC7WithoutTheTransport pins the unenforced case.
func TestBoundaryStatusWillNotClaimSC7WithoutTheTransport(t *testing.T) {
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	ResetFailureVerdicts()
	t.Cleanup(ResetFailureVerdicts)

	output, err := captureStdout(t, func() error {
		return handleBoundaryStatus(BoundaryArgs{Subcommand: "status"})
	})
	if err != nil {
		t.Fatalf("handleBoundaryStatus: %v", err)
	}

	if !strings.Contains(stripANSI(output), "Enforcing Transport:") {
		t.Fatalf("the SC-7 status panel does not say whether the enforcing transport is "+
			"installed, so a reader cannot tell an advisory policy from a blocking one.\n"+
			"output:\n%s", output)
	}
	if PrintedFailureVerdict() == nil {
		t.Fatalf("no enforcing transport is installed (http.DefaultTransport is %T), so "+
			"nothing this panel describes can block a connection, and `boundary status` "+
			"still reported success. That is the P0-50 fail-open in a new place.\n"+
			"output:\n%s", http.DefaultTransport, output)
	}
}

// TestBoundaryEnforceOnDoesNotAnnounceComplianceItCannotDeliver pins the other
// command, and the FAILING direction is the one that matters: turning the
// policy flag on must not be reported as SC-7 compliance.
func TestBoundaryEnforceOnDoesNotAnnounceComplianceItCannotDeliver(t *testing.T) {
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	ResetFailureVerdicts()
	t.Cleanup(ResetFailureVerdicts)

	output, err := captureStdout(t, func() error {
		return handleBoundaryEnforce(BoundaryArgs{Subcommand: "enforce", Enabled: true})
	})
	if err != nil {
		t.Fatalf("handleBoundaryEnforce: %v", err)
	}

	plain := stripANSI(output)
	if strings.Contains(plain, "(SC-7 compliant)") {
		t.Fatalf("`boundary enforce on` announced SC-7 compliance for setting a boolean, "+
			"with http.DefaultTransport = %T. Nothing is inspected and nothing is "+
			"blocked.\noutput:\n%s", http.DefaultTransport, output)
	}
	if PrintedFailureVerdict() == nil {
		t.Fatalf("`boundary enforce on` succeeded without the enforcing transport, so a "+
			"pipeline that runs it to satisfy SC-7 gets exit 0 and no enforcement.\n"+
			"output:\n%s", output)
	}
}

// TestBoundaryStatusAndEnforceReportSuccessOnceTheTransportIsInstalled is the
// POSITIVE CONTROL for this file, and it is owed for the reason P3-190 exists:
// both tests above assert that a FAILURE verdict was recorded. A
// handleBoundaryStatus that recorded a failure unconditionally -- `if true`
// where it reads `if !stats.TransportEnforced` -- passes both of them, and so
// does one that has stopped consulting the transport at all. Nothing above can
// tell "the claim is gated" from "the command can never report success".
//
// So this drives the SAME two entry points with the enforcing transport
// genuinely installed, and asserts the other verdict: no failure, and the panel
// says the transport is blocking rather than advisory.
func TestBoundaryStatusAndEnforceReportSuccessOnceTheTransportIsInstalled(t *testing.T) {
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	ResetFailureVerdicts()
	t.Cleanup(ResetFailureVerdicts)

	// The real installer, on the same global instance the handlers read.
	bp := security.GlobalBoundaryProtection()
	bp.EnforceTransport()
	if !bp.GetStats().TransportEnforced {
		t.Fatalf("COULD NOT CHECK: EnforceTransport left http.DefaultTransport = %T, so "+
			"this control would be measuring the unenforced case a second time",
			http.DefaultTransport)
	}

	statusOut, err := captureStdout(t, func() error {
		return handleBoundaryStatus(BoundaryArgs{Subcommand: "status"})
	})
	if err != nil {
		t.Fatalf("handleBoundaryStatus: %v", err)
	}
	if v := PrintedFailureVerdict(); v != nil {
		t.Fatalf("`boundary status` recorded a failure verdict WITH the enforcing transport "+
			"installed, so the verdict is not gated on enforcement and the two tests above "+
			"prove nothing: %v\noutput:\n%s", v, statusOut)
	}
	if !strings.Contains(stripANSI(statusOut), "Installed (blocking)") {
		t.Errorf("the SC-7 panel does not report the installed transport as blocking, so a "+
			"reader who HAS enforcement on cannot tell it from one who does not.\noutput:\n%s",
			statusOut)
	}

	ResetFailureVerdicts()

	enforceOut, err := captureStdout(t, func() error {
		return handleBoundaryEnforce(BoundaryArgs{Subcommand: "enforce", Enabled: true})
	})
	if err != nil {
		t.Fatalf("handleBoundaryEnforce: %v", err)
	}
	if v := PrintedFailureVerdict(); v != nil {
		t.Fatalf("`boundary enforce on` recorded a failure verdict with the transport "+
			"installed: %v\noutput:\n%s", v, enforceOut)
	}
	plain := stripANSI(enforceOut)
	if !strings.Contains(plain, "enabled and enforced at the transport (SC-7)") {
		t.Errorf("`boundary enforce on` will not report enforcement even when the transport "+
			"IS installed, so the refusal above is a wall rather than a gate.\noutput:\n%s",
			enforceOut)
	}
}
