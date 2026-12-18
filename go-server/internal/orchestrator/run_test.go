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
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

// fakeModel is a scripted OpenAI-compatible endpoint. Each call pops the next
// scripted reply, so a test can make attempt 1 fail and attempt 2 pass.
type fakeModel struct {
	mu      sync.Mutex
	replies []string
	calls   []string // request bodies, for asserting what a role was shown
	status  int
	// reasoning simulates a model that thought instead of answering — the
	// failure that costs a task its verdict.
	reasoning string
	finish    string
}

func (f *fakeModel) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// io.ReadAll, not a single Read: Read fills the buffer only as far as the
	// next chunk boundary, so a request larger than one chunk was recorded with
	// a tail of NUL bytes. That stayed invisible while the prompts were short
	// and broke the moment the architect's system prompt grew — a test failing
	// for a reason that had nothing to do with the change under test.
	body, _ := io.ReadAll(r.Body)

	f.mu.Lock()
	f.calls = append(f.calls, string(body))
	var reply string
	if len(f.replies) > 0 {
		reply = f.replies[0]
		if len(f.replies) > 1 {
			f.replies = f.replies[1:]
		}
	}
	status, finish, reasoning := f.status, f.finish, f.reasoning
	f.mu.Unlock()

	if status != 0 && status != http.StatusOK {
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`{"error":{"message":"scripted failure"}}`))
		return
	}
	if finish == "" {
		finish = "stop"
	}
	resp := map[string]any{
		"choices": []map[string]any{{
			"message":       map[string]any{"content": reply, "reasoning": reasoning},
			"finish_reason": finish,
		}},
		"usage": map[string]int{"prompt_tokens": 10, "completion_tokens": 20},
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func (f *fakeModel) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func (f *fakeModel) lastCall() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.calls) == 0 {
		return ""
	}
	return f.calls[len(f.calls)-1]
}

// harness wires four fake models into a Runner.
type harness struct {
	architect, coder, verifier, breaker, tester *fakeModel
	runner                                      *Runner
}

func newHarness(t *testing.T, cfgMut func(*Config)) *harness {
	t.Helper()
	h := &harness{
		architect: &fakeModel{}, coder: &fakeModel{},
		verifier: &fakeModel{}, breaker: &fakeModel{}, tester: &fakeModel{},
	}
	srv := func(f *fakeModel) string {
		s := httptest.NewServer(f)
		t.Cleanup(s.Close)
		return s.URL
	}
	reg := backend.NewRoleRegistry()
	if err := reg.Set(backend.RoleCoder, srv(h.coder), "coder-m"); err != nil {
		t.Fatal(err)
	}
	if err := reg.Set(backend.RoleVerifier, srv(h.verifier), "verifier-m"); err != nil {
		t.Fatal(err)
	}
	if err := reg.Set(backend.RoleTester, srv(h.tester), "tester-m"); err != nil {
		t.Fatal(err)
	}
	if err := reg.Set(backend.RoleBreaker, srv(h.breaker), "breaker-m"); err != nil {
		t.Fatal(err)
	}

	cfg := Config{
		Architect: Endpoint{BaseURL: srv(h.architect), Model: "architect-m", APIKey: "sk-test"},
		Roles:     reg,
		// One verdict per attempt. These tests script exact replies and assert
		// how the LOOP behaves, so a three-vote panel would consume three
		// scripted answers per attempt and every count would be about the panel
		// instead of the thing under test. The panel has its own entry.
		VerifierVotes: 1,
		// These tests exercise orchestration with scripted, non-compiling
		// fixtures. The gate has its own tests against real code.
		SkipCompileGate: true,
	}
	if cfgMut != nil {
		cfgMut(&cfg)
	}
	runner, err := NewRunner(NewClient(5*time.Second), cfg)
	if err != nil {
		t.Fatalf("NewRunner: %v", err)
	}
	h.runner = runner
	return h
}

const onePlanTask = `{"goal":"g","tasks":[{"id":"T1","title":"do it","detail":"details",
 "criteria":[{"id":"T1-AC1","text":"returns an error on empty input"}]}]}`

const passVerdict = `{"criteria":[{"id":"T1-AC1","met":true,"why":"line 4 returns ErrEmpty"}],"summary":"ok"}`
const failVerdict = `{"criteria":[{"id":"T1-AC1","met":false,"why":"no empty check anywhere"}],"summary":"no"}`
const cleanBreaker = `{"attacks":[],"notes":"tried nil, empty, huge"}`

