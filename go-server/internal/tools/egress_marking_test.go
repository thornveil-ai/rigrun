// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// egress_marking_test.go - P3-197.
//
// THE SHAPE. P3-189 put the AC-4 refusal inside the executors, where the socket
// is, and the executors read their marking from the context. An ABSENT marking
// reads as UNCLASSIFIED, which is deliberate and stays: the TUI and the CLI have
// no request and no header, and refusing there switches the feature off on every
// developer machine.
//
// It is the wrong answer for a caller that HAS a marking. Three functions build
// those executors by hand -- defaultSearchEgress in internal/server,
// executeSearch in internal/research, SearXNGProvider.Search -- and each is
// reached from a place that computed a classification and then handed the
// executor a context it had merely inherited. A future caller arriving with a
// bare context.Background() gets UNCLASSIFIED, and UNCLASSIFIED is the one value
// the ceiling permits. That is P3-192's shape exactly: a silent default
// converting ABSENCE into a PERMITTED VALUE.
package tools

import (
	"context"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// An empty marking is refused, and refused with no context to egress on.
//
// This is the whole row. Revert StateEgressMarking's first branch to
// `stated = sandbox.DefaultClassification` and this fails: the call succeeds,
// the context says UNCLASSIFIED, and content whose marking nobody ever
// established goes to an external search engine.
func TestStateEgressMarkingRefusesAnUnstatedMarking(t *testing.T) {
	for _, absent := range []string{"", " ", "\t", "\n"} {
		ctx, err := StateEgressMarking(context.Background(), absent)
		if err == nil {
			t.Fatalf("StateEgressMarking(ctx, %q) returned nil error — an absent "+
				"marking became a permitted one, which is the whole of P3-197", absent)
		}
		if ctx != nil {
			t.Fatalf("StateEgressMarking(ctx, %q) returned a usable context alongside "+
				"its refusal; a refused call must not also hand back something to send on", absent)
		}
		if !strings.Contains(err.Error(), "classification") {
			t.Errorf("the refusal does not say what was missing: %q", err.Error())
		}
	}
}

// An unrecognised marking is refused rather than guessed at.
//
// Same rule AuthorizeEgressInContext already applies to the context: the one
// thing a marking nobody could read must not mean is "send it".
func TestStateEgressMarkingRefusesAnUnreadableMarking(t *testing.T) {
	for _, bad := range []string{"banana", "SUPER SECRET", "unclassifed"} {
		if _, err := StateEgressMarking(context.Background(), bad); err == nil {
			t.Errorf("StateEgressMarking(ctx, %q) accepted a marking nothing else in "+
				"the product can read", bad)
		}
	}
}

// Stating a marking records it, and records that somebody stated it.
//
// The bool is not decoration. Every marking at or below the AC-4 ceiling IS
// UNCLASSIFIED, so "the handler computed UNCLASSIFIED and said so" and "nobody
// touched this context" produce the identical string, and the only place the
// difference survives is here.
func TestStateEgressMarkingRecordsThatItWasStated(t *testing.T) {
	if _, stated := EgressMarkingStated(context.Background()); stated {
		t.Fatal("a bare context reports a stated marking; the flag is meaningless if " +
			"it is true by default")
	}

	ctx, err := StateEgressMarking(context.Background(), security.ClassificationUnclassified.String())
	if err != nil {
		t.Fatalf("stating UNCLASSIFIED: %v", err)
	}
	marking, stated := EgressMarkingStated(ctx)
	if !stated {
		t.Fatal("a stated UNCLASSIFIED is indistinguishable from an untouched context — " +
			"which makes \"the caller decided\" and \"nobody said anything\" the same record")
	}
	if marking != security.BannerUnclassified {
		t.Errorf("stated marking = %q, want %q", marking, security.BannerUnclassified)
	}
	if got := sandbox.ClassificationFromContext(ctx); got != security.BannerUnclassified {
		t.Errorf("the executors would read %q from this context", got)
	}
}

// Stating a marking may only TIGHTEN, never loosen.
//
// Without this rule the function is a downgrade primitive: a handler that
// computed UNCLASSIFIED from a message body would erase the CUI the HTTP
// middleware put on the context from X-Classification, and the executors would
// then authorise the very content the header marked.
func TestStateEgressMarkingNeverLowersTheContextMarking(t *testing.T) {
	base := sandbox.WithClassification(context.Background(), security.BannerCUI)

	ctx, err := StateEgressMarking(base, security.ClassificationUnclassified.String())
	if err != nil {
		t.Fatalf("stating UNCLASSIFIED over a CUI context: %v", err)
	}
	if got := sandbox.ClassificationFromContext(ctx); got != security.BannerCUI {
		t.Fatalf("a CUI context was downgraded to %q by stating UNCLASSIFIED", got)
	}
	// And the executors still refuse on it, which is the consequence that matters.
	if _, err := AuthorizeEgressInContext(ctx, "WebSearch (test)"); err == nil {
		t.Fatal("CUI content was authorised for egress after a marking was stated over it")
	}

	// Tightening works in the direction it should.
	ctx, err = StateEgressMarking(context.Background(), security.BannerCUI)
	if err != nil {
		t.Fatalf("stating CUI: %v", err)
	}
	if _, err := AuthorizeEgressInContext(ctx, "WebSearch (test)"); err == nil {
		t.Fatal("a stated CUI marking did not reach the gate; the statement is inert")
	}
}
