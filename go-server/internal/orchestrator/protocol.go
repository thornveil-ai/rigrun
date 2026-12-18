// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
)

// ---------------------------------------------------------------------------
// Architect output
// ---------------------------------------------------------------------------

// Criterion is a single testable acceptance criterion.
//
// Criteria are written by the architect BEFORE any code exists. That ordering
// is the whole mechanism: a criterion written after seeing an implementation
// describes what the implementation does, which is not a test of anything.
type Criterion struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}

// Task is one unit of work the local stack can complete in a single pass.
type Task struct {
	ID       string      `json:"id"`
	Title    string      `json:"title"`
	Detail   string      `json:"detail"`
	Criteria []Criterion `json:"criteria"`
	// Files this task must create, assigned by the architect.
	//
	// Authoritative, not advisory: the coder is told to write exactly these
	// paths, and ValidatePlan refuses a plan where two tasks claim the same one.
	// When this was a hint each task invented its own layout and the project
	// did not compile.
	Files []string `json:"files,omitempty"`
	// Creates names the subset of Files that DOES NOT YET EXIST.
	//
	// P0-140. Meaningless for a greenfield build, where everything is new. On an
	// existing repository it is the difference between "change this file" and
	// "add this file", and the architect has to say which it means — because a
	// plan that quietly assumed a file exists reads exactly like one that
	// checked.
	//
	// Measured: asked to fix `isRetryableStatus` against this repository, the
	// architect answered
	//
	//	notes: "The repository listing is incomplete; the target file is assumed
	//	        to be go-server/internal/backend/retry.go"
	//	files: ["go-server/internal/backend/retry.go"]
	//
	// That file does not exist, and the real function lives in four TypeScript
	// files. It got the path AND the language wrong, and a coder acting on that
	// plan would have written a phantom. It DISCLOSED the guess, which is the
	// only reason it was recoverable — but a plan naming a nonexistent file
	// passes review by looking specific, and disclosure in prose is not a gate.
	//
	// So: a path in Files the repository does not have must be named here, and a
	// path named here that the repository DOES have is refused too — that is a
	// modification wearing a creation's label. See ValidatePlanForRepo.
	//
	// A subset of Files rather than a second list, deliberately: Files stays the
	// single authority on what a task may write, so nothing downstream — the
	// coder prompt, path ownership, ProtectedRepoPaths — has to learn about this
	// field to stay correct.
	Creates []string `json:"creates,omitempty"`
	// Provides lists the exported signatures this task must expose.
	//
	// The contract between tasks, fixed by the architect rather than discovered
	// by whoever writes the code first. Two reasons, both measured.
	//
	// Downstream tasks are written against an interface that does not exist
	// yet; without it stated, they guess, and a guess that is close but wrong
	// fails to compile against the real thing. And when several candidates are
	// sampled for one task they each invent their own shape — observed on every
	// task of a ten-task run, three candidates producing three different APIs,
	// which makes agreement between them worthless as a signal.
	//
	// Advisory to the coder in the sense that nothing rejects a plan for
	// omitting it, but authoritative when present: it is what the next task
	// will be told to call.
	Provides []string `json:"provides,omitempty"`
	// Needs lists the task ids this task's code depends on.
	//
	// Declared rather than inferred from ordering, because ordering conflates
	// two different things: "must come after" and "happens to be listed after".
	// A lexer, an AST and a CLI parser have no dependency on each other and can
	// be built at the same time; the parser genuinely cannot start before the
	// AST exists. Only the declared edges force sequence, and everything else
	// runs concurrently.
	//
	// Empty means the task depends on nothing and can start immediately.
	Needs []string `json:"needs,omitempty"`
}

// Plan is the architect's decomposition of a goal.
type Plan struct {
	// Warnings are advisory problems found in the plan: real, worth reading, and
	// not grounds for refusing to run.
	//
	// The distinction is load-bearing. A plan with two tasks writing one file is
	// unexecutable and ValidatePlan refuses it. A plan promising a type nobody
	// declares is merely PROBABLY broken — the task that owns the package may
	// declare it anyway, since "provides" states the contract rather than every
	// declaration — and refusing that outright turned a defect worth mentioning
	// into a build that would not start at all. Measured the hard way: the
	// architect produced the same hole twice, the correction pass did not clear
	// it, and the user got "the architect could not produce a usable plan"
	// instead of a build.
	Warnings []string `json:"warnings,omitempty"`

	Goal  string `json:"goal"`
	Notes string `json:"notes,omitempty"`
	Tasks []Task `json:"tasks"`
}