func TestRunHappyPath(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"```go\nfunc F() {}\n```"}
	h.verifier.replies = []string{passVerdict}
	h.breaker.replies = []string{cleanBreaker}

	res, err := h.runner.Run(context.Background(), "build a thing", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if !res.Verified() {
		t.Fatalf("run not verified: %+v", res.Results[0])
	}
	if got := res.Results[0].Status; got != StatusVerified {
		t.Errorf("status = %q, want %q", got, StatusVerified)
	}
	if n := len(res.Results[0].Attempts); n != 1 {
		t.Errorf("attempts = %d, want 1", n)
	}
}

// The core independence property: the verifier must never be shown the coder's
// reasoning, and must be shown the criteria verbatim.
func TestVerifierIsBlindToCoderReasoning(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"```go\nfunc F() {}\n```\nAssumption: I decided empty means nil, trust me."}
	h.verifier.replies = []string{passVerdict}
	h.breaker.replies = []string{cleanBreaker}

	if _, err := h.runner.Run(context.Background(), "g", ""); err != nil {
		t.Fatalf("Run: %v", err)
	}

	seen := h.verifier.lastCall()
	if !strings.Contains(seen, "T1-AC1") {
		t.Error("verifier was not shown the criterion id it must grade")
	}
	if !strings.Contains(seen, "returns an error on empty input") {
		t.Error("verifier was not shown the criterion text")
	}
	// The coder's code IS shown; its self-justifying prose rides along with it
	// in the same response, which is unavoidable. What must never appear is a
	// separate channel of the coder's rationale — nor any prior verdict.
	if strings.Contains(seen, "no empty check anywhere") {
		t.Error("verifier was primed with a previous verdict")
	}
}

func TestFailedVerdictTriggersRevisionWithUnmetCriteria(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\n// attempt one\nfunc F() {}\n```", "internal/x.go\n```go\npackage x\n\n// attempt two\nfunc F() {}\n```"}
	h.verifier.replies = []string{failVerdict, passVerdict}
	h.breaker.replies = []string{cleanBreaker}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if res.Results[0].Status != StatusVerified {
		t.Fatalf("status = %q, want verified after revision", res.Results[0].Status)
	}
	if n := len(res.Results[0].Attempts); n != 2 {
		t.Fatalf("attempts = %d, want 2", n)
	}
	// The second coder call must carry the reviewer's specific objection,
	// otherwise the revision is just a re-roll of the same prompt.
	second := h.coder.lastCall()
	if !strings.Contains(second, "no empty check anywhere") {
		t.Error("revision prompt did not include the unmet criterion's reason")
	}
	if !strings.Contains(second, "attempt one") {
		t.Error("revision prompt did not include the previous attempt")
	}
}

func TestRunsOutOfAttemptsIsUnverifiedNotVerified(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxAttempts = 2 })
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\n// bad code\nfunc F() {}\n```"}
	h.verifier.replies = []string{failVerdict}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if res.Verified() {
		t.Fatal("exhausted attempts reported as verified")
	}
	if got := res.Results[0].Status; got != StatusUnverified {
		t.Errorf("status = %q, want %q", got, StatusUnverified)
	}
	// The work is kept — it is usually close — but unlabelled as trustworthy.
	if !strings.Contains(res.Results[0].Final, "bad code") {
		t.Error("final output was discarded")
	}
	if h.breaker.callCount() != 0 {
		t.Error("breaker ran on code that never passed verification")
	}
}

// A high-severity attack must block, even with every criterion met.
func TestHighSeverityAttackBlocksAndFeedsBack(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\n// v1\nfunc F() {}\n```", "internal/x.go\n```go\npackage x\n\n// v2\nfunc F() {}\n```"}
	h.verifier.replies = []string{passVerdict}
	h.breaker.replies = []string{
		`{"attacks":[{"input":"[]int{}","expected":"error","actual":"panic: index out of range","severity":"high"}]}`,
		cleanBreaker,
	}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if res.Results[0].Status != StatusVerified {
		t.Fatalf("status = %q, want verified after fixing the attack", res.Results[0].Status)
	}
	if !strings.Contains(h.coder.lastCall(), "panic: index out of range") {
		t.Error("the landed attack was not fed back to the coder")
	}
}

