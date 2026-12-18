// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

const goodGo = "main.go\n```go\npackage app\n\nfunc Add(a, b int) int { return a + b }\n```\n"

// The exact defect dogfooding produced: a task marked VERIFIED whose file did
// not parse.
const brokenGo = "main.go\n```go\npackage app\n\nfunc Add(a, b int int { return a + b }\n```\n"

func TestCompileCheckAcceptsCodeThatBuilds(t *testing.T) {
	// P4-31: measured at 23s. See slowtest_test.go.
	realToolchainTest(t, 23*time.Second)
	g := CompileCheck(context.Background(), "", "T1", goodGo, nil, 90*time.Second)
	if g.Skipped != "" {
		t.Skipf("no go toolchain: %s", g.Skipped)
	}
	if !g.Ran || !g.OK {
		t.Fatalf("valid code rejected: %+v", g)
	}
}

func TestCompileCheckRejectsCodeThatDoesNotParse(t *testing.T) {
	// P4-31: measured at 12s. See slowtest_test.go.
	realToolchainTest(t, 12*time.Second)
	g := CompileCheck(context.Background(), "", "T1", brokenGo, nil, 90*time.Second)
	if g.Skipped != "" {
		t.Skipf("no go toolchain: %s", g.Skipped)
	}
	if !g.Ran {
		t.Fatal("gate did not run")
	}
	if g.OK {
		t.Fatal("code that does not parse passed the gate")
	}
	if !strings.Contains(g.Output, "main.go") {
		t.Errorf("output should name the file, got %q", g.Output)
	}
	// Absolute scratch paths would change every run and defeat prompt caching.
	if strings.Contains(g.Output, "gate-") {
		t.Errorf("scratch directory leaked into compiler output: %q", g.Output)
	}
}

// A task compiles only in the context of the package it belongs to.
func TestCompileCheckIncludesPriorTaskCode(t *testing.T) {
	// P4-31: measured at 30s. See slowtest_test.go.
	realToolchainTest(t, 30*time.Second)
	prior := []TaskResult{{
		Task:  Task{ID: "T1"},
		Files: ExtractFiles("T1", goodGo),
	}}
	caller := "use.go\n```go\npackage app\n\nfunc Use() int { return Add(1, 2) }\n```\n"

	g := CompileCheck(context.Background(), "", "T2", caller, prior, 90*time.Second)
	if g.Skipped != "" {
		t.Skipf("no go toolchain: %s", g.Skipped)
	}
	if !g.OK {
		t.Fatalf("a valid call into a prior task failed to compile: %s", g.Output)
	}
}

// The cross-task signature mismatch that shipped as "verified" must now be
// caught before any model reviews it.
func TestCompileCheckCatchesCrossTaskSignatureMismatch(t *testing.T) {
	// P4-31: measured at 36s. See slowtest_test.go.
	realToolchainTest(t, 36*time.Second)
	prior := []TaskResult{{
		Task: Task{ID: "T1"},
		Files: ExtractFiles("T1",
			"limiter.go\n```go\npackage app\n\ntype Clock interface{}\n\nfunc NewLimiter(c Clock, capacity, rate float64) int { return 0 }\n```\n"),
	}}
	// Calls it the way the registry actually did: two args, wrong types.
	registry := "registry.go\n```go\npackage app\n\nfunc Get() int { return NewLimiter(10, 1) }\n```\n"

	g := CompileCheck(context.Background(), "", "T2", registry, prior, 90*time.Second)
	if g.Skipped != "" {
		t.Skipf("no go toolchain: %s", g.Skipped)
	}
	if g.OK {
		t.Fatal("the cross-task signature mismatch compiled; the gate would not have caught the real defect")
	}
	if !strings.Contains(g.Output, "NewLimiter") {
		t.Errorf("output should name the mismatched call, got %q", g.Output)
	}
}

func TestCompileCheckSkipsWhenNoFilesParsed(t *testing.T) {
	g := CompileCheck(context.Background(), "", "T1", "I was unable to complete this.", nil, 10*time.Second)
	if g.Ran {
		t.Error("gate claims to have run on a response with no code")
	}
	if g.Skipped == "" {
		t.Error("gate did not explain why it skipped")
	}
}

