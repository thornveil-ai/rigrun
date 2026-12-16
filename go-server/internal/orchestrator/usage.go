// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import "sync"

// RoleUsage is what one role spent over a run.
//
// The client has always parsed prompt_tokens and completion_tokens off every
// response and nothing has ever read them, so a run reported what it built and
// never what it cost. That is survivable while every model is local and the
// only currency is time. It stops being survivable the moment the architect is
// a metered endpoint: without this there is no answer to "was that run four
// cents or four dollars", and no way to notice a plan that quietly retried
// itself twenty times until the bill said so.
type RoleUsage struct {
	Role  string `json:"role"`
	Model string `json:"model"`
	// Calls counts completions, including retries — a task that took three
	// attempts cost three coder calls, and the retry is usually where the money
	// goes.
	Calls            int `json:"calls"`
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
}

// Total returns prompt plus completion tokens.
func (u RoleUsage) Total() int { return u.PromptTokens + u.CompletionTokens }

// usageLedger accumulates per-role spend across a run.
//
// Guarded because tasks are sequential today but the roles inside one are not
// guaranteed to stay that way, and an unsynchronised counter is the kind of bug
// that only appears once the thing is worth parallelising.
type usageLedger struct {
	mu sync.Mutex
	by map[string]*RoleUsage
	// order keeps the report in call order rather than map order, so it reads
	// architect → coder → verifier → breaker the way the run happened.
	order []string
}

func newUsageLedger() *usageLedger {
	return &usageLedger{by: make(map[string]*RoleUsage)}
}

// record adds one completion's usage.
//
// A zero-token result still counts as a call: a server that omits usage should
// show up as "6 calls, unknown tokens" rather than silently as no activity.
func (l *usageLedger) record(role, model string, res Result) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()

	u, ok := l.by[role]
	if !ok {
		u = &RoleUsage{Role: role, Model: model}
		l.by[role] = u
		l.order = append(l.order, role)
	}
	u.Calls++
	u.PromptTokens += res.PromptTokens
	u.CompletionTokens += res.CompletionTokens
}

// report returns the ledger in call order.
func (l *usageLedger) report() []RoleUsage {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()

	out := make([]RoleUsage, 0, len(l.order))
	for _, role := range l.order {
		out = append(out, *l.by[role])
	}
	return out
}

// Usage reports what the run has spent so far.
//
// Exposed mid-run, not just at the end, because a run that is interrupted is
// exactly the one whose cost you want to know. Recording it only on completion
// meant a build killed at 50 minutes reported spending nothing at all.
func (r *Runner) Usage() []RoleUsage { return r.usage.report() }