// Low and medium findings are advisory. Gating on them means nothing ever ships.
func TestLowSeverityAttackDoesNotBlock(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\n// v1\nfunc F() {}\n```"}
	h.verifier.replies = []string{passVerdict}
	h.breaker.replies = []string{
		`{"attacks":[{"input":"x=1","expected":"nicer name","actual":"terse name","severity":"low"}]}`,
	}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if res.Results[0].Status != StatusVerified {
		t.Errorf("status = %q; a low-severity nit must not block", res.Results[0].Status)
	}
	if n := len(res.Results[0].Attempts); n != 1 {
		t.Errorf("attempts = %d, want 1", n)
	}
}

// The single most important negative test: a verifier response that cannot be
// parsed must fail the task, never pass it.
func TestUnparseableVerdictFailsClosed(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\n// code\nfunc F() {}\n```"}
	h.verifier.replies = []string{"Sure! The code looks great to me."}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run returned error at run level: %v", err)
	}
	if res.Verified() {
		t.Fatal("unparseable verdict produced a verified run")
	}
	// UNVERIFIED, not FAILED — and the distinction is load-bearing.
	//
	// Nothing reviewed this code, so it must not carry a verified badge. But it
	// compiled and it exists, and "failed" is what blocks every task that
	// depends on it. Measured: one verifier reply that omitted its criteria
	// marked a compiling, spec-passing task as failed, which then blocked the
	// three tasks downstream and ended a four-task run in four minutes. A
	// reviewer that cannot format an answer is not evidence about the code.
	if got := res.Results[0].Status; got != StatusUnverified {
		t.Errorf("status = %q, want %q", got, StatusUnverified)
	}
	// And the reason has to survive, or the run is inexplicable.
	if !strings.Contains(res.Results[0].Err, "verdict") {
		t.Errorf("Err = %q, want it to name the unusable verdict", res.Results[0].Err)
	}
}

// A verifier that grades only some criteria must not produce a pass.
func TestVerdictMissingACriterionFailsClosed(t *testing.T) {
	twoCriteria := `{"goal":"g","tasks":[{"id":"T1","title":"t","detail":"d","criteria":[
	  {"id":"T1-AC1","text":"one"},{"id":"T1-AC2","text":"two"}]}]}`
	h := newHarness(t, nil)
	h.architect.replies = []string{twoCriteria}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\n// code\nfunc F() {}\n```"}
	h.verifier.replies = []string{`{"criteria":[{"id":"T1-AC1","met":true,"why":"ok"}],"summary":"lgtm"}`}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if res.Verified() {
		t.Fatal("a verdict that skipped a criterion produced a verified run")
	}
	if !strings.Contains(res.Results[0].Err, "T1-AC2") {
		t.Errorf("error should name the ungraded criterion, got %q", res.Results[0].Err)
	}
}

func TestTruncatedImplementationFailsLoudly(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"func F() { // cut off here"}
	h.coder.finish = "length"

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if res.Results[0].Status != StatusFailed {
		t.Fatalf("status = %q, want failed", res.Results[0].Status)
	}
	if !strings.Contains(res.Results[0].Err, "truncated") {
		t.Errorf("error should say the output was truncated, got %q", res.Results[0].Err)
	}
	if h.verifier.callCount() != 0 {
		t.Error("verifier judged a truncated implementation")
	}
}

func TestArchitectErrorAbortsBeforeSpendingStackTime(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.status = http.StatusUnauthorized

	_, err := h.runner.Run(context.Background(), "g", "")
	if err == nil {
		t.Fatal("expected an error when the architect rejects the key")
	}
	if !strings.Contains(err.Error(), "architect") {
		t.Errorf("error should name the architect, got %q", err)
	}
	if h.coder.callCount() != 0 {
		t.Error("coder ran despite no plan")
	}
}

