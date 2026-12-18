// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package discovery

import (
	"context"
	"testing"
	"time"
)

// FINISH.md P3-2707. "A probe with no deadline is a hang. Give the sweep a
// budget and let it report what it learned before the budget expired."
//
// The first half was already true and the row could not see it from outside:
// discovery_handlers.go has bounded the sweep at five minutes for as long as
// the endpoint has existed. What was missing is the SECOND half. Against an
// instance whose configured engine was a closed port, POST /v1/discovery/probe
// returned ZERO BYTES after 120 s -- so a truncated sweep and a hung server
// were the same observation, and everything the sweep had already collected
// went with the abandoned request.
//
// Two things were wrong and only one of them was the network:
//
//  1. Nothing reported the expiry. A deadline that abandons the work it
//     interrupted is a hang with extra steps.
//  2. gpuObserver shells out to the platform detector, takes no context, and
//     sat OUTSIDE the budget the rest of the report honours -- so the endpoint
//     was bounded in its network half and unbounded in its other half. That is
//     the row's own sentence arriving a second time in the same handler.

func TestP32707AnExpiredBudgetReportsWhatItLearned(t *testing.T) {
	// A sweep that returns a real result and then finds the budget gone. This
	// is the shape of a sweep that probed the first source and ran out before
	// the second.
	restoreSweep := SetDiscoverFnForTest(func(ctx context.Context, opts SweepOptions) []SweepResult {
		res := newSweep(SourceLocal)
		return []SweepResult{res}
	})
	defer restoreSweep()
	defer SetGPUObserverForTest(func() []GPUObservation {
		return []GPUObservation{{Source: "test", Name: "a card"}}
	})()

	ctx, cancel := context.WithCancel(context.Background())
	cancel() // the budget is already gone by the time the report is assembled

	report := BuildInferenceReport(ctx, SweepOptions{Local: true})

	if !report.Swept {
		t.Error("swept = false on a report whose sweep RAN; a truncation is not the same state " +
			"as nobody having looked, and collapsing them is what not_swept_reason exists to prevent")
	}
	if !report.Partial {
		t.Error("partial = false after the budget expired; a client cannot tell this report from " +
			"a complete one, which is how a truncated sweep and a hung server became the same " +
			"observation")
	}
	if report.PartialReason == "" {
		t.Error("partial is true and partial_reason is empty; a flag with no sentence tells a " +
			"user nothing they can act on")
	}
	if len(report.Sweeps) == 0 {
		t.Error("the partial report carries no sweeps; what the budget interrupted was thrown " +
			"away, which is the defect rather than the fix")
	}
}

func TestP32707ACompleteSweepIsNotMarkedPartial(t *testing.T) {
	restoreSweep := SetDiscoverFnForTest(func(ctx context.Context, opts SweepOptions) []SweepResult {
		return []SweepResult{newSweep(SourceLocal)}
	})
	defer restoreSweep()
	defer SetGPUObserverForTest(func() []GPUObservation {
		return []GPUObservation{{Source: "test", Name: "a card"}}
	})()

	report := BuildInferenceReport(context.Background(), SweepOptions{Local: true})

	if report.Partial {
		t.Error("partial = true on a sweep that finished; a flag that is always set is not a signal")
	}
	if report.PartialReason != "" {
		t.Errorf("partial_reason = %q on a complete report", report.PartialReason)
	}
}

// THE OTHER UNBOUNDED HALF. The detector shells out; a detector that hangs held
// the whole response open past any budget the network half honoured.
func TestP32707AGPUDetectorThatHangsDoesNotHoldTheReport(t *testing.T) {
	blocked := make(chan struct{})
	defer close(blocked)

	restoreSweep := SetDiscoverFnForTest(func(ctx context.Context, opts SweepOptions) []SweepResult {
		return []SweepResult{newSweep(SourceLocal)}
	})
	defer restoreSweep()
	defer SetGPUObserverForTest(func() []GPUObservation {
		<-blocked // never answers while this test is running
		return nil
	})()

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()

	done := make(chan *InferenceReport, 1)
	go func() { done <- BuildInferenceReport(ctx, SweepOptions{Local: true}) }()

	select {
	case report := <-done:
		if len(report.GPUs) != 1 {
			t.Fatalf("GPUs = %v, want exactly one observation naming the non-answer", report.GPUs)
		}
		if report.GPUs[0].Error == "" {
			t.Error("the GPU detector never answered and the report says nothing about it; an " +
				"absent measurement must never be recorded as a measurement of absence (P0-1340)")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("BuildInferenceReport did not return while the GPU detector hung; the report is " +
			"still unbounded in its detector half, which is the row")
	}
}