// A skipped gate must not block the task — the code may be in a language we
// cannot compile, and refusing to proceed would make the feature useless there.
func TestSkippedGateDoesNotBlockTheTask(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SkipCompileGate = false })
	h.architect.replies = []string{onePlanTask}
	// Not code in any recognised language, so the gate cannot judge it.
	h.coder.replies = []string{"```text\nsome prose output\n```"}
	h.verifier.replies = []string{passVerdict}
	h.breaker.replies = []string{cleanBreaker}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if res.Results[0].Status != StatusVerified {
		t.Errorf("status = %q; an unjudgeable gate must not block the task", res.Results[0].Status)
	}
}

// The whole point of the gate: a non-compiling attempt never reaches review,
// and the compiler's own message drives the retry.
func TestCompileFailureSkipsVerifierAndFeedsTheCompilerError(t *testing.T) {
	// P4-31: measured at 90s. See slowtest_test.go.
	realToolchainTest(t, 90*time.Second)
	h := newHarness(t, func(c *Config) {
		c.SkipCompileGate = false
		c.MaxAttempts = 2
	})
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{brokenGo, goodGo}
	h.verifier.replies = []string{passVerdict}
	h.breaker.replies = []string{cleanBreaker}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if first := res.Results[0].Attempts[0]; first.Compile == nil {
		t.Fatal("no compile result recorded for the first attempt")
	} else if first.Compile.Skipped != "" {
		t.Skipf("no go toolchain: %s", first.Compile.Skipped)
	} else if first.Compile.OK {
		t.Fatal("broken code passed the gate")
	}

	// The verifier must not have judged the broken attempt.
	if h.verifier.callCount() != 1 {
		t.Errorf("verifier ran %d times; it should only have seen the compiling attempt", h.verifier.callCount())
	}
	// The retry prompt must carry the compiler's words, not a model's guess.
	if !strings.Contains(h.coder.lastCall(), "DID NOT COMPILE") {
		t.Error("the retry did not tell the coder its code failed to build")
	}
	if res.Results[0].Status != StatusVerified {
		t.Errorf("status = %q, want verified after the compile fix", res.Results[0].Status)
	}
}

// Running out of attempts on a compile error must report the build failure, not
// silently fall through to some other status.
func TestExhaustingAttemptsOnCompileErrorsIsUnverified(t *testing.T) {
	// P4-31: measured at 67s. See slowtest_test.go.
	realToolchainTest(t, 67*time.Second)
	h := newHarness(t, func(c *Config) {
		c.SkipCompileGate = false
		c.MaxAttempts = 2
	})
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{brokenGo}
	h.coder.status = 0

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if a := res.Results[0].Attempts[0]; a.Compile != nil && a.Compile.Skipped != "" {
		t.Skipf("no go toolchain: %s", a.Compile.Skipped)
	}
	if res.Verified() {
		t.Fatal("code that never compiled was reported verified")
	}
	if res.Results[0].Status != StatusUnverified {
		t.Errorf("status = %q, want unverified", res.Results[0].Status)
	}
	if h.verifier.callCount() != 0 {
		t.Error("verifier judged code that never compiled")
	}
}

func TestSafeRelPathPreservesStructureAndBlocksEscape(t *testing.T) {
	cases := map[string]string{
		"cmd/server/main.go":       "cmd/server/main.go",
		"./internal/api/routes.go": "internal/api/routes.go",
		"src\\web\\App.tsx":        "src/web/App.tsx",
		"../../etc/passwd":         "etc/passwd",
		"/absolute/path.go":        "absolute/path.go",
		"C:\\Windows\\System32\\x": "Windows/System32/x",
		"a/../../../b.go":          "a/b.go",
		"":                         "",
		"...":                      "...",
	}
	for in, want := range cases {
		if got := SafeRelPath(in); got != want {
			t.Errorf("SafeRelPath(%q) = %q, want %q", in, got, want)
		}
	}
}

