// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"testing"
	"time"
)

func samplePlan() Plan {
	return Plan{Goal: "g", Tasks: []Task{
		{ID: "T1", Title: "one", Detail: "d", Criteria: []Criterion{{ID: "A", Text: "x"}}},
		{ID: "T2", Title: "two", Detail: "d", Criteria: []Criterion{{ID: "B", Text: "y"}}},
	}}
}

// The whole point: a finished task's code must be on disk before the run ends,
// so a crash, refresh, or closed tab cannot take it away.
func TestResultsSurviveReopeningTheStore(t *testing.T) {
	dir := t.TempDir()
	store, err := NewRunStore(dir)
	if err != nil {
		t.Fatalf("NewRunStore: %v", err)
	}
	run, createErr := store.Create("test-user", "conv-1", "build a thing", "ctx", "", samplePlan())
	if createErr != nil {
		t.Fatalf("RunStore.Create: %v", createErr)
	}
	store.AppendResult(run.ID, TaskResult{
		Task:   samplePlan().Tasks[0],
		Status: StatusVerified,
		Final:  "package main // the generated code",
	})
	store.Finish(run.ID, RunCompleted, "", nil, nil, nil)

	// Reopen: simulates a server restart.
	reopened, err := NewRunStore(dir)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	got, ok := reopened.Get(run.ID)
	if !ok {
		t.Fatal("run did not survive a restart")
	}
	if got.State != RunCompleted {
		t.Errorf("state = %q, want completed", got.State)
	}
	if len(got.Results) != 1 || got.Results[0].Final != "package main // the generated code" {
		t.Errorf("generated code did not survive: %+v", got.Results)
	}
}

// A task that finished before an interruption must still be recoverable even
// though the run never reached a terminal state cleanly.
func TestPartialResultsSurviveAnInterruptedRun(t *testing.T) {
	dir := t.TempDir()
	store, _ := NewRunStore(dir)
	run, createErr := store.Create("test-user", "conv-1", "g", "", "", samplePlan())
	if createErr != nil {
		t.Fatalf("RunStore.Create: %v", createErr)
	}
	store.AppendResult(run.ID, TaskResult{Task: samplePlan().Tasks[0], Status: StatusVerified, Final: "task one code"})
	// No Finish — the process dies here, and its heartbeat dies with it.
	// A fresh stamp means somebody still owns the run, so aging it is how this
	// test says "the owner is gone" instead of assuming it.
	store.mu.Lock()
	store.runs[run.ID].HeartbeatAt = time.Now().Add(-2 * heartbeatStale)
	store.persistLocked(store.runs[run.ID])
	store.mu.Unlock()
	//
	// And its heartbeat dies with it, which is what makes the record reclaimable.
	// A fresh stamp means somebody still owns the run, so the reopened store
	// leaves it alone; aging it is how this test says "the owner is gone" rather
	// than merely assuming it, which is the assumption that once marked a live
	// build failed from another process.
	store.mu.Lock()
	store.runs[run.ID].HeartbeatAt = time.Now().Add(-2 * heartbeatStale)
	store.persistLocked(store.runs[run.ID])
	store.mu.Unlock()

	reopened, err := NewRunStore(dir)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	got, ok := reopened.Get(run.ID)
	if !ok {
		t.Fatal("interrupted run vanished")
	}
	if len(got.Results) != 1 || got.Results[0].Final != "task one code" {
		t.Fatalf("completed task lost: %+v", got.Results)
	}
	// A run left "running" by a dead process must not show as running forever.
	if got.State != RunFailed {
		t.Errorf("state = %q, want failed for an interrupted run", got.State)
	}
	if got.Error == "" {
		t.Error("interrupted run carries no explanation")
	}
}

