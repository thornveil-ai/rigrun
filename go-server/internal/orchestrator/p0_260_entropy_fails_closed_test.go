// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// FINISH.md P0-260 -- THE SITE THAT ARGUED FOR ITS OWN FALLBACK.
//
// newRunID was the one site in the sweep that stated a case in a comment:
//
//	"A time-based fallback is still unique enough for a per-user store and
//	 beats failing to start a build the user asked for."
//
// Half of it holds. A run id is NOT a capability: ownedBuild
// (internal/server/orchestrator_runs.go) refuses any build whose UserID is not
// the caller's, so guessing an id grants nothing. Unguessability is genuinely
// not the property at stake, and a blanket "all ids must be unguessable" change
// would have been applied here for a reason that is false.
//
// The load-bearing half does not hold, and it is measurable rather than
// arguable: "unique enough" is wrong on Windows, and the loss is a build
// record, not a guess. TestTheTimeFallbackWasNotEvenUnique measures it and
// TestACollidingRunIDOverwritesALiveBuild demonstrates the consequence on a
// real store.

var errNoEntropy = errors.New("simulated entropy source failure")

// TestNewRunIDRefusesWhenEntropyFails is the direct assertion.
func TestNewRunIDRefusesWhenEntropyFails(t *testing.T) {
	orig := randRead
	t.Cleanup(func() { randRead = orig })
	randRead = func(b []byte) (int, error) { return 0, errNoEntropy }

	first, err1 := newRunID()
	second, err2 := newRunID()

	if err1 == nil || err2 == nil {
		t.Fatalf("entropy failed and newRunID still answered: %q then %q", first, second)
	}
	if first != "" || second != "" {
		t.Fatalf("ids returned alongside errors: %q, %q", first, second)
	}
	if !errors.Is(err1, errNoEntropy) {
		t.Errorf("error does not wrap the underlying failure: %v", err1)
	}
}

// TestRunStoreCreateRefusesWhenEntropyFails drives the exported entry point.
// The store must not register a run it could not name, because the map key and
// the on-disk file name are both the id.
func TestRunStoreCreateRefusesWhenEntropyFails(t *testing.T) {
	store, err := NewRunStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewRunStore: %v", err)
	}

	orig := randRead
	t.Cleanup(func() { randRead = orig })
	randRead = func(b []byte) (int, error) { return 0, errNoEntropy }

	run, err := store.Create("user-1", "conv-1", "goal", "", "", Plan{})
	if err == nil {
		t.Fatalf("RunStore.Create succeeded with no entropy and returned run id %q", run.ID)
	}
	if run != nil {
		t.Errorf("Create returned a non-nil run alongside its error")
	}
	if n := len(store.List()); n != 0 {
		t.Fatalf("the store holds %d run(s) after a refused Create; it must hold none", n)
	}
}

// TestTheTimeFallbackWasNotEvenUnique is the measurement that refutes the
// removed comment on its own terms. It is a test and not a note so the claim
// expires loudly if the platform changes.
func TestTheTimeFallbackWasNotEvenUnique(t *testing.T) {
	const n = 20000
	seen := make(map[int64]struct{}, n)
	for i := 0; i < n; i++ {
		seen[time.Now().UnixNano()] = struct{}{}
	}

	if len(seen) == n {
		t.Skipf("time.Now().UnixNano() gave %d distinct values in %d calls here, so the removed "+
			"fallback would not have collided on THIS platform. It was still predictable, and the "+
			"fix stands -- but do not carry the collision argument to a platform it was not "+
			"measured on.", len(seen), n)
	}
	t.Logf("time.Now().UnixNano(): %d distinct values in %d consecutive calls. "+
		"\"Unique enough for a per-user store\" was false by a factor of %d.",
		len(seen), n, n/max(len(seen), 1))
}

// TestACollidingRunIDOverwritesALiveBuild is the consequence, demonstrated on a
// real RunStore rather than argued. It does not need the fallback restored: it
// creates two runs, forces the second to carry the first's id the way the
// fallback would have, and shows that the first build's record is gone.
//
// This is why "beats failing to start a build" was backwards. Under exactly the
// conditions that triggered the fallback, it destroyed a build that was already
// running.
func TestACollidingRunIDOverwritesALiveBuild(t *testing.T) {
	dir := t.TempDir()
	store, err := NewRunStore(dir)
	if err != nil {
		t.Fatalf("NewRunStore: %v", err)
	}

	first, err := store.Create("user-1", "conv-1", "the build already running", "", "", Plan{})
	if err != nil {
		t.Fatalf("first Create: %v", err)
	}
	firstID := first.ID
	store.AppendEvent(firstID, Event{Kind: "coder", Message: "work the user cares about"})

	// What the fallback did: hand the next run the same id.
	second := &StoredRun{
		ID:        firstID,
		UserID:    "user-1",
		Goal:      "the build started one tick later",
		State:     RunRunning,
		StartedAt: time.Now(),
		Results:   []TaskResult{},
		Events:    []Event{},
	}
	store.mu.Lock()
	store.runs[second.ID] = second
	store.persistLocked(second)
	store.mu.Unlock()

	got, ok := store.Get(firstID)
	if !ok {
		t.Fatalf("run %q vanished entirely", firstID)
	}
	if got.Goal != "the build started one tick later" {
		t.Fatalf("expected the second run to have displaced the first; got goal %q", got.Goal)
	}
	if len(got.Events) != 0 {
		t.Fatalf("expected the first run's events to be gone; %d survived", len(got.Events))
	}

	onDisk, err := os.ReadFile(filepath.Join(dir, firstID+".json"))
	if err != nil {
		t.Fatalf("reading the persisted run: %v", err)
	}
	if strings.Contains(string(onDisk), "work the user cares about") {
		t.Fatal("the first run's event survived on disk; the demonstration is wrong")
	}
	t.Logf("two runs sharing one id resolve to one map entry and one file (%s.json); "+
		"the first build's goal and events are unrecoverable", firstID)
}

// TestNewRunIDStillWorksNormally pins the success path.
func TestNewRunIDStillWorksNormally(t *testing.T) {
	a, err := newRunID()
	if err != nil {
		t.Fatalf("newRunID failed with a working entropy source: %v", err)
	}
	b, err := newRunID()
	if err != nil {
		t.Fatalf("second newRunID failed: %v", err)
	}
	if a == b {
		t.Fatalf("two calls returned the same id %q", a)
	}
	if !strings.HasPrefix(a, "run_") || len(a) != 20 {
		t.Fatalf("newRunID returned %q; want a \"run_\" prefix and 20 characters", a)
	}
}