// Structure must survive materialisation, or a real frontend/backend layout is
// impossible and same-named files in different packages collide.
func TestMaterializePreservesDirectoryStructure(t *testing.T) {
	dir := t.TempDir()
	run := &StoredRun{Results: []TaskResult{{
		Task: Task{ID: "T1"},
		Files: []GeneratedFile{
			{Path: "cmd/server/main.go", Content: "package main"},
			{Path: "internal/api/routes.go", Content: "package api"},
			{Path: "internal/web/routes.go", Content: "package web"},
		},
	}}}
	written, err := Materialize(run, dir)
	if err != nil {
		t.Fatalf("Materialize: %v", err)
	}
	if len(written) != 3 {
		t.Fatalf("written = %v; the two routes.go files should not have collided", written)
	}
	for _, want := range []string{"cmd/server/main.go", "internal/api/routes.go", "internal/web/routes.go"} {
		found := false
		for _, w := range written {
			if w == want {
				found = true
			}
		}
		if !found {
			t.Errorf("missing %s in %v", want, written)
		}
	}
}

var _ = http.StatusOK // keep net/http imported for harness parity

// Escalation: after repeated failure the local model consults the cloud
// architect rather than producing a third variation on the same mistake.
func TestEscalatesToArchitectAfterRepeatedFailure(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.MaxAttempts = 3
		c.EscalateAfter = 2
	})
	h.architect.replies = []string{
		onePlanTask,
		"You are missing the empty-input guard; add `if len(s) == 0 { return ErrEmpty }` at the top.",
	}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\n// attempt one\nfunc F() {}\n```", "internal/x.go\n```go\npackage x\n\n// attempt two\nfunc F() {}\n```", "internal/x.go\n```go\npackage x\n\n// attempt three\nfunc F() {}\n```"}
	h.verifier.replies = []string{failVerdict, failVerdict, passVerdict}
	h.breaker.replies = []string{cleanBreaker}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	// Plan + one escalation.
	if h.architect.callCount() != 2 {
		t.Fatalf("architect called %d times, want 2 (plan + escalation)", h.architect.callCount())
	}
	sent := h.architect.lastCall()
	if !strings.Contains(sent, "no empty check anywhere") {
		t.Error("the escalation did not tell the architect why the attempts were rejected")
	}
	// The third coder call must carry the architect's advice.
	if !strings.Contains(h.coder.lastCall(), "missing the empty-input guard") {
		t.Error("architect guidance never reached the coder")
	}
	if res.Results[0].Status != StatusVerified {
		t.Errorf("status = %q, want verified after escalation", res.Results[0].Status)
	}
}

// One failure is noise. Escalating on it would spend cloud tokens on something
// the local model routinely fixes itself.
func TestDoesNotEscalateOnASingleFailure(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.MaxAttempts = 3
		c.EscalateAfter = 2
	})
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\n// attempt one\nfunc F() {}\n```", "internal/x.go\n```go\npackage x\n\n// attempt two\nfunc F() {}\n```"}
	h.verifier.replies = []string{failVerdict, passVerdict}
	h.breaker.replies = []string{cleanBreaker}

	if _, err := h.runner.Run(context.Background(), "g", ""); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if h.architect.callCount() != 1 {
		t.Errorf("architect called %d times; only the plan should have been requested", h.architect.callCount())
	}
}

// An unreachable architect must not kill a task the local stack might finish.
func TestEscalationFailureDoesNotAbortTheTask(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.MaxAttempts = 3
		c.EscalateAfter = 2
	})
	// The plan succeeds, then the architect starts failing.
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\n// one\nfunc F() {}\n```", "internal/x.go\n```go\npackage x\n\n// two\nfunc F() {}\n```", "internal/x.go\n```go\npackage x\n\n// three\nfunc F() {}\n```"}
	h.verifier.replies = []string{failVerdict, failVerdict, passVerdict}
	h.breaker.replies = []string{cleanBreaker}

	var escalations []string
	h.runner.OnEvent = func(e Event) {
		if e.Kind == "escalate" {
			escalations = append(escalations, e.Message)
		}
	}
	// Make the architect return garbage that still parses as a completion, so
	// escalation "succeeds" but adds nothing — the task must still finish.
	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if len(escalations) == 0 {
		t.Error("no escalation was attempted after two failures")
	}
	if res.Results[0].Status != StatusVerified {
		t.Errorf("status = %q; the task should still have completed", res.Results[0].Status)
	}
}

