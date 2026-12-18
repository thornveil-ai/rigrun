// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package training

import (
	"context"
	"strings"
	"testing"
	"time"
)

// P3-128: "Cancel" did not cancel.
//
// CancelJob wrote "failed" into the job, appended it to history, nulled the
// active job and returned -- and never touched the process. The pipeline ran
// under context.WithoutCancel, a context that by construction can never be
// cancelled, so there was no channel through which the Python run could have
// been reached even if someone had tried.
//
// These tests drive the real Trainer through its real entry points (StartJob /
// CancelJob / ActiveJob / JobHistory). The only substitution is the dataset
// builder, because step 1 is the only step that can be held open on a machine
// with no GPU, no Python and no feedback database -- and a cancel has to be
// raced against a pipeline that is actually running to mean anything.

// blockingBuilder holds runPipeline inside step 1 until its context is
// cancelled, then reports what it saw and waits for release.
type blockingBuilder struct {
	entered chan struct{}
	saw     chan error    // the ctx.Err() Build observed, if any
	release chan struct{} // Build returns once this is closed
}

func newBlockingBuilder() *blockingBuilder {
	released := make(chan struct{})
	close(released) // by default, unwind immediately on cancellation
	return &blockingBuilder{
		entered: make(chan struct{}, 4),
		saw:     make(chan error, 4),
		release: released,
	}
}

func (b *blockingBuilder) Build(ctx context.Context) (*BuildStatus, error) {
	select {
	case b.entered <- struct{}{}:
	default:
	}
	select {
	case <-ctx.Done():
		select {
		case b.saw <- ctx.Err():
		default:
		}
		select {
		case <-b.release:
		case <-time.After(5 * time.Second):
		}
		return nil, ctx.Err()
	case <-time.After(10 * time.Second):
		select {
		case b.saw <- nil:
		default:
		}
		return &BuildStatus{Status: "complete"}, nil
	}
}

func (b *blockingBuilder) Entries() []DatasetEntry { return nil }

// newTestTrainer builds a Trainer whose pipeline will park in step 1.
func newTestTrainer(t *testing.T) (*Trainer, *blockingBuilder) {
	t.Helper()
	b := newBlockingBuilder()
	tr, err := NewTrainer(nil, nil, t.TempDir())
	if err != nil {
		t.Fatalf("NewTrainer: %v", err)
	}
	tr.builder = b
	return tr, b
}