// ParsePlan decodes an architect response.
//
// Every failure here is loud. An architect that returns an unusable plan must
// stop the run: silently continuing with zero tasks produces a run that reports
// success having done nothing, which is the most expensive kind of wrong.
func ParsePlan(raw string) (Plan, error) {
	obj, err := extractJSONObject(raw)
	if err != nil {
		return Plan{}, fmt.Errorf("architect response: %w", err)
	}

	var p Plan
	if err := json.Unmarshal([]byte(obj), &p); err != nil {
		return Plan{}, fmt.Errorf("architect response is not a valid plan: %w", err)
	}
	if err := ValidatePlan(p); err != nil {
		// Attribute the fault. Without this prefix, "plan has no tasks" reads
		// as though the caller sent a bad plan, when in fact the architect
		// replied with one — which sends you debugging the wrong end.
		return Plan{}, fmt.Errorf("architect returned an unusable plan: %w", err)
	}
	return normalizePlan(p), nil
}

// ValidatePlan checks that a plan can actually be executed and verified.
//
// Exported because a plan can reach the runner two ways — straight from the
// architect, or hand-edited by the engineer — and both need the same checks. An
// edited plan is arguably the more important case: deleting a task's criteria
// in a text box is easy, and running the result would produce code that nothing
// graded while still reporting through the verification UI.
func ValidatePlan(p Plan) error {
	if len(p.Tasks) == 0 {
		return fmt.Errorf("plan has no tasks")
	}

	seen := make(map[string]bool, len(p.Tasks))
	// Which task claimed each output path.
	//
	// Two tasks writing the same file is a silent-data-loss bug, not a style
	// issue: the second one only keeps the first one's work if it happens to
	// carry every line forward, and nothing checks that it did. Observed in a
	// real run — T2 and T3 both declared internal/cache/cache_impl.go and it
	// only survived because the coder rewrote the whole file from the prior
	// work it was shown. That is luck, and luck is not a design.
	owner := make(map[string]string)
	for i, t := range p.Tasks {
		id := strings.TrimSpace(t.ID)
		if id == "" {
			return fmt.Errorf("task %d has no id", i+1)
		}
		if seen[id] {
			// Duplicate IDs would make results collide silently in the rollup.
			return fmt.Errorf("duplicate task id %q", id)
		}
		seen[id] = true

		if strings.TrimSpace(t.Title) == "" {
			return fmt.Errorf("task %q has no title", id)
		}
		if len(t.Criteria) == 0 {
			// A task with no criteria cannot be verified, so running it would
			// emit an unverifiable result that still counts toward a green run.
			return fmt.Errorf("task %q has no acceptance criteria", id)
		}

		critSeen := make(map[string]bool, len(t.Criteria))
		for j, c := range t.Criteria {
			cid := strings.TrimSpace(c.ID)
			if cid == "" {
				return fmt.Errorf("task %q criterion %d has no id", id, j+1)
			}
			if critSeen[cid] {
				return fmt.Errorf("task %q has duplicate criterion id %q", id, cid)
			}
			critSeen[cid] = true
			if strings.TrimSpace(c.Text) == "" {
				return fmt.Errorf("task %q criterion %q is empty", id, cid)
			}
		}

		// A task that delivers only tests has nothing to verify.
		//
		// The architect is told this in prose and still produces it — measured
		// again on a two-task retry goal, where T2's whole deliverable was
		// retry_test.go. It is not a style objection. The independent test
		// author works from the task's own API surface with function bodies
		// removed, and a task with no implementation has no surface, so the
		// strongest gate is structurally unable to run. The tests then get
		// graded by opinion, against code owned by a different task, which is
		// the misattribution the runner spends real effort undoing elsewhere.
		//
		// Rejected rather than merged: the architect gets one correction pass
		// and knows where the tests belong, whereas folding files across tasks
		// here would silently change ownership under a plan the engineer may
		// already have read.
		if impl, tests := splitTestFiles(t.Files); len(tests) > 0 && len(impl) == 0 {
			return fmt.Errorf(
				"task %q delivers only tests (%s) — tests belong in the same task as the code they cover, "+
					"because a task with no implementation exposes nothing for the independent reviewer to test",
				id, strings.Join(tests, ", "))
		}

		for _, f := range t.Files {
			// Compare normalised, so "./internal/x.go" and "internal/x.go" are
			// recognised as the same file rather than slipping past as two.
			rel := SafeRelPath(f)
			if rel == "" {
				continue
			}
			if prev, clash := owner[rel]; clash {
				return fmt.Errorf(
					"tasks %q and %q both write %s — split the file between them or merge the tasks, "+
						"because the second one silently discards the first unless it happens to carry every line forward",
					prev, id, rel)
			}
			owner[rel] = id
		}
	}

	// Dependencies must name real, earlier tasks.
	//
	// Forward or circular references would deadlock the scheduler waiting for
	// something that never completes, and a typo'd id would silently become "no
	// dependency at all" — which is worse than an error, because the task then
	// runs before the code it needs exists and fails for a reason that looks
	// like a model mistake.
	position := make(map[string]int, len(p.Tasks))
	for i, t := range p.Tasks {
		position[strings.TrimSpace(t.ID)] = i
	}
	for i, t := range p.Tasks {
		id := strings.TrimSpace(t.ID)
		for _, need := range t.Needs {
			need = strings.TrimSpace(need)
			if need == "" {
				continue
			}
			if need == id {
				return fmt.Errorf("task %q lists itself as a dependency", id)
			}
			at, ok := position[need]
			if !ok {
				return fmt.Errorf("task %q depends on %q, which is not in the plan", id, need)
			}
			if at >= i {
				return fmt.Errorf(
					"task %q depends on %q, which comes later in the plan — dependencies must be defined before they are used",
					id, need)
			}
		}
	}
	return nil
}

