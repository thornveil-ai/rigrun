// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// TestRevisionKeepsFilesItDidNotTouch pins the failure this type was written
// for, using the shape that actually occurred: the coder wrote five files, the
// compile gate rejected one line, and the revision re-emitted only the file it
// was fixing. Before the workspace accumulated, the other four vanished and the
// next compile failed with "finding module for package .../pkg/lexer".
func TestRevisionKeepsFilesItDidNotTouch(t *testing.T) {
	ws := NewWorkspace()

	ws.Apply([]GeneratedFile{
		{Path: "pkg/ast/ast.go", Content: "package ast", Lines: 164},
		{Path: "pkg/lexer/lexer.go", Content: "package lexer", Lines: 372},
		{Path: "pkg/lexer/lexer_test.go", Content: "package lexer", Lines: 96},
		{Path: "pkg/parser/parser.go", Content: "package parser // v1", Lines: 442},
		{Path: "pkg/parser/parser_test.go", Content: "package parser", Lines: 118},
	})

	// The revision touches one file.
	ws.Apply([]GeneratedFile{
		{Path: "pkg/parser/parser.go", Content: "package parser // v2", Lines: 440},
	})

	files := ws.Files()
	if len(files) != 5 {
		t.Fatalf("revision left %d files, want all 5 still present", len(files))
	}

	byPath := map[string]GeneratedFile{}
	for _, f := range files {
		byPath[f.Path] = f
	}
	if _, ok := byPath["pkg/lexer/lexer.go"]; !ok {
		t.Error("lexer.go was dropped by a revision that never mentioned it")
	}
	if got := byPath["pkg/parser/parser.go"].Content; got != "package parser // v2" {
		t.Errorf("parser.go = %q, want the revised version to win", got)
	}
	if got := byPath["pkg/parser/parser.go"].Lines; got != 440 {
		t.Errorf("parser.go lines = %d, want 440 from the revision", got)
	}
}

// A task's result must report what the task wrote, not the tree it inherited —
// otherwise every task's file list grows to include the whole project.
func TestOwnedSeparatesThisTasksWorkFromTheSeededTree(t *testing.T) {
	ws := NewWorkspace()
	ws.Seed([]TaskResult{{
		Task:  Task{ID: "T1"},
		Files: []GeneratedFile{{Path: "pkg/lexer/lexer.go", Content: "package lexer", Lines: 372}},
	}})

	owned := map[string]bool{}
	for _, p := range ws.Apply([]GeneratedFile{
		{Path: "pkg/eval/eval.go", Content: "package eval", Lines: 300},
	}) {
		owned[p] = true
	}

	// The whole tree compiles together...
	if len(ws.Files()) != 2 {
		t.Fatalf("workspace has %d files, want 2 (seeded + written)", len(ws.Files()))
	}
	// ...but the task owns only what it wrote.
	got := ws.Owned(owned)
	if len(got) != 1 || got[0].Path != "pkg/eval/eval.go" {
		t.Errorf("Owned() = %+v, want only pkg/eval/eval.go", got)
	}
}

