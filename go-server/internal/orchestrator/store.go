// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"github.com/thornveil-ai/rigrun/internal/envutil"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Durable run storage.
//
// A build costs minutes of GPU time and produces code the engineer wants. Tying
// that to the lifetime of an HTTP response or a browser tab means a refresh, an
// accidental close, or a five-minute write timeout destroys work that was
// already finished — which is exactly what happened twice in testing: the
// server completed a run in 251s, returned 200, and the user saw nothing
// because the page had reloaded.
//
// So runs are first-class records. They are created before execution starts,
// updated as each task completes, and kept until the user deletes them.

// RunState is the lifecycle of a stored run.
type RunState string

const (
	RunRunning   RunState = "running"
	RunCompleted RunState = "completed"
	RunFailed    RunState = "failed"
	RunCancelled RunState = "cancelled"
)

// Terminal reports whether no further updates are expected.
func (s RunState) Terminal() bool { return s != RunRunning }

// StoredRun is a build run as persisted.
type StoredRun struct {
	ID   string `json:"id"`
	Goal string `json:"goal"`
	// UserID is who asked for this build.
	//
	// P0-79: there was no such field, and the five build handlers never called
	// getUserID at all -- so any principal could read, resume, cancel or delete
	// any build, including every generated file and the FULL REPOSITORY
	// BASELINE the build was made against. A build record holds the contents of
	// somebody's project; an object like that has an owner or it is public, and
	// this one was not documented as public.
	//
	// Empty on records written before this field existed. The handlers treat
	// that as unowned and refuse it rather than granting it to everyone -- see
	// ownedBuild.
	UserID string `json:"user_id,omitempty"`
	// ConversationID ties a build to the conversation that asked for it.
	//
	// A build is not a free-floating object with its own place in the app — it
	// renders inline in the transcript that produced it, and you return to it by
	// opening that conversation. Without this the card can only ever be global
	// chrome floating above the composer.
	ConversationID string `json:"conversation_id,omitempty"`
	Context        string `json:"context,omitempty"`
	// RepoRoot is the existing project this build changed, if any.
	//
	// Recorded because the results hold only what CHANGED. Running those files
	// on their own is meaningless — a two-line edit to one handler, materialised
	// by itself, is not a project — so anything that later builds or tests this
	// run has to be able to put the repository back underneath them.
	RepoRoot  string    `json:"repo_root,omitempty"`
	State     RunState  `json:"state"`
	Plan      Plan      `json:"plan"`
	StartedAt time.Time `json:"started_at"`
	// EndedAt is nil while the run is in flight.
	//
	// P0-982: it used to be a non-pointer time.Time tagged `,omitempty`,
	// which does not omit -- encoding/json has no empty value for a struct.
	// So a RUNNING build shipped "ended_at":"0001-01-01T00:00:00Z", and
	// build-message-card.tsx, which reads `ended_at ? ... : Date.now()`,
	// took the year-1 timestamp as a real end and computed an elapsed time
	// of roughly MINUS 2022 YEARS. The card rendered "running - 0/5
	// verified - 0/0 tested - " with a dangling separator and no timer,
	// for the entire duration of every build.
	//
	// A pointer without `,omitempty` is the honest shape: the key is always
	// present, and "has not ended" is spelled null.
	EndedAt *time.Time `json:"ended_at"`
	// HeartbeatAt is refreshed while a run is in flight, so a process reading
	// this file can tell a live run from an abandoned one.
	//
	// Without it the loader could only guess, and it wrote its guess to disk:
	// any second server starting against the same store marked every "running"
	// record FAILED — including a build that was, at that moment, executing
	// happily in another process — and persisted that. The live run corrected
	// the file on its next write, so the damage was transient and completely
	// invisible, which is the worst combination available.
	//
	// A timestamp cannot be argued with. Stale means abandoned; fresh means
	// somebody else owns this and a reader should keep its hands off.
	HeartbeatAt time.Time `json:"heartbeat_at"`

	// Results accumulate as tasks finish, so a run interrupted at any point
	// still has everything completed before the interruption.
	Results []TaskResult `json:"results"`
	// Usage is what the run spent per role — the only record of what a build
	// cost. Written as each task completes, not only at the end, so a run that
	// is interrupted still reports what it spent.
	Usage []RoleUsage `json:"usage,omitempty"`
	// Suite is the assembled project's own test result. Nil means no suite was
	// observed, which is not green — see SuiteState.
	Suite *SuiteState `json:"suite,omitempty"`
	// Acceptance is the end-to-end check against the user's own words. Nil means
	// it was not attempted.
	Acceptance *Acceptance `json:"acceptance,omitempty"`
	// QA is the interface pass over the project this build changed.
	//
	// FINISH.md P4-1. Nil means the build predates this field. Once a build
	// finishes this is written immediately as pending and updated in place, so
	// a run with something still owed never looks like a run with nothing to
	// report — the same reason Suite and Acceptance distinguish "did not run"
	// from "passed".
	QA *QAPass `json:"qa,omitempty"`
	// Events is the progress log, replayed to a client that attaches late so it
	// sees the history rather than joining blind mid-run.
	Events []Event `json:"events"`
	Error  string  `json:"error,omitempty"`
}

