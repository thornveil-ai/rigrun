// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package tools provides the agentic tool system for rigrun TUI.
// egress.go is the AC-4 gate on tools that send their arguments off this
// machine.
package tools

import (
	"context"
	"fmt"
	"log"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// P3-189: THE REFUSAL LIVES IN THE THING THAT EGRESSES
//
// 34A closed the immediate hole at the FILTER layer: FilterToolsByClassification
// withholds WebSearch and WebFetch from cui/fouo, and
// IsToolAllowedForClassification refuses them per call. That is real and it
// stays. What it does not do is reach the executors.
//
// DuckDuckGoSearchExecutor.Execute took no classification at all. It gated on
// offline mode and nothing else, so the only thing standing between a CUI
// payload and html.duckduckgo.com was a caller upstream remembering to consult
// a map. Every caller that reaches an executor directly -- internal/research's
// four-provider chain, defaultSearchEgress in internal/server, the TUI -- goes
// around the filter entirely. That is the P0-37 shape exactly: a control that
// every caller must remember to invoke is a convention, not a control.
//
// 30A's construction is the fix, and it is the one applied here: it made the
// classification a REQUIRED PARAMETER of performWebSearch so that reaching the
// network without having first produced a classification became a compile
// error rather than a code-review hope. Below, EgressAuthorization is that
// parameter for the tools:
//
//   - every function in this package that actually performs the outbound
//     request takes one, so a new provider that forgets does not compile;
//   - it CANNOT be forged from outside this package. The zero value is not an
//     authorization -- `granted` is unexported and false -- and the only
//     constructors are AuthorizeEgress and AuthorizeEgressInContext, both of
//     which require a marking and refuse above the ceiling.
//
// Why not make it a constructor argument of the executor structs, which is what
// "cannot be CONSTRUCTED without a classification" would literally mean:
// because the executors are process-lifetime singletons registered into the
// tool registry at startup (see WebSearchTool, WebFetchTool), while the marking
// is a property of the REQUEST. An executor that captured a classification at
// construction would carry the wrong request's marking forever, which is a
// worse defect than the one being fixed. The compile-time requirement therefore
// lands on the call that egresses, where the marking is actually known.

// egressClassificationCeiling is the highest marking whose content may be
// handed to an external service.
//
// UNCLASSIFIED, and nothing above it -- the same ceiling
// webSearchClassificationCeiling states in internal/server, restated here
// because this is the layer that owns the socket. There is no "redact and
// search" posture: the search query IS the content.
const egressClassificationCeiling = security.ClassificationUnclassified

// EgressAuthorization is proof that a classification was produced and cleared
// the AC-4 ceiling. It is the required parameter of every outbound request in
// this package.
//
// It cannot be constructed outside this package: both fields are unexported and
// the zero value is explicitly not an authorization. `var a EgressAuthorization`
// compiles and then refuses, so a caller cannot get to the network by declaring
// their way past the gate.
type EgressAuthorization struct {
	classification security.ClassificationLevel
	granted        bool
}

// valid reports whether this authorization came from AuthorizeEgress.
func (a EgressAuthorization) valid() bool { return a.granted }

// EgressRefusal is returned when content at this marking may not leave.
type EgressRefusal struct {
	Classification string
	Tool           string
}

func (e *EgressRefusal) Error() string {
	where := "an external service"
	if e.Tool != "" {
		where = e.Tool
	}
	return fmt.Sprintf("%s content may not be sent to %s (NIST AC-4)", e.Classification, where)
}

// AuthorizeEgress is the gate. A nil error is the only authorization anything
// in this package has to put caller-supplied content on the network.
func AuthorizeEgress(classification security.ClassificationLevel) (EgressAuthorization, error) {
	if classification > egressClassificationCeiling {
		return EgressAuthorization{}, &EgressRefusal{Classification: classification.String()}
	}
	return EgressAuthorization{classification: classification, granted: true}, nil
}

// AuthorizeEgressInContext is the same gate, reading the marking the context
// carries.
//
// The marking travels in the context for the reason P0-37 gives at length: the
// executors are reached from a TUI, an agentic loop, a Code Mode runner, a
// research pipeline and several HTTP handlers, and threading a string through
// all of them is the same bet on everyone remembering that this exists to end.
// internal/server's middleware sets it from X-Classification once, and
// context.WithoutCancel and context.WithTimeout both preserve values, so every
// handler-derived context carries it without any handler doing anything.
//
// An UNPARSEABLE marking is refused rather than defaulted. Absent is
// UNCLASSIFIED (sandbox.ClassificationFromContext's documented default, for the
// TUI and CLI which have no request and no header); present-but-not-understood
// is a refusal, because the one thing a marking nobody could read must not mean
// is "send it".
func AuthorizeEgressInContext(ctx context.Context, toolName string) (EgressAuthorization, error) {
	raw := sandbox.ClassificationFromContext(ctx)
	parsed, err := security.ParseClassification(raw)
	if err != nil {
		log.Printf("EGRESS_BLOCKED | tool=%s reason=unparseable_classification marking=%s",
			toolName, sandbox.NormalizeClassificationForLog(raw))
		return EgressAuthorization{}, &EgressRefusal{
			Classification: sandbox.NormalizeClassificationForLog(raw),
			Tool:           toolName,
		}
	}

	auth, err := AuthorizeEgress(parsed.Level)
	if err != nil {
		var refusal *EgressRefusal
		if r, ok := err.(*EgressRefusal); ok {
			r.Tool = toolName
			refusal = r
		}
		log.Printf("EGRESS_BLOCKED | tool=%s classification=%s reason=ac4_ceiling",
			toolName, parsed.Level.String())
		if refusal != nil {
			return EgressAuthorization{}, refusal
		}
		return EgressAuthorization{}, err
	}
	return auth, nil
}

// requireEgressAuthorization is the belt to AuthorizeEgress's braces: it refuses
// a zero-value EgressAuthorization that reached an outbound call some other way.
//
// The parameter is what makes forgetting the gate a compile error; this is what
// makes passing `EgressAuthorization{}` to satisfy the compiler a refusal
// instead of a bypass.
func requireEgressAuthorization(auth EgressAuthorization, toolName string) error {
	if !auth.valid() {
		return fmt.Errorf("internal: %s attempted network egress without an authorization "+
			"(call AuthorizeEgressInContext first)", toolName)
	}
	// Logged for the same reason HOST_EXECUTION_AUTHORIZED is: this is the
	// moment the socket opens, and an audit that only records refusals cannot
	// answer "what left, under what marking".
	log.Printf("EGRESS_AUTHORIZED | tool=%s classification=%s", toolName, auth.classification.String())
	return nil
}

// egressRefusalResult is the Result an executor returns when the gate says no.
//
// Success:false with the reason in Error, matching how the offline guard already
// reports itself: the model is told the tool refused and why, and the run
// continues without the content having left.
func egressRefusalResult(err error) Result {
	return Result{Success: false, Error: err.Error()}
}

// P3-197: A HAND-BUILT EGRESS SITE MUST STATE ITS MARKING
//
// AuthorizeEgressInContext reads the marking the context carries, and reads an
// ABSENT one as UNCLASSIFIED. That default is deliberate and stays -- the TUI
// and the CLI have no request and no header, and refusing there would switch
// the feature off on every developer machine (see the comment on
// sandbox.ClassificationFromContext).
//
// It is the wrong default for a caller that HAS the marking. Three functions
// build these executors by hand and hand them a context they merely inherited:
// defaultSearchEgress in internal/server, executeSearch in internal/research,
// and SearXNGProvider.Search. Each is reached from a place that computed a
// classification and then dropped it, so a future caller arriving with a bare
// context.Background() -- a CLI research command, a scheduled job, a test that
// becomes production code -- gets UNCLASSIFIED, and UNCLASSIFIED is the one
// value the AC-4 ceiling permits.
//
// That is the P3-192 shape: a silent default converting ABSENCE into a
// PERMITTED VALUE. StateEgressMarking is the correction, and it is the same one
// P3-192 made -- absence stops being a value and becomes a refusal.
//
// A FOURTH site was found while closing this, and it is worse than the three:
// internal/research/BraveSearchProvider.Search does not use an executor at all.
// It builds its own http.Client and posts the query to api.search.brave.com, so
// the gate P3-189 put inside every egressing executor never covered it -- and it
// is the FIRST provider the research chain tries whenever BRAVE_API_KEY is set.
// It now calls AuthorizeEgressInContext directly, at the line that opens the
// socket. Reverting that made the test in internal/research issue a real request
// to Brave and come back "brave API HTTP 422", which is the proof that the gate
// was absent rather than merely redundant.

// StateEgressMarking records the marking a hand-built egress site is acting
// under, and refuses to produce a context without one.
//
// Three rules, in the order they matter:
//
//  1. An EMPTY marking is an error, not UNCLASSIFIED. A site that calls this
//     has a marking available by construction; an empty one means a caller
//     forgot to pass it, and answering "unclassified" would send the content.
//  2. An UNPARSEABLE marking is an error. Same reason AuthorizeEgressInContext
//     gives: the one thing a marking nobody could read must not mean is "send
//     it".
//  3. Stating a marking may only TIGHTEN. If the context already carries a
//     higher one -- the HTTP middleware's X-Classification, say -- that one
//     survives. Otherwise this call would be a downgrade primitive, and a
//     handler that computed UNCLASSIFIED from a message body would erase a CUI
//     header on its way to the network.
//
// The returned context is the one to pass to Execute. The error, when there is
// one, is the reason nothing may be sent.
func StateEgressMarking(ctx context.Context, marking string) (context.Context, error) {
	stated := strings.TrimSpace(marking)
	if stated == "" {
		return nil, fmt.Errorf("internal: egress attempted with no stated classification " +
			"(pass the marking this work is running under; absence is not UNCLASSIFIED here)")
	}
	parsed, err := security.ParseClassification(stated)
	if err != nil {
		return nil, fmt.Errorf("egress refused: classification %q could not be read: %w", stated, err)
	}

	effective := parsed.Level
	// Rule 3. An unparseable marking already on the context is left alone: it
	// is not comparable, and AuthorizeEgressInContext refuses it outright,
	// which is the answer we want.
	existing := sandbox.ClassificationFromContext(ctx)
	if current, cerr := security.ParseClassification(existing); cerr != nil {
		return ctx, nil
	} else if current.Level > effective {
		effective = current.Level
	}

	out := sandbox.WithClassification(ctx, effective.String())
	return context.WithValue(out, egressMarkingStatedKey{}, effective.String()), nil
}

// egressMarkingStatedKey records that a marking was STATED rather than inherited.
type egressMarkingStatedKey struct{}

// EgressMarkingStated reports the marking a caller explicitly stated for this
// work, and whether anybody stated one at all.
//
// The bool is the entire reason this exists, and it is P3-192's bool in a
// different place: sandbox.ClassificationFromContext returns "UNCLASSIFIED" both
// for a context somebody marked UNCLASSIFIED and for a context nobody touched,
// so those two facts are indistinguishable downstream — and one of them is a
// decision while the other is an absence. Every marking at or below the AC-4
// ceiling is UNCLASSIFIED, which means the difference is invisible in the value
// and visible only here.
//
// It is a REPORT, not a gate: AuthorizeEgressInContext does not consult it, and
// egress is not conditioned on it. Making egress require a stated marking
// globally would break the TUI and the CLI, which genuinely have none — see
// ClassificationFromContext's own comment. The requirement belongs to the
// hand-built sites, where StateEgressMarking enforces it.
func EgressMarkingStated(ctx context.Context) (string, bool) {
	if ctx == nil {
		return "", false
	}
	marking, ok := ctx.Value(egressMarkingStatedKey{}).(string)
	return marking, ok && marking != ""
}