// normalizePlan trims identifiers so downstream string comparisons — most
// importantly the verifier's per-criterion coverage check — are not defeated by
// stray whitespace from a model or a text box.
func normalizePlan(p Plan) Plan {
	for i := range p.Tasks {
		p.Tasks[i].ID = strings.TrimSpace(p.Tasks[i].ID)
		for j := range p.Tasks[i].Criteria {
			p.Tasks[i].Criteria[j].ID = strings.TrimSpace(p.Tasks[i].Criteria[j].ID)
		}
	}
	return p
}

// ---------------------------------------------------------------------------
// Verifier output
// ---------------------------------------------------------------------------

// CriterionVerdict is the verifier's judgement on one criterion.
type CriterionVerdict struct {
	ID  string `json:"id"`
	Met bool   `json:"met"`
	Why string `json:"why"`
	// Input, Expected and Actual are the concrete case a NOT-MET verdict rests
	// on, when the verifier can name one.
	//
	// Optional, and only meaningful on a failure. Their purpose is to make the
	// judgement checkable: a verdict that names an input, an expectation and
	// what the code does instead is a testable claim, and a testable claim can
	// be run rather than believed. Without them "not met" is an assertion that
	// costs a coder generation whether or not it is true.
	Input    string `json:"input,omitempty"`
	Expected string `json:"expected,omitempty"`
	Actual   string `json:"actual,omitempty"`
}

// Claim renders a not-met verdict as an executable claim, or "" when the
// verifier did not name a concrete case.
func (c CriterionVerdict) Claim() (Attack, bool) {
	if c.Met || strings.TrimSpace(c.Input) == "" || strings.TrimSpace(c.Expected) == "" {
		return Attack{}, false
	}
	return Attack{
		Input: c.Input, Expected: c.Expected, Actual: c.Actual,
		Severity: "high", Criterion: c.ID,
	}, true
}

// Verdict is the verifier's full judgement on a task.
type Verdict struct {
	Criteria []CriterionVerdict `json:"criteria"`
	Summary  string             `json:"summary"`
}

// Passed reports whether every criterion was met.
//
// The aggregate is computed here rather than taken from the model. Asking a
// model for both per-criterion judgements and an overall pass/fail invites it
// to return `"verdict": "pass"` alongside a criterion marked unmet — and when
// those disagree, the summary is the one that tends to be optimistic.
func (v Verdict) Passed() bool {
	if len(v.Criteria) == 0 {
		return false
	}
	for _, c := range v.Criteria {
		if !c.Met {
			return false
		}
	}
	return true
}

// Unmet returns the criteria that were not met, for feeding the next revision.
func (v Verdict) Unmet() []CriterionVerdict {
	var out []CriterionVerdict
	for _, c := range v.Criteria {
		if !c.Met {
			out = append(out, c)
		}
	}
	return out
}

