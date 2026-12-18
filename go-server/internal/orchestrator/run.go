// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

// TaskStatus is the outcome of one task's loop.
type TaskStatus string

const (
	// StatusVerified means every criterion was met and no high-severity attack
	// landed. This is the only status that should be treated as done.
	StatusVerified TaskStatus = "verified"
	// StatusUnverified means the code exists but did not clear review within
	// the attempt budget. The output is kept — it is usually most of the way
	// there — but it is explicitly NOT trustworthy.
	StatusUnverified TaskStatus = "unverified"
	// StatusFailed means the loop could not complete: a model errored, a
	// response would not parse, or the context was cancelled.
	StatusFailed TaskStatus = "failed"
)

// Attempt records one pass through coder → verifier → breaker.
type Attempt struct {
	N       int           `json:"n"`
	Code    string        `json:"code"`
	Verdict *Verdict      `json:"verdict,omitempty"`
	Attacks *AttackReport `json:"attacks,omitempty"`
	// Compile records whether the code built, and the compiler output if not.
	Compile *GateResult `json:"compile,omitempty"`
	// Guidance is advice the cloud architect gave when this attempt escalated.
	Guidance string `json:"guidance,omitempty"`
	// SpecTests are the tests written WITHOUT sight of this code, kept so a
	// rejection can be read afterwards.
	//
	// They were applied to a throwaway probe workspace and discarded. The
	// strongest gate in the system therefore produced verdicts nobody could
	// audit: an event bus was failed three times by
	// TestSpec_AC3_UnsubscribeStopsDelivery, and the file that failed it existed
	// nowhere in the record — so whether the code had a race or the test
	// asserted something a buffered channel cannot promise was unanswerable.
	//
	// It also makes the gate self-defeating in the one place it matters most.
	// Deciding whether a FAILING blind test is right is impossible when the test
	// is gone, and that decision is the largest remaining category of unexplained
	// failure.
	SpecTests []GeneratedFile `json:"spec_tests,omitempty"`
	// Surface is public API this attempt's diff added that nothing asked for
	// and nothing uses. Empty on every attempt that behaved.
	//
	// Recorded rather than only reported, because the finding has to survive
	// into the artifact a person reads: the case this was built for was caught
	// by hand, after the fact, out of a scratch directory.
	Surface []Export `json:"surface,omitempty"`
	// Err is set when this attempt aborted partway. Recorded rather than
	// discarded so a run that fails on attempt 3 still shows attempts 1 and 2.
	Err      string        `json:"error,omitempty"`
	Duration time.Duration `json:"duration_ns"`
}

// TaskResult is the rollup for one task.
type TaskResult struct {
	Task     Task       `json:"task"`
	Status   TaskStatus `json:"status"`
	Attempts []Attempt  `json:"attempts"`
	// Final is the last code produced, whatever the status. Empty only when
	// the coder never returned anything.
	Final string `json:"final"`
	// Files is Final parsed into named files. The UI renders this rather than
	// the raw blob: a build produces files, and a wall of markdown makes the
	// user scroll to find out what was even created.
	Files []GeneratedFile `json:"files,omitempty"`
	// UIReview is an adversarial argument about whether a user-facing change
	// SHOULD exist, present only when the task touched the interface.
	//
	// Deliberately not a gate. Every other field here records something a
	// machine established; this records an opinion, it can be wrong, and it
	// never blocks a task. It exists because a control can compile, pass every
	// test, do exactly what its author intended, and still make the product
	// worse — and nothing else in this system asks that question.
	UIReview *UIVerdict `json:"ui_review,omitempty"`
	// Compiled records whether a real compiler judged this task: true (built),
	// false (did not build), or nil (no toolchain could judge it).
	//
	// The UI needs this to label the result honestly. "Verified" after three
	// models read the code is a materially weaker claim than "verified" after a
	// compiler agreed, and collapsing the two is how a syntax error shipped
	// wearing a green badge.
	Compiled *bool `json:"compiled,omitempty"`
	// SpecTested records whether tests written WITHOUT sight of this code were
	// actually executed against it: true (they ran and passed), false (they ran
	// and failed), or nil (they never ran).
	//
	// Three states for the same reason Compiled has them, and it matters more
	// here. Measured across a thirteen-run series, the specification file failed
	// to compile on roughly half of all tasks — and when it does, the task can
	// still finish VERIFIED on the strength of the compiler and two model
	// opinions. That is exactly the chain that once passed a parser in which
	// every let-statement was broken, with the verifier calling it 3/3.
	//
	// So "verified" means two materially different things, and a badge that does
	// not distinguish them is making the weaker claim look like the stronger
	// one. Nothing downstream may collapse nil into false.
	SpecTested *bool  `json:"spec_tested,omitempty"`
	Err        string `json:"error,omitempty"`
}

// RunResult is the rollup for a whole goal.
type RunResult struct {
	Plan     Plan          `json:"plan"`
	Results  []TaskResult  `json:"results"`
	Duration time.Duration `json:"duration_ns"`
	// Usage is what the run spent, per role. Empty when no call reported usage.
	Usage []RoleUsage `json:"usage,omitempty"`
	// Suite is the whole assembled project's test result. Nil when no suite was
	// run, which is not the same as green — see SuiteState.
	Suite *SuiteState `json:"suite,omitempty"`
	// Acceptance is the end-to-end check of the finished project against the
	// user's own words. Nil when it was not attempted.
	//
	// The only judgement in a run that is not downstream of the architect, which
	// is why it is reported separately from everything else.
	Acceptance *Acceptance `json:"acceptance,omitempty"`
}

// Verified reports whether every task cleared review.
func (r RunResult) Verified() bool {
	if len(r.Results) == 0 {
		return false
	}
	for _, t := range r.Results {
		if t.Status != StatusVerified {
			return false
		}
	}
	// Every task cleared review against the project as it stood when that task
	// ran. That is not the same claim as "the assembled project works", and when
	// the suite actually ran and disagreed, its answer is the one about the
	// thing the user asked for.
	if r.Suite != nil && r.Suite.Ran && !r.Suite.OK {
		return false
	}
	// And the only check that read the request. A run where every task met its
	// criteria, the project builds, the suite is green, and the delivered thing
	// does not do what was asked is not a verified run — it is a well-executed
	// misunderstanding.
	if r.Acceptance != nil && r.Acceptance.Ran && !r.Acceptance.OK {
		return false
	}
	return true
}

// Config is a run's wiring.
type Config struct {
	// Architect is the cloud endpoint. Required.
	Architect Endpoint
	// Roles supplies the local stack. All three roles must be present: a run
	// with a missing verifier would emit results carrying a verification badge
	// that nothing verified.
	Roles *backend.RoleRegistry

	// MaxAttempts is how many coder passes a single task gets. 1 disables
	// revision entirely; 3 is the useful default.
	MaxAttempts int
	// SkipBreaker runs verification without the adversarial pass — faster, and
	// appropriate when the task has no meaningful attack surface.
	SkipBreaker bool
	// SkipCompileGate disables the pre-review build check.
	SkipCompileGate bool
	// SkipSurfaceGate disables the check that a diff adds no public API the
	// task did not ask for. See surface.go.
	//
	// Present for the same reason the others are — fixtures that are not about
	// this property should not be judged by it — and default false, because a
	// gate that ships off is a gate that does not exist.
	SkipSurfaceGate bool
	// SkipTests disables the independent test author and its gate.
	SkipTests bool
	// EscalateAfter is how many failed attempts trigger asking the cloud
	// architect for help. 0 uses the default; a negative value disables it.
	EscalateAfter int
	// ScratchDir is where the gate stages code. Empty means the OS temp dir.
	ScratchDir string
	// WaveWidth is how many independent tasks run at once. 0 uses the default;
	// 1 makes the run strictly sequential.
	WaveWidth int
	// Candidates is how many implementations to sample for a task before
	// choosing one. 1 keeps the single-shot behaviour; 3 is a reasonable start.
	Candidates int
	// VerifierVotes is how many independent verdicts to take per attempt.
	// 0 uses the default; 1 restores the single-verdict behaviour.
	VerifierVotes int
	// Baseline is an existing repository the run starts from. Nil means a
	// greenfield build, which is the original behaviour exactly.
	//
	// When set, every workspace in the run has the repository underneath it: the
	// compiler sees the real project, the tests run against the real project,
	// and a task changing one function is judged alongside the code that calls
	// it. Nothing else in the package needs to know it is there.
	Baseline *Baseline

	// Token budgets per role. Zero means "server default", which for a 262k
	// context model is usually far too small for an implementation.
	ArchitectMaxTokens int
	CoderMaxTokens     int
	ReviewMaxTokens    int
	// Token budgets are CEILINGS, not allocations, and each is sized against the
	// window of the model that role actually runs on.
	//
	// Measured from the endpoints rather than guessed: qwen3.8-27b and
	// gemma4-26b-a4b serve 262,144, muse-glimmer-30b serves 131,072. max_tokens
	// is OUTPUT, and prompt plus output must fit — so a ceiling above the window
	// is not generosity, it is a 400 on every request.
	//
	// Nothing is spent by setting them high; a run costs what the models
	// actually emit. What a low ceiling costs is real and one-directional — a
	// truncated response is discarded whole, so the work is paid for and then
	// thrown away, and the task reports the loss as though it were a defect in
	// the code.
	//
	// The one failure a bigger budget cannot fix, recorded twice here: a
	// reasoning model that expands its thinking to fill whatever it is given and
	// emits nothing. Qwen3.8 spent 61,291 and then 182,439 characters purely on
	// reasoning for ordinary implementation tasks, the second time consuming a
	// 48,000-token ceiling, and produced no code either time. The lever for that
	// is the no-think retry, not the ceiling — which is why raising these is
	// safe rather than reckless.
	//
	// TesterMaxTokens is separate because the tester and the coder need not be
	// the same model, and a ceiling is only meaningful against ONE window.
	TesterMaxTokens int
	// BreakerMaxTokens is separate from ReviewMaxTokens because the two roles
	// fail differently. The verifier answers one bounded question per criterion;
	// the breaker enumerates, and enumeration runs long. Sharing a 6000-token
	// ceiling truncated a breaker mid-JSON and cost a task that had already
	// compiled and passed review.
	BreakerMaxTokens int
	// BreakerReportMaxTokens bounds the ATTACK REPORT specifically, which is a
	// different artifact from the tests the breaker later writes.
	//
	// The report is a small JSON object holding at most five one-line findings.
	// Measured across eight runs: 200, 396, 659, 704, 748, 1144, 1197 completion
	// tokens. Twice in those same eight it instead ran to the 200000 ceiling and
	// was truncated mid-object — 25% of runs, ~40 minutes each, and on both
	// occasions every finding afterwards failed to become a test, so the run paid
	// forty minutes and lost the breaker gate entirely.
	//
	// A 200000 ceiling on a 1200-token artifact is not breathing room; it is the
	// absence of a guardrail. Before the ceilings were raised the same runaway
	// truncated in seconds and the re-ask recovered it. This restores that
	// property for the report alone: the coder, the tester and the breaker's own
	// test-writing keep their large budgets, because they emit large artifacts.
	BreakerReportMaxTokens int
	// SkipUIReview turns off the adversarial interface review.
	//
	// Off by default because it costs one call per UI task and produces an
	// opinion rather than a fact; on by default because a control that compiles,
	// tests clean and should not exist is a defect nothing else here can see.
	SkipUIReview bool
	// Completed carries verified work forward from an earlier run of the SAME
	// plan, so a second attempt resumes instead of starting over.
	//
	// This exists because of a measured wall. Success falls off a cliff with
	// task count — 5 of 5 single-task runs verified completely, while two
	// eight-task runs managed 4 of 16 between them — and the failures are never
	// the coder. They are integration: a later task built against an earlier one
	// that did not land, a suite going red and cascading, an attempt budget
	// spent on a defect that arrived from elsewhere.
	//
	// Eight tasks in one shot is past the ceiling. Eight tasks as four resumed
	// increments, each verified before the next begins, is a different and much
	// smaller question. Nothing about the loop changes; only how much it is
	// asked to hold at once.
	//
	// Only VERIFIED results belong here. Carrying an unverified task forward
	// would build the next increment on code nothing vouches for, which is the
	// failure this is meant to stop.
	Completed []TaskResult
}