// Runs live until explicitly deleted.
func TestRunsPersistUntilDeleted(t *testing.T) {
	dir := t.TempDir()
	store, _ := NewRunStore(dir)
	a, createErr := store.Create("test-user", "conv-1", "first", "", "", samplePlan())
	if createErr != nil {
		t.Fatalf("RunStore.Create: %v", createErr)
	}
	b, createErr := store.Create("test-user", "conv-1", "second", "", "", samplePlan())
	if createErr != nil {
		t.Fatalf("RunStore.Create: %v", createErr)
	}
	store.Finish(a.ID, RunCompleted, "", nil, nil, nil)
	store.Finish(b.ID, RunCompleted, "", nil, nil, nil)

	if len(store.List()) != 2 {
		t.Fatalf("List = %d, want 2", len(store.List()))
	}
	if err := store.Delete(a.ID); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, ok := store.Get(a.ID); ok {
		t.Error("deleted run still present")
	}

	reopened, _ := NewRunStore(dir)
	if len(reopened.List()) != 1 {
		t.Errorf("after delete + restart, List = %d, want 1", len(reopened.List()))
	}
	if _, ok := reopened.Get(b.ID); !ok {
		t.Error("the run that was NOT deleted did not survive")
	}
	if err := store.Delete("run_missing"); err == nil {
		t.Error("deleting an unknown run reported success")
	}
}

// A client that attaches late must receive what already happened, then continue
// live — otherwise a refresh mid-run shows an empty card.
func TestSubscribeReplaysHistoryThenStreams(t *testing.T) {
	store, _ := NewRunStore(t.TempDir())
	run, createErr := store.Create("test-user", "conv-1", "g", "", "", samplePlan())
	if createErr != nil {
		t.Fatalf("RunStore.Create: %v", createErr)
	}
	store.AppendEvent(run.ID, Event{Kind: "task_start", TaskID: "T1"})
	store.AppendResult(run.ID, TaskResult{Task: samplePlan().Tasks[0], Status: StatusVerified, Final: "code"})

	history, ch, unsub, ok := store.Subscribe(run.ID)
	if !ok {
		t.Fatal("Subscribe failed")
	}
	defer unsub()

	if len(history.Events) != 1 {
		t.Errorf("history events = %d, want 1", len(history.Events))
	}
	if len(history.Results) != 1 {
		t.Errorf("history results = %d, want 1 — a reattaching client would not see completed work", len(history.Results))
	}

	store.AppendEvent(run.ID, Event{Kind: "coder", TaskID: "T2"})
	select {
	case e := <-ch:
		if e.Kind != "coder" {
			t.Errorf("streamed event = %q, want coder", e.Kind)
		}
	default:
		t.Error("no live event delivered after subscribing")
	}
}

// Subscribing to a run that already ended must not hang the caller.
func TestSubscribeToFinishedRunReturnsClosedChannel(t *testing.T) {
	store, _ := NewRunStore(t.TempDir())
	run, createErr := store.Create("test-user", "conv-1", "g", "", "", samplePlan())
	if createErr != nil {
		t.Fatalf("RunStore.Create: %v", createErr)
	}
	store.Finish(run.ID, RunCompleted, "", nil, nil, nil)

	_, ch, unsub, ok := store.Subscribe(run.ID)
	if !ok {
		t.Fatal("Subscribe failed for a finished run")
	}
	defer unsub()
	if _, open := <-ch; open {
		t.Error("channel for a finished run should be closed immediately")
	}
}

// Finish closes subscriber channels; unsubscribe must not close them again.
func TestUnsubscribeAfterFinishDoesNotPanic(t *testing.T) {
	store, _ := NewRunStore(t.TempDir())
	run, createErr := store.Create("test-user", "conv-1", "g", "", "", samplePlan())
	if createErr != nil {
		t.Fatalf("RunStore.Create: %v", createErr)
	}
	_, _, unsub, _ := store.Subscribe(run.ID)
	store.Finish(run.ID, RunCompleted, "", nil, nil, nil)
	unsub()
	unsub() // idempotent
}

// An abandoned subscriber must never stall the run.
func TestSlowSubscriberDoesNotBlockTheRun(t *testing.T) {
	store, _ := NewRunStore(t.TempDir())
	run, createErr := store.Create("test-user", "conv-1", "g", "", "", samplePlan())
	if createErr != nil {
		t.Fatalf("RunStore.Create: %v", createErr)
	}
	_, _, unsub, _ := store.Subscribe(run.ID)
	defer unsub()

	// Far more events than the channel buffer; must not deadlock.
	for i := 0; i < 1000; i++ {
		store.AppendEvent(run.ID, Event{Kind: "coder", TaskID: "T1"})
	}
}