// ParseVerdict decodes a verifier response and checks it against the criteria
// it was asked about.
//
// The coverage check matters: a verifier that silently drops a criterion would
// otherwise produce a pass that only covers the criteria it felt like grading.
func ParseVerdict(raw string, expected []Criterion) (Verdict, error) {
	obj, err := extractJSONObject(raw)
	if err != nil {
		return Verdict{}, fmt.Errorf("verifier response: %w", err)
	}

	var v Verdict
	if err := json.Unmarshal([]byte(obj), &v); err != nil {
		return Verdict{}, fmt.Errorf("verifier response is not a valid verdict: %w", err)
	}

	got := make(map[string]bool, len(v.Criteria))
	for _, c := range v.Criteria {
		got[strings.TrimSpace(c.ID)] = true
	}
	var missing []string
	for _, c := range expected {
		if !got[c.ID] {
			missing = append(missing, c.ID)
		}
	}
	if len(missing) > 0 {
		return Verdict{}, fmt.Errorf("verifier did not judge criteria: %s", strings.Join(missing, ", "))
	}
	return v, nil
}

// ---------------------------------------------------------------------------
// Breaker output
// ---------------------------------------------------------------------------

// Attack is a concrete counterexample against the implementation.
type Attack struct {
	// Input is the specific input or state that triggers the failure. Prose
	// like "invalid input" is not an attack; the prompt demands a value.
	Input    string `json:"input"`
	Expected string `json:"expected"`
	Actual   string `json:"actual"`
	Severity string `json:"severity"` // high | medium | low
	// Criterion links the attack to the acceptance criterion it violates, when
	// the breaker can identify one.
	Criterion string `json:"criterion,omitempty"`
	// Evidence is the output of a test built from this claim and run against the
	// implementation — set only when the claim REPRODUCED.
	//
	// Never populated by the breaker, which is the point: the breaker asserts,
	// and this field is filled in by execution or not at all. Its presence is
	// the difference between a defect and an allegation, and anything acting on
	// a finding has to be able to tell those apart.
	Evidence string `json:"evidence,omitempty"`
}

// AttackReport is the breaker's full output for a task.
type AttackReport struct {
	Attacks []Attack `json:"attacks"`
	// Notes records what the breaker tried and could not break. A clean report
	// with notes is evidence; a clean report without them is silence.
	Notes string `json:"notes,omitempty"`
}

// Broke reports whether any high-severity attack landed.
//
// Only high severity blocks. The breaker's job is to be adversarial, and an
// adversarial model asked for weaknesses will always find stylistic ones;
// gating on every finding would mean no task ever passes.
func (r AttackReport) Broke() bool {
	for _, a := range r.Attacks {
		if strings.EqualFold(strings.TrimSpace(a.Severity), "high") {
			return true
		}
	}
	return false
}

// ParseAttackReport decodes a breaker response.
func ParseAttackReport(raw string) (AttackReport, error) {
	obj, err := extractJSONObject(raw)
	if err != nil {
		return AttackReport{}, fmt.Errorf("breaker response: %w", err)
	}
	var r AttackReport
	if err := json.Unmarshal([]byte(obj), &r); err != nil {
		return AttackReport{}, fmt.Errorf("breaker response is not a valid attack report: %w", err)
	}
	// Drop findings with no concrete input. "Consider edge cases" is not a
	// counterexample, and letting it through as high severity would block a
	// task on vibes.
	kept := r.Attacks[:0]
	for _, a := range r.Attacks {
		if strings.TrimSpace(a.Input) == "" {
			continue
		}
		// Expected and actual being the same thing is not a finding.
		//
		// Observed verbatim: "1 + (2 + 3) → expected an AST where 2 + 3 is a
		// sub-expression, got an AST where 2 + 3 is a sub-expression." The
		// breaker is asked to enumerate and will fill the quota with something;
		// a report padded by agreements dilutes the findings that are real, and
		// on a high severity it would block a task for no reason at all.
		if strings.EqualFold(strings.TrimSpace(a.Expected), strings.TrimSpace(a.Actual)) {
			continue
		}
		kept = append(kept, a)
	}
	r.Attacks = kept
	return r, nil
}

// CoverageGap is one thing the request asked for that no criterion checks.
type CoverageGap struct {
	Requested string `json:"requested"`
	Why       string `json:"why"`
}

// CoverageReport is the independent check on whether the criteria cover the ask.
type CoverageReport struct {
	Gaps    []CoverageGap `json:"gaps"`
	Summary string        `json:"summary"`
}