// Verified reports whether the run finished with every task verified.
func (r *StoredRun) Verified() bool {
	if r.State != RunCompleted || len(r.Results) == 0 {
		return false
	}
	for _, t := range r.Results {
		if t.Status != StatusVerified {
			return false
		}
	}
	// Same rule as RunResult.Verified: the tasks each cleared review against the
	// project as it stood when they ran, and the suite is the only thing that
	// judged the assembled result.
	if r.Suite != nil && r.Suite.Ran && !r.Suite.OK {
		return false
	}
	// And the only check that read the request rather than the architect's
	// reading of it.
	if r.Acceptance != nil && r.Acceptance.Ran && !r.Acceptance.OK {
		return false
	}
	return true
}

// RunStore persists runs to disk and keeps them in memory for live subscribers.
type RunStore struct {
	mu   sync.RWMutex
	dir  string
	runs map[string]*StoredRun
	// subs are live listeners per run, used to stream to attached clients.
	subs map[string][]chan Event
}

// NewRunStore opens (and creates) the store directory and loads existing runs.
//
// Load failures for individual files are skipped rather than fatal: one corrupt
// record must not make every past run inaccessible.
func NewRunStore(dir string) (*RunStore, error) {
	if strings.TrimSpace(dir) == "" {
		d, err := envutil.DataPath("builds")
		if err != nil {
			return nil, fmt.Errorf("resolve build store dir: %w", err)
		}
		dir = d
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create build store %s: %w", dir, err)
	}
	s := &RunStore{
		dir:  dir,
		runs: make(map[string]*StoredRun),
		subs: make(map[string][]chan Event),
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, fmt.Errorf("read build store: %w", err)
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			continue
		}
		var run StoredRun
		if err := json.Unmarshal(data, &run); err != nil || run.ID == "" {
			continue
		}
		// A run recorded as running is either abandoned or owned by somebody
		// else, and the heartbeat is the only thing that can tell them apart.
		//
		// The old code assumed the first — "the process that owned it is gone" —
		// which is unknowable from a file, and it wrote that assumption to disk.
		// Starting a second server against the same store therefore marked a
		// build actively executing in another process as FAILED, persisted it,
		// and went on showing it as failed for the rest of that server's life,
		// because runs are loaded once and served from memory.
		//
		// A stale heartbeat still means abandoned: a crashed run must not spin
		// forever on every future launch. A fresh one is left exactly as it is
		// and NOT re-persisted — a reader that writes is how the two views
		// diverged in the first place.
		if run.State == RunRunning && !runIsLive(run) {
			run.State = RunFailed
			if run.Error == "" {
				run.Error = "interrupted — the server stopped while this build was running"
			}
			if run.EndedAt == nil {
				now := time.Now()
				run.EndedAt = &now
			}
			s.persistLocked(&run)
		}
		s.runs[run.ID] = &run
	}
	return s, nil
}