// No path a model supplies can name a location outside the run's directory.
//
// Traversal and absolute paths are neutralised into ordinary relative paths
// rather than rejected: the file still lands, but always inside the sandbox.
// The property that matters is containment, not refusal.
func TestWorkspaceContainsEveryPath(t *testing.T) {
	ws := NewWorkspace()
	touched := ws.Apply([]GeneratedFile{
		{Path: "../../../etc/passwd", Content: "nope", Lines: 1},
		{Path: `C:\Windows\System32\drivers\etc\hosts`, Content: "nope", Lines: 1},
		{Path: "/absolute/secret", Content: "nope", Lines: 1},
		{Path: "pkg/ok.go", Content: "package ok", Lines: 1},
	})

	if len(touched) == 0 {
		t.Fatal("nothing was written at all")
	}
	for _, p := range touched {
		if strings.HasPrefix(p, "/") || strings.HasPrefix(p, `\`) {
			t.Errorf("absolute path survived: %q", p)
		}
		if p == ".." || strings.HasPrefix(p, "../") || strings.Contains(p, "/../") {
			t.Errorf("traversal survived: %q", p)
		}
		if len(p) >= 2 && p[1] == ':' {
			t.Errorf("drive letter survived: %q", p)
		}
	}
}

// The manifest is what tells a revision its earlier work is safe to leave out.
func TestManifestListsWhatExists(t *testing.T) {
	ws := NewWorkspace()
	ws.Apply([]GeneratedFile{
		{Path: "pkg/lexer/lexer.go", Content: "package lexer", Lines: 372},
		{Path: "pkg/ast/ast.go", Content: "package ast", Lines: 164},
	})

	m := ws.Manifest()
	for _, want := range []string{"pkg/lexer/lexer.go", "372 lines", "pkg/ast/ast.go", "164 lines"} {
		if !strings.Contains(m, want) {
			t.Errorf("manifest missing %q:\n%s", want, m)
		}
	}
	if NewWorkspace().Manifest() != "" {
		t.Error("an empty workspace should produce no manifest, not an empty heading")
	}
}

// A server that ignores `stream: true` and answers with ordinary JSON must
// still work. Streaming is a request, not a guarantee, and treating a plain
// body as an empty stream reported the model as having said nothing.
func TestStreamingFallsBackWhenServerDoesNotStream(t *testing.T) {
	var sawStreamRequest bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		sawStreamRequest, _ = body["stream"].(bool)

		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"the answer"},` +
			`"finish_reason":"stop"}],"usage":{"completion_tokens":3}}`))
	}))
	defer srv.Close()

	var tokens int
	res, err := NewClient(10*time.Second).Complete(
		context.Background(),
		Endpoint{BaseURL: srv.URL, Model: "m"},
		[]Message{{Role: "user", Content: "hi"}},
		CallOptions{OnToken: func(string) { tokens++ }},
	)
	if err != nil {
		t.Fatalf("Complete: %v", err)
	}
	if !sawStreamRequest {
		t.Error("streaming was not requested even though OnToken was set")
	}
	if res.Content != "the answer" {
		t.Errorf("Content = %q, want the non-streamed body to be read", res.Content)
	}
	if tokens != 0 {
		t.Errorf("OnToken fired %d times for a non-streamed response", tokens)
	}
}

// And when the server does stream, deltas arrive as they are produced.
func TestStreamingForwardsDeltas(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		for _, chunk := range []string{
			`{"choices":[{"delta":{"content":"pack"}}]}`,
			`{"choices":[{"delta":{"content":"age main"}}]}`,
			`{"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"completion_tokens":2}}`,
		} {
			_, _ = w.Write([]byte("data: " + chunk + "\n\n"))
		}
		_, _ = w.Write([]byte("data: [DONE]\n\n"))
	}))
	defer srv.Close()

	var got []string
	res, err := NewClient(10*time.Second).Complete(
		context.Background(),
		Endpoint{BaseURL: srv.URL, Model: "m"},
		[]Message{{Role: "user", Content: "hi"}},
		CallOptions{OnToken: func(d string) { got = append(got, d) }},
	)
	if err != nil {
		t.Fatalf("Complete: %v", err)
	}
	if strings.Join(got, "") != "package main" {
		t.Errorf("deltas = %q, want them forwarded in order", got)
	}
	if res.Content != "package main" {
		t.Errorf("Content = %q, want the assembled document", res.Content)
	}
	if res.CompletionTokens != 2 {
		t.Errorf("CompletionTokens = %d, want usage read from the final chunk", res.CompletionTokens)
	}
}

