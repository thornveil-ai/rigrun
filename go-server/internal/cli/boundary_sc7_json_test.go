// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// boundary_sc7_json_test.go - FINISH.md P0-219, and a gap in its own fix.
//
// 44D added a pre-`--json`-fork RecordFailure to handleBoundaryStatus so that
// the machine-readable mode carries the same verdict as the printed one, and
// wrote TestBoundaryStatusWillNotClaimSC7WithoutTheTransport to pin it.
//
// 45A falsified that test by deleting the RecordFailure verbatim. IT STILL
// PASSED. The reason is that the human-readable panel renders the transport row
// through FailBadge, and FailBadge records a verdict of its own -- so the
// non-JSON path has two recorders and losing one is invisible. The `--json`
// path renders no badge at all, so the pre-fork RecordFailure is the ONLY thing
// standing between `rigrun boundary status --json` and exit 0.
//
// That is precisely the hole P0-50 was opened for: `audit verify-integrity
// --json` survived the P0-47 fix the same way. A test that cannot fail when the
// fix is removed is not evidence that the fix is there.

package cli

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// TestBoundaryStatusJSONCarriesTheSameVerdict drives the --json twin. Delete
// the RecordFailure above the `if boundaryArgs.JSON` fork in
// handleBoundaryStatus and this test fails; the printed-mode test does not.
func TestBoundaryStatusJSONCarriesTheSameVerdict(t *testing.T) {
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	ResetFailureVerdicts()
	t.Cleanup(ResetFailureVerdicts)

	output, err := captureStdout(t, func() error {
		return handleBoundaryStatus(BoundaryArgs{Subcommand: "status", JSON: true})
	})
	if err != nil {
		t.Fatalf("handleBoundaryStatus --json: %v", err)
	}

	// The JSON mode prints no badge, so nothing in the output itself can carry
	// the verdict; it has to be in the ledger.
	if strings.Contains(output, "[FAIL]") {
		t.Fatalf("the --json output contains a rendered badge, so this test is measuring "+
			"the printed path by accident:\n%s", output)
	}

	var parsed struct {
		Stats struct {
			TransportEnforced bool `json:"transport_enforced"`
			EgressEnabled     bool `json:"egress_enabled"`
		} `json:"stats"`
	}
	if err := json.Unmarshal([]byte(output), &parsed); err != nil {
		t.Fatalf("the --json output does not parse: %v\n%s", err, output)
	}

	if parsed.Stats.TransportEnforced {
		t.Fatalf("http.DefaultTransport is %T, which is not a BoundaryTransport, and the "+
			"JSON says transport_enforced=true", http.DefaultTransport)
	}
	if !parsed.Stats.EgressEnabled {
		t.Skip("egress filtering is off in this build, so the claim under test is not made")
	}

	if PrintedFailureVerdict() == nil {
		t.Fatalf("`rigrun boundary status --json` reported egress_enabled=true with no " +
			"enforcing transport and recorded no failure verdict, so the process exits 0. " +
			"A CI pipeline parsing this JSON sees a green SC-7 control that cannot block " +
			"a single connection.")
	}
}

// TestBoundaryEnforceOnJSONCarriesTheSameVerdict does the same for the other
// command, for the same reason.
func TestBoundaryEnforceOnJSONCarriesTheSameVerdict(t *testing.T) {
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	ResetFailureVerdicts()
	t.Cleanup(ResetFailureVerdicts)

	if _, err := captureStdout(t, func() error {
		return handleBoundaryEnforce(BoundaryArgs{Subcommand: "enforce", Enabled: true, JSON: true})
	}); err != nil {
		t.Fatalf("handleBoundaryEnforce --json: %v", err)
	}

	if PrintedFailureVerdict() == nil {
		t.Fatalf("`rigrun boundary enforce on --json` exited 0 with http.DefaultTransport "+
			"= %T. Setting a boolean is not SC-7.", http.DefaultTransport)
	}
}
