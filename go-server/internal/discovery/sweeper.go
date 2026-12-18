// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package discovery

import "context"

// The flat view, for callers that render one list of endpoints.
//
// Discover returns one SweepResult per source, which is what a ledger grouped
// by source wants. `rigrun doctor` and the agentic gate want the opposite: every
// endpoint in one slice, plus a separate list of what was NOT swept and why.
//
// The second half of that pair is the load-bearing one. A report that returns
// an empty endpoint list and says nothing else reads as "there is nothing out
// there", which is precisely the lie this wave exists to stop -- there were
// three models and 96 GB out there. So the sources that did not get swept come
// back named, with a reason, and a caller that renders the first list without
// the second is dropping the only sentence that would have saved an hour.

// SkippedSource is a source, or part of one, that was not probed -- and why.
type SkippedSource struct {
	Source Source `json:"source"`
	Reason string `json:"reason"`
}

// Sweeper is the seam a caller holds so it can be faked in a test without
// standing up a network.
type Sweeper interface {
	Sweep(ctx context.Context, opts SweepOptions) ([]ProbeResult, []SkippedSource)
}

// DefaultSweeper returns the real one.
func DefaultSweeper() Sweeper { return realSweeper{} }

type realSweeper struct{}

func (realSweeper) Sweep(ctx context.Context, opts SweepOptions) ([]ProbeResult, []SkippedSource) {
	return Sweep(ctx, opts)
}

// Sweep runs the enabled sources and flattens them.
//
// Returns every endpoint that produced a result, and every reason something was
// not probed: a source that refused (tailscale not installed, LAN not enabled)
// and any peer or subnet a sweep declined to touch. Both slices are non-nil so
// a caller can range over them without a guard.
func Sweep(ctx context.Context, opts SweepOptions) ([]ProbeResult, []SkippedSource) {
	sweeps := Discover(ctx, opts)

	results := []ProbeResult{}
	skipped := []SkippedSource{}
	for _, s := range sweeps {
		results = append(results, s.Results...)
		if s.Refused != nil {
			skipped = append(skipped, SkippedSource{Source: s.Source, Reason: s.Refused.Reason})
		}
		// Notes are things a sweep decided not to do -- an offline peer, an
		// oversized subnet. They belong here rather than nowhere: an omission
		// nobody can see is indistinguishable from an absence.
		for _, note := range s.Notes {
			skipped = append(skipped, SkippedSource{Source: s.Source, Reason: note})
		}
	}
	return results, skipped
}

// AnsweringModels returns the models on this endpoint that completed a
// round-trip. Never the advertised-but-dead ones: those were claimed, not
// proven, and a caller counting models to unlock a feature must count proofs.
func (r ProbeResult) AnsweringModels() []ModelProbe {
	if r.Serving == nil {
		return nil
	}
	out := make([]ModelProbe, 0, len(r.Serving.Models))
	for _, m := range r.Serving.Models {
		if m.Answered {
			out = append(out, m)
		}
	}
	return out
}
