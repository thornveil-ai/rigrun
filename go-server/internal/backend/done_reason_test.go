// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// P0-211. "length" is num_predict running out, not the model deciding to stop.
//
// The comment this replaces said the opposite, in the file whose job is to
// explain when an answer is incomplete, and every reader downstream believed
// it. Asserting the predicate directly is the cheapest place to keep the two
// meanings from merging again.
func TestLengthIsAnIncompleteAnswerNotAChoice(t *testing.T) {
	t.Parallel()

	incomplete := map[string]bool{
		DoneReasonStop:          false, // the model finished
		DoneReasonToolCalls:     false, // the turn continues, the text does not
		DoneReasonLength:        true,  // the reply budget ran out mid-word
		DoneReasonContentFilter: true,  // a filter cut it off
		DoneReasonTruncated:     true,  // nobody said why it ended
	}
	for reason, want := range incomplete {
		if got := IsIncompleteDoneReason(reason); got != want {
			t.Errorf("IsIncompleteDoneReason(%q) = %v, want %v", reason, got, want)
		}
	}

	// The specific regression: this is the answer that used to be "no".
	if !IsIncompleteDoneReason(DoneReasonLength) {
		t.Error("a generation cut off by num_predict is being reported as finished — " +
			"this is the P0-211 defect, where a mechanical limit was rendered as an intention")
	}
}

// An unknown reason must not be claimed as incomplete OR as known. A backend
// that invents a word should not silently acquire a meaning here.
func TestUnknownDoneReasonIsNotClassified(t *testing.T) {
	t.Parallel()

	for _, r := range []string{"", "STOP", "eos", "maxTokens"} {
		if IsKnownDoneReason(r) {
			t.Errorf("IsKnownDoneReason(%q) = true, but it is not in the vocabulary", r)
		}
		if IsIncompleteDoneReason(r) {
			t.Errorf("IsIncompleteDoneReason(%q) = true for a word with no defined meaning", r)
		}
	}
}

// THE MEASURED REPRODUCTION, end to end through the backend.
//
// An upstream that stops on "length" — exactly what an e4b run does when
// num_predict runs out — must reach the caller as "length". It used to reach
// the caller as "stop", because the synthetic chunk emitted at [DONE]
// hardcoded "stop" and overwrote whatever the upstream had said.
func TestReplyBudgetCutOffIsNotReportedAsStop(t *testing.T) {
	t.Parallel()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintln(w, `data: {"choices":[{"delta":{"content":"...then CAS attempts"},"finish_reason":"length"}],"model":"e4b"}`)
		fmt.Fprintln(w, `data: [DONE]`)
	}))
	defer srv.Close()

	c := NewLlamaCppClient(LlamaCppConfig{BaseURL: srv.URL})
	var reasons []string
	err := c.ChatStreamWithOptions(context.Background(), "e4b",
		[]llm.Message{{Role: "user", Content: "hi"}}, nil,
		func(ch llm.StreamChunk) {
			if ch.Done {
				reasons = append(reasons, ch.DoneReason)
			}
		})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(reasons) == 0 {
		t.Fatal("no terminal chunk was delivered at all")
	}
	for i, r := range reasons {
		if r != DoneReasonLength {
			t.Errorf("terminal chunk %d reported DoneReason %q, want %q — a reply cut off "+
				"mid-sentence by num_predict was published as a clean finish",
				i, r, DoneReasonLength)
		}
	}
}

// The translator half of the same story: every finish reason the upstream
// declares must survive translation. "tool_calls" and "content_filter" used to
// be dropped on the floor, so a filtered generation arrived carrying no reason
// at all.
func TestEveryUpstreamFinishReasonSurvivesTranslation(t *testing.T) {
	t.Parallel()

	cases := []struct {
		finish   string
		wantDone bool
	}{
		{DoneReasonStop, true},
		{DoneReasonLength, true},
		{DoneReasonContentFilter, true},
		// The turn continues after the tool result, so this must NOT finalize
		// the stream — but the reason still has to be carried.
		{DoneReasonToolCalls, false},
	}
	for _, tc := range cases {
		sc := openAIStreamChunkToOllamaChunk(openAIStreamChunk{
			Model:   "m",
			Choices: []openAIStreamChoice{{FinishReason: tc.finish}},
		})
		if sc.DoneReason != tc.finish {
			t.Errorf("finish_reason %q translated to DoneReason %q — the reason was lost",
				tc.finish, sc.DoneReason)
		}
		if sc.Done != tc.wantDone {
			t.Errorf("finish_reason %q set Done=%v, want %v", tc.finish, sc.Done, tc.wantDone)
		}
	}
}

// THE FOURTH PARTY.
//
// P0-211 named three files that disagreed. The fourth is the published
// contract: openapi.yaml's ChatChoice.finish_reason enum listed
// [stop, length, tool_calls, content_filter] while the server had been
// emitting "truncated" since the truncation fix landed. The spec said the one
// value that means "this answer is cut off" could not exist, and
// packages/shared/src/generated/api-types.ts is GENERATED from that spec — so
// a TypeScript client that switched exhaustively on finish_reason had no case
// for the only value it needed.
//
// Nothing compared the two. This does.
func TestOpenAPIFinishReasonEnumMatchesTheVocabulary(t *testing.T) {
	t.Parallel()

	specPath := filepath.Join("..", "..", "openapi.yaml")
	raw, err := os.ReadFile(specPath)
	if err != nil {
		t.Fatalf("reading %s: %v", specPath, err)
	}

	// The one flow-style enum under ChatChoice.finish_reason.
	re := regexp.MustCompile(`(?m)^\s*finish_reason:\s*\n\s*type:\s*string\s*\n\s*enum:\s*\[([^\]]*)\]`)
	m := re.FindSubmatch(raw)
	if m == nil {
		t.Fatalf("no `finish_reason: {type: string, enum: [...]}` found in %s — the spec moved, "+
			"and a contract test that silently stops checking is worse than none", specPath)
	}

	var spec []string
	for _, v := range strings.Split(string(m[1]), ",") {
		if v = strings.TrimSpace(v); v != "" {
			spec = append(spec, v)
		}
	}

	want := AllDoneReasons()
	if len(spec) != len(want) {
		t.Fatalf("openapi.yaml publishes %d finish_reason values %v; the Go vocabulary has %d %v",
			len(spec), spec, len(want), want)
	}
	for i := range want {
		if spec[i] != want[i] {
			t.Errorf("openapi.yaml finish_reason[%d] = %q, Go vocabulary has %q\n"+
				"  spec: %v\n  go:   %v\n"+
				"The server emits the Go values. A value the spec omits is a value every "+
				"generated client is missing a case for.", i, spec[i], want[i], spec, want)
		}
	}

	// And every published value must be a word this package understands, so a
	// hand-edit to the spec cannot invent a reason with no meaning behind it.
	for _, v := range spec {
		if !IsKnownDoneReason(v) {
			t.Errorf("openapi.yaml publishes finish_reason %q, which no Go constant declares", v)
		}
	}
}