// A breaker that cannot finish must not destroy a task that compiled and met
// every criterion.
//
// The observed run: lexer.go compiled clean, the verifier passed 3 of 3, and
// the breaker was cut off mid-JSON at 16,627 bytes. The task was reported
// FAILED. It should be UNVERIFIED — no adversarial pass cleared it, so it does
// not get a green badge, but nothing about the code was wrong.
func TestTruncatedBreakerLeavesTaskUnverifiedNotFailed(t *testing.T) {
	r := &Runner{}
	var events []Event
	r.OnEvent = func(e Event) { events = append(events, e) }

	task := Task{ID: "T1", Title: "Implement Lexer"}
	compiled := true
	in := TaskResult{Task: task, Status: StatusVerified, Compiled: &compiled}

	got := r.breakerUnavailable(in, Attempt{N: 1}, time.Now(), task, 1,
		fmt.Errorf("unterminated JSON object (depth 2 at end of 16627-byte response)"))

	if got.Status != StatusUnverified {
		t.Errorf("status = %q, want %q — a truncated adversarial pass is not a broken task",
			got.Status, StatusUnverified)
	}
	if got.Compiled == nil || !*got.Compiled {
		t.Error("the compile result was discarded; it is still true and still worth reporting")
	}
	if !strings.Contains(got.Err, "adversarial pass did not complete") {
		t.Errorf("Err = %q, want it to name what actually failed", got.Err)
	}

	var sawTaskDone bool
	for _, e := range events {
		if e.Kind == "task_done" {
			sawTaskDone = true
			if e.Status != StatusUnverified {
				t.Errorf("task_done status = %q, want unverified", e.Status)
			}
		}
	}
	if !sawTaskDone {
		t.Error("no task_done emitted — the UI would show this task running forever")
	}
}

// Guided-JSON calls must not be streamed on this vLLM build: streaming plus
// structured output killed the breaker's engine mid-request and left the
// endpoint down until it was restarted by hand.
func TestGuidedJSONIsNotStreamed(t *testing.T) {
	var streamed bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		streamed, _ = body["stream"].(bool)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"{}"},"finish_reason":"stop"}]}`))
	}))
	defer srv.Close()

	_, err := NewClient(10*time.Second).Complete(
		context.Background(),
		Endpoint{BaseURL: srv.URL, Model: "m"},
		[]Message{{Role: "user", Content: "hi"}},
		CallOptions{JSONObject: true, OnToken: func(string) {}},
	)
	if err != nil {
		t.Fatalf("Complete: %v", err)
	}
	if streamed {
		t.Error("a json_object call was streamed; that combination crashed the engine")
	}
}

// Truncation has two different causes and only one of them is a budget problem.
//
// Truncated having produced NOTHING means the budget went to deliberation —
// measured twice — and raising the ceiling makes it worse. That case must send
// you to split the task. Truncated with files is a genuine budget problem.
func TestTruncationAdviceDependsOnWhetherAnythingWasWritten(t *testing.T) {
	for _, tc := range []struct {
		name, reply, want, notWant string
	}{
		{
			name:  "nothing written",
			reply: "I should consider the design carefully. First, let me think about",
			want:  "too large for one pass",
		},
		{
			name: "files written but cut off",
			// One complete file, then a second cut off mid-fence — which is
			// what a real truncation after real output looks like.
			reply: "internal/x.go\n```go\npackage x\n\nfunc F() int { return 1 }\n```\n\n" +
				"internal/y.go\n```go\npackage x\n\nfunc G() { // cut",
			want:    "raise CoderMaxTokens",
			notWant: "too large for one pass",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t, nil)
			h.architect.replies = []string{onePlanTask}
			h.coder.replies = []string{tc.reply}
			h.coder.finish = "length"

			res, err := h.runner.Run(context.Background(), "g", "")
			if err != nil {
				t.Fatalf("Run: %v", err)
			}
			got := res.Results[0].Err
			if !strings.Contains(got, "truncated") {
				t.Errorf("error should still name truncation, got %q", got)
			}
			if !strings.Contains(got, tc.want) {
				t.Errorf("error = %q, want it to mention %q", got, tc.want)
			}
			if tc.notWant != "" && strings.Contains(got, tc.notWant) {
				t.Errorf("error = %q, should not mention %q", got, tc.notWant)
			}
		})
	}
}

