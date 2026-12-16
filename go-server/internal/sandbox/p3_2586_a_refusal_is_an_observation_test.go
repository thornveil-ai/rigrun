// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"testing"
	"time"
)

// ---------------------------------------------------------------------------
// FINISH.md P3-2586 -- A THREE-VALUED READING THAT COULD NEVER REACH ITS
// NEGATIVE VALUE
// ---------------------------------------------------------------------------
//
// Measured with DOCKER_HOST pointed at a closed port: /health reported
// sandbox.isolated=false with a correct reason, while code_execution stayed
// {"status":"unknown","observed_age_seconds":null} both before and AFTER a
// POST /v1/sandbox had been refused with a 503. So the field P0-1631 added to
// make the capability honest could not distinguish "not yet measured" from
// "measured and unavailable" on the one machine where the answer matters most.
//
// TWO CAUSES, one in each file, and the second is the load-bearing one:
//
//  1. ObserveCapabilityRoundTrip merged EngineUnreachable with EngineUnknown
//     behind one comment that said neither observes anything about containers.
//     An answered refusal IS an observation; a silence is not. That merge is
//     P0-1500's collapse running backwards.
//
//  2. The observer has exactly ONE caller -- the bottom of Pool.tick -- and the
//     tick returns early when EnsureImage cannot report ImagePresent, which is
//     always true on a machine with no engine. So the observer was unreachable
//     precisely when it had something free to record.
//
// WHAT THIS FILE DOES NOT PROVE: that the reading is correct on a machine WITH
// an engine. That needs a real round trip and it is
// p0_1631_a_named_image_nobody_builds_test.go's subject.
// ---------------------------------------------------------------------------

// engineUnreachableManager returns a manager whose engine reading is a definite
// refusal, without touching any real engine: setAvailability writes both the
// value and its timestamp, so ContainerEngine answers from the cache and never
// probes.
func engineUnreachableManager(t *testing.T) *Manager {
	t.Helper()
	m := NewManager(DefaultManagerConfig())
	t.Cleanup(m.Cleanup)
	m.setAvailability(false)
	if got := m.ContainerEngine(); got != EngineUnreachable {
		t.Fatalf("COULD NOT CHECK: wanted a manager reading %v, got %v -- the fixture does not "+
			"establish the premise, so nothing below is measuring the row.", EngineUnreachable, got)
	}
	return m
}

func TestP32586AnAnsweredRefusalIsRecordedAsUnavailable(t *testing.T) {
	m := engineUnreachableManager(t)

	if before := m.ContainerCapability(); before.Status != CapabilityUnknown {
		t.Fatalf("COULD NOT CHECK: a fresh manager already reports %v; the fixture is not fresh.",
			before.Status)
	}

	m.ObserveCapabilityRoundTrip()

	got := m.ContainerCapability()
	if got.Status != CapabilityUnavailable {
		t.Errorf("after observing a machine whose container engine answered by refusing, the "+
			"capability reads %v; it must be %v. A reading that cannot reach its negative value "+
			"on the machine where the negative is true is not a reading.",
			got.Status, CapabilityUnavailable)
	}
	if got.ObservedAt.IsZero() {
		t.Errorf("ObservedAt is zero after an observation, so /health would still publish " +
			"observed_age_seconds:null -- which is how a caller tells NEVER MEASURED from " +
			"MEASURED AND NEGATIVE, and it is the half of P3-2586 that is visible in the payload")
	}
	if got.Reason == "" {
		t.Errorf("a CapabilityUnavailable carries a Reason the product is willing to say to a user")
	}
	if got.Observations != 1 {
		t.Errorf("Observations = %d, want 1: exactly one outcome was recorded", got.Observations)
	}
}

// The negative control, and it is the branch the fix must NOT have widened.
// A silence is still not an outcome: observeCapability refuses CapabilityUnknown
// outright, which is what keeps EngineUnknown from being laundered into a NO the
// way EngineUnreachable was being laundered into a silence.
func TestP32586ASilenceIsStillNotAnOutcome(t *testing.T) {
	m := NewManager(DefaultManagerConfig())
	t.Cleanup(m.Cleanup)
	before := m.ContainerCapability()
	m.observeCapability(CapabilityUnknown, "nobody answered")
	after := m.ContainerCapability()
	if after.Observations != before.Observations {
		t.Errorf("a CapabilityUnknown was recorded as an observation (%d -> %d); "+
			"a non-answer is not an outcome (P0-1340)", before.Observations, after.Observations)
	}
	if !after.ObservedAt.IsZero() {
		t.Errorf("ObservedAt moved on a non-answer")
	}
}

// The WIRING, behaviourally. The logic above is only reachable in the product
// if Pool.tick calls it, and before this row the tick returned first.
func TestP32586ThePoolTickReachesTheObserverWithNoEngine(t *testing.T) {
	m := engineUnreachableManager(t)
	p := NewPool(m, 0)
	t.Cleanup(p.Shutdown)

	done := make(chan struct{})
	go func() {
		defer close(done)
		p.tick()
	}()
	select {
	case <-done:
	case <-time.After(60 * time.Second):
		t.Fatalf("COULD NOT CHECK: one pool tick did not return within 60s")
	}

	if got := m.ContainerCapability(); got.Status != CapabilityUnavailable {
		t.Errorf("after one pool tick on a machine with no container engine the capability reads "+
			"%v, want %v. The observer has one caller and it is this tick; an early return above "+
			"it makes the whole three-valued reading unreachable.", got.Status, CapabilityUnavailable)
	}
}