func TestArchitectKeyIsSentAsBearerAndLocalRolesGetNoKey(t *testing.T) {
	var archAuth, coderAuth string
	archSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		archAuth = r.Header.Get("Authorization")
		_, _ = fmt.Fprintf(w, `{"choices":[{"message":{"content":%q},"finish_reason":"stop"}]}`, onePlanTask)
	}))
	defer archSrv.Close()
	coderSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		coderAuth = r.Header.Get("Authorization")
		_, _ = fmt.Fprint(w, `{"choices":[{"message":{"content":"code"},"finish_reason":"stop"}]}`)
	}))
	defer coderSrv.Close()
	verSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprintf(w, `{"choices":[{"message":{"content":%q},"finish_reason":"stop"}]}`, passVerdict)
	}))
	defer verSrv.Close()

	reg := backend.NewRoleRegistry()
	_ = reg.Set(backend.RoleCoder, coderSrv.URL, "c")
	_ = reg.Set(backend.RoleVerifier, verSrv.URL, "v")

	runner, err := NewRunner(NewClient(5*time.Second), Config{
		Architect:   Endpoint{BaseURL: archSrv.URL, Model: "a", APIKey: "sk-secret"},
		Roles:       reg,
		SkipBreaker: true,
	})
	if err != nil {
		t.Fatalf("NewRunner: %v", err)
	}
	if _, err := runner.Run(context.Background(), "g", ""); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if archAuth != "Bearer sk-secret" {
		t.Errorf("architect Authorization = %q, want the bearer token", archAuth)
	}
	// The OpenRouter key must never be sent to a local endpoint.
	if coderAuth != "" {
		t.Errorf("local coder received an Authorization header: %q", coderAuth)
	}
}

// A stack missing a role must be rejected at construction, not discovered
// mid-run — and never quietly downgraded to "verified without a verifier".
func TestIncompleteStackIsRejectedUpFront(t *testing.T) {
	reg := backend.NewRoleRegistry()
	_ = reg.Set(backend.RoleCoder, "http://127.0.0.1:1", "c")

	_, err := NewRunner(NewClient(time.Second), Config{
		Architect: Endpoint{BaseURL: "http://127.0.0.1:2", Model: "a"},
		Roles:     reg,
	})
	if err == nil {
		t.Fatal("a stack with no verifier was accepted")
	}
	if !strings.Contains(err.Error(), "verifier") || !strings.Contains(err.Error(), "breaker") {
		t.Errorf("error should name both missing roles, got %q", err)
	}
}

func TestSkipBreakerDoesNotRequireBreakerRole(t *testing.T) {
	reg := backend.NewRoleRegistry()
	_ = reg.Set(backend.RoleCoder, "http://127.0.0.1:1", "c")
	_ = reg.Set(backend.RoleVerifier, "http://127.0.0.1:2", "v")

	if _, err := NewRunner(NewClient(time.Second), Config{
		Architect:   Endpoint{BaseURL: "http://127.0.0.1:3", Model: "a"},
		Roles:       reg,
		SkipBreaker: true,
	}); err != nil {
		t.Fatalf("SkipBreaker run rejected for a missing breaker: %v", err)
	}
}

func TestCancellationStopsRemainingTasks(t *testing.T) {
	twoTasks := `{"goal":"g","tasks":[
	  {"id":"T1","title":"a","detail":"d","criteria":[{"id":"T1-AC1","text":"x"}]},
	  {"id":"T2","title":"b","detail":"d","criteria":[{"id":"T2-AC1","text":"y"}]}]}`
	h := newHarness(t, nil)
	h.architect.replies = []string{twoTasks}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\n// code\nfunc F() {}\n```"}
	h.verifier.replies = []string{passVerdict}
	h.breaker.replies = []string{cleanBreaker}

	ctx, cancel := context.WithCancel(context.Background())
	h.runner.OnEvent = func(e Event) {
		if e.Kind == "task_done" && e.TaskID == "T1" {
			cancel()
		}
	}
	res, err := h.runner.Run(ctx, "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if len(res.Results) != 2 {
		t.Fatalf("results = %d, want 2", len(res.Results))
	}
	if res.Results[1].Status != StatusFailed {
		t.Errorf("T2 status = %q, want failed after cancellation", res.Results[1].Status)
	}
}

func TestEventsReportProgress(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\n// code\nfunc F() {}\n```"}
	h.verifier.replies = []string{passVerdict}
	h.breaker.replies = []string{cleanBreaker}

	var kinds []string
	h.runner.OnEvent = func(e Event) { kinds = append(kinds, e.Kind) }
	if _, err := h.runner.Run(context.Background(), "g", ""); err != nil {
		t.Fatalf("Run: %v", err)
	}
	// The acceptance gate runs once at the end of every run, after the last
	// task, and announces itself before it starts. It is part of the shape.
	want := []string{"plan", "task_start", "coder", "tester", "tester", "verifier", "breaker", "task_done", "acceptance"}
	if strings.Join(kinds, ",") != strings.Join(want, ",") {
		t.Errorf("events = %v, want %v", kinds, want)
	}
}

