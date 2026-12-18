// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"
)

// Voting the verifier.
//
// EVAL-1 records the failure this addresses. A 278-line parser was passed 3 of 3
// by the verifier, with prose about the signature rather than the behaviour; on
// a re-run against materially identical code the same verifier returned 2 of 3
// and named the actual defect. One call, one answer, and the answer was not
// stable — which means a single verdict is a sample, not a measurement.
//
// Sampling it properly is cheap. A verifier pass is a few thousand completion
// tokens against a coder attempt's tens of thousands, so three votes cost a
// fraction of the one retry a wrong verdict causes. The samples are taken at
// DIFFERENT temperatures on purpose: three draws at temperature zero are three
// copies of the same draw, and copies do not vote.
//
// Disagreement is reported rather than hidden. When two voters say met and one
// says not, the criterion passes — and the trace says it was 2 to 1, because a
// reader deciding whether to trust a result is entitled to know it was close.

// vote is one verifier's answer.
type vote struct {
	verdict Verdict
	latency time.Duration
}

// judgement is the merged result of a verifier panel.
type judgement struct {
	Verdict Verdict
	// Votes is how many verifiers returned a usable verdict.
	Votes int
	// Split records criteria the panel disagreed on, as "T1-AC2 2-1".
	Split []string
	// Latency is the slowest voter, which is the panel's wall-clock: they run
	// concurrently.
	Latency time.Duration
}

// judge asks the verifier panel and merges its votes.
//
// Returns an error only when NOT ONE voter produced a usable verdict, carrying
// the reason so the caller can say which criterion went ungraded. The caller
// then does what it always did: treat the task as unverified rather than
// failed. A reviewer that cannot format an answer is not evidence about the
// code.
func (r *Runner) judge(
	ctx context.Context, task Task, ep Endpoint, code string, prior []TaskResult, attempt int,
) (judgement, error) {
	n := r.cfg.VerifierVotes
	if n <= 0 {
		n = 1
	}

	// Concurrently. The voters are independent by construction — same prompt,
	// different temperature, no shared state — so running them in sequence
	// spends three round-trips of wall-clock to learn nothing extra. Collected
	// into a fixed-size slice rather than appended from goroutines so the panel
	// is assembled in a deterministic order and two identical runs merge
	// identically.
	type slot struct {
		v   vote
		err error
		ok  bool
	}
	slots := make([]slot, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			// 0, 0.25, 0.5 — the first vote is the deterministic one, and the
			// rest are drawn wide enough to be independent without wandering
			// off the question.
			temp := 0.25 * float64(i)
			res, err := r.complete(ctx, "verifier", ep, []Message{
				{Role: "system", Content: verifierSystem},
				{Role: "user", Content: verifierUser(task, code, prior)},
			}, CallOptions{
				Temperature: temp, MaxTokens: r.cfg.ReviewMaxTokens, JSONObject: true,
				TaskID: task.ID, Attempt: attempt,
				NudgeOnEmpty: "Give the verdict now as a JSON object only: one entry per criterion id, met true or false, and a short why citing the code. No analysis.",
			})
			if err != nil {
				// One unreachable call must not lose the votes already cast.
				slots[i] = slot{err: err}
				return
			}
			v, perr := ParseVerdict(res.Content, task.Criteria)
			if perr != nil {
				slots[i] = slot{err: perr}
				return
			}
			slots[i] = slot{v: vote{verdict: v, latency: res.Latency}, ok: true}
		}(i)
	}
	wg.Wait()

	var votes []vote
	// The last reason a vote was unusable, so a panel that produced nothing can
	// say WHY. "no usable verdict" is true and useless; "the verdict omitted
	// T1-AC2" is what the reader needs, and it was the message before the panel
	// existed.
	var lastErr error
	for _, sl := range slots {
		if sl.ok {
			votes = append(votes, sl.v)
			continue
		}
		if sl.err != nil {
			lastErr = sl.err
		}
	}

	if len(votes) == 0 {
		if lastErr == nil {
			lastErr = fmt.Errorf("no verdict was returned")
		}
		return judgement{}, lastErr
	}
	return mergeVotes(task, votes), nil
}

// mergeVotes takes the majority answer per criterion.
//
// Per criterion rather than per verdict, because the criteria are independent
// questions and a voter that is wrong about one is not thereby wrong about the
// others. Ties go to NOT MET: an even panel has not established that the code
// does the thing, and the cost of asking for another attempt is smaller than
// the cost of shipping an unmet criterion wearing a green badge.
func mergeVotes(task Task, votes []vote) judgement {
	out := judgement{Votes: len(votes)}
	for _, v := range votes {
		if v.latency > out.Latency {
			out.Latency = v.latency
		}
	}

	byID := map[string][]CriterionVerdict{}
	for _, v := range votes {
		for _, c := range v.verdict.Criteria {
			byID[c.ID] = append(byID[c.ID], c)
		}
	}

	// The criteria in the order the task declares them, so the trace reads the
	// same way the plan does.
	for _, crit := range task.Criteria {
		cast := byID[crit.ID]
		if len(cast) == 0 {
			continue
		}
		var met, unmet []CriterionVerdict
		for _, c := range cast {
			if c.Met {
				met = append(met, c)
				continue
			}
			unmet = append(unmet, c)
		}

		decided := CriterionVerdict{ID: crit.ID}
		if len(met) > len(unmet) {
			decided = met[0]
		} else {
			// Prefer an objection that names a concrete case: it is the one
			// that can be executed, and executing it is what settles a close
			// call properly.
			decided = pickObjection(unmet)
		}
		if len(met) > 0 && len(unmet) > 0 {
			out.Split = append(out.Split, fmt.Sprintf("%s %d-%d", crit.ID, len(met), len(unmet)))
		}
		out.Verdict.Criteria = append(out.Verdict.Criteria, decided)
	}

	// Any criterion the panel answered that the task did not declare — kept so
	// nothing silently disappears, though ParseVerdict already rejects these.
	var extra []string
	for id := range byID {
		if !declaresCriterion(task, id) {
			extra = append(extra, id)
		}
	}
	sort.Strings(extra)
	for _, id := range extra {
		out.Verdict.Criteria = append(out.Verdict.Criteria, byID[id][0])
	}

	out.Verdict.Summary = votes[0].verdict.Summary
	return out
}

// pickObjection returns the most actionable not-met verdict.
func pickObjection(unmet []CriterionVerdict) CriterionVerdict {
	for _, c := range unmet {
		if strings.TrimSpace(c.Input) != "" && strings.TrimSpace(c.Expected) != "" {
			return c
		}
	}
	return unmet[0]
}

func declaresCriterion(task Task, id string) bool {
	for _, c := range task.Criteria {
		if c.ID == id {
			return true
		}
	}
	return false
}