// ParseCoverageReport decodes a coverage review.
func ParseCoverageReport(raw string) (CoverageReport, error) {
	obj, err := extractJSONObject(raw)
	if err != nil {
		return CoverageReport{}, fmt.Errorf("coverage response: %w", err)
	}
	var c CoverageReport
	if err := json.Unmarshal([]byte(obj), &c); err != nil {
		return CoverageReport{}, fmt.Errorf("coverage response is not a valid report: %w", err)
	}
	// A gap with no quoted request text is an opinion, not a finding — the
	// prompt demands the words, and without them there is nothing to check.
	kept := c.Gaps[:0]
	for _, g := range c.Gaps {
		if strings.TrimSpace(g.Requested) == "" {
			continue
		}
		kept = append(kept, g)
	}
	c.Gaps = kept
	return c, nil
}

// splitTestFiles separates declared outputs into implementation and test files.
//
// Only Go's _test.go convention is recognised. A plan for another language is
// left alone rather than guessed at: refusing a task on a naming hunch would
// block work that is perfectly well formed.
func splitTestFiles(files []string) (impl, tests []string) {
	for _, f := range files {
		rel := SafeRelPath(f)
		if rel == "" {
			continue
		}
		if strings.HasSuffix(rel, "_test.go") {
			tests = append(tests, rel)
			continue
		}
		impl = append(impl, rel)
	}
	return impl, tests
}

// UnmarshalJSON accepts a finding whose fields are not all strings.
//
// Every field here is prose, and the prompt asks for prose — but a model
// describing an input sometimes writes it as the value itself rather than as a
// description of it: `"input": ["a", "b"]` for a list, `"expected": 2` for a
// count. Strict decoding rejects the whole report on the first such field, and
// the caller then fails the TASK with "adversarial pass did not complete".
//
// Measured on the Python run: two of four tasks were failed that way —
// `cannot unmarshal array` and `cannot unmarshal number` — while the code they
// were judging was never the problem. Losing a task to a JSON shape is the same
// class of defect as losing a blind test to an unused variable, and it deserves
// the same answer: take what was meant.
//
// Coercion only, never invention. A shape that carries no readable content
// still produces an empty field, and an empty Input is dropped by
// ParseAttackReport exactly as before.
func (a *Attack) UnmarshalJSON(b []byte) error {
	var raw struct {
		Input     json.RawMessage `json:"input"`
		Expected  json.RawMessage `json:"expected"`
		Actual    json.RawMessage `json:"actual"`
		Severity  json.RawMessage `json:"severity"`
		Criterion json.RawMessage `json:"criterion"`
		Evidence  json.RawMessage `json:"evidence"`
	}
	if err := json.Unmarshal(b, &raw); err != nil {
		return err
	}
	a.Input = jsonAsText(raw.Input)
	a.Expected = jsonAsText(raw.Expected)
	a.Actual = jsonAsText(raw.Actual)
	a.Severity = jsonAsText(raw.Severity)
	a.Criterion = jsonAsText(raw.Criterion)
	a.Evidence = jsonAsText(raw.Evidence)
	return nil
}

// jsonAsText renders any JSON value as the text a human would read.
func jsonAsText(m json.RawMessage) string {
	if len(m) == 0 {
		return ""
	}
	var v any
	if err := json.Unmarshal(m, &v); err != nil {
		return strings.TrimSpace(string(m))
	}
	return valueAsText(v)
}

func valueAsText(v any) string {
	switch t := v.(type) {
	case nil:
		return ""
	case string:
		return t
	case bool:
		return strconv.FormatBool(t)
	case float64:
		// Whole numbers as integers: "2" rather than "2.000000", because these
		// strings are read by people and pasted into tests.
		if t == float64(int64(t)) {
			return strconv.FormatInt(int64(t), 10)
		}
		return strconv.FormatFloat(t, 'g', -1, 64)
	case []any:
		parts := make([]string, 0, len(t))
		for _, e := range t {
			if s := valueAsText(e); s != "" {
				parts = append(parts, s)
			}
		}
		return strings.Join(parts, ", ")
	case map[string]any:
		// Deterministic, so the same finding reads the same way twice.
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := make([]string, 0, len(keys))
		for _, k := range keys {
			if s := valueAsText(t[k]); s != "" {
				parts = append(parts, k+": "+s)
			}
		}
		return strings.Join(parts, ", ")
	default:
		return fmt.Sprint(t)
	}
}
