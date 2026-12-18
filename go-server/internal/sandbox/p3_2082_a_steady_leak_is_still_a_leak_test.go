// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"testing"
)

// FINISH.md P3-2082, the CHEAP half -- the one that needs no posture decision.
//
// 41 containers on the owner's box carry no dev.rigrun.sandbox-owner label and
// can therefore never be attributed, so the sweep counts them and leaves them
// alone. That is the right call. What was wrong is that the count lived ONLY
// in a log line shouldPublishSweep deliberately suppresses while the number is
// steady -- correct for a log, and it meant the number an operator needs was
// unreadable anywhere unless it had just changed.
//
// Recording an observation and publishing news about it are different jobs.
// These assert they are now two.

func newTestPool(t *testing.T) *Pool {
	t.Helper()
	m := NewManager(DefaultManagerConfig())
	t.Cleanup(m.Cleanup)
	p := NewPool(m, 0)
	t.Cleanup(p.Shutdown)
	return p
}

func TestP32082APoolThatHasNeverSweptSaysSoRatherThanSayingZero(t *testing.T) {
	p := newTestPool(t)
	if res, at, ok := p.LastSweep(); ok {
		t.Errorf("a pool that has never swept reported a result: %v at %v", res, at)
	}
	// And a nil pool -- the state /health sees when no container backend is
	// wired at all -- must answer the same way rather than panicking.
	var nilPool *Pool
	if _, _, ok := nilPool.LastSweep(); ok {
		t.Error("a nil pool claimed to have swept")
	}
}

// THE ROW, in one assertion. A steady unknown count is deliberately NOT
// logged; it must still be readable.
func TestP32082ASuppressedSweepIsStillRecorded(t *testing.T) {
	p := newTestPool(t)

	first := SweepResult{Answered: true, Listed: 41, Unknown: 41}
	p.recordSweep(first)
	if !p.shouldPublishSweep(first) {
		t.Fatal("the FIRST sweep was suppressed; this test cannot then distinguish " +
			"recording from publishing")
	}

	// Same steady state. shouldPublishSweep refuses it, by design.
	second := SweepResult{Answered: true, Listed: 41, Unknown: 41}
	if p.shouldPublishSweep(second) {
		t.Fatal("an unchanged sweep was published; the suppression this row works around " +
			"is not in force, so the test is vacuous")
	}
	p.recordSweep(second)

	res, at, ok := p.LastSweep()
	if !ok {
		t.Fatal("LastSweep reports nothing after two sweeps; the count is once again " +
			"readable only from a log line nobody writes")
	}
	if res.Unknown != 41 {
		t.Errorf("LastSweep().Unknown = %d, want 41", res.Unknown)
	}
	if at.IsZero() {
		t.Error("LastSweep returned a zero timestamp; a count with no age is a claim")
	}
}

// A GROWING count is the signal that matters, and it must be visible through
// the accessor and not only through the log.
func TestP32082AGrowingCountIsVisible(t *testing.T) {
	p := newTestPool(t)
	p.recordSweep(SweepResult{Answered: true, Listed: 41, Unknown: 41})
	p.recordSweep(SweepResult{Answered: true, Listed: 42, Unknown: 42})

	res, _, ok := p.LastSweep()
	if !ok {
		t.Fatal("LastSweep reports nothing")
	}
	if res.Unknown != 42 {
		t.Errorf("LastSweep().Unknown = %d, want 42 -- the accessor is not following the sweep",
			res.Unknown)
	}
}