func (c Config) withDefaults() Config {
	if c.MaxAttempts <= 0 {
		c.MaxAttempts = 3
	}
	if c.ArchitectMaxTokens <= 0 {
		// 8000 was sized for a non-reasoning architect and is not safe for a
		// reasoning one.
		//
		// Measured on the first OpenRouter call: Gemini 3.7 Flash given a
		// 16-token ceiling returned finish_reason "length" with content=None —
		// it spent the whole budget thinking and emitted nothing. That is the
		// same failure this package already records twice for the coder, where
		// a reasoning model consumed a 48,000-token ceiling on deliberation and
		// produced no code at all.
		//
		// A plan is about 1,200 completion tokens, so this is a ceiling rather
		// than an allocation: unused headroom costs nothing, and at $1.875 per
		// million output tokens the worst case is four cents. Running out is
		// what costs — a truncated plan fails the whole build before a single
		// task starts.
		c.ArchitectMaxTokens = 48000
	}
	if c.CoderMaxTokens <= 0 {
		// 16000 was not enough and failed in practice: a reasoning coder spent
		// 46,893 characters (the entire 16k budget) thinking about an HTTP
		// middleware and emitted no code at all, with finish_reason "length".
		// Revisions make it worse, because the prompt then also carries the
		// previous attempt and the breaker's findings.
		//
		// These models serve 262k context, so a larger ceiling costs nothing
		// when unused — it is a cap, not an allocation.
		// 200k of a 262k window (qwen3.8-27b), leaving 62k for the prompt —
		// which runs 10-40k in practice, so the model can think until it stops
		// rather than until we cut it off.
		c.CoderMaxTokens = 200000
	}
	if c.TesterMaxTokens <= 0 {
		// The tester used to share CoderMaxTokens, which was wrong the moment
		// the two roles sat on different models: the coder has a 262k window and
		// the tester runs on muse-glimmer-30b with 131k. A shared ceiling is
		// either too small for the larger model or too large for the smaller
		// one, and too large is not conservative — max_tokens beyond the window
		// is rejected outright, so every request fails instead of one being
		// truncated.
		c.TesterMaxTokens = 80000
	}
	if c.EscalateAfter == 0 {
		// Two failures is the signal. One is noise — models get things wrong
		// and fix them. Two in a row on the same task usually means the local
		// model is missing something it will not find by trying harder.
		c.EscalateAfter = 2
	}
	if c.ReviewMaxTokens <= 0 {
		// 6000 was sized before the verifier was asked for a concrete case per
		// unmet criterion — an input, an expected result and an actual one, so
		// the objection can be executed rather than believed. That is several
		// times the old output on a task that fails a few criteria, and a
		// verdict truncated mid-JSON is not a weaker verdict, it is no verdict:
		// the panel throws it away and the task reports that nothing reviewed
		// it.
		// 80k of muse-glimmer's 131k window. The verifier's prompt carries the
		// whole implementation, so the remaining 51k is the headroom that
		// matters here.
		c.ReviewMaxTokens = 80000
	}
	if c.VerifierVotes <= 0 {
		// Three. EVAL-1 records the same verifier returning 3/3 and then 2/3 on
		// materially identical code, so one verdict is a sample rather than a
		// measurement — and a verifier pass costs a few thousand completion
		// tokens against a coder attempt's tens of thousands, which makes a
		// panel cheaper than the single retry a wrong verdict causes.
		c.VerifierVotes = 3
	}
	if c.BreakerMaxTokens <= 0 {
		// Headroom for the enumeration, on top of the five-finding cap in the
		// prompt. The cap is what should end the report; this is so that a
		// model which ignores it still closes its JSON.
		// 200k of gemma4-26b-a4b's 262k window.
		c.BreakerMaxTokens = 200000
	}
	if c.BreakerReportMaxTokens <= 0 {
		// Twenty times the largest report ever observed. Ample for a model that
		// reasons before answering; short enough that a non-terminating one is
		// cut off in a couple of minutes instead of forty.
		c.BreakerReportMaxTokens = 24000
	}
	return c
}

// Event is a progress notification. Runs take minutes, so a caller with a UI
// needs to show what is happening rather than a spinner.
type Event struct {
	Kind    string     `json:"kind"` // plan | task_start | coder | compile | escalate | verifier | breaker | task_done
	TaskID  string     `json:"task_id,omitempty"`
	Attempt int        `json:"attempt,omitempty"`
	Status  TaskStatus `json:"status,omitempty"`
	Message string     `json:"message,omitempty"`
	// Ask is a short, human-readable rendering of what this role was ASKED.
	//
	// Paired with Detail it makes each step a small exchange — request, then
	// answer — instead of a list of outcomes with no visible cause. Reading
	// "fix T1-AC2: no empty check" immediately above the coder's next attempt
	// is what makes the loop legible; without it the retry looks unmotivated.
	//
	// Deliberately a summary, never the real prompt: the real one carries the
	// whole codebase and would drown the feed it is meant to explain.
	Ask string `json:"ask,omitempty"`
	// Detail carries what a role actually SAID: the criterion it rejected and
	// why, the input that broke the code, the compiler's error, the architect's
	// advice.
	//
	// Without it the stream reads "verifier: 3/4 criteria met" — which tells you
	// something happened and nothing about what. Watching three models argue
	// about a piece of code is the most convincing thing this system does, and
	// it was being discarded at the point of emission.
	Detail  []string      `json:"detail,omitempty"`
	Latency time.Duration `json:"latency_ns,omitempty"`
	// Role names which model produced a token event ("coder", "verifier", …).
	//
	// Only set on Kind "token", where there is no other way to tell whose
	// output is arriving — the other kinds carry the role in Kind itself.
	Role string `json:"role,omitempty"`
}

// EventToken is a single generation delta, streamed as the model produces it.
//
// Deliberately outside the persisted log. These arrive thousands to a task, and
// appending them to StoredRun.Events would mean rewriting a megabyte of JSON on
// every task completion to keep a transcript nobody re-reads. They are fanned
// out to attached subscribers and then dropped; the durable record stays the
// summary of what each role did.
const EventToken = "token"

// Runner executes goals against the stack.
type Runner struct {
	client *Client
	// usage accumulates what every model call cost, across the whole run.
	usage *usageLedger
	// emitMu serialises OnEvent and OnTaskResult across concurrent tasks.
	emitMu sync.Mutex
	cfg    Config
	// OnEvent, when set, is called synchronously as the run progresses. It must
	// not block for long.
	OnEvent func(Event)
	// OnTaskResult, when set, is called with each task's full result the moment
	// it finishes — including the code.
	//
	// This exists because a run is minutes long over a connection that can
	// drop. Delivering everything only in the final payload means one dropped
	// stream throws away every completed task: a real run here lost a verified
	// task's code to a timeout at 300s and left the user with "network error"
	// and nothing else. Completed work must reach the client as it completes.
	OnTaskResult func(TaskResult)

	// assignedTo maps every path the plan assigns to the task that owns it.
	//
	// ProtectedPaths only covers files an earlier task has ALREADY written, which
	// leaves a task free to reach FORWARD and take a file assigned to a task that
	// has not run yet. Measured on the first existing-repository run: T2 was
	// assigned internal/api/handler.go, needed the call site in cmd/server/main.go
	// updated, and simply wrote main.go — T3's file. It then invented
	// store.NewStore for a package it had not been shown, T3 had nothing left to
	// do, and the build failed on a file nobody reviewed as T2's work.
	//
	// Ownership is a property of the PLAN, not of what has happened so far.
	assignedTo map[string]string
	// repoProtected are repository files this plan did not assign to any task.
	//
	// Derived from the plan rather than the config because it is a fact about
	// this run: the same repository under a different plan protects a different
	// set. Written once before any task starts and only read afterwards.
	repoProtected map[string]string
	// priorFailures is what the PREVIOUS run learned about a task that did not
	// finish, keyed by task id. Written once before any task starts and only
	// read afterwards, exactly like the two maps above it.
	//
	// See carriedFailures for what goes in it and for the distinction it draws.
	priorFailures map[string]resumeFailure
}

// NewRunner validates the configuration and returns a Runner.
//
// Validation is up front and total. Discovering halfway through a five-minute
// run that the breaker was never configured wastes the whole run.
func NewRunner(client *Client, cfg Config) (*Runner, error) {
	if client == nil {
		return nil, fmt.Errorf("nil client")
	}
	if strings.TrimSpace(cfg.Architect.BaseURL) == "" || strings.TrimSpace(cfg.Architect.Model) == "" {
		return nil, fmt.Errorf("architect endpoint is not configured")
	}
	if cfg.Roles == nil {
		return nil, fmt.Errorf("no role registry")
	}
	required := []backend.Role{backend.RoleCoder, backend.RoleVerifier}
	if !cfg.SkipBreaker {
		required = append(required, backend.RoleBreaker)
	}
	var missing []string
	for _, role := range required {
		if _, ok := cfg.Roles.Get(role); !ok {
			missing = append(missing, string(role))
		}
	}
	if len(missing) > 0 {
		return nil, fmt.Errorf("local stack is missing role(s): %s", strings.Join(missing, ", "))
	}
	return &Runner{client: client, cfg: cfg.withDefaults(), usage: newUsageLedger()}, nil
}

// emit delivers a progress event, serialised across concurrent tasks.
//
// The lock is load-bearing now that a wave runs several tasks at once. One
// consumer of OnEvent writes directly to an SSE response; two goroutines
// writing to the same http.ResponseWriter is a data race that corrupts the
// stream rather than merely interleaving it. Serialising here means no caller
// has to know that concurrency exists.
func (r *Runner) emit(e Event) {
	if r.OnEvent == nil {
		return
	}
	r.emitMu.Lock()
	defer r.emitMu.Unlock()
	r.OnEvent(e)
}

// explainParseFailure attaches the one fact that says whether more budget helps.
//
// A response that would not parse has two very different causes: it ran out of
// room, or the model stopped of its own accord partway through. Only the first
// is fixed by raising a limit, and the parser cannot tell them apart because it
// never sees the finish reason.
func explainParseFailure(err error, res Result) error {
	if res.Truncated() {
		return fmt.Errorf("%w — it hit the token limit after %d completion tokens; "+
			"raise the budget or ask for a shorter answer", err, res.CompletionTokens)
	}
	return fmt.Errorf("%w — the model stopped on its own (finish_reason=%q) after %d completion tokens, "+
		"so more budget will not help", err, res.FinishReason, res.CompletionTokens)
}

// breakerUnavailable ends a task whose adversarial pass could not be completed.
//
// The status is UNVERIFIED, not FAILED, and the distinction is the point.
// Observed: a lexer that compiled clean and met 3 of 3 criteria was reported as
// a failed task because the breaker emitted 16,627 bytes of JSON and was cut
// off by max_tokens mid-object. Nothing about the code was wrong; the check
// that could not finish was the optional one.
//
// Failing closed is still the rule — the task does NOT get a verified badge,
// because nothing adversarial actually cleared it — but "we could not finish
// attacking this" and "this is broken" are different claims, and reporting the
// second when the first is true throws away work that was fine.
func (r *Runner) breakerUnavailable(
	result TaskResult, attempt Attempt, attemptStart time.Time,
	task Task, n int, cause error,
) TaskResult {
	attempt.Err = cause.Error()
	attempt.Duration = time.Since(attemptStart)
	result.Attempts = append(result.Attempts, attempt)
	result.Status = StatusUnverified
	result.Err = fmt.Sprintf("adversarial pass did not complete: %v", cause)

	r.emit(Event{Kind: "breaker", TaskID: task.ID, Attempt: n,
		Status:  StatusUnverified,
		Message: "adversarial pass did not complete",
		Detail:  []string{cause.Error(), "the code compiled and met its criteria, but nothing attacked it"}})
	r.emit(Event{Kind: "task_done", TaskID: task.ID, Status: StatusUnverified, Attempt: n})
	return result
}

// Only the coder streams, and that is an endpoint fact, not a preference.
//
// The Gemma MoE box serving the architect and breaker died twice under
// streaming — EngineDeadError raised inside chat_completion_stream_generator,
// once on a json_object call and once on a plain-text escalation, taking the
// endpoint down until it was restarted by hand and stalling the whole run both
// times. The Qwen box serving the coder has streamed continuously through the
// same runs without trouble.
//
// So streaming is enabled per call site rather than globally, and the coder is
// also the role worth watching: it generates for minutes at a time while the
// others answer in one. Re-enable the others only after that vLLM build is
// tested standalone under streaming — not by trying it inside a real run.
//
// tokenSink returns an OnToken callback that publishes one role's generation
// deltas as they arrive.
//
// Returns nil when nothing is listening, which switches the call back to a
// plain non-streaming request — there is no reason to pay for SSE framing when
// no one is watching.
func (r *Runner) tokenSink(role, taskID string) func(string) {
	if r.OnEvent == nil {
		return nil
	}
	return func(delta string) {
		r.emit(Event{Kind: EventToken, TaskID: taskID, Role: role, Message: delta})
	}
}

// roleEndpoint converts a registry entry into a call endpoint. Presence was
// checked in NewRunner, so a miss here is a programming error, not user input.
func (r *Runner) roleEndpoint(role backend.Role) (Endpoint, error) {
	ep, ok := r.cfg.Roles.Get(role)
	if !ok {
		return Endpoint{}, fmt.Errorf("role %q is not configured", role)
	}
	return Endpoint{BaseURL: ep.BaseURL, Model: ep.Model}, nil
}