// newRunID mints a build id, or refuses.
//
// P0-260. The comment this replaced argued FOR the fallback:
//
//	"A time-based fallback is still unique enough for a per-user store and
//	 beats failing to start a build the user asked for."
//
// Half of that argument is right and the load-bearing half is MEASURABLY WRONG.
//
// Right: a run id is not a capability. ownedBuild (orchestrator_runs.go:75)
// gates every build endpoint on run.UserID == getUserID(r), so guessing an id
// grants nothing. Unguessability genuinely is not the property at stake here,
// which is why this row's fallback deserved the argument it got.
//
// Wrong: "unique enough". time.Now().UnixNano() is NOT nanosecond-resolution on
// Windows, which is the platform this product ships on. Measured on the
// development box (Windows 11, Go 1.24): the wall clock advances in steps of
// 0.500 ms, and 200,000 consecutive time.Now().UnixNano() calls returned FIVE
// distinct values -- 199,995 duplicates, with a run of 43,811 identical values
// in a row. So the fallback is a collision generator, not a unique one.
//
// And a collision here is not cosmetic. persistLocked writes
// <dir>/<id>.json, so two runs minted in the same 0.5 ms window resolve to one
// file and one map key: the second build silently OVERWRITES the first build's
// record, including a running build's events and results. The fallback
// therefore does not "beat failing to start a build" -- under exactly the
// conditions that trigger it, it destroys a build that was already running.
//
// Refusing is also the honest availability answer: if crypto/rand cannot
// answer, the machine is not in a state where starting a build is the pressing
// problem, and the caller (createBuild) already returns an error to the user.
func newRunID() (string, error) {
	var b [8]byte
	if _, err := randRead(b[:]); err != nil {
		return "", fmt.Errorf("cannot mint a build id: the system entropy source failed: %w", err)
	}
	return "run_" + hex.EncodeToString(b[:]), nil
}

// randRead is crypto/rand.Read behind a seam, so the entropy-failure branch
// above is REACHABLE from a test rather than only assertable by reading the
// source. Unexported and never reassigned outside _test.go.
var randRead = rand.Read

// Create records a new run in the running state and returns it.
//
// P0-79: userID is a required positional argument, not an option. A build
// record carries the user's repository, so a caller that has not decided who
// owns it has not finished thinking about the call.
func (s *RunStore) Create(userID, conversationID, goal, context, repoRoot string, plan Plan) (*StoredRun, error) {
	id, err := newRunID()
	if err != nil {
		return nil, err
	}
	run := &StoredRun{
		ID:             id,
		UserID:         userID,
		ConversationID: conversationID,
		Goal:           goal,
		Context:        context,
		RepoRoot:       repoRoot,
		State:          RunRunning,
		Plan:           plan,
		StartedAt:      time.Now(),
		HeartbeatAt:    time.Now(),
		Results:        []TaskResult{},
		Events:         []Event{},
	}
	s.mu.Lock()
	s.runs[run.ID] = run
	s.persistLocked(run)
	s.mu.Unlock()
	return run, nil
}

// AppendEvent records progress and fans it out to attached clients.
func (s *RunStore) AppendEvent(id string, e Event) {
	s.mu.Lock()
	run, ok := s.runs[id]
	if !ok {
		s.mu.Unlock()
		return
	}
	// Token deltas are live-only. Appending them would grow the run record
	// without bound and put a full generation transcript into every persist.
	if e.Kind != EventToken {
		run.Events = append(run.Events, e)
	}
	// Events are frequent and individually cheap to lose; the durable record
	// that matters is Results, persisted on every task completion. Persisting
	// on each event would mean a disk write every few seconds per run.
	subs := append([]chan Event(nil), s.subs[id]...)
	s.mu.Unlock()

	for _, ch := range subs {
		// Non-blocking: a slow or abandoned subscriber must never stall the run.
		select {
		case ch <- e:
		default:
		}
	}
}

