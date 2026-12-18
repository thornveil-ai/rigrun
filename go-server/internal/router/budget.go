// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package router

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// DAILY BUDGET ENFORCEMENT
//
// P1-3. DailyBudgetCents used to live in an in-memory map that only the
// GET /api/v1/routing/config handler read. Nothing debited it, nothing
// consulted it before spending, and it was lost on restart -- a number the
// user could type into Settings that had no effect on anything.
//
// BudgetTracker is the thing that makes it real: it accumulates actual spend
// per calendar day, it survives a restart (spend is persisted, so restarting
// the server is not a way to get more budget), and it REFUSES rather than
// silently downgrading when the limit is reached. A refusal that quietly
// picks a cheaper model and reports success is the same defect wearing a
// different hat.

// ErrDailyBudgetExceeded is returned when a paid request would push today's
// spend past the configured daily limit. Callers must surface this to the
// user; they must not substitute a cheaper tier and report success.
var ErrDailyBudgetExceeded = errors.New("daily cloud budget exceeded")

// ErrSessionBudgetExceeded is the same refusal for the per-session limit.
//
// P1-33: the Settings -> Routing panel has always had a "Session Budget"
// input, and RouterOptionsV2.SessionBudgetCents has always been honoured by
// budgetAllows. Nothing in between ever populated it, so the control was inert
// end to end -- typed, "saved", and consulted by nothing.
var ErrSessionBudgetExceeded = errors.New("session cloud budget exceeded")

// Budget scopes.
const (
	// BudgetScopeDaily resets at the local calendar day boundary and survives
	// a restart.
	BudgetScopeDaily = "daily"
	// BudgetScopeSession covers this server process and is deliberately NOT
	// persisted: a session ends when the process does, and a session limit
	// that outlived its session would just be a second daily budget under a
	// misleading name.
	BudgetScopeSession = "session"
)

// BudgetExceededError carries the numbers behind a budget refusal so a handler
// can tell the user how much was spent against what limit.
type BudgetExceededError struct {
	// Scope is BudgetScopeDaily or BudgetScopeSession: which limit was hit.
	// Empty is treated as daily, so an error built by older code still reads
	// correctly.
	Scope          string
	LimitCents     float64
	SpentCents     float64
	EstimatedCents float64
	Day            string
}

// Error implements error.
func (e *BudgetExceededError) Error() string {
	if e.Scope == BudgetScopeSession {
		return fmt.Sprintf(
			"session cloud budget exceeded: %.2f cents spent of %.2f cents this session, this request adds ~%.2f cents",
			e.SpentCents, e.LimitCents, e.EstimatedCents,
		)
	}
	return fmt.Sprintf(
		"daily cloud budget exceeded: %.2f cents spent of %.2f cents on %s, this request adds ~%.2f cents",
		e.SpentCents, e.LimitCents, e.Day, e.EstimatedCents,
	)
}

// Unwrap lets errors.Is match the sentinel for the limit that was actually
// hit. A session refusal that unwrapped to ErrDailyBudgetExceeded would point
// the user at the wrong input.
func (e *BudgetExceededError) Unwrap() error {
	if e.Scope == BudgetScopeSession {
		return ErrSessionBudgetExceeded
	}
	return ErrDailyBudgetExceeded
}

// budgetState is the on-disk shape. Kept deliberately small.
type budgetState struct {
	Day        string  `json:"day"`
	SpentCents float64 `json:"spent_cents"`
}

// BudgetTracker accumulates cloud spend against a per-calendar-day limit.
//
// A limit of 0 means unlimited, matching the Settings UI ("Use 0 for
// unlimited"). Local and cache tiers are free and are never debited.
//
// Safe for concurrent use.
type BudgetTracker struct {
	mu          sync.Mutex
	limitCents  float64
	spentCents  float64
	day         string
	persistPath string
	nowFunc     func() time.Time

	// P1-33: the session limit, and spend against it since this process
	// started. Never loaded from and never written to persistPath -- see
	// BudgetScopeSession.
	sessionLimitCents float64
	sessionSpentCents float64
}

// NewBudgetTracker creates a tracker with the given daily limit in cents.
//
// persistPath, when non-empty, is a JSON file holding the current day's
// spend. It is loaded at construction and rewritten on every debit, so a
// process restart does not reset the day's spend. An unreadable or corrupt
// file is treated as "no spend recorded yet" -- the file is a cache of a
// running total, not an authorization record, so failing closed on a parse
// error would lock out a user over a truncated write.
func NewBudgetTracker(limitCents float64, persistPath string) *BudgetTracker {
	bt := &BudgetTracker{
		limitCents:  limitCents,
		persistPath: persistPath,
		nowFunc:     time.Now,
	}
	bt.day = bt.today()
	bt.load()
	return bt
}

// SetNowFunc injects a clock. Test-only; production uses time.Now.
func (bt *BudgetTracker) SetNowFunc(fn func() time.Time) {
	bt.mu.Lock()
	defer bt.mu.Unlock()
	bt.nowFunc = fn
	bt.day = bt.nowFunc().Format("2006-01-02")
}