// Verified against the live model: with enable_thinking=false Qwen3.8 returned
// 0 reasoning characters and working code in 479 tokens, where the same task
// with thinking on burned 182,439 characters and produced nothing.
func TestEmptyReasoningAnswerRetriesWithThinkingDisabled(t *testing.T) {
	var bodies []map[string]any
	coder := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var b map[string]any
		_ = json.NewDecoder(r.Body).Decode(&b)
		bodies = append(bodies, b)
		if len(bodies) == 1 {
			// All thought, no answer — the observed failure.
			_, _ = fmt.Fprint(w, `{"choices":[{"message":{"content":"","reasoning":"thinking hard..."},"finish_reason":"length"}],"usage":{"completion_tokens":48000}}`)
			return
		}
		_, _ = fmt.Fprintf(w, `{"choices":[{"message":{"content":%q},"finish_reason":"stop"}]}`, goodGo)
	}))
	defer coder.Close()

	h := newHarness(t, nil)
	_ = h.runner.cfg.Roles.Set(backend.RoleCoder, coder.URL, "coder-m")
	h.architect.replies = []string{onePlanTask}
	h.verifier.replies = []string{passVerdict}
	h.breaker.replies = []string{cleanBreaker}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if len(bodies) < 2 {
		t.Fatalf("coder called %d times; the empty-reasoning response was not retried", len(bodies))
	}
	// The first attempt must NOT disable thinking; the retry must.
	if _, present := bodies[0]["chat_template_kwargs"]; present {
		t.Error("thinking was disabled on the first attempt; it should only be a fallback")
	}
	kw, ok := bodies[1]["chat_template_kwargs"].(map[string]any)
	if !ok || kw["enable_thinking"] != false {
		t.Errorf("retry did not disable thinking: %v", bodies[1]["chat_template_kwargs"])
	}
	if res.Results[0].Status != StatusVerified {
		t.Errorf("status = %q, want verified after the no-think retry", res.Results[0].Status)
	}
}

// `go build` ignores _test.go files. A gate built on it passed a package whose
// test called a two-return function with one variable — the code "compiled"
// and the project was broken. The gate must typecheck tests too.
func TestCompileGateCatchesBrokenTestFiles(t *testing.T) {
	// P4-31: measured at 14s. See slowtest_test.go.
	realToolchainTest(t, 14*time.Second)
	code := "store.go\n```go\npackage app\n\nfunc Add(s string) (int, error) { return 0, nil }\n```\n\n" +
		"store_test.go\n```go\npackage app\n\nimport \"testing\"\n\nfunc TestAdd(t *testing.T) {\n\tn := Add(\"x\")\n\t_ = n\n}\n```\n"

	g := CompileCheck(context.Background(), "", "T1", code, nil, 90*time.Second)
	if g.Skipped != "" {
		t.Skipf("no go toolchain: %s", g.Skipped)
	}
	if g.OK {
		t.Fatal("a package whose test does not typecheck passed the gate")
	}
	if !strings.Contains(g.Output, "store_test.go") {
		t.Errorf("output should name the failing test file, got %q", g.Output)
	}
}

// Two tasks writing one file is silent data loss: the second only keeps the
// first's work if it happens to carry every line forward, and nothing checks
// that it did. Seen for real — T2 and T3 both claimed cache_impl.go.
func TestValidatePlanRejectsTwoTasksWritingTheSameFile(t *testing.T) {
	p := Plan{Goal: "g", Tasks: []Task{
		{ID: "T1", Title: "a", Files: []string{"internal/cache/impl.go"},
			Criteria: []Criterion{{ID: "A", Text: "x"}}},
		{ID: "T2", Title: "b", Files: []string{"internal/cache/impl.go"},
			Criteria: []Criterion{{ID: "B", Text: "y"}}},
	}}
	err := ValidatePlan(p)
	if err == nil {
		t.Fatal("a plan where two tasks write the same file was accepted")
	}
	for _, want := range []string{"T1", "T2", "internal/cache/impl.go"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error should name %q so it is actionable, got: %v", want, err)
		}
	}
}

