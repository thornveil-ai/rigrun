// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"strings"
	"testing"
)

// FINISH.md P0-2701.
//
// The 429 a user meets when they have too many answers running reaches them
// verbatim: lib/api.ts's joinProblem puts Title and Detail into the sentence
// the renderer shows. It used to hand them three errands at once -- an HTTP
// verb and path to issue by hand, an environment variable to set, and a config
// file to go and read.
//
// WHY THIS TEST EXISTS RATHER THAN A GATE FINDING. scripts/homework-gate.mjs
// covers go-server/internal and did not fire, for two reasons that are both
// structural: it judges ONE STRING LITERAL AT A TIME and this sentence was
// concatenated from five, so no literal ever contained the whole errand; and
// its imperative vocabulary is run/execute/type/invoke/enter/try/use, while
// this sentence said "Cancel" and "see". Widening that vocabulary is a change
// to a shared gate with its own blast radius; pinning THIS string is not, and
// it is the string a user reads.
//
// WHAT THIS CANNOT SEE: every other assembled refusal in this package. It
// checks one constructor.
func TestP0_2701_TheConcurrentStreamRefusalHandsOutNoErrands(t *testing.T) {
	p := problemTooManyStreams(3)
	if p == nil {
		t.Fatal("problemTooManyStreams returned nil")
	}

	// Each of these is a thing the old sentence told the user to go and do.
	for _, errand := range []string{
		"DELETE ",
		"/v1/streams",
		"RIGRUN_",
		"config.example.toml",
		"[streaming]",
		"environment variable",
	} {
		if strings.Contains(p.Detail, errand) {
			t.Errorf("the refusal a user reads still contains the errand %q:\n  %s", errand, p.Detail)
		}
	}

	// It still has to say what happened, or removing the errands removed the
	// message too.
	if !strings.Contains(p.Detail, "3") {
		t.Errorf("the refusal no longer names the limit it enforced: %s", p.Detail)
	}
	if !strings.Contains(strings.ToLower(p.Detail), "stop") {
		t.Errorf("the refusal names no control the user already has: %s", p.Detail)
	}

	// And the operand a NON-human client needs is still on the document, where
	// RFC 7807 puts it (P0-341) rather than inside an English sentence.
	got, ok := p.Extensions["max_concurrent_streams"]
	if !ok {
		t.Fatalf("max_concurrent_streams is not an extension member; extensions=%v", p.Extensions)
	}
	if got != 3 {
		t.Errorf("max_concurrent_streams = %v, want 3", got)
	}

	if p.Status != 429 {
		t.Errorf("status = %d, want 429", p.Status)
	}
}

// THE POSITIVE CONTROL (P3-190). It was first written as
// `TheRefusalReportsTheLimitItWasGiven`, which the gate correctly read as a
// second REFUSAL test -- and the gate was right about more than its regex:
// this case is not about a refusal at all. Its subject is whether the
// document reports the limit the server actually enforced. Renamed to say
// that, which is both what it asserts and what makes it a control.
//
// The test above asserts that a refusal hands
// out no errands. On its own that cannot distinguish "the message was cleaned
// up" from "this constructor emits a refusal regardless of what it is told",
// and a file that only ever builds refusals passes happily against the second.
//
// The allowed path for this unit is narrow and real: the limit the server
// ENFORCED is the limit the document REPORTS. Driving the same constructor at
// two different caps proves the operand tracks its input rather than being a
// constant that happened to match on one. A constructor hard-coding 3 -- which
// the refusal test alone would accept without complaint -- fails here.
func TestP0_2701_TheDocumentReportsTheLimitTheServerEnforced(t *testing.T) {
	for _, max := range []int{1, 3, 50} {
		p := problemTooManyStreams(max)
		if p == nil {
			t.Fatalf("problemTooManyStreams(%d) returned nil", max)
		}

		got, ok := p.Extensions["max_concurrent_streams"]
		if !ok {
			t.Fatalf("max=%d: max_concurrent_streams is not an extension member; "+
				"a non-human client has nothing to read; extensions=%v", max, p.Extensions)
		}
		if got != max {
			t.Errorf("max=%d: document reports max_concurrent_streams=%v. The operand "+
				"does not track the limit the server enforced, so the refusal is "+
				"describing a cap that was never applied.", max, got)
		}

		// And the human half has to move with it, or the sentence and the
		// document disagree about the same number.
		if !strings.Contains(p.Detail, itoa(max)) {
			t.Errorf("max=%d: the sentence a user reads does not name that limit:\n  %s",
				max, p.Detail)
		}
	}
}