// Plan asks the architect to decompose a goal, without running it.
//
// Exposed separately because reviewing the plan before spending stack time on
// it is the cheapest possible intervention: a wrong plan wastes the entire run,
// and a human reads six tasks in twenty seconds.
func (r *Runner) Plan(ctx context.Context, goal, repoContext string) (Plan, error) {
	if strings.TrimSpace(goal) == "" {
		return Plan{}, fmt.Errorf("empty goal")
	}
	res, err := r.complete(ctx, "architect", r.cfg.Architect, []Message{
		{Role: "system", Content: architectSystem},
		{Role: "user", Content: architectUser(goal, repoContext, r.cfg.Baseline)},
	}, CallOptions{Temperature: 0.2, MaxTokens: r.cfg.ArchitectMaxTokens, JSONObject: true, OnToken: nil /* see tokenSink: this endpoint dies when streamed */})
	if err != nil {
		return Plan{}, fmt.Errorf("architect: %w", err)
	}
	if res.Truncated() {
		return Plan{}, fmt.Errorf("architect response hit the token limit (%d); raise ArchitectMaxTokens", r.cfg.ArchitectMaxTokens)
	}
	// Parse, then check the plan against the repository it claims to change.
	//
	// P0-140: the second half is not optional. A plan can be perfectly formed —
	// ids, criteria, no two tasks sharing a file — and still assign a path that
	// does not exist, which is exactly what the real architect did here while
	// disclosing the guess in its notes. ValidatePlanForRepo is a no-op on a
	// greenfield build and arithmetic on an existing one, and its error goes into
	// the SAME correction pass, because "you named a file I do not have, and the
	// function you are after is declared in these four" is feedback a model can
	// act on.
	parsePlan := func(raw string) (Plan, error) {
		plan, err := ParsePlan(raw)
		if err != nil {
			return Plan{}, err
		}
		if err := ValidatePlanForRepo(plan, r.cfg.Baseline); err != nil {
			return Plan{}, fmt.Errorf("architect returned an unusable plan: %w", err)
		}
		return plan, nil
	}

	plan, err := parsePlan(res.Content)
	if err != nil {
		// One correction pass. The architect breaks its own rules occasionally —
		// two tasks claiming one file, a task with no criteria — and the error
		// says exactly what is wrong, so handing it back is far more useful than
		// failing a request the user will only reissue verbatim.
		r.emit(Event{Kind: "plan", Message: "plan rejected — asking the architect to correct it",
			Detail: []string{err.Error()}})
		retry, rerr := r.complete(ctx, "architect", r.cfg.Architect, []Message{
			{Role: "system", Content: architectSystem},
			{Role: "user", Content: architectUser(goal, repoContext, r.cfg.Baseline)},
			{Role: "assistant", Content: res.Content},
			{Role: "user", Content: "That plan was rejected: " + err.Error() +
				"\n\nReturn the corrected plan, same JSON shape. Fix only that problem."},
		}, CallOptions{Temperature: 0.2, MaxTokens: r.cfg.ArchitectMaxTokens, JSONObject: true, OnToken: nil /* see tokenSink: this endpoint dies when streamed */})
		if rerr != nil {
			return Plan{}, err
		}
		plan, err = parsePlan(retry.Content)
		if err != nil {
			return Plan{}, err
		}
	}
	// Contract holes are repaired, not reported.
	//
	// If a contract promises ast.Program and one task writes the ast package,
	// that task has to declare Program. There is no judgement in it, so there is
	// no reason to ask a model or to hand the problem to the user: the owning
	// task's contract gains the type and the dependency edge that goes with it.
	//
	// Both earlier designs were worse and both shipped. Refusing the plan turned
	// a probable defect into a build that would not start — the architect
	// produced the same hole twice on one goal and the answer to "build me an
	// interpreter" became "the architect could not produce a usable plan".
	// Warning and running anyway left the user reading a prediction of a failure
	// the system had declined to prevent.
	if repaired, notes := RepairContractHoles(plan); len(notes) > 0 {
		plan = repaired
		r.emit(Event{Kind: "plan",
			Message: fmt.Sprintf("closed %d gap(s) in the plan's contracts", len(notes)),
			Detail:  notes})
	}

	var planDetail []string
	for _, t := range plan.Tasks {
		planDetail = append(planDetail, fmt.Sprintf("%s %s — %d criteria", t.ID, t.Title, len(t.Criteria)))
	}
	r.emit(Event{Kind: "plan",
		Ask:     "Break this goal into tasks with testable acceptance criteria: " + firstLine(goal),
		Message: fmt.Sprintf("%d tasks", len(plan.Tasks)),
		Detail:  planDetail, Latency: res.Latency})
	return plan, nil
}

// Refine asks the architect to revise a plan against the engineer's feedback.
//
// This is the cheapest steering point in the whole system. Changing the plan
// costs one architect call; discovering the plan was wrong after the run costs
// minutes of GPU time and a result nobody wanted. Every knob that lets a person
// correct the plan before it executes pays for itself the first time it is used.
func (r *Runner) Refine(ctx context.Context, plan Plan, feedback string) (Plan, error) {
	if strings.TrimSpace(feedback) == "" {
		return Plan{}, fmt.Errorf("empty feedback")
	}
	if len(plan.Tasks) == 0 {
		return Plan{}, fmt.Errorf("cannot refine a plan with no tasks")
	}
	res, err := r.complete(ctx, "architect", r.cfg.Architect, []Message{
		{Role: "system", Content: refineSystem},
		{Role: "user", Content: refineUser(plan, feedback)},
	}, CallOptions{Temperature: 0.2, MaxTokens: r.cfg.ArchitectMaxTokens, JSONObject: true, OnToken: nil /* see tokenSink: this endpoint dies when streamed */})
	if err != nil {
		return Plan{}, fmt.Errorf("architect: %w", err)
	}
	if res.Truncated() {
		return Plan{}, fmt.Errorf("architect response hit the token limit (%d); raise ArchitectMaxTokens", r.cfg.ArchitectMaxTokens)
	}
	revised, err := ParsePlan(res.Content)
	if err != nil {
		return Plan{}, err
	}
	// A revision is a plan and gets a plan's checks. Skipping this here would
	// leave one door open: refine a good plan into one that names a phantom, and
	// nothing between the architect and the coder would notice (P0-140).
	if err := ValidatePlanForRepo(revised, r.cfg.Baseline); err != nil {
		return Plan{}, fmt.Errorf("the revised plan is unusable: %w", err)
	}
	r.emit(Event{Kind: "plan", Message: fmt.Sprintf("revised to %d tasks", len(revised.Tasks)), Latency: res.Latency})
	return revised, nil
}

