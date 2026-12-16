// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

// P2-1. Repeated resume must CONVERGE, not plateau.
//
// The ledger recorded the symptom from a real eight-task run: resume moved the
// project from 2/8 to 5/8 in one continue and then stopped moving. It named two
// suspects — the retry loop giving up, or the dependency graph deadlocking —
// and neither is what happens. Both loops are reached and both behave. The
// per-task loop spends its full attempt budget on every resume; the wave
// scheduler runs everything whose dependencies hold and reports the rest as
// "not attempted" rather than spinning.
//
// What actually happened is that a resume was a REPLAY. runTask's memory of a
// failure lives in three locals — previous, compileErr, guidance — which start
// empty on every call, and carriedResults kept only VERIFIED work, so the
// failing task's compiler output was the one thing a resume threw away. Round
// two therefore sent the coder a byte-identical prompt to round one and got a
// byte-identical answer. Measured on the fixture below before the fix: 3/6,
// then 3/6, then 3/6, with the same single attempt and the same error each
// round.
//
// carriedFailures is the fix, and it draws a distinction the old code did not:
// what may be BUILT ON is still verified work only, but what may be REMEMBERED
// now includes the failure. TestResumeFailureIsNeverAFoundation below is the
// other half — the safety property that must survive it.

// resumeTaskRe reads the task id out of a coder or verifier prompt. coderUser
// opens every prompt with "TASK <id>: <title>".
var resumeTaskRe = regexp.MustCompile(`TASK (T\d+):`)

func resumeWhichTask(body string) string {
	if m := resumeTaskRe.FindStringSubmatch(body); len(m) == 2 {
		return m[1]
	}
	return ""
}

func resumeReply(w http.ResponseWriter, content string) {
	_ = json.NewEncoder(w).Encode(map[string]any{
		"choices": []map[string]any{{
			"message":       map[string]any{"content": content},
			"finish_reason": "stop",
		}},
		"usage": map[string]int{"prompt_tokens": 10, "completion_tokens": 20},
	})
}

func resumeSrv(t *testing.T, h http.HandlerFunc) string {
	t.Helper()
	s := httptest.NewServer(h)
	t.Cleanup(s.Close)
	return s.URL
}

func resumeGoodFile(id string) string {
	n := id[1:]
	return fmt.Sprintf("t%s.go\n```go\npackage app\n\nfunc F%s() int { return %s }\n```\n", n, n, n)
}

// resumeBrokenFile does not parse: the parameter list is missing a comma.
func resumeBrokenFile(id string) string {
	n := id[1:]
	return fmt.Sprintf("t%s.go\n```go\npackage app\n\nfunc F%s(a int int { return a }\n```\n", n, n)
}