// An edited plan must execute EXACTLY as edited — re-planning from the goal
// would silently discard the engineer's changes, which is the one thing a
// review step must never do.
func TestRunPlanExecutesTheGivenPlanWithoutCallingArchitect(t *testing.T) {
	h := newHarness(t, nil)
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\n// code\nfunc F() {}\n```"}
	h.verifier.replies = []string{`{"criteria":[{"id":"EDITED-1","met":true,"why":"line 1"}],"summary":"ok"}`}
	h.breaker.replies = []string{cleanBreaker}

	edited := Plan{Goal: "g", Tasks: []Task{{
		ID: "EDITED", Title: "hand-written task", Detail: "do the edited thing",
		Criteria: []Criterion{{ID: "EDITED-1", Text: "the engineer's own criterion"}},
	}}}

	res := h.runner.RunPlan(context.Background(), edited, "")

	if h.architect.callCount() != 0 {
		t.Error("RunPlan called the architect; the edited plan must be used verbatim")
	}
	if res.Results[0].Status != StatusVerified {
		t.Fatalf("status = %q", res.Results[0].Status)
	}
	if !strings.Contains(h.coder.lastCall(), "the engineer's own criterion") {
		t.Error("the coder was not given the edited criterion")
	}
}

// Whitespace from a text box must not defeat the verifier's coverage check.
func TestRunPlanNormalizesEditedIDs(t *testing.T) {
	h := newHarness(t, nil)
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\n// code\nfunc F() {}\n```"}
	h.verifier.replies = []string{`{"criteria":[{"id":"AC1","met":true,"why":"ok"}],"summary":"ok"}`}
	h.breaker.replies = []string{cleanBreaker}

	res := h.runner.RunPlan(context.Background(), Plan{Goal: "g", Tasks: []Task{{
		ID: "  T1  ", Title: "t", Detail: "d",
		Criteria: []Criterion{{ID: "  AC1 ", Text: "x"}},
	}}}, "")

	if res.Results[0].Status != StatusVerified {
		t.Fatalf("status = %q; padded IDs should have been trimmed, got err %q",
			res.Results[0].Status, res.Results[0].Err)
	}
}

func TestRefineSendsCurrentPlanAndFeedback(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.replies = []string{
		`{"goal":"g","tasks":[{"id":"T1","title":"merged","detail":"d",
		  "criteria":[{"id":"T1-AC1","text":"still testable"}]}]}`,
	}
	original := Plan{Goal: "g", Tasks: []Task{
		{ID: "T1", Title: "first", Detail: "d1", Criteria: []Criterion{{ID: "T1-AC1", Text: "one"}}},
		{ID: "T2", Title: "second", Detail: "d2", Criteria: []Criterion{{ID: "T2-AC1", Text: "two"}}},
	}}

	revised, err := h.runner.Refine(context.Background(), original, "merge these into one task")
	if err != nil {
		t.Fatalf("Refine: %v", err)
	}
	if len(revised.Tasks) != 1 {
		t.Errorf("revised task count = %d, want 1", len(revised.Tasks))
	}
	sent := h.architect.lastCall()
	if !strings.Contains(sent, "merge these into one task") {
		t.Error("feedback was not sent to the architect")
	}
	if !strings.Contains(sent, "T2") {
		t.Error("the current plan was not sent to the architect")
	}
}

func TestRefineRejectsEmptyFeedbackWithoutSpendingACall(t *testing.T) {
	h := newHarness(t, nil)
	plan := Plan{Goal: "g", Tasks: []Task{{ID: "T1", Title: "t", Detail: "d",
		Criteria: []Criterion{{ID: "A", Text: "x"}}}}}

	if _, err := h.runner.Refine(context.Background(), plan, "   "); err == nil {
		t.Error("empty feedback accepted")
	}
	if h.architect.callCount() != 0 {
		t.Error("architect was called for empty feedback")
	}
}