// AppendResult records a finished task and persists immediately.
//
// This is the write that makes a run recoverable — after it returns, that
// task's code survives a crash, a refresh, or a closed tab.
func (s *RunStore) AppendResult(id string, res TaskResult) {
	s.mu.Lock()
	defer s.mu.Unlock()
	run, ok := s.runs[id]
	if !ok {
		return
	}
	run.Results = append(run.Results, res)
	s.persistLocked(run)
}

// Finish marks a run terminal and persists it, recording what it spent.
//
// Usage arrives here rather than accumulating alongside Results because it is
// only complete once the last call has returned, and a half-written cost is
// worse than none — it reads as authoritative while under-reporting.
func (s *RunStore) Finish(id string, state RunState, errMsg string, usage []RoleUsage, suite *SuiteState, acceptance *Acceptance) {
	s.mu.Lock()
	defer s.mu.Unlock()
	run, ok := s.runs[id]
	if !ok {
		return
	}
	run.State = state
	run.Error = errMsg
	run.Usage = usage
	run.Suite = suite
	run.Acceptance = acceptance
	now := time.Now()
	run.EndedAt = &now
	s.persistLocked(run)

	// Close live subscribers so attached streams end cleanly rather than
	// hanging until their own timeout.
	for _, ch := range s.subs[id] {
		close(ch)
	}
	delete(s.subs, id)
}

// Get returns a copy of a stored run.
func (s *RunStore) Get(id string) (StoredRun, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	run, ok := s.runs[id]
	if !ok {
		return StoredRun{}, false
	}
	// Normalised on the way out, where the JSON contract is owed. Doing it here
	// rather than at every call site means a new endpoint cannot forget.
	out := *run
	EnsureLists(&out)
	return out, true
}

// List returns all runs, newest first.
// ListFor returns the runs owned by userID, newest first.
//
// P0-79: List() with no scope is what made GET /v1/orchestrator/builds return
// every build on the box to every caller. It is kept for the callers that
// legitimately need the whole store (the loader, admin tooling), and the HTTP
// handler uses this instead.
func (s *RunStore) ListFor(userID string) []StoredRun {
	all := s.List()
	out := make([]StoredRun, 0, len(all))
	for _, r := range all {
		if r.UserID == userID {
			out = append(out, r)
		}
	}
	return out
}

func (s *RunStore) List() []StoredRun {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]StoredRun, 0, len(s.runs))
	for _, r := range s.runs {
		one := *r
		EnsureLists(&one)
		out = append(out, one)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].StartedAt.After(out[j].StartedAt) })
	return out
}

// Delete removes a run permanently. Runs live until this is called.
func (s *RunStore) Delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.runs[id]; !ok {
		return fmt.Errorf("no such build %q", id)
	}
	delete(s.runs, id)
	for _, ch := range s.subs[id] {
		close(ch)
	}
	delete(s.subs, id)

	if err := os.Remove(s.runPath(id)); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("delete build %s: %w", id, err)
	}
	return nil
}

// Subscribe attaches to a live run. The returned history lets a late or
// reconnecting client render everything that already happened before it
// starts receiving new events.
//
// The unsubscribe function must be called or the channel leaks.
func (s *RunStore) Subscribe(id string) (history StoredRun, ch <-chan Event, unsubscribe func(), ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	run, exists := s.runs[id]
	if !exists {
		return StoredRun{}, nil, func() {}, false
	}
	snapshot := *run
	if run.State.Terminal() {
		// Nothing more is coming. Hand back a closed channel so the caller's
		// range loop finishes immediately instead of blocking forever.
		closed := make(chan Event)
		close(closed)
		return snapshot, closed, func() {}, true
	}

	// Buffered so a burst of events does not drop while the client renders.
	sub := make(chan Event, 256)
	s.subs[id] = append(s.subs[id], sub)

	var once sync.Once
	unsub := func() {
		once.Do(func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			subs := s.subs[id]
			for i, c := range subs {
				if c == sub {
					s.subs[id] = append(subs[:i], subs[i+1:]...)
					// Do NOT close here: Finish may close it concurrently, and
					// a double close panics. Dropping the reference is enough;
					// the sender already skips full channels.
					break
				}
			}
		})
	}
	return snapshot, sub, unsub, true
}

