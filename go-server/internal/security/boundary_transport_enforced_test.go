// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// boundary_transport_enforced_test.go - FINISH.md P0-148.
//
// THE DEFECT. `wiring-gate` RULE 6 reported BoundaryProtection.IsEnforced,
// DisableEnforcement and MonitorConnections as zero-reference declarations, and
// peeling that cluster one layer down found the thing that matters:
// EnforceTransport -- the method whose own comment says "This is the critical
// method that activates ACTUAL BLOCKING at the HTTP layer" -- had exactly one
// reference in the whole tree, and it was MonitorConnections, which has none.
// That is the P0-143 shape precisely: a dead function keeping a live-looking
// one off the census.
//
// So http.DefaultTransport is never wrapped, ValidateDestination is never
// reached by a real outbound request, and every SC-7 verdict this package
// computes is advisory. Meanwhile EgressEnabled defaults to true and
// `rigrun boundary status` rendered it in green.
//
// WHAT THIS TEST PINS. That BoundaryStats can tell the two apart. A policy flag
// and an installed enforcement point are different claims, and a struct that
// carries only the first is how the CLI came to print an all-green SC-7 panel
// for a control that could not block a single connection.

package security

import (
	"net/http"
	"testing"
)

// TestBoundaryStatsSeparatesPolicyFromEnforcement fails if GetStats reports
// enforcement it has not got, or misses enforcement that is installed.
func TestBoundaryStatsSeparatesPolicyFromEnforcement(t *testing.T) {
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })

	b := NewBoundaryProtection()

	// The state the product actually ships in: egress "enabled", nothing wrapped.
	before := b.GetStats()
	if !before.EgressEnabled {
		t.Fatalf("fixture is wrong: BoundaryProtection defaults EgressEnabled to true " +
			"(boundary.go), and this test is about what that flag does NOT prove")
	}
	if before.TransportEnforced {
		t.Fatalf("GetStats reported TransportEnforced with http.DefaultTransport = %T, " +
			"which is not a *BoundaryTransport. Nothing is blocked in this state and "+
			"reporting otherwise is the false compliance answer P0-148 exists to remove",
			http.DefaultTransport)
	}

	b.EnforceTransport()
	after := b.GetStats()
	if !after.TransportEnforced {
		t.Fatalf("EnforceTransport installed %T on http.DefaultTransport and GetStats "+
			"still reported TransportEnforced=false, so the one honest signal the CLI "+
			"has about SC-7 cannot distinguish enforced from unenforced",
			http.DefaultTransport)
	}

	// DisableEnforcement is the other half of the cluster and was equally dead.
	b.DisableEnforcement()
	if b.GetStats().TransportEnforced {
		t.Fatal("DisableEnforcement restored the original transport and GetStats still " +
			"reported TransportEnforced=true")
	}
}