// Deleting a task's criteria in a text box is easy; running the result would
// produce code that nothing graded.
func TestValidatePlanRejectsEditsThatRemoveVerifiability(t *testing.T) {
	cases := map[string]Plan{
		"no tasks":    {Goal: "g"},
		"no criteria": {Goal: "g", Tasks: []Task{{ID: "T1", Title: "t"}}},
		"empty crit":  {Goal: "g", Tasks: []Task{{ID: "T1", Title: "t", Criteria: []Criterion{{ID: "A", Text: "  "}}}}},
		"no title":    {Goal: "g", Tasks: []Task{{ID: "T1", Criteria: []Criterion{{ID: "A", Text: "x"}}}}},
		"dup task id": {Goal: "g", Tasks: []Task{
			{ID: "T1", Title: "a", Criteria: []Criterion{{ID: "A", Text: "x"}}},
			{ID: "T1", Title: "b", Criteria: []Criterion{{ID: "B", Text: "y"}}}}},
		"dup crit id": {Goal: "g", Tasks: []Task{{ID: "T1", Title: "t", Criteria: []Criterion{
			{ID: "A", Text: "x"}, {ID: "A", Text: "y"}}}}},
	}
	for name, p := range cases {
		if err := ValidatePlan(p); err == nil {
			t.Errorf("%s: accepted an unrunnable plan", name)
		}
	}
}

// Each architect call is stateless: it never saw the JSON shape from an earlier
// turn. A refine prompt that says "the same shape as before" is referring to a
// conversation that does not exist, and the model returns something else.
func TestRefinePromptSpellsOutTheSchema(t *testing.T) {
	for _, want := range []string{`"tasks"`, `"criteria"`, `"id"`, `"text"`} {
		if !strings.Contains(refineSystem, want) {
			t.Errorf("refine prompt does not specify %s; it cannot rely on a shape shown in a previous turn", want)
		}
	}
	if strings.Contains(refineSystem, "same shape as before") {
		t.Error("refine prompt refers to a prior turn that does not exist in a stateless call")
	}
}

// The caller must be able to tell whose fault a bad plan is.
func TestParsePlanBlamesTheArchitect(t *testing.T) {
	_, err := ParsePlan(`{"goal":"g","tasks":[]}`)
	if err == nil {
		t.Fatal("empty task list accepted")
	}
	if !strings.Contains(err.Error(), "architect") {
		t.Errorf("error should attribute the fault to the architect, got %q", err)
	}
}

// A failed task must announce itself. Without a task_done event the UI leaves
// the row spinning "working" while later tasks start, run and report — the
// failure is invisible until the whole run ends.
func TestFailedTaskEmitsTaskDone(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.replies = []string{onePlanTask}
	h.coder.status = http.StatusInternalServerError

	var done []Event
	h.runner.OnEvent = func(e Event) {
		if e.Kind == "task_done" {
			done = append(done, e)
		}
	}
	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if res.Results[0].Status != StatusFailed {
		t.Fatalf("status = %q, want failed", res.Results[0].Status)
	}
	if len(done) != 1 {
		t.Fatalf("task_done events = %d, want 1 — a failed task never told the UI it stopped", len(done))
	}
	if done[0].Status != StatusFailed {
		t.Errorf("task_done status = %q, want failed", done[0].Status)
	}
	if done[0].Message == "" {
		t.Error("task_done for a failure carried no reason")
	}
}

// Each task must be written against the code that actually exists. Verified-in-
// isolation tasks produced a limiter with NewLimiter(rate, capacity, clock) and
// a registry calling NewLimiter(capacity, rate) — both "verified", package did
// not compile.
func TestLaterTasksSeePriorTaskCode(t *testing.T) {
	twoTasks := `{"goal":"g","tasks":[
	  {"id":"T1","title":"limiter","detail":"d","criteria":[{"id":"T1-AC1","text":"x"}]},
	  {"id":"T2","title":"registry","detail":"d","criteria":[{"id":"T2-AC1","text":"y"}]}]}`

	h := newHarness(t, nil)
	h.architect.replies = []string{twoTasks}
	h.coder.replies = []string{
		"internal/limiter/limiter.go\n```go\npackage limiter\n\nfunc NewLimiter(rate, capacity float64, c Clock) *Limiter { return nil }\n```",
		"internal/x.go\n```go\npackage x\n\n// registry code\nfunc F() {}\n```",
	}
	h.verifier.replies = []string{
		`{"criteria":[{"id":"T1-AC1","met":true,"why":"ok"}],"summary":"ok"}`,
		`{"criteria":[{"id":"T2-AC1","met":true,"why":"ok"}],"summary":"ok"}`,
	}
	h.breaker.replies = []string{cleanBreaker}

	if _, err := h.runner.Run(context.Background(), "g", ""); err != nil {
		t.Fatalf("Run: %v", err)
	}

	// The coder's second call must carry task one's actual signature.
	coderPrompt := h.coder.lastCall()
	if !strings.Contains(coderPrompt, "NewLimiter(rate, capacity float64, c Clock)") {
		t.Error("task 2's coder was not shown task 1's real signature; it can only guess")
	}
	// So must the verifier's, or it cannot catch a mismatched call.
	verifierPrompt := h.verifier.lastCall()
	if !strings.Contains(verifierPrompt, "NewLimiter(rate, capacity float64, c Clock)") {
		t.Error("task 2's verifier judged in isolation; a wrong-signature call would pass")
	}
}