func (s *RunStore) runPath(id string) string {
	return filepath.Join(s.dir, id+".json")
}

// persistLocked writes a run to disk. Caller must hold the write lock.
//
// Writes go to a temp file and are renamed, so a crash mid-write leaves the
// previous good record rather than a truncated one.
func (s *RunStore) persistLocked(run *StoredRun) {
	data, err := json.MarshalIndent(run, "", "  ")
	if err != nil {
		return
	}
	tmp := s.runPath(run.ID) + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return
	}
	_ = os.Rename(tmp, s.runPath(run.ID))
}

// SetUsage records what a run has spent so far and persists it.
//
// Called as tasks complete rather than only at the end: a run interrupted by a
// crash, a deploy, or a killed process otherwise reports zero cost, which is
// both wrong and most misleading in the case where the number matters.
func (s *RunStore) SetUsage(id string, usage []RoleUsage) {
	if len(usage) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	run, ok := s.runs[id]
	if !ok {
		return
	}
	run.Usage = usage
	s.persistLocked(run)
}

// SetQA writes the interface pass onto a finished build.
//
// Separate from Finish because the pass outlives it. A QA run drives a browser
// through every screen and then makes a vision call per screenshot; holding the
// build open for that would mean an engineer waits twenty minutes to see code
// that was ready in three. So the build finishes, its record says a QA pass is
// pending, and this lands on the same record when the pass is done.
//
// Deliberately still writes after Finish has closed the subscribers. Nothing
// streams from here — a reader re-reads the build — and the alternative,
// dropping the result because the stream ended, is how a completed pass would
// turn into a build that silently never had one.
func (s *RunStore) SetQA(id string, qa *QAPass) {
	if qa == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	run, ok := s.runs[id]
	if !ok {
		return
	}
	run.QA = qa
	s.persistLocked(run)
}

// heartbeatInterval is how often a live run stamps the record it owns.
//
// Thirty seconds against a three-minute staleness window, so a run has to miss
// five stamps before anything treats it as abandoned. The margin matters: a
// single coder generation can occupy the process for minutes, and a window tight
// enough to trip on one of those would reintroduce the bug it exists to fix.
const heartbeatInterval = 30 * time.Second

// heartbeatStale is how long without a stamp before a run counts as abandoned.
const heartbeatStale = 3 * time.Minute

// runIsLive reports whether some process is still stamping this record.
//
// A record with no heartbeat at all predates the field. Those are treated as
// abandoned, which is what the loader always did and is right for them: they
// were written by a build that finished, one way or another, before this
// mechanism existed.
func runIsLive(run StoredRun) bool {
	if run.HeartbeatAt.IsZero() {
		return false
	}
	return time.Since(run.HeartbeatAt) < heartbeatStale
}

// Heartbeat stamps a running record so other processes can see it is owned.
//
// Silently does nothing for a run that has already finished: a finished run has
// an owner that stopped caring, and stamping it would make it look live to the
// next loader.
func (s *RunStore) Heartbeat(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	run, ok := s.runs[id]
	if !ok || run.State != RunRunning {
		return
	}
	run.HeartbeatAt = time.Now()
	s.persistLocked(run)
}

// KeepAlive stamps a run every heartbeatInterval until the context is done.
//
// Started alongside the goroutine that executes the run and cancelled with it,
// so the stamp stops the moment the work does — including on a panic, where the
// deferred cancel is what makes the record go stale rather than lying about
// being alive forever.
func (s *RunStore) KeepAlive(ctx context.Context, id string) {
	go func() {
		t := time.NewTicker(heartbeatInterval)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				s.Heartbeat(id)
			}
		}
	}()
}
