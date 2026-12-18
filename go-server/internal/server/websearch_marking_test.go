// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// websearch_marking_test.go - P3-197, the internal/server half.
//
// performWebSearch already takes a classification as a REQUIRED parameter --
// 30A's construction, so that reaching the network without one is a compile
// error rather than a code-review hope -- and then handed the egress sink a
// context it had merely inherited. The classification reached the AC-4 ceiling
// check and stopped there; the thing that opens the socket was told nothing,
// and the executors on the other side of that call read their marking off the
// context and treat an absent one as UNCLASSIFIED.
//
// Every marking the ceiling permits IS UNCLASSIFIED, so the omission changed no
// string and no behaviour today. It is a P3 for that reason and no other: what
// it changes is whether the marking downstream is a DECISION or an ABSENCE, and
// those become different the moment a second caller, a second ceiling or a
// redaction posture exists.
package server

import (
	"context"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
	"github.com/thornveil-ai/rigrun/internal/security"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// The context handed to the egress sink carries a STATED marking.
//
// Revert the StateEgressMarking call in performWebSearch and this fails on
// `stated`: the sink still sees "UNCLASSIFIED" from
// sandbox.ClassificationFromContext, because that is what an untouched context
// reports -- which is precisely why the value cannot be the assertion. The bool
// is the assertion, and it is the same bool P3-192 added to
// ResolveCreateClassification for the same reason: "the caller decided
// UNCLASSIFIED" and "nobody said anything" must not be one record.
func TestPerformWebSearchStatesTheMarkingItWasGiven(t *testing.T) {
	srv := NewServer(0)

	var (
		sawMarking string
		sawStated  bool
		sawContext string
	)
	srv.searchEgress = func(ctx context.Context, query string) (string, error) {
		sawMarking, sawStated = tools.EgressMarkingStated(ctx)
		sawContext = sandbox.ClassificationFromContext(ctx)
		return "results", nil
	}

	out, err := srv.performWebSearch(context.Background(), "rigrun", security.ClassificationUnclassified)
	if err != nil {
		t.Fatalf("performWebSearch refused an UNCLASSIFIED query: %v", err)
	}
	if out != "results" {
		t.Fatalf("egress output was not returned: %q", out)
	}

	if !sawStated {
		t.Fatal("the egress sink received a context with no stated marking. " +
			"performWebSearch was given a classification and dropped it, so every " +
			"executor downstream falls back to the absent-marking default (P3-197)")
	}
	if sawMarking != security.BannerUnclassified {
		t.Errorf("stated marking = %q, want %q", sawMarking, security.BannerUnclassified)
	}
	if sawContext != security.BannerUnclassified {
		t.Errorf("the executors would read %q off this context", sawContext)
	}
}

// Stating the marking must not become a way to LOWER one.
//
// A request arriving with X-Classification: CUI has that marking put on its
// context by middleware, and every context derived from it keeps it.
// detectClassification can legitimately return something lower for a particular
// message; if that value overwrote the header's, this fix would have opened a
// downgrade path on the way to the socket. It cannot: StateEgressMarking keeps
// the higher of the two, and the ceiling check refuses the request first
// anyway. Both are asserted, because the ceiling is not the thing under test.
func TestPerformWebSearchDoesNotDowngradeAMarkedContext(t *testing.T) {
	srv := NewServer(0)
	reached := false
	srv.searchEgress = func(ctx context.Context, query string) (string, error) {
		reached = true
		if got := sandbox.ClassificationFromContext(ctx); got != security.BannerCUI {
			t.Errorf("a CUI context reached egress marked %q", got)
		}
		return "", nil
	}

	ctx := sandbox.WithClassification(context.Background(), security.BannerCUI)
	if _, err := srv.performWebSearch(ctx, "rigrun", security.ClassificationCUI); err == nil {
		t.Fatal("CUI content was not refused by the AC-4 ceiling")
	}
	if reached {
		t.Fatal("CUI content reached the egress sink")
	}

	// The narrower case the fix is actually about: a LOWER stated marking over
	// a higher context. The ceiling lets this through, so the only thing
	// stopping a downgrade is StateEgressMarking's tighten-only rule.
	reached = false
	if _, err := srv.performWebSearch(ctx, "rigrun", security.ClassificationUnclassified); err != nil {
		t.Fatalf("an UNCLASSIFIED request was refused: %v", err)
	}
	if !reached {
		t.Fatal("the egress sink was never called, so nothing was asserted about the marking")
	}
}