// TestResumeConvergesInsteadOfReplaying is the P2-1 verification.
//
// Six tasks, one of which (T3) the coder gets wrong until it is shown the build
// error — which is the whole reason the in-run attempt loop feeds the compiler's
// output back, and the assumption the resume path silently did not share. T4 and
// T5 depend on T3, so a plateau costs three of six tasks forever.
//
// MaxAttempts is 1 deliberately. It removes the in-run retry entirely, so the
// only thing that can carry the lesson from one coder call to the next is the
// resume itself. With the seeding in runTask reverted this test fails at round
// two with 3/6 and the coder never having been shown a compiler message.
func TestResumeConvergesInsteadOfReplaying(t *testing.T) {
	// P4-31: measured at 200s. See slowtest_test.go.
	realToolchainTest(t, 200*time.Second)
	if g := CompileCheck(context.Background(), "", "probe",
		"probe.go\n```go\npackage app\n\nfunc P() int { return 1 }\n```\n", nil, 90*time.Second); g.Skipped != "" {
		t.Skipf("no go toolchain, so nothing can fail to compile: %s", g.Skipped)
	}

	plan := Plan{
		Goal: "six tasks, one of which needs to be told what it got wrong",
		Tasks: []Task{
			{ID: "T1", Title: "one", Detail: "d", Files: []string{"t1.go"},
				Criteria: []Criterion{{ID: "T1-AC1", Text: "x"}}},
			{ID: "T2", Title: "two", Detail: "d", Files: []string{"t2.go"}, Needs: []string{"T1"},
				Criteria: []Criterion{{ID: "T2-AC1", Text: "x"}}},
			{ID: "T3", Title: "three", Detail: "d", Files: []string{"t3.go"}, Needs: []string{"T1"},
				Criteria: []Criterion{{ID: "T3-AC1", Text: "x"}}},
			{ID: "T4", Title: "four", Detail: "d", Files: []string{"t4.go"}, Needs: []string{"T3"},
				Criteria: []Criterion{{ID: "T4-AC1", Text: "x"}}},
			{ID: "T5", Title: "five", Detail: "d", Files: []string{"t5.go"}, Needs: []string{"T3"},
				Criteria: []Criterion{{ID: "T5-AC1", Text: "x"}}},
			{ID: "T6", Title: "six", Detail: "d", Files: []string{"t6.go"},
				Criteria: []Criterion{{ID: "T6-AC1", Text: "x"}}},
		},
	}

	// Every prompt T3's coder was ever sent, so the test can say WHY round two
	// went differently rather than only that it did.
	var mu sync.Mutex
	var t3Prompts []string
	promptCount := func() int {
		mu.Lock()
		defer mu.Unlock()
		return len(t3Prompts)
	}
	promptAt := func(i int) string {
		mu.Lock()
		defer mu.Unlock()
		return t3Prompts[i]
	}

	coderURL := resumeSrv(t, func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		body := string(b)
		id := resumeWhichTask(body)
		if id != "T3" {
			resumeReply(w, resumeGoodFile(id))
			return
		}
		mu.Lock()
		t3Prompts = append(t3Prompts, body)
		mu.Unlock()

		// The one behaviour under test, and the one a real coder has: shown the
		// compiler's verdict on its last attempt, it fixes it. Shown nothing, it
		// makes the same mistake again.
		if strings.Contains(body, "DID NOT COMPILE") {
			resumeReply(w, resumeGoodFile(id))
			return
		}
		resumeReply(w, resumeBrokenFile(id))
	})

	verifierURL := resumeSrv(t, func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		id := resumeWhichTask(string(b))
		if id == "" {
			id = "T1"
		}
		resumeReply(w, fmt.Sprintf(
			`{"criteria":[{"id":"%s-AC1","met":true,"why":"ok"}],"summary":"ok"}`, id))
	})

	reg := backend.NewRoleRegistry()
	if err := reg.Set(backend.RoleCoder, coderURL, "coder-m"); err != nil {
		t.Fatal(err)
	}
	if err := reg.Set(backend.RoleVerifier, verifierURL, "verifier-m"); err != nil {
		t.Fatal(err)
	}

	scratch := t.TempDir()
	round := func(completed []TaskResult) RunResult {
		t.Helper()
		runner, err := NewRunner(NewClient(30*time.Second), Config{
			Architect:     Endpoint{BaseURL: verifierURL, Model: "architect-m"},
			Roles:         reg,
			VerifierVotes: 1,
			// No in-run retry: the RESUME is the retry under test.
			MaxAttempts:  1,
			SkipBreaker:  true,
			SkipTests:    true,
			SkipUIReview: true,
			ScratchDir:   scratch,
			Completed:    completed,
		})
		if err != nil {
			t.Fatalf("NewRunner: %v", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		return runner.RunPlan(ctx, plan, "")
	}

	// --- round one: the plateau this item is about has to actually happen ---
	first := round(nil)
	if got := verifiedCount(first.Results); got != 3 {
		t.Fatalf("round one verified %d/6, want exactly 3 (T1, T2, T6); "+
			"the fixture no longer reproduces the situation this test is about:\n%s",
			got, describeResults(first.Results))
	}
	t3 := findResult(t, first.Results, "T3")
	if t3.Compiled == nil || *t3.Compiled {
		t.Fatalf("round one: T3 was supposed to fail the compile gate, got compiled=%v", t3.Compiled)
	}
	if promptCount() != 1 {
		t.Fatalf("round one called T3's coder %d times, want 1 with MaxAttempts=1", promptCount())
	}
	if strings.Contains(promptAt(0), "DID NOT COMPILE") {
		t.Fatal("round one's coder was shown a compile error before anything had compiled")
	}
	// The compiler's exact words, which nothing but the previous run can supply.
	gateOutput := ""
	for _, a := range t3.Attempts {
		if a.Compile != nil && a.Compile.Ran && !a.Compile.OK {
			gateOutput = a.Compile.Output
		}
	}
	if strings.TrimSpace(gateOutput) == "" {
		t.Fatal("round one recorded no compiler output for T3, so a resume has nothing to carry")
	}

	// --- round two: the resume ---
	second := round(first.Results)

	if promptCount() != 2 {
		t.Fatalf("the resume called T3's coder %d times in total, want 2", promptCount())
	}
	// The load-bearing assertion. Not "it passed this time" — WHY it passed:
	// the resumed prompt carries the previous RUN's compiler output verbatim.
	if !strings.Contains(promptAt(1), jsonEscapedFragment(gateOutput)) {
		t.Errorf("the resumed coder was not shown the build error the last run ended on.\n"+
			"want the prompt to contain:\n%s\n\nprompt was:\n%s",
			gateOutput, truncateForFailure(promptAt(1)))
	}

	if got := verifiedCount(second.Results); got != 6 {
		t.Fatalf("the resume verified %d/6, want 6.\n"+
			"A resume that hands the failing task the same prompt as last time gets the same "+
			"answer as last time, and T4/T5 stay blocked behind it forever — that is the "+
			"plateau P2-1 records.\n%s", got, describeResults(second.Results))
	}

	// --- round three: nothing left to do, and nothing re-done ---
	third := round(second.Results)
	if got := verifiedCount(third.Results); got != 6 {
		t.Fatalf("a third resume of a finished plan verified %d/6:\n%s",
			got, describeResults(third.Results))
	}
	if promptCount() != 2 {
		t.Errorf("a resume of a completed plan re-ran T3 (%d coder calls); verified work must "+
			"carry forward untouched", promptCount())
	}
}

// jsonEscapedFragment renders text the way it appears inside a recorded request
// body, which is a JSON document. A Windows compiler path contains backslashes,
// and comparing the raw string against the encoded body would fail for a reason
// that has nothing to do with the behaviour under test.
func jsonEscapedFragment(s string) string {
	encoded, err := json.Marshal(strings.TrimSpace(s))
	if err != nil {
		return strings.TrimSpace(s)
	}
	// Drop the surrounding quotes; the fragment sits inside a larger string.
	return string(encoded[1 : len(encoded)-1])
}

// TestResumeFailureIsNeverAFoundation is the safety half of the change.
//
// carriedFailures deliberately looks at work carriedResults rejects, and the
// obvious way to get this wrong is to let that work start counting as done. It
// must not: the failing task's code stays out of the workspace, out of the
// scheduler's done map, and out of every other task's context. Only the
// compiler's verdict on it, and only in that same task's own next prompt.
func TestResumeFailureIsNeverAFoundation(t *testing.T) {
	yes, no := true, false
	plan := Plan{Goal: "g", Tasks: []Task{
		{ID: "T1", Files: []string{"a/a.go"}},
		{ID: "T3", Files: []string{"c/c.go"}, Needs: []string{"T1"}},
		{ID: "T4", Files: []string{"d/d.go"}, Needs: []string{"T3"}},
	}}

	completed := []TaskResult{
		{
			Task: Task{ID: "T1"}, Status: StatusVerified, Compiled: &yes,
			Files: []GeneratedFile{{Path: "a/a.go", Content: "package a\n"}},
		},
		{
			Task: Task{ID: "T3"}, Status: StatusUnverified, Compiled: &no,
			Files: []GeneratedFile{{Path: "c/c.go", Content: "package c\nfunc Broken( {}\n"}},
			Final: "c/c.go\n```go\npackage c\nfunc Broken( {}\n```\n",
			Attempts: []Attempt{{
				N:       1,
				Code:    "c/c.go\n```go\npackage c\nfunc Broken( {}\n```\n",
				Compile: &GateResult{Ran: true, OK: false, Output: "c/c.go:2:19: syntax error: unexpected {"},
			}},
		},
	}

	r := &Runner{cfg: Config{Completed: completed}}
	carried := r.carriedResults(plan)
	failures := r.carriedFailures(plan, carried)

	// 1. The failure is remembered.
	pf, ok := failures["T3"]
	if !ok {
		t.Fatal("T3 failed to compile last run and nothing was remembered about it")
	}
	if !strings.Contains(pf.CompileOutput, "syntax error") {
		t.Errorf("the compiler's words were not kept: %q", pf.CompileOutput)
	}
	if !strings.Contains(pf.Code, "func Broken(") {
		t.Errorf("the code the error refers to was not kept: %q", pf.Code)
	}

	// 2. It is NOT treated as finished work.
	if len(carried) != 1 || carried[0].Task.ID != "T1" {
		t.Fatalf("carried:\n%s\nunverified work must never be carried as a foundation",
			describeResults(carried))
	}
	ws := NewWorkspace()
	r.seedWorld(ws, carried)
	for _, f := range ws.Files() {
		if SafeRelPath(f.Path) == "c/c.go" {
			t.Error("the failing task's code reached the workspace; later tasks would compile against it")
		}
	}

	// 3. It does not satisfy a dependency. T4 needs T3, and T3 has not landed.
	done := map[string]TaskResult{}
	for _, c := range carried {
		done[c.Task.ID] = c
	}
	ready, held := splitReadyTasks([]Task{plan.Tasks[2]}, done)
	if len(ready) != 0 || len(held) != 1 {
		t.Errorf("T4 was released despite T3 not building: ready=%v held=%v", ready, held)
	}

	// 4. A task that eventually PASSED carries no failure, even though it has a
	//    failed attempt on the way. Otherwise every resume would re-litigate
	//    work that is already done.
	passedAfterStumbling := []TaskResult{{
		Task: Task{ID: "T1"}, Status: StatusVerified, Compiled: &yes,
		Files: []GeneratedFile{{Path: "a/a.go", Content: "package a\n"}},
		Attempts: []Attempt{
			{N: 1, Code: "x", Compile: &GateResult{Ran: true, OK: false, Output: "boom"}},
			{N: 2, Code: "y", Compile: &GateResult{Ran: true, OK: true}},
		},
	}}
	r2 := &Runner{cfg: Config{Completed: passedAfterStumbling}}
	if got := r2.carriedFailures(plan, r2.carriedResults(plan)); len(got) != 0 {
		t.Errorf("a verified task carried a failure forward: %v", got)
	}

	// 5. A fresh run has nothing to remember.
	fresh := &Runner{cfg: Config{}}
	if got := fresh.carriedFailures(plan, nil); got != nil {
		t.Errorf("a fresh run produced %d carried failures", len(got))
	}
}

func verifiedCount(results []TaskResult) int {
	n := 0
	for _, r := range results {
		if r.Status == StatusVerified {
			n++
		}
	}
	return n
}

func findResult(t *testing.T, results []TaskResult, id string) TaskResult {
	t.Helper()
	for _, r := range results {
		if r.Task.ID == id {
			return r
		}
	}
	t.Fatalf("no result for %s", id)
	return TaskResult{}
}

func describeResults(results []TaskResult) string {
	var b strings.Builder
	for _, r := range results {
		compiled := "nil"
		if r.Compiled != nil {
			compiled = fmt.Sprintf("%v", *r.Compiled)
		}
		fmt.Fprintf(&b, "  %-4s %-11s compiled=%-5s attempts=%d %s\n",
			r.Task.ID, r.Status, compiled, len(r.Attempts), r.Err)
	}
	return b.String()
}

func truncateForFailure(s string) string {
	const max = 4000
	if len(s) <= max {
		return s
	}
	return s[:max] + "\n... (truncated)"
}