// A hosted architect fails in ways a local vLLM never does. Each one must name
// itself and say whether retrying is worth an attempt.
func TestEndpointErrorsNameTheProblem(t *testing.T) {
	for _, tc := range []struct {
		status      int
		wantPhrase  string
		recoverable bool
	}{
		{401, "API key was rejected", false},
		{402, "out of credit", false},
		{429, "rate limited", true},
		{404, "no such model", false},
		{500, "failed or died mid-request", true},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(`{"error":{"message":"upstream detail"}}`))
		}))

		_, err := NewClient(5*time.Second).Complete(
			context.Background(),
			Endpoint{BaseURL: srv.URL, Model: "m"},
			[]Message{{Role: "user", Content: "hi"}},
			CallOptions{},
		)
		srv.Close()

		var ee *EndpointError
		if !errors.As(err, &ee) {
			t.Errorf("HTTP %d: error = %v, want an *EndpointError", tc.status, err)
			continue
		}
		if !strings.Contains(ee.Diagnosis(), tc.wantPhrase) {
			t.Errorf("HTTP %d: diagnosis = %q, want it to mention %q", tc.status, ee.Diagnosis(), tc.wantPhrase)
		}
		if ee.Recoverable() != tc.recoverable {
			t.Errorf("HTTP %d: Recoverable() = %v, want %v", tc.status, ee.Recoverable(), tc.recoverable)
		}
		// The endpoint has to be named: with several roles on several ports,
		// "HTTP 500" alone does not say which one died.
		if !strings.Contains(ee.Error(), srv.URL) || !strings.Contains(ee.Error(), "upstream detail") {
			t.Errorf("HTTP %d: error = %q, want it to name the endpoint and keep the upstream message", tc.status, ee.Error())
		}
	}
}

// Every model call must be counted, including the ones that failed.
//
// The client has always parsed usage off each response and nothing read it, so
// a run reported what it built and never what it cost. That is fine while every
// model is local; it is not fine the moment the architect is metered.
func TestRunAccountsForWhatEveryRoleSpent(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n```"}
	h.verifier.replies = []string{`{"criteria":[{"id":"T1-AC1","met":true,"why":"ok"}],"summary":"ok"}`}
	h.breaker.replies = []string{`{"attacks":[],"notes":"tried empty input"}`}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}

	if len(res.Usage) == 0 {
		t.Fatal("run reported no usage at all")
	}
	seen := map[string]RoleUsage{}
	for _, u := range res.Usage {
		seen[u.Role] = u
	}
	for _, role := range []string{"architect", "coder", "verifier", "breaker"} {
		u, ok := seen[role]
		if !ok {
			t.Errorf("no usage recorded for %q — that role's spend is invisible", role)
			continue
		}
		if u.Calls < 1 {
			t.Errorf("%s recorded %d calls, want at least 1", role, u.Calls)
		}
		if u.Model == "" {
			t.Errorf("%s usage does not name the model it billed against", role)
		}
	}
}

// The breaker drops a closing brace occasionally — measured: the exact call
// that failed in a run replayed clean five times. One re-ask is the difference
// between keeping a task that compiled and met every criterion, and discarding
// it because a single response lost a character.
func TestBreakerIsAskedTwiceBeforeGivingUp(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n```"}
	h.verifier.replies = []string{`{"criteria":[{"id":"T1-AC1","met":true,"why":"ok"}],"summary":"ok"}`}
	// First reply is cut off mid-object; the second is well formed.
	h.breaker.replies = []string{
		`{"attacks":[{"input":"empty","expected":"err","actual":"panic","severity":"high"`,
		`{"attacks":[],"notes":"tried empty and nil input"}`,
	}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if h.breaker.callCount() != 2 {
		t.Errorf("breaker called %d times, want 2 (one retry after unparseable JSON)", h.breaker.callCount())
	}
	if got := res.Results[0].Status; got != StatusVerified {
		t.Errorf("status = %q, want verified — the retry produced a clean report", got)
	}
}

