// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// P0-24: an AC-4 enforcer with no audit sink must be impossible to construct,
// and must be impossible to use quietly if one ever is.
//
// The original defect (P0-8) was not that the enforcer was broken — it enforced
// correctly. It was that NewClassificationEnforcer accepted a nil logger and
// logAC4BlockWithParams opened with `if auditLogger == nil { return }`, so a
// block produced a routing decision and no evidence anywhere. Fixing the one
// route that had it wrong left the shape intact for the next caller, and
// internal/ac4_e2e_test.go was already built that way.

package security

import (
	"errors"
	"strings"
	"testing"
)

// TestClassificationEnforcerRefusesToBuildWithoutAnAuditLogger is the
// construction gate. Reverting the constructor to its single-return form makes
// this file fail to compile, which is the strongest form of "it fails".
func TestClassificationEnforcerRefusesToBuildWithoutAnAuditLogger(t *testing.T) {
	t.Parallel()

	enforcer, err := NewClassificationEnforcer(nil, "no-logger")
	if err == nil {
		t.Fatal("NewClassificationEnforcer(nil, ...) succeeded; an enforcer with nowhere to record its decisions must not exist")
	}
	if enforcer != nil {
		t.Error("NewClassificationEnforcer returned both an error and an enforcer; the caller could use it")
	}
	if !errors.Is(err, ErrClassificationAuditRequired) {
		t.Errorf("error is %v, want it to wrap ErrClassificationAuditRequired", err)
	}

	// The test-only constructor takes the same position. A test that builds an
	// enforcer with no audit sink stops testing half the control without
	// saying so, which is how the "e2e" AC-4 suite came to verify nothing about
	// its own audit records.
	testEnforcer, err := NewClassificationEnforcerForTest(nil, "no-logger")
	if err == nil {
		t.Fatal("NewClassificationEnforcerForTest(nil, ...) succeeded")
	}
	if testEnforcer != nil {
		t.Error("NewClassificationEnforcerForTest returned both an error and an enforcer")
	}
}

// TestClassificationEnforcerBuildsWithALogger is the other half: the gate must
// not have been implemented by refusing everything.
func TestClassificationEnforcerBuildsWithALogger(t *testing.T) {
	t.Parallel()

	enforcer, err := NewClassificationEnforcer(newTempAuditLogger(t), "with-logger")
	if err != nil {
		t.Fatalf("NewClassificationEnforcer with a real logger: %v", err)
	}
	if enforcer == nil {
		t.Fatal("NewClassificationEnforcer returned nil with no error")
	}
	if !enforcer.IsEnabled() {
		t.Error("a freshly constructed enforcer must be enabled")
	}
}

// TestAC4BlockWithNoAuditSinkIsReportedNotSwallowed covers the second half of
// the defect independently of the constructor.
//
// The struct is built directly, which is only possible from inside this
// package — so this test still means something if someone reintroduces a
// nil-accepting way to construct one. The point is that even then the block
// cannot pass quietly: EnforceRouting must say the record was not written.
//
// Reverting logAC4BlockWithParams to its bare `return` makes this fail:
// EnforceRouting comes back with the routing error alone and nothing at all
// indicates that AC-4 enforced without recording.
func TestAC4BlockWithNoAuditSinkIsReportedNotSwallowed(t *testing.T) {
	t.Parallel()

	unrecorded := &ClassificationEnforcer{sessionID: "no-sink", enabled: true}

	tier, err := unrecorded.EnforceRouting(ClassificationCUI, RoutingTierCloud)

	// The flow must still be forced local — safety never depends on audit.
	if tier != RoutingTierLocal {
		t.Errorf("tier = %v, want Local; the block itself must not depend on audit succeeding", tier)
	}
	if err == nil {
		t.Fatal("EnforceRouting returned no error at all")
	}
	if !errors.Is(err, ErrClassificationBlocksCloud) {
		t.Errorf("error does not report the block: %v", err)
	}
	if !errors.Is(err, ErrClassificationAuditRequired) {
		t.Fatalf("AC-4 blocked CUI to cloud with no audit sink and reported it as an ordinary block: %v\n"+
			"An enforced-but-unrecorded decision must be surfaced, not swallowed.", err)
	}
}

// TestAC4BlockIsWrittenWithItsClassification drives the enforcer through a real
// logger and reads the record back off disk. It is the P0-23 and P0-24 halves
// meeting: the enforcer now always has a sink, and the sink now records what
// happened.
func TestAC4BlockIsWrittenWithItsClassification(t *testing.T) {
	t.Parallel()

	logger := newTempAuditLogger(t)
	enforcer, err := NewClassificationEnforcer(logger, "unit-session")
	if err != nil {
		t.Fatalf("NewClassificationEnforcer: %v", err)
	}

	tier, err := enforcer.EnforceRouting(ClassificationCUI, RoutingTierCloud)
	if tier != RoutingTierLocal {
		t.Fatalf("tier = %v, want Local", tier)
	}
	if !errors.Is(err, ErrClassificationBlocksCloud) {
		t.Fatalf("EnforceRouting error = %v, want a classification block", err)
	}
	// With a working sink there must be no audit complaint attached.
	if errors.Is(err, ErrClassificationAuditRequired) {
		t.Errorf("a block through a healthy logger reported an audit failure: %v", err)
	}

	records := auditRecords(t, logger)
	var block string
	for _, line := range records {
		if strings.Contains(line, "AC4_BLOCK") {
			block = line
		}
	}
	if block == "" {
		t.Fatalf("no AC4_BLOCK record was written.\nrecords: %v", records)
	}

	event, parseErr := ParseAuditLogLine(block)
	if parseErr != nil {
		t.Fatalf("the AC4_BLOCK record does not round-trip: %v\nrecord: %s", parseErr, block)
	}
	if event.SessionID != "unit-session" {
		t.Errorf("record session = %q, want %q", event.SessionID, "unit-session")
	}
	want := map[string]string{
		"classification": "CUI",
		"requested_tier": "Cloud",
		"enforced_tier":  "Local",
		"control":        "NIST 800-53 AC-4",
		"action":         "BLOCK_CLOUD_ROUTING",
	}
	for k, v := range want {
		if got := event.Metadata[k]; got != v {
			t.Errorf("record metadata[%q] = %q, want %q\nrecord: %s", k, got, v, block)
		}
	}
}