// RunPlan executes an already-approved plan, skipping the architect.
//
// Separate from Run because a plan the engineer has edited by hand must execute
// exactly as edited. Re-planning from the goal would silently discard their
// changes — which is the one thing a review step must never do.
func (r *Runner) RunPlan(ctx context.Context, plan Plan, repoContext string) RunResult {
	start := time.Now()
	// An edited plan arrives with whatever whitespace a text box left behind.
	// Trim it here or the verifier's per-criterion coverage check fails on IDs
	// that differ only by a trailing space.
	plan = normalizePlan(plan)
	out := RunResult{Plan: plan}

	// Lend the workspace the repository's installed dependencies.
	//
	// Linked at the SCRATCH BASE rather than into each workspace, because Node
	// resolves node_modules by walking up the directory tree: one junction here
	// serves every probe, candidate and suite run created underneath it, and
	// costs one filesystem call instead of one per gate.
	//
	// Without it a TypeScript repository build has no compile gate at all —
	// tsc cannot resolve React, its own tsconfig types, or any dependency, so
	// it either refuses to start or reports thousands of phantom errors. Either
	// way the task is judged on model opinion, wearing a green badge.
	//
	// A failure here is not fatal: no link means a skipped gate, which is the
	// honest outcome, and saying so beats pretending the code was checked.
	if r.cfg.Baseline != nil && r.cfg.Baseline.Root != "" {
		if err := LinkNodeModules(r.cfg.ScratchDir, r.cfg.Baseline.Root); err != nil {
			r.emit(Event{Kind: "suite",
				Message: "could not lend the project's node_modules to the workspace — a TypeScript build will not be type-checked",
				Detail:  []string{err.Error()}})
		}
	}
	// The project is tested as a whole after every task or wave. Between waves
	// rather than only at the end, because a regression found immediately names
	// the three tasks that could have caused it, and one found an hour later
	// names all eight.
	watch := newSuiteWatch()

	// Work carried forward from a previous attempt at this plan.
	//
	// Kept as ordinary results so everything downstream is unchanged: the
	// workspace seeds from them, later tasks see their files and contracts, the
	// suite runs over them, and the acceptance test judges the whole assembled
	// project rather than only the increment. A resumed run is not a special
	// mode; it is the same run with a head start.
	carried := r.carriedResults(plan)
	if len(carried) > 0 {
		out.Results = append(out.Results, carried...)
		ids := make([]string, 0, len(carried))
		for _, c := range carried {
			ids = append(ids, c.Task.ID)
		}
		r.emit(Event{Kind: "task_start", Status: StatusVerified,
			Message: fmt.Sprintf("resuming: %d task(s) already verified and kept — %s",
				len(carried), strings.Join(ids, ", ")),
			Detail: []string{"these are not re-run; the rest of the plan is built on top of them"}})
		// Publish them like any other finished task.
		//
		// Without this a resumed build reads "0 verified" until something new
		// lands, because the store is populated from OnTaskResult and carried
		// work never passes through it. The user is told their finished work was
		// kept and then shown a panel that says none of it exists — which is a
		// worse first impression than not offering to continue at all.
		for _, c := range carried {
			r.emitTaskResult(c)
		}
	}
	// What the previous attempt at this plan learned about the tasks it did not
	// finish. Not code to build on — see carriedFailures — only the build error
	// each failing task ended on, handed back to that same task so a resume is a
	// retry rather than a replay.
	r.priorFailures = r.carriedFailures(plan, carried)
	if len(r.priorFailures) > 0 {
		ids := make([]string, 0, len(r.priorFailures))
		for id := range r.priorFailures {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		r.emit(Event{Kind: "task_start", Status: StatusUnverified,
			Message: fmt.Sprintf("resuming: %d task(s) start from the build error they ended on — %s",
				len(ids), strings.Join(ids, ", ")),
			Detail: []string{"their code is NOT carried forward; only the compiler's verdict on it is"}})
	}
	// Everything in the repository that this plan did not claim. Computed here,
	// once, because the answer depends on the plan and every task needs it.
	r.repoProtected = ProtectedRepoPaths(r.cfg.Baseline, plan)
	r.assignedTo = map[string]string{}
	for _, t := range plan.Tasks {
		for _, f := range t.Files {
			if rel := SafeRelPath(f); rel != "" {
				r.assignedTo[rel] = t.ID
			}
		}
		// A task's implied test files are its own, even though the architect
		// never listed them. Without this the forward-reach protection covers
		// only implementation files, and the file most likely to be written into
		// the wrong package is precisely the one nobody assigned.
		for _, t2 := range ImpliedTestPaths(t.Files) {
			if _, taken := r.assignedTo[t2]; !taken {
				r.assignedTo[t2] = t.ID
			}
		}
	}

	// Tasks run in dependency waves.
	//
	// A strictly sequential run spends most of its wall-clock waiting on work
	// that had no reason to wait: a lexer, an AST and a CLI parser depend on
	// nothing and on each other not at all, yet the third started an hour after
	// the first. Only declared edges force sequence.
	//
	// Accuracy is unaffected by construction. Two tasks in the same wave are by
	// definition independent, they own disjoint files (ValidatePlan refuses
	// otherwise), and each is compiled and reviewed against its own
	// dependencies rather than against whatever a sibling happened to finish
	// first — which is if anything more deterministic than the sequential order
	// it replaces.
	// No declared graph means the old sequential contract, unchanged.
	if !PlanDeclaresDependencies(plan) {
		for _, task := range plan.Tasks {
			if alreadyDone(carried, task.ID) {
				continue
			}
			if err := ctx.Err(); err != nil {
				cancelled := TaskResult{Task: task, Status: StatusFailed, Err: err.Error()}
				out.Results = append(out.Results, cancelled)
				r.emitTaskResult(cancelled)
				continue
			}
			res := r.runTask(ctx, task, repoContext, out.Results)
			out.Results = append(out.Results, res)
			r.emitTaskResult(res)
			r.checkProjectSuite(ctx, watch, out.Results)
		}
		out.Acceptance = r.checkAcceptance(ctx, plan.Goal, out.Results, suiteOrNil(watch))
		out.Duration = time.Since(start)
		out.Usage = r.usage.report()
		out.Suite = suiteOrNil(watch)
		return out
	}

	done := make(map[string]TaskResult, len(plan.Tasks))
	// Carried tasks count as done for scheduling, or every task that needs one
	// waits forever and the resumed run deadlocks on work already finished.
	for _, c := range carried {
		done[c.Task.ID] = c
	}
	remaining := make([]Task, 0, len(plan.Tasks))
	for _, t := range plan.Tasks {
		if !alreadyDone(carried, t.ID) {
			remaining = append(remaining, t)
		}
	}

	for len(remaining) > 0 {
		if err := ctx.Err(); err != nil {
			for _, task := range remaining {
				cancelled := TaskResult{Task: task, Status: StatusFailed, Err: err.Error()}
				out.Results = append(out.Results, cancelled)
				r.emitTaskResult(cancelled)
			}
			break
		}

		wave, held := splitReadyTasks(remaining, done)
		if len(wave) == 0 {
			// Nothing can run and something is left: a dependency failed or the
			// graph is unsatisfiable. Report it rather than spinning.
			for _, task := range held {
				blocked := TaskResult{
					Task:   task,
					Status: StatusFailed,
					Err: "not attempted: " + strings.Join(missingDeps(task, done), ", ") +
						" did not produce code that builds, so this task could not be written or tested against it",
				}
				out.Results = append(out.Results, blocked)
				r.emitTaskResult(blocked)
			}
			break
		}

		// Each task is written against the code that actually exists — its own
		// dependencies, closed over transitively — not against the whole run.
		// runWave publishes each result as it completes; this only records them.
		results := r.runWave(ctx, wave, repoContext, done)
		for _, res := range results {
			done[res.Task.ID] = res
			out.Results = append(out.Results, res)
		}
		r.checkProjectSuite(ctx, watch, out.Results)
		remaining = held
	}

	// Last, and only once: it is a whole extra generation plus a suite run, and
	// the question it answers — does the finished thing do what was asked — has
	// no meaningful answer until the thing is finished.
	out.Acceptance = r.checkAcceptance(ctx, plan.Goal, out.Results, suiteOrNil(watch))

	out.Duration = time.Since(start)
	out.Usage = r.usage.report()
	out.Suite = suiteOrNil(watch)
	return out
}

// suiteOrNil returns the observed suite state, or nil when none was observed.
//
// Nil rather than a zero SuiteState: a zero value has Ran false and OK false,
// which reads as "ran and failed" to anything that forgets to check Ran, and
// the whole point of this field is not to overstate what was established.
func suiteOrNil(w *suiteWatch) *SuiteState {
	if w == nil || w.last.Command == "" && !w.last.Ran && w.last.Output == "" {
		return nil
	}
	st := w.state()
	return &st
}

// complete performs one completion and records what it cost.
//
// Every model call in this package goes through here. The eight call sites used
// to reach the client directly, which is precisely the shape that lets one of
// them quietly stop being counted — the same class of drift that put a chip and
// a router in disagreement and left a compile gate using a different module
// name than the workbench.
func (r *Runner) complete(
	ctx context.Context, role string, ep Endpoint, msgs []Message, opts CallOptions,
) (Result, error) {
	res, err := r.client.Complete(ctx, ep, msgs, opts)
	// Recorded even on error: a call that failed partway was still served, and
	// on a metered endpoint it was still billed. Counting only successes would
	// under-report exactly the runs that went wrong.
	r.usage.record(role, ep.Model, res)

	// A reasoning model can talk itself out of ever answering.
	//
	// Measured across three roles now: the coder spent 61,291 then 182,439
	// characters on thought and emitted no code; the verifier spent 23,689 and
	// 27,999 characters and returned no verdict, taking two otherwise-complete
	// tasks down with it. Both stop reasons appear — "stop" when it decides it
	// is done, "length" when it runs out — and both have the same cause, so
	// more budget cannot fix it: the thinking expands to fill whatever room it
	// is given. Removing the chain of thought is the only lever that changes
	// the outcome.
	//
	// This lives here rather than at each call site because it applies to every
	// role, and the coder had it while the verifier and breaker did not — which
	// is exactly how one role quietly keeps a defect the others were fixed for.
	var empty *EmptyAnswerError
	if errors.As(err, &empty) && !opts.DisableThinking {
		// Tagged with the task so the activity feed groups it with the attempt it
		// belongs to; untagged it appeared under no task at all.
		r.emit(Event{Kind: role, TaskID: opts.TaskID, Attempt: opts.Attempt,
			Message: "model produced only reasoning — asking again with thinking disabled"})

		retryMsgs := msgs
		if strings.TrimSpace(opts.NudgeOnEmpty) != "" {
			retryMsgs = append(append([]Message{}, msgs...),
				Message{Role: "user", Content: opts.NudgeOnEmpty})
		}
		retryOpts := opts
		retryOpts.DisableThinking = true

		res, err = r.client.Complete(ctx, ep, retryMsgs, retryOpts)
		r.usage.record(role, ep.Model, res)
	}
	return res, err
}

func (r *Runner) emitTaskResult(res TaskResult) {
	if r.OnTaskResult == nil {
		return
	}
	// Same serialisation as emit: a completed task is delivered from whichever
	// goroutine finished it.
	r.emitMu.Lock()
	defer r.emitMu.Unlock()
	r.OnTaskResult(res)
}

// Run plans a goal and executes every task through the local stack.
func (r *Runner) Run(ctx context.Context, goal, repoContext string) (RunResult, error) {
	start := time.Now()
	plan, err := r.Plan(ctx, goal, repoContext)
	if err != nil {
		return RunResult{}, err
	}
	out := r.RunPlan(ctx, plan, repoContext)
	// RunPlan times only its own execution; report the planning time too, since
	// from the caller's point of view the architect call was part of the run.
	out.Duration = time.Since(start)
	out.Usage = r.usage.report()
	return out, nil
}

// modulePath is the Go module this run builds under.
//
// The repository's own when there is one, and ours otherwise. It matters
// because the toolchain writes a go.mod before it builds: given the wrong
// module it would replace the user's, discarding every require directive in
// their project and turning a small change into a build where no dependency
// resolves.
func (r *Runner) modulePath() string {
	if r.cfg.Baseline != nil {
		if m := ModuleOf(r.cfg.Baseline.Files); m != "" {
			return m
		}
	}
	return ModulePath
}

// seedWorld lays the repository down and the completed tasks on top of it.
//
// Order matters and is the whole reason this is one function rather than two
// lines repeated at six call sites: a task that has already rewritten a
// repository file must win over the version still on disk. Getting that
// backwards in one place would silently revert an earlier task, and the only
// symptom would be a later task failing against code that was already fixed.
//
// With no baseline this is exactly the old behaviour — the greenfield path is
// the same code with an empty bottom layer.
func (r *Runner) seedWorld(ws *Workspace, prior []TaskResult) {
	if r.cfg.Baseline != nil {
		ws.Apply(r.cfg.Baseline.Files)
	}
	ws.Seed(prior)
}

// runTask drives one task through coder → verifier → breaker, revising until it
// clears review or runs out of attempts.
func (r *Runner) runTask(ctx context.Context, task Task, repoContext string, prior []TaskResult) (result TaskResult) {
	result = TaskResult{Task: task, Status: StatusUnverified}
	r.emit(Event{Kind: "task_start", TaskID: task.ID, Message: task.Title})

	// Paths this task has written, so its result carries its own work and not
	// the whole project it was seeded with.
	owned := map[string]bool{}
	// The world as it stood BEFORE this task ran.
	//
	// P2-7. Every gate here judged the finished file, and "what changed" was
	// nowhere in the loop — which is how an unrequested `export default` was
	// approved by a reviewer that only ever saw the component. Both hoisted
	// above the deferred review below, so the review can be handed a diff.
	var worldBefore []GeneratedFile

	// The interface review happens on the way out, from every exit.
	//
	// This function returns from three places today and will grow more; adding
	// the call to each is how the fourth one silently skips it. A deferred hook
	// on a named return cannot be forgotten by whoever adds the next branch.
	//
	// After the fact and never blocking, deliberately: the task's own gates have
	// already decided whether the code is correct, and this asks the different
	// question of whether the control should exist at all.
	defer func() {
		if v := r.reviewInterfaceWork(ctx, task, worldBefore, result.Files, owned); v != nil {
			result.UIReview = v
		}
	}()

	coderEP, err := r.roleEndpoint(backend.RoleCoder)
	if err != nil {
		return r.failTask(result, err)
	}
	verifierEP, err := r.roleEndpoint(backend.RoleVerifier)
	if err != nil {
		return r.failTask(result, err)
	}
	var breakerEP Endpoint
	if !r.cfg.SkipBreaker {
		if breakerEP, err = r.roleEndpoint(backend.RoleBreaker); err != nil {
			return r.failTask(result, err)
		}
	}

	// The shared dev area for this task: everything built so far, plus whatever
	// each attempt writes on top. Seeded with the completed tasks because a
	// package only compiles alongside the code it depends on.
	ws := NewWorkspace()
	// Files earlier tasks already produced. Writing one of these destroys it.
	protected := ProtectedPaths(prior)
	// The repository's own files, minus what this plan assigned. A coder that
	// decides to improve an unrelated file is rewriting the user's work with
	// nothing tracking it, and the workspace applies whole files, so the damage
	// is total rather than partial.
	for path, owner := range r.repoProtected {
		if _, taken := protected[path]; !taken {
			protected[path] = owner
		}
	}
	// Files the plan gave to somebody else, whether or not they have run yet.
	for path, owner := range r.assignedTo {
		if owner == task.ID {
			continue
		}
		if _, taken := protected[path]; !taken {
			protected[path] = owner
		}
	}
	// Independent tests are written once per task and reused every attempt, so
	// the coder is not aiming at a target that moves under it.
	var specTests []GeneratedFile
	r.seedWorld(ws, prior)
	// Snapshot before the first attempt writes anything. Taken once per TASK
	// rather than once per attempt on purpose: the question the surface gate
	// asks is what THIS TASK added, and re-basing it every attempt would let a
	// widening introduced on attempt 1 become part of the baseline for attempt 2.
	worldBefore = ws.Files()

	var previous string
	var unmet []CriterionVerdict
	var landed []Attack
	// compileErr carries the compiler's own message into the next attempt.
	var compileErr string
	// guidance is advice the cloud architect gave after the local model got
	// stuck. Empty until an escalation happens.
	var guidance string

	// The best attempt seen, so the task can end on its strongest evidence
	// rather than on whatever the last try happened to produce.
	var best, lastOutcome attemptOutcome
	// The previous attempt's compiler output, to recognise a loop that is not
	// going anywhere.
	var lastCompileOutput string

	// P2-1: on a resume, attempt 1 starts where the LAST RUN's attempts ended.
	//
	// These two variables are the loop's memory, and until now they were reset
	// to empty by every process boundary. A resumed task therefore asked the
	// coder the identical question it had already answered wrongly, and got the
	// identical answer — 3/6 verified, then 3/6, then 3/6, measured. Seeding
	// them is not a new mechanism; it is the existing attempt-to-attempt channel
	// surviving a restart.
	//
	// Only ever the failing task's OWN previous work, and only in its prompt.
	// carriedFailures does not put it in the workspace, in `done`, or in any
	// other task's dependency closure, so nothing downstream is built on code
	// that was never verified.
	if pf, ok := r.priorFailures[task.ID]; ok {
		previous = pf.Code
		compileErr = pf.CompileOutput
		r.emit(Event{Kind: "compile", TaskID: task.ID,
			Status:  StatusUnverified,
			Message: "resuming from the rejection the last run ended on",
			Detail:  splitLines(pf.CompileOutput)})
	}

	for n := 1; n <= r.cfg.MaxAttempts; n++ {
		attemptStart := time.Now()
		attempt := Attempt{N: n}
		cur := attemptOutcome{n: n}
		// Set when the project failed to build for reasons outside this task.
		// The task proceeds, and it does not get to say it compiled.
		unknownBuild := false

		// --- escalation ----------------------------------------------------
		//
		// The local model has now failed the same task twice. A third identical
		// prompt usually produces a third variation on the same mistake, so it
		// asks the architect — the more capable model that wrote the spec —
		// what it is missing, and carries the answer into this attempt.
		//
		// This is the local stack using the cloud model as a consultant, rather
		// than the cloud model doing the work: the architect answers once, in a
		// couple of hundred words, and Qwen still writes the code.
		if r.cfg.EscalateAfter > 0 && guidance == "" && n > r.cfg.EscalateAfter &&
			(compileErr != "" || len(unmet) > 0) {
			r.emit(Event{Kind: "escalate", TaskID: task.ID, Attempt: n,
				Message: "asking the architect for help"})
			advice, err := r.complete(ctx, "architect", r.cfg.Architect, []Message{
				{Role: "system", Content: escalationSystem},
				{Role: "user", Content: escalationUser(task, prior, previous, compileErr, unmet, n-1)},
			}, CallOptions{Temperature: 0.2, MaxTokens: 1200, OnToken: nil /* see tokenSink: this endpoint dies when streamed */})
			if err != nil {
				// The architect being unreachable must not kill a task the
				// local stack might still finish on its own.
				r.emit(Event{Kind: "escalate", TaskID: task.ID, Attempt: n,
					Message: "architect unavailable: " + err.Error()})
			} else {
				guidance = advice.Content
				attempt.Guidance = guidance
				r.emit(Event{Kind: "escalate", TaskID: task.ID, Attempt: n,
					Ask:     fmt.Sprintf("The coder has failed %d attempts at %s. What is it missing?", n-1, task.ID),
					Message: firstLine(guidance),
					Detail:  splitLines(guidance),
					Latency: advice.Latency})
			}
		}

		// --- coder -------------------------------------------------------
		coderMsgs := []Message{
			{Role: "system", Content: coderSystem},
			{Role: "user", Content: coderUser(task, repoContext, prior, previous, unmet, landed, compileErr, guidance, ws.Manifest(), existingSources(r.cfg.Baseline, task), packageNeighbours(r.cfg.Baseline, task), r.modulePath())},
		}
		// One implementation, or several chosen mechanically — see
		// candidates.go. Either way this returns the winning response, so every
		// gate below is unchanged and there is still exactly one code path
		// through them.
		codeRes, err := r.coderAttempt(ctx, task, coderEP, coderMsgs, prior, &specTests, n)
		if err != nil {
			attempt.Err = err.Error()
			attempt.Duration = time.Since(attemptStart)
			result.Attempts = append(result.Attempts, attempt)

			// A call that never came back is not a verdict on the code.
			//
			// This path used to fail the task outright, which threw away every
			// earlier attempt AND blocked every dependent — failed blocks,
			// unverified does not. Measured: a parser compiled on attempts 1 and
			// 2, attempt 3 hit the request timeout mid-stream, and the task was
			// marked FAILED. Two downstream tasks were then never attempted, so
			// one transport error cost three of six tasks.
			//
			// The same principle as EVAL-26, applied to the path that bypassed
			// it: conclude on the best attempt the task actually produced. Only
			// a task with nothing at all is a failure, because only then is
			// there nothing for a dependent to build against.
			if best.n > 0 && best.parsed {
				lastOutcome = attemptOutcome{n: n, err: err.Error()}
				return r.concludeTask(result, best, lastOutcome,
					fmt.Sprintf("attempt %d did not complete: %v", n, err))
			}
			return r.failTask(result, fmt.Errorf("coder attempt %d: %w", n, err))
		}
		attempt.Code = codeRes.Content
		result.Final = codeRes.Content
		previous = codeRes.Content

		// Overlay this attempt onto the dev area, then take the task's output
		// from the area rather than from the response.
		//
		// These differ on any revision, and the difference is the whole bug:
		// the response holds only what changed, while the task actually owns
		// everything it has written across its attempts. Reporting the response
		// as the result is what let four files disappear between attempt 1 and
		// attempt 2.
		justWrote := ExtractFiles(task.ID, codeRes.Content)

		// Refuse writes to files an earlier task produced.
		//
		// The workspace applies whole files, so this is not a merge conflict —
		// the second write erases the first. Observed: the architect assigned
		// T6 three files, the coder wrote a fourth that happened to be T5's
		// evaluator, and T5's work was gone. Plan validation cannot catch this
		// because it checks what was assigned, not what was written.
		var clobbered map[string]string
		justWrote, clobbered = SplitProtectedWrites(justWrote, protected, task.ID)
		if len(clobbered) > 0 {
			var detail []string
			for p, owner := range clobbered {
				detail = append(detail, fmt.Sprintf("%s belongs to task %s — not written", p, owner))
			}
			sort.Strings(detail)
			r.emit(Event{Kind: "coder", TaskID: task.ID, Attempt: n,
				Status:  StatusUnverified,
				Message: fmt.Sprintf("discarded %d write(s) to another task's files", len(clobbered)),
				Detail:  detail})
		}

		for _, p := range ws.Apply(justWrote) {
			owned[p] = true
		}
		// Only what actually differs from the repository. A coder handed an
		// existing file usually returns most of it verbatim, and reporting the
		// untouched parts as this task's work would make a one-line change look
		// like a rewrite and bury the edit a reviewer needs to see.
		result.Files = r.cfg.Baseline.Changed(ws.Owned(owned))
		cur.parsed = true
		cur.files = result.Files

		var wrote []string
		for _, f := range justWrote {
			wrote = append(wrote, fmt.Sprintf("%s (%d lines)", f.Path, f.Lines))
		}
		coderMsg := "wrote no files"
		if len(wrote) > 0 {
			coderMsg = fmt.Sprintf("wrote %d file(s)", len(wrote))
		}
		r.emit(Event{Kind: "coder", TaskID: task.ID, Attempt: n,
			Ask:     coderAsk(task, n, compileErr, unmet, landed, guidance),
			Message: coderMsg, Detail: wrote, Latency: codeRes.Latency})

		// A truncated implementation will fail verification for the wrong
		// reason, and the revision loop cannot fix a token-limit problem.
		if codeRes.Truncated() {
			attempt.Err = fmt.Sprintf("implementation hit the %d-token limit", r.cfg.CoderMaxTokens)
			attempt.Duration = time.Since(attemptStart)
			result.Attempts = append(result.Attempts, attempt)
			// Which lever to reach for depends on whether anything came out.
			//
			// Truncated WITH files is a genuine budget problem. Truncated with
			// NOTHING means the budget went to deliberation, and raising the
			// ceiling has been measured twice to make that worse rather than
			// better — the thinking expands to fill whatever room it is given.
			// The fix there is a smaller task, and saying "raise CoderMaxTokens"
			// sends you to change the one setting that cannot help.
			if len(result.Files) == 0 {
				return r.failTask(result, fmt.Errorf(
					"coder attempt %d was truncated at %d tokens having produced no file — "+
						"the budget went to deliberation, so this task is too large for one pass; "+
						"split it into smaller tasks rather than raising the limit",
					n, r.cfg.CoderMaxTokens))
			}
			return r.failTask(result, fmt.Errorf("coder attempt %d was truncated at %d tokens; raise CoderMaxTokens", n, r.cfg.CoderMaxTokens))
		}

		// An attempt that produced no file cannot be reviewed.
		//
		// Observed, and it nearly shipped a lie: the coder returned 4,169
		// characters from which no file could be parsed, the compile gate said
		// "compiles" — truthfully, because the workspace still held the previous
		// task's code — and the verifier then returned 3 of 3 criteria met. It
		// graded a response, not a deliverable. Only a breaker finding forced a
		// retry; without it the task would have been marked verified having
		// written nothing at all.
		//
		// The rest of the loop assumes files exist. Say so here rather than
		// letting every gate downstream answer a question about the wrong thing.
		if len(justWrote) == 0 {
			compileErr = "Your response contained no file. Every answer must give a file path on its " +
				"own line followed by a fenced code block, and the path must be one this task owns."
			unmet = nil
			landed = nil
			attempt.Err = "no file could be parsed from the response"
			attempt.Duration = time.Since(attemptStart)
			result.Attempts = append(result.Attempts, attempt)
			cur.err = "the coder never produced a parseable file"
			lastOutcome, best = cur, betterAttempt(best, cur)
			if n == r.cfg.MaxAttempts {
				return r.concludeTask(result, best, cur, "the coder never produced a parseable file")
			}
			continue
		}

		// --- compile gate -------------------------------------------------
		//
		// Before any model reviews this, find out whether it builds. A task
		// whose code does not parse must never reach a verifier, and the
		// compiler's own message is a far better revision signal than a model
		// guessing at what went wrong.

		if !r.cfg.SkipCompileGate {
			gate := CompileWorkspace(ctx, r.cfg.ScratchDir, ws, 90*time.Second, r.modulePath())
			attempt.Compile = &gate

			// P2-5: a language this machine cannot judge ends the task here.
			//
			// Not a skip, and not a retry. Skipping is what produced the
			// measured lie — a Python build that compiled nothing, tested
			// nothing and reported 14/14 criteria met — and retrying cannot
			// help, because nothing about the CODE is wrong: the interpreter is
			// missing and the next attempt will find it missing too. The only
			// honest outcome is to say what could not be checked and stop.
			//
			// Refusals deliberately do NOT carry across a resume the way build
			// errors now do (see carriedFailures, which requires Compile.Ran).
			// A build error is a fact about the code and survives the process; a
			// refusal is a fact about the MACHINE, and the user's likely next
			// move is to install the thing it named — so the next run must ask
			// again rather than remember the answer.
			if gate.Refused {
				attempt.Err = gate.Skipped
				attempt.Duration = time.Since(attemptStart)
				result.Attempts = append(result.Attempts, attempt)
				r.emit(Event{Kind: "compile", TaskID: task.ID, Attempt: n,
					Status:  StatusFailed,
					Message: "this task cannot be checked on this machine, so it is not being reported as done",
					Detail:  []string{gate.Skipped}})
				return r.failTask(result, errors.New(gate.Skipped))
			}
			// Breakage this task did not cause must not be charged to it.
			//
			// The gate compiles the whole tree, so one bad file fails every task
			// after it: a parser task wrote two correct files and still could
			// not pass, because an earlier task had left a syntax error in its
			// own test file. Three attempts and an escalation went on a defect
			// it neither caused nor could see.
			if gate.Ran && !gate.OK {
				foreign, allForeign := ErrorsOutsideOwnedFiles(gate.Output, owned)
				// Where the compiler POINTS is not the same as what BROKE it.
				//
				// A redeclaration is reported at one of the two colliding sites,
				// and Go may well pick the innocent one. Measured against a real
				// repository: a new file declared canonicalJSON, the package
				// already had one, and the error landed on the user's untouched
				// main.go — so the run announced "pre-existing errors in
				// cmd/tessera/main.go" about a file that vets clean on its own,
				// and excused the task that actually caused it.
				//
				// So the claim is CHECKED rather than inferred: compile the
				// same tree without this task's files. If that is clean, the
				// breakage arrived with this task no matter where the compiler
				// put the caret.
				if allForeign {
					without := NewWorkspace()
					for _, f := range ws.Files() {
						if !owned[SafeRelPath(f.Path)] {
							without.Apply([]GeneratedFile{f})
						}
					}
					if base := CompileWorkspace(ctx, r.cfg.ScratchDir, without, 90*time.Second, r.modulePath()); base.Ran && base.OK {
						allForeign = false
						r.emit(Event{Kind: "compile", TaskID: task.ID, Attempt: n,
							Message: "the compiler pointed at another file, but the project builds without this task — the breakage is this task's",
							Detail:  append([]string{"reported at: " + strings.Join(foreign, ", ")}, splitLines(gate.Output)...)})
					}
				}
				if allForeign {
					r.emit(Event{Kind: "compile", TaskID: task.ID, Attempt: n,
						Ask:     gateCommand(gate),
						Message: "this task's files are clean; the project does not build because of earlier work",
						Detail:  append([]string{"pre-existing errors in: " + strings.Join(foreign, ", ")}, splitLines(gate.Output)...)})
					// Let the task PROCEED — the defect is not its own and it
					// must not burn attempts on a file it may not write.
					gate.OK = true
					// But do not let it claim it compiled.
					//
					// The comment here used to say "deliberately NOT marked
					// compiled", and the code then fell straight into the
					// gate.Ran branch below, which marks compiled true. Nothing
					// proved this task builds: the project it belongs to does
					// not, and the only reason the gate went green is that
					// somebody else broke it first. Left unset, the badge reads
					// REVIEWED ONLY, which is exactly the claim available.
					unknownBuild = true
				}
			}

			// A broken test the coder wrote itself is not a broken implementation.
			//
			// `go vet ./...` typechecks tests too, so a stray comma in a
			// table-driven case sinks code that is fine — and the task then
			// reports compiled=false, which blocks every dependent. Measured: an
			// evaluator burned two of three attempts on "missing ',' before
			// newline in composite literal" in its OWN test files, and the task
			// waiting on it was never attempted.
			//
			// The offending test is dropped and the code is compiled again on
			// its own. If it builds, the task proceeds and is judged by the
			// tests written INDEPENDENTLY of it, which is the gate that was
			// always doing the real work. If it does not build, nothing has been
			// excused and the original error stands.
			if gate.Ran && !gate.OK {
				if broken, onlyTests := ErrorsOnlyInOwnTests(gate.Output, owned); onlyTests {
					probe := NewWorkspace()
					for _, f := range ws.Files() {
						if !contains(broken, SafeRelPath(f.Path)) {
							probe.Apply([]GeneratedFile{f})
						}
					}
					retry := CompileWorkspace(ctx, r.cfg.ScratchDir, probe, 90*time.Second, r.modulePath())
					if retry.Ran && retry.OK {
						r.emit(Event{Kind: "compile", TaskID: task.ID, Attempt: n,
							Status:  StatusUnverified,
							Message: "the code builds; the coder's own test file does not — dropping it, the independent tests still judge this task",
							Detail:  append([]string{"discarded: " + strings.Join(broken, ", ")}, splitLines(gate.Output)...)})
						for _, b := range broken {
							ws.Remove(b)
							delete(owned, b)
						}
						result.Files = r.cfg.Baseline.Changed(ws.Owned(owned))
						cur.files = result.Files
						gate = retry
					}
				}
			}

			if gate.Ran && !gate.OK {
				no := false
				result.Compiled = &no
				cur.compiledKnown = &no

				// An identical error after the architect has already advised is
				// the end of what retrying can do.
				//
				// Measured: a parser task failed with `undefined: ast.Program`
				// on attempts 1, 2 and 3 — the same characters each time,
				// because the missing type lived in a file the task was not
				// allowed to write. The escalation could not help either; the
				// architect can explain a mistake, and this was not one. Every
				// generation after the first was spent proving the same fact.
				//
				// Checked only AFTER escalation, so the ordinary case — a coder
				// that repeats itself once and is then told what it is missing —
				// still gets its full budget.
				if guidance != "" && gate.Output == lastCompileOutput {
					r.emit(Event{Kind: "compile", TaskID: task.ID, Attempt: n,
						Status:  StatusUnverified,
						Message: "the same build error after advice — further attempts cannot change it",
						Detail: []string{
							"this usually means the fix belongs to a file another task owns",
							firstLine(gate.Output),
						}})
					compileErr = AnnotateCompileError(gate.Output, ws)
					attempt.Duration = time.Since(attemptStart)
					result.Attempts = append(result.Attempts, attempt)
					cur.err = "the same build error repeated after the architect advised: " + firstLine(gate.Output)
					lastOutcome, best = cur, betterAttempt(best, cur)
					return r.concludeTask(result, best, cur, cur.err)
				}
				lastCompileOutput = gate.Output
				// Hand back the source, not just the coordinates.
				compileErr = AnnotateCompileError(gate.Output, ws)
				unmet = nil
				landed = nil
				attempt.Duration = time.Since(attemptStart)
				result.Attempts = append(result.Attempts, attempt)
				r.emit(Event{Kind: "compile", TaskID: task.ID, Attempt: n,
					Ask:     gateCommand(gate),
					Message: firstLine(gate.Output), Status: StatusUnverified,
					Detail: splitLines(gate.Output)})
				cur.err = "the code did not compile"
				lastOutcome, best = cur, betterAttempt(best, cur)
				// Out of attempts: report the compiler error rather than a
				// verdict nobody produced.
				if n == r.cfg.MaxAttempts {
					return r.concludeTask(result, best, cur, "the code did not compile")
				}
				continue
			}
			if gate.Ran && !unknownBuild {
				ok := true
				result.Compiled = &ok
				cur.compiled = true
				cur.compiledKnown = &ok
				r.emit(Event{Kind: "compile", TaskID: task.ID, Attempt: n,
					Ask: gateCommand(gate), Message: "compiles", Status: StatusVerified})
			}
			compileErr = ""
		}

		// --- surface gate --------------------------------------------------
		//
		// P2-7. Does this diff hand the rest of the program a public name
		// nobody asked for?
		//
		// Placed here rather than at the end because it is a fact about the
		// DIFF, decidable without running anything, and the attempt should not
		// spend a tester generation before it is answered. Placed after the
		// compile gate because a file that does not parse has no meaningful
		// surface to compare.
		//
		// Treated exactly like a compile failure, and for the same reason: it
		// is a mechanical fact about the code rather than an opinion about it,
		// the coder is told precisely what to remove, and a task that still
		// widens the API when the attempts run out does NOT get to report
		// verified. That is not severity for its own sake — an orphan detector
		// now fails CI on this exact shape, so a diff carrying one cannot merge.
		if !r.cfg.SkipSurfaceGate {
			if widened := SurfaceWidening(task, worldBefore, ws.Files(), owned); len(widened) > 0 {
				attempt.Surface = widened
				detail := make([]string, 0, len(widened)+1)
				for _, e := range widened {
					detail = append(detail, e.String())
				}
				detail = append(detail,
					"nothing in the project imports these, and no acceptance criterion asked for them")
				r.emit(Event{Kind: "compile", TaskID: task.ID, Attempt: n,
					Status:  StatusUnverified,
					Message: fmt.Sprintf("the diff adds %d public name(s) this task did not ask for", len(widened)),
					Detail:  detail})

				compileErr = SurfaceObjection(widened)
				unmet = nil
				landed = nil
				attempt.Err = "the diff widens the module's public surface"
				attempt.Duration = time.Since(attemptStart)
				result.Attempts = append(result.Attempts, attempt)
				cur.err = attempt.Err
				lastOutcome, best = cur, betterAttempt(best, cur)
				if n == r.cfg.MaxAttempts {
					return r.concludeTask(result, best, cur, cur.err)
				}
				continue
			}
		}

		// --- independent tests --------------------------------------------
		//
		// Written by a model shown the criteria and the SIGNATURES, never the
		// bodies. The coder's own tests still run alongside them, but they are
		// not evidence: the same model that misread a criterion writes a test
		// encoding the misreading, and it passes. These can fail.
		//
		// A failure here goes back to the coder exactly like a compile error,
		// and for the same reason — it is a mechanical fact about the code,
		// not an opinion about it.
		if !r.cfg.SkipTests {
			failure, tested := r.independentTests(ctx, task, ws, owned, n, &specTests, prior)
			// Kept whatever the verdict: a passing gate is evidence too, and a
			// reader comparing a pass to a failure needs both.
			attempt.SpecTests = specTests
			// Record whether execution actually judged this task, so the badge
			// can tell a tested result from a merely reviewed one.
			result.SpecTested = tested
			cur.specKnown = tested
			cur.specPassed = tested != nil && *tested
			if failure != "" {
				compileErr = failure
				unmet = nil
				landed = nil
				attempt.Duration = time.Since(attemptStart)
				result.Attempts = append(result.Attempts, attempt)
				cur.err = "independent tests failed"
				lastOutcome, best = cur, betterAttempt(best, cur)
				if n == r.cfg.MaxAttempts {
					return r.concludeTask(result, best, cur, "independent tests failed")
				}
				continue
			}
		}

		// --- verifier ----------------------------------------------------
		//
		// A panel, not a call. See verify.go: one verdict is a sample, and this
		// is the gate whose sample was observed to flip on identical code.
		panel, jerr := r.judge(ctx, task, verifierEP, codeRes.Content, prior, n)
		if jerr != nil {
			// Ask once more before giving up.
			//
			// This is a reviewer hiccup, not evidence about the code. Measured:
			// a task that compiled AND passed its blind specification tests was
			// marked FAILED on its first attempt because the verifier returned a
			// verdict omitting both criteria — and being "failed" rather than
			// "unverified", it blocked the three tasks downstream. One malformed
			// response ended a four-task run in four minutes.
			r.emit(Event{Kind: "verifier", TaskID: task.ID, Attempt: n,
				Message: "no usable verdict from the panel — asking once more",
				Detail:  []string{jerr.Error()}})
			panel, jerr = r.judge(ctx, task, verifierEP, codeRes.Content, prior, n)
		}
		if jerr != nil {
			attempt.Err = jerr.Error()
			attempt.Duration = time.Since(attemptStart)
			result.Attempts = append(result.Attempts, attempt)
			// Still unusable. NOT verified — nothing reviewed this code — but
			// not FAILED either: the code exists and builds, and marking it
			// failed would block every task that depends on it because a
			// reviewer could not format an answer.
			result.Status = StatusUnverified
			result.Err = fmt.Sprintf("no usable verdict after two rounds of review: %v", jerr)
			r.emit(Event{Kind: "task_done", TaskID: task.ID, Status: StatusUnverified, Attempt: n})
			return result
		}
		verdict := panel.Verdict
		attempt.Verdict = &verdict
		var verdictDetail []string
		for _, c := range verdict.Criteria {
			mark := "met"
			if !c.Met {
				mark = "NOT MET"
			}
			verdictDetail = append(verdictDetail, fmt.Sprintf("%s %s — %s", c.ID, mark, c.Why))
		}
		if len(panel.Split) > 0 {
			// A close call is reported as one. A reader deciding whether to
			// trust this result is entitled to know the panel disagreed.
			verdictDetail = append(verdictDetail,
				fmt.Sprintf("the panel split on: %s", strings.Join(panel.Split, ", ")))
		}
		r.emit(Event{Kind: "verifier", TaskID: task.ID, Attempt: n,
			Ask: fmt.Sprintf("Judge this implementation against %d criterion(s), %d independent times. You cannot see the coder's reasoning.",
				len(task.Criteria), panel.Votes),
			Message: fmt.Sprintf("%d/%d criteria met", len(verdict.Criteria)-len(verdict.Unmet()), len(verdict.Criteria)),
			Detail:  verdictDetail,
			Latency: panel.Latency})

		// Execute the not-met verdicts that name a concrete case.
		//
		// The verifier is an opinion, and an opinion that costs a coder
		// generation ought to be checkable. Where it names an input, an
		// expectation and what the code does instead, that is an executable
		// claim — so it is run against the implementation exactly like a breaker
		// finding. A criterion whose only stated failure does not reproduce is
		// restored to met rather than sent back for a rewrite it does not need.
		//
		// Fail-closed everywhere else, and deliberately: a verdict with no
		// concrete case, or one whose test will not build, stands exactly as the
		// verifier gave it. This can only ever overturn a judgement that
		// execution positively contradicts.
		if refuted := r.refuteVerdict(ctx, task, ws, owned, n, verdict); len(refuted) > 0 {
			verdict = applyRefutations(verdict, refuted)
			attempt.Verdict = &verdict
		}

		cur.criteria = len(verdict.Criteria) - len(verdict.Unmet())
		cur.total = len(verdict.Criteria)

		if !verdict.Passed() {
			unmet = verdict.Unmet()
			landed = nil
			attempt.Duration = time.Since(attemptStart)
			result.Attempts = append(result.Attempts, attempt)
			cur.err = fmt.Sprintf("%d of %d criteria not met", len(verdict.Unmet()), len(verdict.Criteria))
			lastOutcome, best = cur, betterAttempt(best, cur)
			continue
		}
		unmet = nil

		// --- breaker -----------------------------------------------------
		if r.cfg.SkipBreaker {
			attempt.Duration = time.Since(attemptStart)
			result.Attempts = append(result.Attempts, attempt)
			result.Status = StatusVerified
			r.emit(Event{Kind: "task_done", TaskID: task.ID, Status: StatusVerified, Attempt: n})
			return result
		}

		attackRes, err := r.complete(ctx, "breaker", breakerEP, []Message{
			{Role: "system", Content: breakerSystem},
			{Role: "user", Content: breakerUser(task, codeRes.Content)},
		}, CallOptions{Temperature: 0.4, MaxTokens: r.cfg.BreakerReportMaxTokens, JSONObject: true,
			NudgeOnEmpty: "Give the attack report now as a JSON object only, at most 5 findings. No analysis."})
		if err != nil {
			return r.breakerUnavailable(result, attempt, attemptStart, task, n, err)
		}
		report, err := ParseAttackReport(attackRes.Content)
		if err != nil {
			// Re-ask once. The failure is stochastic, not systematic.
			//
			// Measured on the exact call that failed in a run: replayed five
			// times against the same code it returned valid JSON every time,
			// 2-5 findings, 385-1197 completion tokens, always finish_reason
			// "stop". The in-run failure stopped mid-object at a length the
			// budget comfortably allowed. A model that drops a closing brace
			// occasionally is worth asking twice — the alternative is throwing
			// away a task that compiled and met every criterion because one
			// response lost a character.
			// Name the actual failure. "Not valid JSON" is true but useless when
			// the cause is that the model never stopped talking: the object is
			// malformed because it was cut off, not because the model cannot
			// produce JSON. Both observed runaways were reported under the
			// wrong cause, which is why they read as flaky parsing for weeks
			// instead of as a budget being consumed.
			truncated := attackRes.Truncated()
			message := "response was not valid JSON — asking once more"
			if truncated {
				message = "the breaker did not stop talking and was cut off mid-report — asking once more, briefly"
			}
			r.emit(Event{Kind: "breaker", TaskID: task.ID, Attempt: n,
				Message: message,
				Detail:  []string{err.Error()}})

			attackRes, err = r.complete(ctx, "breaker", breakerEP, []Message{
				{Role: "system", Content: breakerSystem},
				{Role: "user", Content: breakerUser(task, codeRes.Content)},
				{Role: "user", Content: "Your previous reply was not a complete JSON object. " +
					"Return the object again, complete and closed, with at most 5 findings and nothing else."},
			}, CallOptions{
				// A model that just ran to its ceiling gets less room on the
				// second ask, not the same again. Retrying a runaway at full
				// budget is how one bad generation became eighty minutes.
				// Lower temperature too: the first sample already demonstrated
				// this one wanders.
				Temperature: 0.1,
				MaxTokens:   retryReportBudget(r.cfg.BreakerReportMaxTokens, truncated),
				JSONObject:  true,
				OnToken:     nil, /* see tokenSink: this endpoint dies when streamed */
			})
			if err != nil {
				return r.breakerUnavailable(result, attempt, attemptStart, task, n, err)
			}
			report, err = ParseAttackReport(attackRes.Content)
			if err != nil {
				return r.breakerUnavailable(result, attempt, attemptStart, task, n,
					explainParseFailure(err, attackRes))
			}
		}
		attempt.Attacks = &report
		attempt.Duration = time.Since(attemptStart)
		result.Attempts = append(result.Attempts, attempt)
		var attackDetail []string
		for _, a := range report.Attacks {
			attackDetail = append(attackDetail,
				fmt.Sprintf("%s: %s → expected %s, got %s", a.Severity, a.Input, a.Expected, a.Actual))
		}
		if len(attackDetail) == 0 && strings.TrimSpace(report.Notes) != "" {
			// A clean report is only evidence if it says what was attempted.
			attackDetail = []string{"nothing landed. Tried: " + report.Notes}
		}
		r.emit(Event{Kind: "breaker", TaskID: task.ID, Attempt: n,
			Ask:     "Find an input where this violates its own spec. Concrete cases only.",
			Message: fmt.Sprintf("%d findings", len(report.Attacks)),
			Detail:  attackDetail, Latency: attackRes.Latency})

		if !report.Broke() {
			result.Status = StatusVerified
			r.emit(Event{Kind: "task_done", TaskID: task.ID, Status: StatusVerified, Attempt: n})
			return result
		}

		// Feed only the high-severity attacks back. Handing the coder every
		// nit invites it to churn on style while the real defect survives.
		var claimed []Attack
		for _, a := range report.Attacks {
			if strings.EqualFold(strings.TrimSpace(a.Severity), "high") {
				claimed = append(claimed, a)
			}
		}

		// Execute the claims before acting on them.
		//
		// Every other gate here is mechanical or bounded; this one is an
		// adversarial model asked to find something wrong, which it always will.
		// But it does not report a feeling — it reports an input, an expected
		// result and an actual one, which is a testable assertion. So it gets
		// tested. A claim that does not reproduce is not a reason to send a
		// task that compiled, passed its blind tests and met every criterion
		// round again; a claim that DOES reproduce comes back as a failing test
		// rather than a paragraph.
		var unexamined []Attack
		var confirmable bool
		landed, unexamined, confirmable = r.confirmAttacks(ctx, task, ws, owned, n, claimed)
		// An unexamined finding is set aside ONLY when execution has actually
		// vouched for this code.
		//
		// The principle is that execution outranks opinion — which says nothing
		// at all when there is no execution. A task that compiled AND passed
		// tests written by something that never saw it has two mechanical gates
		// behind it, and a claim nobody could reproduce does not outrank those:
		// T4 and T7 each cleared both and were still marked unverified, one of
		// them by a finding never executed because the confirmation budget stops
		// at three.
		//
		// A task with no such evidence — no compiler, no blind tests, or the
		// confirmation machinery unavailable — has nothing for the opinion to
		// lose to, and the finding blocks exactly as it did before.
		vouched := confirmable && cur.compiled && cur.specPassed
		// Counted separately from the ones execution actually caught, because
		// the two are not the same claim and must never be reported as if they
		// were. Blocking on an unexecuted finding is defensible when nothing
		// vouches for the code; describing it as "reproduced when executed" is
		// not, and that is what this said.
		var blockedUnexecuted int
		if !vouched && len(unexamined) > 0 {
			blockedUnexecuted = len(unexamined)
			landed = append(landed, unexamined...)
			unexamined = nil
		}
		// The stored report becomes what SURVIVED, with the evidence attached.
		//
		// Keeping the raw list would leave the trace showing findings that were
		// executed and refuted, side by side with real ones and indistinguishable
		// from them — which is the confusion this whole step exists to remove.
		// The refuted ones are not lost: the events record each execution and
		// what it decided.
		// A LIST, never null.
		//
		// Go marshals a nil slice as null, and a task whose findings were all
		// refuted therefore sent {"attacks": null} to a viewer that reasonably
		// expected an array. It took the whole build panel down mid-run. Sending
		// an empty list costs two bytes and means "nothing survived", which is
		// what actually happened; null means "this field is a mystery", which is
		// never true here.
		surviving := AttackReport{Attacks: []Attack{}, Notes: report.Notes}
		surviving.Attacks = append(surviving.Attacks, landed...)
		surviving.Attacks = append(surviving.Attacks, unexamined...)
		for _, a := range report.Attacks {
			if !strings.EqualFold(strings.TrimSpace(a.Severity), "high") {
				surviving.Attacks = append(surviving.Attacks, a)
			}
		}
		attempt.Attacks = &surviving
		if len(result.Attempts) > 0 {
			result.Attempts[len(result.Attempts)-1] = attempt
		}
		if len(landed) == 0 {
			// Nothing reproduced. Unexamined claims are reported and kept on the
			// record, and they do not block: this task compiled and passed tests
			// written by something that never saw it, and an opinion nobody could
			// execute does not outrank that.
			switch {
			case len(unexamined) > 0:
				r.emit(Event{Kind: "breaker", TaskID: task.ID, Attempt: n,
					Status: StatusVerified,
					Message: fmt.Sprintf("no finding reproduced; %d could not be executed and are recorded as unconfirmed claims",
						len(unexamined))})
			default:
				r.emit(Event{Kind: "breaker", TaskID: task.ID, Attempt: n,
					Status:  StatusVerified,
					Message: fmt.Sprintf("all %d high-severity finding(s) were executed and none reproduced", len(claimed))})
			}
			result.Status = StatusVerified
			r.emit(Event{Kind: "task_done", TaskID: task.ID, Status: StatusVerified, Attempt: n})
			return result
		}
		// Say which of the two happened. Measured: a query-engine task was
		// failed with "2 high-severity finding(s) reproduced when executed"
		// when both claims carried the event "could not turn a finding into a
		// test" — nothing had been executed, and the message asserted the one
		// thing the run knew to be untrue.
		cur.err = attackFailureReason(len(landed), blockedUnexecuted)
		lastOutcome, best = cur, betterAttempt(best, cur)
	}

	// Out of attempts. The code is kept and the status says plainly that
	// nothing vouches for it — but WHICH code is kept is the best attempt's,
	// not necessarily the last one's.
	why := lastOutcome.err
	if why == "" {
		why = "the attempt budget ran out before this cleared review"
	}
	return r.concludeTask(result, best, lastOutcome, why)
}

// failTask marks a task failed. It is a method rather than a free function so
// it can emit task_done.
//
// Every early return in runTask goes through here, and without the event a
// failed task stays "working" in the UI for the rest of the run — the next
// task starts, finishes, and reports while the failed one is still spinning.
// The final result payload does correct it at the end, which is exactly why
// this was invisible on a single-task run and obvious on a three-task one.
func (r *Runner) failTask(result TaskResult, err error) TaskResult {
	result.Status = StatusFailed
	result.Err = err.Error()
	r.emit(Event{Kind: "task_done", TaskID: result.Task.ID, Status: StatusFailed, Message: err.Error()})
	return result
}

// independentTests has a blind author write tests for this task and runs them.
//
// Returns "" when the tests pass, were skipped, or could not be produced;
// otherwise the failure text to hand back to the coder. The second return says
// whether the gate ACTUALLY RAN and what it found — true (ran, passed), false
// (ran, failed), nil (never judged this code). An empty failure string means
// both "passed" and "never ran", and those are not the same claim; conflating
// them is what lets a task report VERIFIED on two model opinions while wearing
// a badge that implies execution.
//
// It fails OPEN on its own errors — if the author cannot be reached or writes
// something unparseable, the task proceeds to the verifier rather than being
// failed. A missing extra check must not look like broken code, which is the
// mistake the breaker made before it was separated from the task's verdict.
func (r *Runner) independentTests(
	ctx context.Context, task Task, ws *Workspace, owned map[string]bool, attempt int,
	cached *[]GeneratedFile, prior []TaskResult,
) (string, *bool) {
	// Written ONCE per task, then reused for every attempt.
	//
	// Regenerating them each time makes the target move under the coder:
	// observed on a lexer, attempt 2 passed its tests and attempt 3 failed a
	// freshly written set, so "passes its specification" never became a durable
	// fact and the loop had nothing stable to converge on. Tests derived from
	// fixed criteria should be as fixed as the criteria are. It also saves a
	// generation the size of a coder pass on every retry.
	//
	// Candidate selection may already have written them, against the interface
	// most candidates agreed on. Reuse those rather than producing a second set.
	if len(*cached) > 0 {
		return r.runSpecTests(ctx, task, ws, *cached, attempt, ownedTestFiles(ws, owned, *cached))
	}

	// The author sees only what this task wrote, with bodies removed.
	mine := ws.Owned(owned)
	tests := r.writeSpecTestsValidated(ctx, task, ws,
		PublicAPI(mine), PackageOf(mine), independentTestPath(mine), attempt,
		dependencyFacts(task, prior), CallableList(mine), TakenNames(mine))
	if len(tests) == 0 {
		// Fails OPEN: a check that could not be produced is not evidence of bad
		// code, and failing the task for it would punish the implementation for
		// the test author's silence.
		//
		// Said out loud, though. A gate that quietly does not run is worse than
		// one that fails, because the task still reports as though everything
		// was checked.
		r.emit(Event{Kind: "tester", TaskID: task.ID, Attempt: attempt,
			Message: "no independent tests were produced — this task was not checked by execution"})
		return "", nil
	}

	*cached = tests
	return r.runSpecTests(ctx, task, ws, tests, attempt, ownedTestFiles(ws, owned, tests))
}

// runSpecTests runs the whole suite with the independent tests laid on top and
// reports what failed, and to whom it belongs.
//
// The suite includes the coder's OWN tests, which is deliberate — code that
// fails the tests its author wrote is broken by anyone's standard — but the two
// signals must not be confused. Reporting a failure in lexer_test.go as
// "independent tests failed" is the same misattribution that had one task
// blamed for another's compile error: the message names a cause that is not the
// cause, and whoever reads it debugs the wrong thing.
func (r *Runner) runSpecTests(
	ctx context.Context, task Task, ws *Workspace, tests []GeneratedFile, attempt int,
	ownedTestFiles []string,
) (string, *bool) {
	// A scratch workspace: the independent tests are evidence, not part of the
	// task's deliverable, and must not be attributed to the coder.
	probe := NewWorkspace()
	probe.Apply(ws.Files())
	probe.Apply(tests)

	gate := RunWorkspaceTests(ctx, r.cfg.ScratchDir, probe, 150*time.Second, r.modulePath())
	if !gate.Ran {
		r.emit(Event{Kind: "tester", TaskID: task.ID, Attempt: attempt,
			Message: "tests could not be run: " + gate.Skipped})
		return "", nil
	}
	if gate.OK {
		r.emit(Event{Kind: "tester", TaskID: task.ID, Attempt: attempt,
			Status:  StatusVerified,
			Ask:     gate.Command,
			Message: fmt.Sprintf("passes its own tests and %d independent test file(s)", len(tests)),
			Detail:  []string{"the independent tests were written without sight of the implementation"}})
		return "", boolp(true)
	}

	if testFileFailedToCompile(gate.Output, testPaths(tests)) {
		r.emit(Event{Kind: "tester", TaskID: task.ID, Attempt: attempt,
			Message: "independent tests did not compile — discarded, not counted against this task",
			Detail:  splitLines(gate.Output)})
		return "", nil
	}

	// A test that broke itself is not a finding about the code.
	//
	// The blind author sees only the public surface, so a criterion phrased as
	// an internal property leaves it nothing to assert against and it reaches
	// around the surface with reflection — which panics on unexported fields.
	// Charging that to the implementation had a correct rate limiter rewritten
	// twice against a test that could never pass.
	if specTestPanicked(gate.Output, testPaths(tests)) {
		r.emit(Event{Kind: "tester", TaskID: task.ID, Attempt: attempt,
			Message: "the independent test crashed itself reaching for unexported state — discarded, not counted against this task",
			Detail: append([]string{
				"this usually means a criterion describes an internal property rather than observable behaviour",
			}, splitLines(gate.Output)...)})
		return "", nil
	}

	// Failures in another task's package are not this task's failure.
	//
	// The suite covers the whole project, which is what makes a regression
	// visible — but it also means one broken package fails everything after it.
	// Observed: T2's own package reported "ok rigrun.local/app/ast" and the task
	// was still failed three times and escalated, because T1's lexer_test.go was
	// red. Charging that to T2 burns its entire attempt budget on a defect it
	// cannot see or fix.
	if foreign, allForeign := FailuresOutsideOwnedTests(gate.Output, ownedTestFiles); allForeign {
		r.emit(Event{Kind: "tester", TaskID: task.ID, Attempt: attempt,
			Message: "this task's tests pass; the suite is red because of earlier work",
			Detail: append([]string{"failing tests belong to: " + strings.Join(foreign, ", ")},
				splitLines(gate.Output)...)})
		// Unknown, not passed. No owned test is NAMED among the failures, which
		// is the absence of a failure rather than evidence of a pass: a
		// dependency package that will not build stops this one building too,
		// and every error line then names the dependency's file — allForeign is
		// true while the blind tests never ran at all. Calling that TESTED puts
		// the strong badge on precisely the case where the gate was skipped.
		return "", nil
	}

	// Name the source of the failure honestly.
	label := "code FAILS ITS OWN TESTS"
	// nil, not false: the coder's own tests failing says nothing about whether
	// the blind ones ran, and only a failure naming the spec file proves they did.
	var tested *bool
	lead := "YOUR CODE FAILED THE TESTS YOU YOURSELF WROTE.\n"
	if failuresNameSpecFile(gate.Output, testPaths(tests)) {
		tested = boolp(false)
		label = "FAILS TESTS WRITTEN INDEPENDENTLY FROM THE SPEC"
		lead = "YOUR CODE FAILED TESTS WRITTEN INDEPENDENTLY FROM THE ACCEPTANCE CRITERIA.\n" +
			"Their author could not see your implementation, so these are failures against\n" +
			"the specification, not against your assumptions.\n"
	}

	r.emit(Event{Kind: "tester", TaskID: task.ID, Attempt: attempt,
		Status:  StatusUnverified,
		Ask:     gate.Command,
		Message: label,
		Detail:  splitLines(gate.Output)})

	return lead + "\n" + gate.Output, tested
}

// boolp builds the pointer for the three-state Compiled/SpecTested fields.
func boolp(b bool) *bool { return &b }

// failuresNameSpecFile reports whether any failing test lives in the
// independently written files rather than the coder's own.
func failuresNameSpecFile(output string, paths []string) bool {
	for _, line := range strings.Split(output, "\n") {
		for _, p := range paths {
			base := p
			if i := strings.LastIndex(p, "/"); i >= 0 {
				base = p[i+1:]
			}
			if base != "" && strings.Contains(line, base) {
				return true
			}
		}
	}
	return false
}

// independentTestPath picks a test path that cannot collide with the coder's.
//
// "" is not a harmless answer here. writeSpecTests returns nil on an empty
// path before it reaches a model, so a language with no naming rule loses the
// blind-test gate entirely and silently — measured for TypeScript, which
// finished VERIFIED on a type-checker and two model opinions while wearing the
// same badge as a Go task that was executed against tests written blind.
func independentTestPath(files []GeneratedFile) string {
	for _, f := range files {
		if strings.HasSuffix(f.Path, ".go") && !strings.HasSuffix(f.Path, "_test.go") {
			return strings.TrimSuffix(f.Path, ".go") + "_spec_test.go"
		}
	}
	return independentTSTestPath(files)
}

// ReviewCoverage checks the plan's criteria against the original request.
//
// Run by a role that is not the architect, and shown only the request and the
// criteria — not the plan's reasoning, not the code, not who wrote it. The
// result is advisory by design: it is surfaced at the review gate for a human
// to act on, and never edits the plan.
//
// That restraint is the point. The failure it addresses is a plan whose every
// task verifies while the delivered thing is not what was asked for, and the
// cause is that one author wrote both the specification and the tests of the
// specification. Letting the same system silently rewrite its own criteria in
// response would close that loop again one layer further out.
func (r *Runner) ReviewCoverage(ctx context.Context, goal string, plan Plan) (CoverageReport, error) {
	if strings.TrimSpace(goal) == "" || len(plan.Tasks) == 0 {
		return CoverageReport{}, nil
	}

	// Prefer the breaker: it is the role furthest from the architect, and
	// looking for what is missing is the same instinct as looking for what is
	// wrong. Fall back to the verifier when no breaker is configured.
	ep, err := r.roleEndpoint(backend.RoleBreaker)
	if err != nil {
		if ep, err = r.roleEndpoint(backend.RoleVerifier); err != nil {
			return CoverageReport{}, err
		}
	}

	res, err := r.complete(ctx, "coverage", ep, []Message{
		{Role: "system", Content: coverageSystem},
		{Role: "user", Content: coverageUser(goal, plan)},
	}, CallOptions{
		Temperature:  0.2,
		MaxTokens:    r.cfg.ReviewMaxTokens,
		JSONObject:   true,
		NudgeOnEmpty: "Give the coverage report now as a JSON object only. No analysis.",
	})
	if err != nil {
		return CoverageReport{}, err
	}
	return ParseCoverageReport(res.Content)
}

// testPaths lists the paths of the generated test files.
func testPaths(files []GeneratedFile) []string {
	var out []string
	for _, f := range files {
		if rel := SafeRelPath(f.Path); rel != "" {
			out = append(out, rel)
		}
	}
	return out
}

// testFileFailedToCompile reports whether the run failed because the generated
// TEST file would not build, rather than because the code under test is wrong.
//
// The distinction decides who gets blamed. A compile error in the spec file
// means the author called something that does not exist — the check is void. A
// genuine assertion failure means the implementation does not do what the
// criteria say, which is exactly the signal this gate exists to produce.
func testFileFailedToCompile(output string, paths []string) bool {
	// If any test reported a failure, the package built and assertions ran.
	//
	// This check has to come first. A failure log line reads
	// "parser_spec_test.go:9: Parse(...) returned error" — file, line, colon,
	// message — which is indistinguishable from a compiler diagnostic by shape
	// alone, so matching on shape first classifies every genuine test failure
	// as a broken spec file and discards exactly the signal this gate exists
	// to produce.
	if strings.Contains(output, "--- FAIL:") {
		return false
	}

	// Nothing ran. It is the author's fault only if the diagnostic names the
	// file the author wrote; a compile error anywhere else is the code under
	// test, and excusing that would let broken implementations through.
	//
	// compilerDiagnostics, not the Go regex alone. Against tsc output the Go
	// pattern matched nothing, so this answered false for every TypeScript
	// task — which does not fail safe: a spec file that would not type-check
	// was reported as the IMPLEMENTATION failing, and the coder was sent to
	// rewrite code that was never the problem.
	for _, d := range compilerDiagnostics(output) {
		named := d.Path
		if named == "" {
			continue
		}
		for _, p := range paths {
			if named == p || strings.HasSuffix(p, named) || strings.HasSuffix(named, p) {
				return true
			}
		}
	}
	return false
}

// ownedTestFiles lists the test files whose failures belong to this task: the
// ones the coder wrote, plus the independent ones written against its criteria.
func ownedTestFiles(ws *Workspace, owned map[string]bool, spec []GeneratedFile) []string {
	var out []string
	for _, f := range ws.Owned(owned) {
		if isTestFilePath(f.Path) {
			out = append(out, f.Path)
		}
	}
	out = append(out, testPaths(spec)...)
	return out
}

// attemptOutcome is how far one attempt got.
//
// The loop exists to improve on a previous try, and it usually does — but not
// always, and when it does not the task must not be reported as though the last
// try were the only one. Observed on a lexer that had already finished: attempt
// 2 compiled, passed the tests written blind against its specification, and met
// 3 of 3 criteria; one high-severity breaker finding sent it round again;
// attempt 3 returned prose with no file in it; and the task ended UNVERIFIED
// with "the coder never produced a parseable file". Working code, correctly
// reviewed, thrown away by a retry that produced nothing at all.
//
// So the loop keeps the best evidence it has seen, and concludes on that.
type attemptOutcome struct {
	n int
	// parsed is whether a file came out of the response at all. Ranked lowest
	// but ranked, because "wrote something that does not compile" is still more
	// than "wrote nothing".
	parsed bool
	// compiled and specPassed are the mechanical gates: a compiler and tests
	// written without sight of the code. Nil-free by construction — an unknown
	// is false here, which only ever loses a tie to a KNOWN pass.
	compiled   bool
	specPassed bool
	// criteria met, of total, as judged by the verifier.
	criteria int
	total    int
	// files is the code as it stood at the end of this attempt.
	files []GeneratedFile
	// compiledKnown and specKnown carry the three-state fields forward, so a
	// restored attempt reports the badge it actually earned.
	compiledKnown *bool
	specKnown     *bool
	err           string
}

// rank orders outcomes lexicographically, strongest signal first.
//
// Execution outranks opinion: passing tests written by something that never saw
// the code is worth more than a criterion count from a model that did. Compiling
// outranks both, because neither of the others means anything if it does not
// build.
func (o attemptOutcome) rank() [5]int {
	b := func(v bool) int {
		if v {
			return 1
		}
		return 0
	}
	return [5]int{b(o.compiled), b(o.specPassed), o.criteria, b(o.parsed), o.n}
}

// betterAttempt returns whichever outcome is stronger, preferring the later one
// on a tie so that an equally good retry still wins — it is the one the rest of
// the loop has been building on.
func betterAttempt(a, b attemptOutcome) attemptOutcome {
	if a.n == 0 {
		return b
	}
	ra, rb := a.rank(), b.rank()
	for i := 0; i < len(ra); i++ {
		if ra[i] != rb[i] {
			if rb[i] > ra[i] {
				return b
			}
			return a
		}
	}
	return b
}

// concludeTask ends a task on the best attempt rather than the last.
//
// When the last attempt IS the best, this is exactly the old behaviour. When it
// is not, the earlier attempt's code and badges are restored and the reason is
// stated — a run that silently reports the weaker of two results it produced is
// lying by omission about work it actually did.
func (r *Runner) concludeTask(result TaskResult, best, last attemptOutcome, why string) TaskResult {
	result.Status = StatusUnverified
	result.Err = why

	if best.n == 0 || best.n == last.n {
		r.emit(Event{Kind: "task_done", TaskID: result.Task.ID, Status: StatusUnverified, Attempt: last.n})
		return result
	}
	if betterAttempt(best, last).n == last.n {
		r.emit(Event{Kind: "task_done", TaskID: result.Task.ID, Status: StatusUnverified, Attempt: last.n})
		return result
	}

	result.Files = best.files
	result.Compiled = best.compiledKnown
	result.SpecTested = best.specKnown
	if best.err != "" {
		result.Err = best.err
	}
	r.emit(Event{Kind: "task_done", TaskID: result.Task.ID, Status: StatusUnverified, Attempt: best.n,
		Message: fmt.Sprintf("keeping attempt %d, which got further than attempt %d", best.n, last.n),
		Detail: []string{
			fmt.Sprintf("attempt %d: compiled=%v, blind tests passed=%v, criteria %d/%d",
				best.n, best.compiled, best.specPassed, best.criteria, best.total),
			fmt.Sprintf("attempt %d: %s", last.n, why),
		}})
	return result
}

// correctPlan asks the architect to fix one specific problem with a plan.
//
// Narrow by construction: it states the defect and says to change nothing else.
// A general "improve this plan" pass produces a different plan, which throws
// away whatever was already right about the first one.
func (r *Runner) correctPlan(ctx context.Context, goal, repoContext string, plan Plan, complaint string) (Plan, error) {
	raw, err := json.Marshal(plan)
	if err != nil {
		return Plan{}, err
	}
	res, err := r.complete(ctx, "architect", r.cfg.Architect, []Message{
		{Role: "system", Content: architectSystem},
		{Role: "user", Content: architectUser(goal, repoContext, r.cfg.Baseline)},
		{Role: "assistant", Content: string(raw)},
		{Role: "user", Content: complaint + "\n\nReturn the corrected plan, same JSON shape."},
	}, CallOptions{Temperature: 0.2, MaxTokens: r.cfg.ArchitectMaxTokens, JSONObject: true,
		OnToken: nil /* see tokenSink: this endpoint dies when streamed */})
	if err != nil {
		return Plan{}, err
	}
	return ParsePlan(res.Content)
}

// retryReportBudget halves the ceiling for a re-ask that follows a truncation.
//
// A first response that stopped because it ran out of budget has already shown
// that this sample does not terminate; handing it the same budget again buys a
// second full-length runaway. Halving keeps the retry able to produce the small
// object that is actually wanted while bounding the cost of failure. A re-ask
// after ordinary malformed JSON is unchanged — that one really is stochastic,
// and it recovers.
func retryReportBudget(base int, truncated bool) int {
	if !truncated {
		return base
	}
	if half := base / 2; half > 0 {
		return half
	}
	// A budget of nothing produces nothing. Whatever pathological value arrived
	// here, the retry still needs room for the small object it is asking for —
	// returning zero would turn a recoverable failure into a certain one.
	return minRetryReportBudget
}

// minRetryReportBudget is the floor for a re-ask: enough for the JSON object
// with five one-line findings that the prompt asks for, and nothing more.
const minRetryReportBudget = 2048

// attackFailureReason states which of two different things happened.
//
// Extracted so it can be tested directly: the wrong version of this string
// shipped and was believed, because nothing anywhere asserted what it should
// say. Measured — a task failed with "2 high-severity finding(s) reproduced when
// executed" when both claims had been recorded as impossible to execute.
func attackFailureReason(landed, blockedUnexecuted int) string {
	executed := landed - blockedUnexecuted
	switch {
	case blockedUnexecuted == 0:
		return fmt.Sprintf("%d high-severity finding(s) reproduced when executed", executed)
	case executed <= 0:
		return fmt.Sprintf("%d high-severity finding(s) could NOT be executed, and nothing else vouches for this code "+
			"(no blind test verdict), so they were not set aside", blockedUnexecuted)
	default:
		return fmt.Sprintf("%d high-severity finding(s) reproduced when executed, and %d more could not be executed "+
			"while nothing else vouches for this code", executed, blockedUnexecuted)
	}
}

// carriedResults returns the verified work this run inherits.
//
// Filtered rather than trusted: only tasks that are BOTH verified and still in
// the plan carry forward. A task the user edited out of the plan must not
// reappear because an earlier run happened to finish it, and an unverified
// result must never be treated as a foundation — that is precisely the
// integration failure resuming exists to avoid.
func (r *Runner) carriedResults(plan Plan) []TaskResult {
	if len(r.cfg.Completed) == 0 {
		return nil
	}
	inPlan := make(map[string]bool, len(plan.Tasks))
	for _, t := range plan.Tasks {
		inPlan[t.ID] = true
	}
	var out []TaskResult
	for _, res := range r.cfg.Completed {
		if res.Status != StatusVerified || !inPlan[res.Task.ID] {
			continue
		}
		// Nothing to build on without files, whatever the status said.
		if len(res.Files) == 0 {
			continue
		}
		out = append(out, res)
	}
	return out
}

// resumeFailure is how a task's last run ended, kept so the next run can start
// from it instead of from nothing.
//
// Two fields because one is useless without the other: a compiler message names
// a line in code the coder is no longer looking at, and the code alone does not
// say what was wrong with it. This is the same pair the in-run attempt loop
// already passes from attempt N to attempt N+1 — `previous` and `compileErr` —
// which is precisely the point. Nothing new is being invented; a channel that
// exists WITHIN a run is being extended ACROSS one.
type resumeFailure struct {
	// Code is the coder's last response, fences and all, as coderUser wants it.
	Code string
	// CompileOutput is why the last answer was rejected, in the words the next
	// attempt is handed: the compiler's own message, or — when the code built
	// and the diff widened the module's public API — the surface objection.
	// Never empty; a resumeFailure with nothing to say is not recorded.
	CompileOutput string
}

// carriedFailures returns what the previous run learned about the tasks it did
// NOT finish.
//
// P2-1. Resuming plateaued, and neither of the two suspected causes was it: the
// per-task retry loop is reached and spends its full budget every time, and the
// wave scheduler correctly runs what it can and reports what it cannot. What
// actually happened is that a resume was a REPLAY. Measured on a six-task plan
// whose third task never compiles: 3/6 verified, then 3/6, then 3/6, with the
// failing task recording the same two attempts and the same error each round.
// Round two's coder received a byte-identical prompt to round one's, because
// `previous`, `compileErr` and `guidance` are locals in runTask that start
// empty on every call, and carriedResults had already thrown the only record of
// the failure away.
//
// So this is deliberately NOT a second carriedResults with a looser filter, and
// the distinction is the whole design:
//
//   - carriedResults answers "what may the next increment be BUILT ON", and its
//     answer must stay "verified work only". Seeding a workspace with code
//     nothing vouches for is the integration failure resuming exists to avoid.
//   - carriedFailures answers "what did we already LEARN", and a failure is the
//     most informative thing a run produces. Refusing to build on it and
//     refusing to remember it are different decisions that were being made by
//     one filter.
//
// Nothing here reaches the workspace, the `done` map, dependencyClosure or any
// other task's context. It reaches exactly one place: the prompt for the task
// that failed, on its own next attempt.
//
// Narrowed to build failures on purpose. That is the case the ledger names, it
// is the one whose evidence is a mechanical fact rather than a model's opinion,
// and coderUser renders it under a heading — "YOUR PREVIOUS ATTEMPT DID NOT
// COMPILE" — that would be a lie about any other kind of failure.
func (r *Runner) carriedFailures(plan Plan, carried []TaskResult) map[string]resumeFailure {
	if len(r.cfg.Completed) == 0 {
		return nil
	}
	inPlan := make(map[string]bool, len(plan.Tasks))
	for _, t := range plan.Tasks {
		inPlan[t.ID] = true
	}

	out := map[string]resumeFailure{}
	for _, res := range r.cfg.Completed {
		id := res.Task.ID
		// A task that is carrying forward as finished work has no failure to
		// resume from, and a task the user edited out of the plan is not being
		// run at all.
		if !inPlan[id] || res.Status == StatusVerified || alreadyDone(carried, id) {
			continue
		}
		// The LAST attempt a MECHANICAL gate judged and rejected. Walked
		// backwards because a task can end on a transport error after a real
		// build failure, and the transport error is not a lesson.
		for i := len(res.Attempts) - 1; i >= 0; i-- {
			a := res.Attempts[i]
			// Two rejections carry, and the test for both is the same one:
			// is this a fact about the CODE?
			//
			// A build error is (see the Refused note in compilegate.go — a
			// missing toolchain is a fact about the MACHINE and deliberately
			// does not carry). So is a surface widening: the last answer put a
			// public name in the diff that nobody asked for, and that is still
			// true after a restart. Losing it means the resumed run asks the
			// identical question, gets the identical extra export, and spends
			// an attempt rediscovering what the previous run already knew —
			// which is the exact plateau P2-1 was written for.
			lesson := ""
			switch {
			case a.Compile != nil && a.Compile.Ran && !a.Compile.OK &&
				strings.TrimSpace(a.Compile.Output) != "":
				lesson = a.Compile.Output
			case len(a.Surface) > 0:
				lesson = SurfaceObjection(a.Surface)
			default:
				continue
			}
			code := a.Code
			if strings.TrimSpace(code) == "" {
				// The rollup keeps the last code produced even when the
				// per-attempt record does not.
				code = res.Final
			}
			if strings.TrimSpace(code) == "" {
				// A build error with no code to attach it to would tell the
				// coder its previous attempt failed and show it nothing. Say
				// nothing rather than something misleading.
				break
			}
			out[id] = resumeFailure{Code: code, CompileOutput: lesson}
			break
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func alreadyDone(carried []TaskResult, id string) bool {
	for _, c := range carried {
		if c.Task.ID == id {
			return true
		}
	}
	return false
}