// But a breaker that fails twice does not silently pass the task.
func TestBreakerFailingTwiceLeavesTaskUnverified(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n```"}
	h.verifier.replies = []string{`{"criteria":[{"id":"T1-AC1","met":true,"why":"ok"}],"summary":"ok"}`}
	h.breaker.replies = []string{`{"attacks":[{"input":"a"`, `{"attacks":[{"input":"b"`}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if got := res.Results[0].Status; got != StatusUnverified {
		t.Errorf("status = %q, want unverified — nothing adversarial cleared this code", got)
	}
	if res.Verified() {
		t.Error("a run whose adversarial pass never completed reported itself verified")
	}
}

// The coder must be shown the line the compiler is complaining about.
//
// A task once spent all three attempts and an architect escalation on
// "missing ',' before newline in composite literal", reported at line 21, then
// 54, then 21 again — it was rewriting the file from memory because the error
// gave it a coordinate and no source.
func TestCompileErrorCarriesTheOffendingSource(t *testing.T) {
	ws := NewWorkspace()
	ws.Apply([]GeneratedFile{{
		Path: "ast/ast_test.go",
		Content: "package ast\n" + // 1
			"\n" + // 2
			"import \"testing\"\n" + // 3
			"\n" + // 4
			"func TestString(t *testing.T) {\n" + // 5
			"\tcases := []struct{ in string }{\n" + // 6
			"\t\t{in: \"a\"},\n" + // 7
			"\t\t{in: \"b\"}\n" + // 8  <- the defect
			"\t}\n" + // 9
			"\t_ = cases\n" + // 10
			"}\n", // 11
		Lines: 11,
	}})

	got := AnnotateCompileError("ast/ast_test.go:8:3: missing ',' before newline in composite literal", ws)

	if !strings.Contains(got, "THE OFFENDING LINES") {
		t.Fatalf("no source excerpt attached:\n%s", got)
	}
	if !strings.Contains(got, `{in: "b"}`) {
		t.Errorf("excerpt does not include the offending line:\n%s", got)
	}
	if !strings.Contains(got, "->    8 |") {
		t.Errorf("the offending line is not marked:\n%s", got)
	}
	// Context on both sides, so the model can see the literal it sits in.
	if !strings.Contains(got, `{in: "a"}`) || !strings.Contains(got, "cases := []struct") {
		t.Errorf("excerpt lacks surrounding context:\n%s", got)
	}
	// The compiler's own message must survive verbatim.
	if !strings.Contains(got, "missing ',' before newline") {
		t.Errorf("original compiler output was lost:\n%s", got)
	}
}

// Two errors on the same line produce one excerpt, not two.
func TestCompileErrorExcerptsAreDeduplicated(t *testing.T) {
	ws := NewWorkspace()
	ws.Apply([]GeneratedFile{{Path: "x/x.go", Content: "package x\nvar a = 1\nvar b = 2\n", Lines: 3}})

	got := AnnotateCompileError("x/x.go:2:5: first problem\nx/x.go:2:9: second problem", ws)
	if n := strings.Count(got, "x/x.go around line 2:"); n != 1 {
		t.Errorf("excerpt repeated %d times, want 1", n)
	}
}

// A compiler message naming a file the workspace does not hold must not panic
// or invent an excerpt.
func TestCompileErrorWithUnknownFileIsLeftAlone(t *testing.T) {
	ws := NewWorkspace()
	ws.Apply([]GeneratedFile{{Path: "x/x.go", Content: "package x\n", Lines: 1}})

	in := "somewhere/else.go:99:1: undefined: Foo"
	if got := AnnotateCompileError(in, ws); got != in {
		t.Errorf("output changed for an unknown file:\n%s", got)
	}
}

// A task is judged on its own files. Breakage inherited from an earlier task
// must not be charged to it — a parser task once burned three attempts and an
// escalation on a syntax error in a file a previous task owned.
func TestForeignCompileErrorsAreNotThisTasksFault(t *testing.T) {
	owned := map[string]bool{"parser/parser.go": true, "parser/parser_test.go": true}

	foreign, allForeign := ErrorsOutsideOwnedFiles(
		"ast/ast_test.go:21:3: missing ',' before newline in composite literal", owned)
	if !allForeign {
		t.Error("an error in another task's file was charged to this task")
	}
	if len(foreign) != 1 || foreign[0] != "ast/ast_test.go" {
		t.Errorf("foreign = %v, want [ast/ast_test.go]", foreign)
	}

	// But its own breakage still counts, even alongside someone else's.
	_, allForeign = ErrorsOutsideOwnedFiles(
		"ast/ast_test.go:21:3: missing ','\nparser/parser.go:9:2: undefined: foo", owned)
	if allForeign {
		t.Error("this task's own compile error was excused as pre-existing")
	}

	// Windows-style separators come back from the gate; they must still match.
	_, allForeign = ErrorsOutsideOwnedFiles(`parser\parser.go:9:2: undefined: foo`, owned)
	if allForeign {
		t.Error("a backslash path defeated ownership matching")
	}
}

// The no-answer retry must apply to EVERY role, not just the coder.
//
// Measured: the verifier returned 23,689 and then 27,999 characters of pure
// reasoning with no verdict, failing two tasks whose code had already compiled.
// The coder had this retry; the verifier and breaker did not — which is how one
// role keeps a defect the others were fixed for.
func TestEveryRoleRetriesWhenItProducesOnlyReasoning(t *testing.T) {
	for _, role := range []string{"verifier", "breaker"} {
		t.Run(role, func(t *testing.T) {
			h := newHarness(t, nil)
			h.architect.replies = []string{onePlanTask}
			h.coder.replies = []string{"internal/x.go\n```go\npackage x\n```"}

			// An empty answer is what a model that only reasoned returns.
			switch role {
			case "verifier":
				h.verifier.replies = []string{"", passVerdict}
				h.verifier.reasoning = strings.Repeat("thinking... ", 200)
				h.breaker.replies = []string{cleanBreaker}
			case "breaker":
				h.verifier.replies = []string{passVerdict}
				h.breaker.replies = []string{"", cleanBreaker}
				h.breaker.reasoning = strings.Repeat("thinking... ", 200)
			}

			res, err := h.runner.Run(context.Background(), "g", "")
			if err != nil {
				t.Fatalf("Run: %v", err)
			}
			if got := res.Results[0].Status; got != StatusVerified {
				t.Errorf("status = %q, want verified — the retry should have recovered", got)
			}

			called := h.verifier.callCount()
			if role == "breaker" {
				called = h.breaker.callCount()
			}
			if called != 2 {
				t.Errorf("%s called %d times, want 2 (original + no-think retry)", role, called)
			}
		})
	}
}

// The independent test author must never be shown the implementation, and its
// tests must not be allowed to overwrite the code they are judging.
func TestIndependentTestAuthorIsBlindAndConfinedToTests(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SkipCompileGate = true })
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\nfunc F(n int) int {\n\treturn n * 7\n}\n```"}
	// The verifier endpoint doubles as the test author; first call is the test
	// file, second is the verdict.
	h.verifier.replies = []string{
		"internal/x_spec_test.go\n```go\npackage x\n\nimport \"testing\"\n\nfunc TestSpec(t *testing.T) {}\n```",
		passVerdict,
	}
	h.breaker.replies = []string{cleanBreaker}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}

	// Find the request that asked for tests.
	var testerPrompt string
	for _, c := range h.tester.allCalls() {
		if strings.Contains(c, "TEST AUTHOR") {
			testerPrompt = c
		}
	}
	if testerPrompt == "" {
		t.Fatal("the test author was never called")
	}
	// It must see the signature...
	if !strings.Contains(testerPrompt, "func F(n int) int") {
		t.Error("the test author was not shown the API it must call")
	}
	// ...and never the body.
	if strings.Contains(testerPrompt, "n * 7") {
		t.Error("the implementation leaked to the test author — its tests would encode the code, not the spec")
	}
	// The task's deliverable must not include the independent test file.
	for _, f := range res.Results[0].Files {
		if strings.Contains(f.Path, "_spec_test.go") {
			t.Errorf("independent tests were attributed to the coder as deliverable: %s", f.Path)
		}
	}
}

// A test author that cannot be reached must not fail the task: a missing extra
// check is not evidence of broken code.
func TestTestAuthorFailureDoesNotFailTheTask(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SkipCompileGate = true })
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n```"}
	// Author returns prose, not a test file; then the verdict.
	h.tester.replies = []string{"I cannot write tests for this."}
	h.verifier.replies = []string{passVerdict}
	h.breaker.replies = []string{cleanBreaker}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if got := res.Results[0].Status; got != StatusVerified {
		t.Errorf("status = %q, want verified — an absent extra check is not a failure", got)
	}
}