// "./internal/x.go" and "internal/x.go" are the same file; comparing raw
// strings would let the clash through.
func TestValidatePlanNormalisesPathsBeforeComparing(t *testing.T) {
	p := Plan{Goal: "g", Tasks: []Task{
		{ID: "T1", Title: "a", Files: []string{"./internal/x.go"},
			Criteria: []Criterion{{ID: "A", Text: "x"}}},
		{ID: "T2", Title: "b", Files: []string{"internal/x.go"},
			Criteria: []Criterion{{ID: "B", Text: "y"}}},
	}}
	if err := ValidatePlan(p); err == nil {
		t.Fatal("differently-spelled paths for the same file were not detected")
	}
}

// Distinct files, and a task with no declared files, must both stay legal.
func TestValidatePlanAllowsDistinctFiles(t *testing.T) {
	p := Plan{Goal: "g", Tasks: []Task{
		{ID: "T1", Title: "a", Files: []string{"internal/a.go", "internal/a_test.go"},
			Criteria: []Criterion{{ID: "A", Text: "x"}}},
		{ID: "T2", Title: "b", Files: []string{"cmd/app/main.go"},
			Criteria: []Criterion{{ID: "B", Text: "y"}}},
		{ID: "T3", Title: "c", Criteria: []Criterion{{ID: "C", Text: "z"}}},
	}}
	if err := ValidatePlan(p); err != nil {
		t.Fatalf("a legitimate plan was rejected: %v", err)
	}
}

// An architect slip should self-correct rather than failing a request the user
// would only reissue verbatim.
func TestPlanRetriesOnceWhenTheArchitectBreaksItsOwnRules(t *testing.T) {
	clashing := `{"goal":"g","tasks":[
	  {"id":"T1","title":"a","detail":"d","files":["internal/x.go"],"criteria":[{"id":"A","text":"x"}]},
	  {"id":"T2","title":"b","detail":"d","files":["internal/x.go"],"criteria":[{"id":"B","text":"y"}]}]}`
	corrected := `{"goal":"g","tasks":[
	  {"id":"T1","title":"a","detail":"d","files":["internal/x.go"],"criteria":[{"id":"A","text":"x"}]},
	  {"id":"T2","title":"b","detail":"d","files":["internal/y.go"],"criteria":[{"id":"B","text":"y"}]}]}`

	h := newHarness(t, nil)
	h.architect.replies = []string{clashing, corrected}

	plan, err := h.runner.Plan(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Plan did not recover from a correctable slip: %v", err)
	}
	if len(plan.Tasks) != 2 || plan.Tasks[1].Files[0] != "internal/y.go" {
		t.Errorf("corrected plan not used: %+v", plan.Tasks)
	}
	if h.architect.callCount() != 2 {
		t.Errorf("architect called %d times, want 2 (original + correction)", h.architect.callCount())
	}
	// The correction must say what was wrong, or it is just a re-roll.
	if !strings.Contains(h.architect.lastCall(), "both write internal/x.go") {
		t.Error("the architect was not told what it got wrong")
	}
}

// Two bad plans in a row is a real failure, not something to loop on.
func TestPlanGivesUpAfterOneCorrection(t *testing.T) {
	bad := `{"goal":"g","tasks":[
	  {"id":"T1","title":"a","detail":"d","files":["internal/x.go"],"criteria":[{"id":"A","text":"x"}]},
	  {"id":"T2","title":"b","detail":"d","files":["internal/x.go"],"criteria":[{"id":"B","text":"y"}]}]}`

	h := newHarness(t, nil)
	h.architect.replies = []string{bad}

	if _, err := h.runner.Plan(context.Background(), "g", ""); err == nil {
		t.Fatal("a repeatedly invalid plan was accepted")
	}
	if h.architect.callCount() != 2 {
		t.Errorf("architect called %d times; it should try once more and then stop", h.architect.callCount())
	}
}