// The first task has no prior work and must not be handed an empty header.
func TestFirstTaskHasNoPriorWorkSection(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\n// code\nfunc F() {}\n```"}
	h.verifier.replies = []string{passVerdict}
	h.breaker.replies = []string{cleanBreaker}

	if _, err := h.runner.Run(context.Background(), "g", ""); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if strings.Contains(h.coder.lastCall(), "CODE ALREADY WRITTEN") {
		t.Error("the first task was told about prior work that does not exist")
	}
}

// A budget that a reasoning model exhausts on thinking alone is not a budget.
func TestCoderBudgetLeavesRoomForOutput(t *testing.T) {
	cfg := Config{}.withDefaults()
	if cfg.CoderMaxTokens <= 16000 {
		t.Errorf("CoderMaxTokens = %d; 16000 was measured to be entirely consumed by reasoning on a real task",
			cfg.CoderMaxTokens)
	}
}

// Locks the OpenRouter wire contract. Verified against the live endpoint:
// this exact shape returns 401 (auth) rather than 400 (malformed), so once a
// key is supplied nothing else has to change.
func TestArchitectRequestMatchesOpenRouterContract(t *testing.T) {
	var gotPath, gotAuth, gotReferer, gotTitle, gotCT string
	var body map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		gotReferer = r.Header.Get("HTTP-Referer")
		gotTitle = r.Header.Get("X-Title")
		gotCT = r.Header.Get("Content-Type")
		_ = json.NewDecoder(r.Body).Decode(&body)
		_, _ = fmt.Fprintf(w, `{"choices":[{"message":{"content":%q},"finish_reason":"stop"}]}`, onePlanTask)
	}))
	defer srv.Close()

	reg := backend.NewRoleRegistry()
	_ = reg.Set(backend.RoleCoder, "http://127.0.0.1:1", "c")
	_ = reg.Set(backend.RoleVerifier, "http://127.0.0.1:2", "v")
	runner, err := NewRunner(NewClient(5*time.Second), Config{
		Architect: Endpoint{
			BaseURL: srv.URL, Model: "deepseek/deepseek-chat", APIKey: "sk-or-v1-test",
			Referer: "https://rigrun.local", Title: "RigRun Orchestrator",
		},
		Roles: reg, SkipBreaker: true,
	})
	if err != nil {
		t.Fatalf("NewRunner: %v", err)
	}
	if _, err := runner.Plan(context.Background(), "build a thing", ""); err != nil {
		t.Fatalf("Plan: %v", err)
	}

	if gotPath != "/v1/chat/completions" {
		t.Errorf("path = %q, want /v1/chat/completions", gotPath)
	}
	if gotAuth != "Bearer sk-or-v1-test" {
		t.Errorf("Authorization = %q", gotAuth)
	}
	if gotCT != "application/json" {
		t.Errorf("Content-Type = %q", gotCT)
	}
	// OpenRouter attribution headers — wrong or missing means the request is
	// unattributed on the dashboard, which is how spend becomes untraceable.
	if gotReferer != "https://rigrun.local" || gotTitle != "RigRun Orchestrator" {
		t.Errorf("attribution headers = %q / %q", gotReferer, gotTitle)
	}
	// The model id must go through verbatim — no allowlist, no rewriting.
	if body["model"] != "deepseek/deepseek-chat" {
		t.Errorf("model = %v, want the id passed through unchanged", body["model"])
	}
	if body["stream"] != false {
		t.Errorf("stream = %v, want false", body["stream"])
	}
	if rf, ok := body["response_format"].(map[string]any); !ok || rf["type"] != "json_object" {
		t.Errorf("response_format = %v, want json_object for the planner", body["response_format"])
	}
}

func (f *fakeModel) allCalls() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.calls...)
}