// waitFor polls until cond holds or the deadline passes.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// The whole point: cancelling must reach the work.
//
// The context the pipeline runs under is the same one exec.CommandContext owns,
// so a context that cannot be cancelled is a GPU job that cannot be stopped.
func TestCancelJobCancelsTheContextTheWorkRunsUnder(t *testing.T) {
	tr, builder := newTestTrainer(t)

	// context.WithoutCancel is exactly what the HTTP handler passes: the job
	// must outlive the request, and the request's values must survive.
	if _, err := tr.StartJob(context.WithoutCancel(context.Background()), DefaultTrainingConfig()); err != nil {
		t.Fatalf("StartJob: %v", err)
	}

	select {
	case <-builder.entered:
	case <-time.After(10 * time.Second):
		t.Fatal("the pipeline never reached step 1")
	}

	if err := tr.CancelJob(); err != nil {
		t.Fatalf("CancelJob: %v", err)
	}

	select {
	case saw := <-builder.saw:
		if saw == nil {
			t.Fatal("the job's work ran to completion after CancelJob: its context was never cancelled")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the job's work never observed a cancellation -- CancelJob did not reach the process")
	}
}

// A cancelled job is recorded ONCE, as cancelled, and never flips afterwards.
//
// CancelJob appended to history and runPipeline's defer appended again, so a
// cancelled run appeared twice; and because both entries were the same pointer
// the pipeline kept mutating, the "cancelled" row visibly became converting and
// then ready while the operator watched.
func TestCancelledJobIsRecordedOnceAndStaysCancelled(t *testing.T) {
	tr, builder := newTestTrainer(t)

	job, err := tr.StartJob(context.WithoutCancel(context.Background()), DefaultTrainingConfig())
	if err != nil {
		t.Fatalf("StartJob: %v", err)
	}
	<-builder.entered

	if err := tr.CancelJob(); err != nil {
		t.Fatalf("CancelJob: %v", err)
	}

	waitFor(t, "the pipeline to finish unwinding", func() bool { return tr.ActiveJob() == nil })

	var seen int
	for _, h := range tr.JobHistory() {
		if h.ID != job.ID {
			continue
		}
		seen++
		if h.Status != StatusCancelled {
			t.Errorf("history status = %q, want %q", h.Status, StatusCancelled)
		}
	}
	if seen != 1 {
		t.Fatalf("job %s appears %d times in history, want exactly 1", job.ID, seen)
	}

	// And it must not drift after the fact.
	time.Sleep(150 * time.Millisecond)
	for _, h := range tr.JobHistory() {
		if h.ID == job.ID && h.Status != StatusCancelled {
			t.Fatalf("history status drifted to %q after the job ended", h.Status)
		}
	}
}

// Cancelling must not hand the GPU to a second run while the first is still on
// it. Nulling activeJob released the start guard immediately.
func TestCancelDoesNotReleaseTheStartGuardWhileTheJobIsStillRunning(t *testing.T) {
	tr, builder := newTestTrainer(t)
	// Hold the pipeline inside step 1 even after it observes the cancellation,
	// so the window the start guard has to cover is observable rather than a
	// race against a goroutine that unwinds in microseconds.
	builder.release = make(chan struct{})

	if _, err := tr.StartJob(context.WithoutCancel(context.Background()), DefaultTrainingConfig()); err != nil {
		t.Fatalf("StartJob: %v", err)
	}
	<-builder.entered

	if err := tr.CancelJob(); err != nil {
		t.Fatalf("CancelJob: %v", err)
	}

	// After CancelJob returns, the first job still owns the card.
	active := tr.ActiveJob()
	if active == nil {
		t.Fatal("CancelJob released the active job while its pipeline was still running")
	}
	if active.Status != StatusCancelling {
		t.Errorf("active status = %q, want %q", active.Status, StatusCancelling)
	}

	if _, err := tr.StartJob(context.Background(), DefaultTrainingConfig()); err == nil {
		t.Fatal("a second training job started while the first was still on the GPU")
	}

	close(builder.release)
	waitFor(t, "the pipeline to finish unwinding", func() bool { return tr.ActiveJob() == nil })

	// Once it is genuinely gone, a new job is allowed.
	if _, err := tr.StartJob(context.WithoutCancel(context.Background()), DefaultTrainingConfig()); err != nil {
		t.Fatalf("a new job was refused after the cancelled one finished: %v", err)
	}
	_ = tr.CancelJob()
	waitFor(t, "the second pipeline to unwind", func() bool { return tr.ActiveJob() == nil })
}

// P3-128 (grouped): a selected training mode must be the one that runs.
//
// dpo, aero and iter_dpo are declared LossTypes with no script generator, and
// GenerateTrainScript's `default` arm ran supervised fine-tuning for all three.
// Nothing in the product would ever have said so.
func TestUnimplementedTrainingModeIsRefusedNotSubstituted(t *testing.T) {
	for _, mode := range []LossType{LossDPO, LossAERO, LossIterDPO, "definitely-not-a-mode"} {
		t.Run(string(mode), func(t *testing.T) {
			if err := ValidateLossType(mode); err == nil {
				t.Fatalf("ValidateLossType(%q) = nil, want a refusal", mode)
			}

			tr, _ := newTestTrainer(t)
			cfg := DefaultTrainingConfig()
			cfg.LossType = mode
			if _, err := tr.StartJob(context.Background(), cfg); err == nil {
				t.Fatalf("StartJob accepted unimplemented mode %q", mode)
			}
			if tr.ActiveJob() != nil {
				t.Fatal("a refused job still occupied the trainer")
			}

			if _, err := GenerateTrainScript(cfg, "d.jsonl", "out"); err == nil {
				t.Fatalf("GenerateTrainScript(%q) returned a script instead of an error", mode)
			}
		})
	}
}

// The four advertised modes must each produce their OWN script.
//
// SAPO is the one the row named: it is advertised by /elite/training/modes with
// its own description, selectable in the panel, and was rewritten to GRPO by the
// handler. The generator has always known the difference -- LOSS_TYPE = "sapo"
// vs "grpo" in the emitted script -- so the substitution happened above it.
func TestEachAdvertisedModeGeneratesItsOwnScript(t *testing.T) {
	scripts := map[LossType]string{}
	for _, mode := range []LossType{LossSFT, LossSimPO, LossGRPO, LossSAPO} {
		cfg := DefaultTrainingConfig()
		cfg.LossType = mode
		s, err := GenerateTrainScript(cfg, "d.jsonl", "out")
		if err != nil {
			t.Fatalf("GenerateTrainScript(%q): %v", mode, err)
		}
		if s == "" {
			t.Fatalf("GenerateTrainScript(%q) produced an empty script", mode)
		}
		scripts[mode] = s
	}

	if scripts[LossSAPO] == scripts[LossGRPO] {
		t.Error("the sapo script is byte-identical to the grpo script")
	}
	if !strings.Contains(scripts[LossSAPO], `LOSS_TYPE = "sapo"`) {
		t.Error(`the sapo script does not set LOSS_TYPE = "sapo"`)
	}
	if !strings.Contains(scripts[LossGRPO], `LOSS_TYPE = "grpo"`) {
		t.Error(`the grpo script does not set LOSS_TYPE = "grpo"`)
	}
}