// today returns the current local calendar day as YYYY-MM-DD.
// Caller need not hold the lock for the initial construction call.
func (bt *BudgetTracker) today() string {
	fn := bt.nowFunc
	if fn == nil {
		fn = time.Now
	}
	return fn().Format("2006-01-02")
}

// rollover resets the running total when the calendar day has changed.
// Caller must hold bt.mu.
func (bt *BudgetTracker) rollover() {
	d := bt.nowFunc().Format("2006-01-02")
	if d != bt.day {
		bt.day = d
		bt.spentCents = 0
	}
}

// SetLimitCents updates the daily limit. 0 means unlimited.
func (bt *BudgetTracker) SetLimitCents(cents float64) {
	bt.mu.Lock()
	defer bt.mu.Unlock()
	if cents < 0 {
		cents = 0
	}
	bt.limitCents = cents
}

// LimitCents returns the configured daily limit in cents (0 = unlimited).
func (bt *BudgetTracker) LimitCents() float64 {
	bt.mu.Lock()
	defer bt.mu.Unlock()
	return bt.limitCents
}

// SetSessionLimitCents updates the per-session limit. 0 means unlimited.
func (bt *BudgetTracker) SetSessionLimitCents(cents float64) {
	bt.mu.Lock()
	defer bt.mu.Unlock()
	if cents < 0 {
		cents = 0
	}
	bt.sessionLimitCents = cents
}

// SessionLimitCents returns the configured session limit in cents
// (0 = unlimited).
func (bt *BudgetTracker) SessionLimitCents() float64 {
	bt.mu.Lock()
	defer bt.mu.Unlock()
	return bt.sessionLimitCents
}

// SpentSessionCents returns the spend recorded since this process started.
func (bt *BudgetTracker) SpentSessionCents() float64 {
	bt.mu.Lock()
	defer bt.mu.Unlock()
	return bt.sessionSpentCents
}

// SpentTodayCents returns the spend recorded for the current calendar day.
func (bt *BudgetTracker) SpentTodayCents() float64 {
	bt.mu.Lock()
	defer bt.mu.Unlock()
	bt.rollover()
	return bt.spentCents
}

// RemainingCents returns how much of today's limit is left. When the limit is
// unlimited the second return value is false and the first is meaningless.
func (bt *BudgetTracker) RemainingCents() (float64, bool) {
	bt.mu.Lock()
	defer bt.mu.Unlock()
	bt.rollover()
	if bt.limitCents <= 0 {
		return 0, false
	}
	r := bt.limitCents - bt.spentCents
	if r < 0 {
		r = 0
	}
	return r, true
}

// Record debits actual spend against today's total and persists it.
// Negative or zero amounts are ignored.
func (bt *BudgetTracker) Record(cents float64) {
	if cents <= 0 {
		return
	}
	bt.mu.Lock()
	bt.rollover()
	bt.spentCents += cents
	// The session total does not roll over with the calendar day: it is scoped
	// to the process, not the date.
	bt.sessionSpentCents += cents
	snapshot := budgetState{Day: bt.day, SpentCents: bt.spentCents}
	path := bt.persistPath
	bt.mu.Unlock()

	if path != "" {
		persistBudget(path, snapshot)
	}
}

// Check reports whether a request estimated to cost estimatedCents may
// proceed. It returns nil when the request is within BOTH the daily and the
// session limit, and a *BudgetExceededError naming the limit that was hit
// otherwise. An unlimited limit (0) never refuses.
//
// The daily limit is checked first, so when both are exhausted the user is
// told about the one that resets on its own.
func (bt *BudgetTracker) Check(estimatedCents float64) error {
	bt.mu.Lock()
	defer bt.mu.Unlock()
	bt.rollover()

	if bt.limitCents > 0 && bt.spentCents+estimatedCents > bt.limitCents {
		return &BudgetExceededError{
			Scope:          BudgetScopeDaily,
			LimitCents:     bt.limitCents,
			SpentCents:     bt.spentCents,
			EstimatedCents: estimatedCents,
			Day:            bt.day,
		}
	}
	if bt.sessionLimitCents > 0 && bt.sessionSpentCents+estimatedCents > bt.sessionLimitCents {
		return &BudgetExceededError{
			Scope:          BudgetScopeSession,
			LimitCents:     bt.sessionLimitCents,
			SpentCents:     bt.sessionSpentCents,
			EstimatedCents: estimatedCents,
			Day:            bt.day,
		}
	}
	return nil
}

// load reads persisted spend for the current day, if any.
func (bt *BudgetTracker) load() {
	if bt.persistPath == "" {
		return
	}
	data, err := os.ReadFile(bt.persistPath)
	if err != nil {
		return
	}
	var st budgetState
	if err := json.Unmarshal(data, &st); err != nil {
		return
	}
	// Spend from a previous day does not carry over.
	if st.Day != bt.day {
		return
	}
	if st.SpentCents > 0 {
		bt.spentCents = st.SpentCents
	}
}

// persistBudget writes the running total atomically (temp file + rename) so a
// crash mid-write cannot leave a truncated file that reads as zero spend.
func persistBudget(path string, st budgetState) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return
	}
	data, err := json.Marshal(st)
	if err != nil {
		return
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
	}
}
