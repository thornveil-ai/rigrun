// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package router

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// P1-3 unit coverage for the pieces the HTTP tests cannot reach: the day
// boundary and restart persistence.

func TestBudgetTracker_UnlimitedAllowsEverything(t *testing.T) {
	bt := NewBudgetTracker(0, "")
	bt.Record(10_000)
	if err := bt.Check(1_000_000); err != nil {
		t.Errorf("a 0 (unlimited) budget refused a request: %v", err)
	}
}

func TestBudgetTracker_RefusesPastTheLimit(t *testing.T) {
	bt := NewBudgetTracker(100, "")

	if err := bt.Check(99); err != nil {
		t.Fatalf("99 cents against a 100 cent limit was refused: %v", err)
	}
	bt.Record(95)
	err := bt.Check(10)
	if err == nil {
		t.Fatal("95 + 10 cents passed a 100 cent limit")
	}
	if !errors.Is(err, ErrDailyBudgetExceeded) {
		t.Errorf("error %v does not unwrap to ErrDailyBudgetExceeded", err)
	}

	var be *BudgetExceededError
	if !errors.As(err, &be) {
		t.Fatalf("error is not a *BudgetExceededError: %v", err)
	}
	if be.LimitCents != 100 || be.SpentCents != 95 {
		t.Errorf("BudgetExceededError carries limit=%.2f spent=%.2f, want 100/95", be.LimitCents, be.SpentCents)
	}
}

// A daily budget that never rolls over would lock the user out permanently
// after one heavy day.
func TestBudgetTracker_RollsOverAtMidnight(t *testing.T) {
	day1 := time.Date(2026, 8, 23, 22, 0, 0, 0, time.Local)
	now := day1
	bt := NewBudgetTracker(100, "")
	bt.SetNowFunc(func() time.Time { return now })

	bt.Record(95)
	if err := bt.Check(20); err == nil {
		t.Fatal("expected refusal at 95/100 spent")
	}

	now = day1.Add(3 * time.Hour) // next calendar day
	if spent := bt.SpentTodayCents(); spent != 0 {
		t.Errorf("spend carried over into the next day: %.2f", spent)
	}
	if err := bt.Check(20); err != nil {
		t.Errorf("the new day is still refusing: %v", err)
	}
}

// Restarting the server must not be a way to reset the day's spend.
func TestBudgetTracker_SpendSurvivesRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "routing_budget.json")

	first := NewBudgetTracker(100, path)
	first.Record(80)

	second := NewBudgetTracker(100, path)
	if spent := second.SpentTodayCents(); spent != 80 {
		t.Fatalf("a fresh tracker over the same file reports %.2f cents spent, want 80.\n"+
			"Restarting the process would otherwise clear the day's budget.", spent)
	}
	if err := second.Check(30); err == nil {
		t.Error("80 + 30 cents passed a 100 cent limit after a restart")
	}
}

// Yesterday's file must not count against today.
func TestBudgetTracker_StaleFileDoesNotCountAgainstToday(t *testing.T) {
	path := filepath.Join(t.TempDir(), "routing_budget.json")

	yesterday := time.Date(2026, 8, 22, 12, 0, 0, 0, time.Local)
	first := NewBudgetTracker(100, path)
	first.SetNowFunc(func() time.Time { return yesterday })
	first.Record(95)

	today := time.Date(2026, 8, 23, 9, 0, 0, 0, time.Local)
	second := NewBudgetTracker(100, path)
	second.SetNowFunc(func() time.Time { return today })
	if spent := second.SpentTodayCents(); spent != 0 {
		t.Errorf("yesterday's %.2f cents is being charged to today", spent)
	}
}

// P1-1 (no fallbacks) at the unit level: RouteQueryV2 must mark a decision it
// could not make, instead of answering TierLocal and calling it a route.
func TestRouteQueryV2_MarksRefusalWhenNoTierIsEligible(t *testing.T) {
	maxTier := TierCache
	d := RouteQueryV2("hello", 0, &RouterOptionsV2{
		SliderPosition: 0.5,
		MaxTier:        &maxTier,
		DisabledTiers:  allTiers(), // nothing left, Local included
	})
	if d == nil {
		t.Fatal("RouteQueryV2 returned nil")
	}
	if !d.Refused {
		t.Errorf("every tier was disabled but the decision is not marked Refused; "+
			"it reports tier=%s as though it had chosen one", d.TierName)
	}
	if d.RefusalReason == "" {
		t.Error("Refused decision carries no reason")
	}
}

// P1-2 at the unit level: an open breaker has to be excluded with a reason
// that says "circuit breaker open", not folded into user configuration.
func TestRouteQueryV2_OpenCircuitTierIsExcluded(t *testing.T) {
	d := RouteQueryV2("write a distributed consensus proof", 0, &RouterOptionsV2{
		SliderPosition:   1.0, // quality: would otherwise reach for Opus
		OpenCircuitTiers: []Tier{TierOpus, TierGpt4o, TierSonnet},
	})
	if d == nil {
		t.Fatal("RouteQueryV2 returned nil")
	}
	if d.Tier == TierOpus || d.Tier == TierGpt4o || d.Tier == TierSonnet {
		t.Fatalf("routed to %s with its circuit breaker open", d.TierName)
	}

	// The explanation must name the breaker as the active constraint rather
	// than silently omitting three tiers, and must not mislabel it as a user
	// configuration choice.
	var sawBreaker bool
	for _, c := range d.Explanation.Constraints {
		if strings.HasPrefix(c, "circuit breaker open:") {
			sawBreaker = true
			for _, name := range []string{"Opus", "GPT-4o", "Sonnet"} {
				if !strings.Contains(c, name) {
					t.Errorf("constraint %q does not name %s", c, name)
				}
			}
		}
		if strings.Contains(c, "tier(s) disabled") {
			t.Errorf("an open breaker was reported as a user configuration choice: %q", c)
		}
	}
	if !sawBreaker {
		t.Errorf("no constraint names the open breaker; got %v", d.Explanation.Constraints)
	}
}

// P1-2. Classification and paranoid mode short-circuit RouteQueryV2 before any
// eligibility check and force TierLocal -- correctly, because neither may ever
// be talked into cloud. But when Local's own breaker is open, "force Local" is
// routing into a provider known to be down. Engine.Route must refuse: that is
// the only answer that is both safe (no egress) and true.
func TestEngineRefusesWhenPolicyForcesATierWhoseBreakerIsOpen(t *testing.T) {
	hm := NewHealthMonitor("", false, time.Hour)
	bt := NewBudgetTracker(0, "")
	e, err := NewEngine(hm, bt, EngineConfig{SliderPosition: 0.5})
	if err != nil {
		t.Fatalf("building the engine: %v", err)
	}

	// Healthy Local: paranoid mode routes there and succeeds.
	if _, err := e.Route("hello", 0, true); err != nil {
		t.Fatalf("paranoid route with a healthy Local failed: %v", err)
	}

	hm.OverrideHealth(TierLocal, ProviderCircuitOpen)

	d, err := e.Route("hello", 0, true)
	if err == nil {
		t.Fatalf("paranoid mode routed to Local with its breaker open; decision=%+v", d)
	}
	if !errors.Is(err, ErrCircuitOpen) {
		t.Errorf("error %v does not unwrap to ErrCircuitOpen", err)
	}
	if d == nil || !d.Refused {
		t.Error("the decision is not marked Refused")
	}
}
