// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"path"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

// Candidate selection.
//
// The premise, arrived at the hard way and then confirmed by the literature:
// generating a correct solution is not the hard part, IDENTIFYING it is. On this
// stack the identifying was done by a model reading code and giving an opinion,
// and that opinion was measurably unstable — the same 278-line parser was judged
// 3/3, then 2/3, then 3/3, with a defect present throughout that broke every
// let-statement in the language. A selector that answers differently on
// identical input cannot be the thing that decides what ships.
//
// So selection here is mechanical. Several candidates are produced, each is
// compiled, each is executed against tests written without sight of any of them,
// and the winner is whichever survives that gauntlet best. No model is asked
// which one it prefers.
//
// Three ideas, adapted rather than copied:
//
//   - Consensus among independently generated attempts is a usable signal when
//     no oracle exists. We apply it at the INTERFACE, not the whole program:
//     candidates that agree on the shape of the API are the ones a later task
//     can actually build against, and interface drift is what breaks a
//     multi-task project. Agreement on internals is not interesting; agreement
//     on the signature is load-bearing.
//   - Tests decide, not opinions. Ours are stronger than generated-alongside
//     tests because their author never saw any implementation — it works from
//     the acceptance criteria and a signature list with every body stripped.
//   - Cheap mechanical filters run first, expensive judgement last. The
//     compiler eliminates candidates for free; the verifier and breaker run
//     once, on the winner, rather than N times on everything.
//
// The expensive roles are unchanged and still run afterwards. This decides
// WHICH implementation they are asked about.

// Candidate is one sampled implementation of a task.
type Candidate struct {
	N     int
	Files []GeneratedFile
	Raw   string
	// Compiles is false when the compiler rejected this candidate alone.
	Compiles bool
	// APIHash groups candidates that expose the same interface.
	APIHash string
	// TestsPassed is true when the blind specification tests passed against it.
	TestsPassed bool
	// TestOutput is kept for the losing candidates too, so a task that fails
	// everything can still explain why.
	TestOutput string
	// Agreement is how many candidates share this one's API shape.
	Agreement int
	Err       string
}

// Score orders candidates. Higher wins.
//
// Deliberately lexicographic rather than weighted: these signals are not
// commensurable, and inventing coefficients to add them would be dressing a
// guess up as arithmetic. Passing the specification beats everything; among
// those that pass, the interface most candidates agreed on is the one later
// tasks can build against; among those, compiling matters; and the final
// tiebreak is smaller, because when two implementations are indistinguishable
// by every other measure the shorter one is the better bet.
func (c Candidate) Score() [4]int {
	pass, compiles := 0, 0
	if c.TestsPassed {
		pass = 1
	}
	if c.Compiles {
		compiles = 1
	}
	return [4]int{pass, c.Agreement, compiles, -totalLines(c.Files)}
}

func totalLines(files []GeneratedFile) int {
	n := 0
	for _, f := range files {
		n += f.Lines
	}
	return n
}

// SelectionReport explains a selection, for the activity feed and the record.
type SelectionReport struct {
	Sampled    int    `json:"sampled"`
	Compiled   int    `json:"compiled"`
	Passed     int    `json:"passed"`
	APIGroups  int    `json:"api_groups"`
	WinnerN    int    `json:"winner"`
	Reason     string `json:"reason"`
	SpecTests  int    `json:"spec_tests"`
	Deliberate bool   `json:"deliberate"`
}

// apiSignatureRe pulls the declarations that make up an interface.
var apiSignatureRe = regexp.MustCompile(`(?m)^\s*(func|type|const|var)\s+[^\n]*`)

// apiHash fingerprints a candidate's public interface.
//
// Signatures only, sorted, whitespace collapsed: two candidates that expose the
// same API differ here only if they really disagree about the shape, not about
// formatting or declaration order.
func apiHash(files []GeneratedFile) string {
	var sigs []string
	for _, line := range apiSignatureRe.FindAllString(PublicAPI(files), -1) {
		s := strings.Join(strings.Fields(line), " ")
		// The body placeholder PublicAPI leaves behind is not part of the shape.
		s = strings.TrimSuffix(s, "{ ... }")
		s = strings.TrimSpace(s)
		if s == "" || !isExportedDecl(s) {
			// Unexported declarations are implementation, not interface.
			//
			// Measured: three candidates for a sixteen-line Slugify — all
			// passing the same tests, all exposing the identical function —
			// reported agreement 1, because each had named its package-level
			// regexp variable something different. Counting those made every
			// candidate unique and the consensus signal permanently useless.
			continue
		}
		sigs = append(sigs, s)
	}
	if len(sigs) == 0 {
		return ""
	}
	sort.Strings(sigs)
	sum := sha256.Sum256([]byte(strings.Join(sigs, "\n")))
	return hex.EncodeToString(sum[:8])
}

// sampleCandidates asks the coder for several independent implementations.
//
// Concurrent because they are independent by construction, and bounded by the
// same reasoning as the task scheduler: more requests than the card has
// sequences does not finish sooner, it makes each one slower.
func (r *Runner) sampleCandidates(
	ctx context.Context, task Task, ep Endpoint, msgs []Message, n int,
) []Candidate {
	if n < 1 {
		n = 1
	}
	out := make([]Candidate, n)
	sem := make(chan struct{}, 3)
	var wg sync.WaitGroup

	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				out[i] = Candidate{N: i + 1, Err: ctx.Err().Error()}
				return
			}

			// Temperature rises with the sample index. The first candidate is
			// the careful one; the rest exist to explore, and sampling several
			// times at the same low temperature mostly reproduces the same
			// answer — including the same mistake.
			temp := 0.1 + 0.25*float64(i)
			res, err := r.complete(ctx, "coder", ep, msgs, CallOptions{
				Temperature: temp,
				MaxTokens:   r.cfg.CoderMaxTokens,
				TaskID:      task.ID,
				NudgeOnEmpty: "Output the implementation now: file path on its own line, then a fenced " +
					"code block. No analysis, no preamble.",
			})
			if err != nil {
				out[i] = Candidate{N: i + 1, Err: err.Error()}
				return
			}
			out[i] = Candidate{N: i + 1, Raw: res.Content, Files: ExtractFiles(task.ID, res.Content)}
		}(i)
	}
	wg.Wait()

	kept := out[:0]
	for _, c := range out {
		if len(c.Files) > 0 {
			kept = append(kept, c)
		}
	}
	return kept
}

// gradeCandidates compiles each candidate, groups them by interface, and runs
// the specification tests against every survivor.
//
// specTests is written once, from the interface the MAJORITY of candidates
// agreed on — not from the first one to finish. Deriving it from an arbitrary
// candidate would make every other candidate wrong by construction whenever
// that one was the outlier.
func (r *Runner) gradeCandidates(
	ctx context.Context, task Task, prior []TaskResult, cands []Candidate,
	writeSpec func(impl []GeneratedFile, api, pkg, path, callables string, taken []string) []GeneratedFile,
) ([]Candidate, []GeneratedFile) {
	// 1. Compile each candidate on its own, over the same prior code.
	//
	// Concurrently: each gate writes its own scratch directory and shares
	// nothing, and compiling three candidates one after another spends three
	// toolchain runs of wall-clock on work that has no order. On a repository
	// build that is minutes, not seconds.
	var compileWG sync.WaitGroup
	for i := range cands {
		if r.cfg.SkipCompileGate {
			cands[i].Compiles = true
			cands[i].APIHash = apiHash(cands[i].Files)
			continue
		}
		compileWG.Add(1)
		go func(i int) {
			defer compileWG.Done()
			ws := NewWorkspace()
			r.seedWorld(ws, prior)
			ws.Apply(cands[i].Files)
			gate := CompileWorkspace(ctx, r.cfg.ScratchDir, ws, 90*time.Second, r.modulePath())
			// P2-6: a REFUSED gate is not "no opinion, carry on".
			//
			// `!gate.Ran` alone reads a gate that could not run as a candidate
			// that compiles, which is the whole defect one level up: on a box
			// with no toolchain for this language every candidate scored as
			// building, voted on the interface, and the winner went to review
			// having been judged by nothing. The task is refused a few lines
			// later either way — but a candidate that was never compiled must
			// not be recorded as one that was.
			cands[i].Compiles = (!gate.Ran && !gate.Refused) || gate.OK
			cands[i].APIHash = apiHash(cands[i].Files)
		}(i)
	}
	compileWG.Wait()

	// 2. Group by interface. Only compiling candidates get a vote: a candidate
	//    that does not build is not evidence about what the interface should be.
	votes := map[string]int{}
	for _, c := range cands {
		if c.Compiles && c.APIHash != "" {
			votes[c.APIHash]++
		}
	}
	for i := range cands {
		cands[i].Agreement = votes[cands[i].APIHash]
	}

	// 3. Write the specification tests once, against the majority interface.
	// The reference is the candidate that best matches the architect's declared
	// contract, and only failing that the most popular interface.
	//
	// Popularity alone was not enough. Candidates frequently disagree on the
	// interface — three samples, three shapes, every group of size one — and
	// then "most popular" is just "whichever came first". Tests written against
	// an arbitrary shape are failed by the other candidates for having a
	// different signature rather than different behaviour, which turns the
	// specification result from evidence about correctness into evidence about
	// which sample the reference happened to be. Observed as "no candidate
	// passed the specification tests" on runs where several candidates were
	// individually fine.
	//
	// The contract is the non-arbitrary tie-break: it is the interface every
	// downstream task has already been written against, so a candidate matching
	// it is the one whose tests are worth writing.
	var reference *Candidate
	bestScore := [2]int{-1, -1}
	for i := range cands {
		if !cands[i].Compiles {
			continue
		}
		score := [2]int{contractMatch(cands[i].Files, task.Provides), votes[cands[i].APIHash]}
		if score[0] > bestScore[0] || (score[0] == bestScore[0] && score[1] > bestScore[1]) {
			bestScore, reference = score, &cands[i]
		}
	}
	if reference == nil || writeSpec == nil {
		return cands, nil
	}
	// The reference's own files go with the surface, because whoever validates
	// the resulting tests has to compile them against the code they call.
	spec := writeSpec(
		reference.Files,
		PublicAPI(reference.Files),
		PackageOf(reference.Files),
		independentTestPath(reference.Files),
		CallableList(reference.Files),
		TakenNames(reference.Files),
	)
	if len(spec) == 0 {
		return cands, nil
	}

	// 4. Execute every compiling candidate against those tests.
	for i := range cands {
		if !cands[i].Compiles {
			continue
		}
		ws := NewWorkspace()
		r.seedWorld(ws, prior)
		ws.Apply(cands[i].Files)
		ws.Apply(spec)

		gate := RunWorkspaceTests(ctx, r.cfg.ScratchDir, ws, 150*time.Second, r.modulePath())
		cands[i].TestOutput = gate.Output
		// A suite that could not run is not a pass. Absence of evidence is not
		// evidence — it just means this candidate is not distinguished here.
		cands[i].TestsPassed = gate.Ran && gate.OK
	}
	return cands, spec
}

// pickWinner returns the highest-scoring candidate and why it won.
func pickWinner(cands []Candidate) (Candidate, SelectionReport) {
	report := SelectionReport{Sampled: len(cands)}
	if len(cands) == 0 {
		return Candidate{}, report
	}

	groups := map[string]bool{}
	for _, c := range cands {
		if c.Compiles {
			report.Compiled++
			groups[c.APIHash] = true
		}
		if c.TestsPassed {
			report.Passed++
		}
	}
	report.APIGroups = len(groups)

	winner := cands[0]
	for _, c := range cands[1:] {
		if scoreLess(winner.Score(), c.Score()) {
			winner = c
		}
	}
	report.WinnerN = winner.N

	switch {
	case report.Passed > 1:
		report.Reason = fmt.Sprintf("%d of %d candidates passed the specification tests; took the one matching the interface %d candidates agreed on",
			report.Passed, report.Sampled, winner.Agreement)
	case report.Passed == 1:
		report.Reason = fmt.Sprintf("1 of %d candidates passed the specification tests", report.Sampled)
	case report.Compiled > 0:
		report.Reason = fmt.Sprintf("no candidate passed the specification tests; took the best of %d that compiled", report.Compiled)
	default:
		report.Reason = "no candidate compiled"
	}
	return winner, report
}

// scoreLess reports whether a ranks below b.
func scoreLess(a, b [4]int) bool {
	for i := range a {
		if a[i] != b[i] {
			return a[i] < b[i]
		}
	}
	return false
}

// coderAttempt produces one implementation for this attempt.
//
// With Candidates <= 1 it is a single call and behaves exactly as before.
// Above that, on the FIRST attempt only, it samples several and selects
// mechanically.
//
// Breadth is confined to the first attempt deliberately. A revision is aimed at
// specific feedback — a compile error, a failing assertion — and there is
// usually one right answer to it; sampling three variations of a correction
// spends three times the tokens exploring a space that the feedback has already
// narrowed. Breadth is worth paying for when the answer is still open, which is
// exactly once per task.
func (r *Runner) coderAttempt(
	ctx context.Context, task Task, ep Endpoint, msgs []Message,
	prior []TaskResult, specTests *[]GeneratedFile, attempt int,
) (Result, error) {
	if r.cfg.Candidates <= 1 || attempt > 1 {
		return r.complete(ctx, "coder", ep, msgs, CallOptions{
			Temperature: 0.1,
			MaxTokens:   r.cfg.CoderMaxTokens,
			OnToken:     r.tokenSink("coder", task.ID),
			TaskID:      task.ID,
			Attempt:     attempt,
			NudgeOnEmpty: "Output the implementation now: file path on its own line, then a fenced " +
				"code block. No analysis, no preamble.",
		})
	}

	r.emit(Event{Kind: "coder", TaskID: task.ID, Attempt: attempt,
		Message: fmt.Sprintf("sampling %d independent candidates", r.cfg.Candidates)})

	cands := r.sampleCandidates(ctx, task, ep, msgs, r.cfg.Candidates)
	if len(cands) == 0 {
		// Nothing usable came back. Fall back to the ordinary path rather than
		// failing the task: one more try costs a call, and reporting "no
		// candidates" as a task failure would blame the task for a sampling
		// problem.
		return r.complete(ctx, "coder", ep, msgs, CallOptions{
			Temperature: 0.1, MaxTokens: r.cfg.CoderMaxTokens,
			TaskID: task.ID, Attempt: attempt,
		})
	}

	graded, spec := r.gradeCandidates(ctx, task, prior, cands,
		func(impl []GeneratedFile, api, pkg, path, callables string, taken []string) []GeneratedFile {
			// The candidate's OWN code must be in the workspace the spec tests
			// are compiled against.
			//
			// It was not, and that single omission accounts for the whole
			// spec-file compile failure rate. The probe held prior tasks only,
			// so a test calling this task's API could not resolve it and was
			// discarded as broken — measured on one eight-task run, nine spec
			// files failed with "undefined: NewLexer", "undefined: Program",
			// "undefined: Object", every one of which the delivered code
			// defines. The tests were right; the workspace they were judged in
			// was missing the package under test.
			//
			// The cost was not just the wasted generation. A discarded spec file
			// means the strongest gate silently does not run, and the task then
			// finishes verified on the compiler plus two model opinions — which
			// is the chain EVAL-1 records passing a broken parser.
			ws := NewWorkspace()
			r.seedWorld(ws, prior)
			ws.Apply(impl)
			return r.writeSpecTestsValidated(ctx, task, ws, api, pkg, path, attempt, dependencyFacts(task, prior), callables, taken)
		})

	winner, report := pickWinner(graded)
	if len(spec) > 0 {
		// Reuse these for every later attempt: the specification does not
		// change between attempts, so neither should the tests derived from it.
		*specTests = spec
		report.SpecTests = len(spec)
	}

	detail := make([]string, 0, len(graded))
	for _, c := range graded {
		mark := " "
		if c.N == winner.N {
			mark = "*"
		}
		detail = append(detail, fmt.Sprintf("%s candidate %d: compiles=%v spec=%v agreement=%d lines=%d",
			mark, c.N, c.Compiles, c.TestsPassed, c.Agreement, totalLines(c.Files)))
	}
	r.emit(Event{Kind: "coder", TaskID: task.ID, Attempt: attempt,
		Ask:     fmt.Sprintf("%d candidates, %d interface group(s)", report.Sampled, report.APIGroups),
		Message: report.Reason,
		Detail:  detail})

	return Result{Content: winner.Raw}, nil
}

// writeSpecTests asks the blind author for tests against a given interface.
//
// Split out so candidate selection and the per-attempt gate share one
// implementation: two places generating "the specification tests" would drift,
// and the whole value of these tests is that they are the same fixed target
// every attempt is measured against.
func (r *Runner) writeSpecTests(
	ctx context.Context, task Task, api, pkg, path string, attempt int, deps, callables string,
	taken []string,
) []GeneratedFile {
	if strings.TrimSpace(api) == "" || path == "" {
		return nil
	}
	// A dedicated tester if one is configured; the verifier's endpoint if not.
	//
	// The fallback is not optional. RoleTester is unset on every deployment that
	// predates it, so without this the test author is silently unreachable and
	// the strongest gate in the system does nothing — which is exactly what
	// happened for a whole ten-task run after this function was factored out of
	// independentTests and the fallback was left behind. What matters is that
	// the author cannot see the implementation, and that is true whichever
	// endpoint serves it.
	ep, err := r.roleEndpoint(backend.RoleTester)
	if err != nil {
		if ep, err = r.roleEndpoint(backend.RoleVerifier); err != nil {
			return nil
		}
	}

	r.emit(Event{Kind: "tester", TaskID: task.ID, Attempt: attempt,
		Ask: fmt.Sprintf("Write tests for %d criterion(s) from the API surface alone — you cannot see the implementation.",
			len(task.Criteria)),
		Message: "writing independent tests"})

	res, err := r.complete(ctx, "tester", ep, []Message{
		{Role: "system", Content: testerSystem},
		{Role: "user", Content: testerUser(task, api, pkg, path, deps, callables, taken, r.modulePath())},
	}, CallOptions{
		Temperature: 0.2, MaxTokens: r.cfg.TesterMaxTokens,
		TaskID: task.ID, Attempt: attempt,
		NudgeOnEmpty: "Write the test file now: the path on its own line, then one fenced code block. No analysis.",
	})
	if err != nil {
		return nil
	}

	// Confine the author to test files. It was asked for one; a model that
	// returns an "improved" implementation alongside it must not be allowed to
	// overwrite the code it is supposed to be judging from the outside.
	//
	// isTestFilePath rather than a `_test.go` suffix: TypeScript names its tests
	// foo.test.ts and foo.spec.ts, so the suffix test discarded every file a
	// TypeScript author could return and the gate produced nothing even once it
	// was reached.
	var tests []GeneratedFile
	for _, f := range ExtractFiles(task.ID, res.Content) {
		if isTestFilePath(f.Path) {
			tests = append(tests, f)
		}
	}
	return tests
}

// declNameRe pulls the declared name out of a Go declaration line, skipping a
// method receiver so `func (l *Lexer) Next()` yields Next rather than l.
var declNameRe = regexp.MustCompile(`^(?:func|type|const|var)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)`)

// isExportedDecl reports whether a declaration is part of the public interface.
func isExportedDecl(sig string) bool {
	m := declNameRe.FindStringSubmatch(sig)
	if len(m) != 2 || m[1] == "" {
		return false
	}
	r := rune(m[1][0])
	return r >= 'A' && r <= 'Z'
}

// writeSpecTestsValidated writes the specification tests and checks they build.
//
// It does NOT re-ask the author on failure. That retry existed for three runs
// and recovered nothing: 0 of 14 attempts produced a compiling file on the
// second try, at roughly 50-100k completion tokens per run. Every failure it
// was meant to catch had a cause upstream of the author — criteria demanding
// functions a later task would write, a contract naming types nobody had
// implemented, helper names colliding with the coder's own test file — and
// none of those are fixable by showing a model its own error message.
//
// A check that could not run is still reported loudly. What it must not do is
// spend a coder-sized generation to fail twice instead of once.
//
// The list above was written when the failures looked like authoring mistakes.
// Most of them were not: the probe this validation compiles in was missing the
// candidate's own package, so the tests were correct and unresolvable. The
// negative result on the retry stands either way — a second generation could
// never have fixed a workspace defect — but it stands for a different reason
// than the one first recorded, and the retry stays deleted.
func (r *Runner) writeSpecTestsValidated(
	ctx context.Context, task Task, base *Workspace,
	api, pkg, path string, attempt int, deps, callables string, taken []string,
) []GeneratedFile {
	tests := r.writeSpecTests(ctx, task, api, pkg, path, attempt, deps, callables, taken)
	if len(tests) == 0 {
		return nil
	}

	probe := NewWorkspace()
	probe.Apply(base.Files())
	probe.Apply(tests)

	// The package under test has to be in the probe, or the validation is
	// meaningless: every call the tests make resolves to nothing and a perfectly
	// good spec file is thrown away as broken.
	//
	// This is not hypothetical. The candidate path seeded the probe with prior
	// tasks only and left out the candidate's own code, and that one omission
	// produced the entire spec-file failure rate the run series spent days
	// attributing to the model — nine discarded files on a single eight-task
	// run, all reporting symbols the delivered code declares. Checked here,
	// where a caller that gets it wrong is named instead of the tests.
	if !probeHasPackageUnderTest(probe, path) {
		r.emit(Event{Kind: "tester", TaskID: task.ID, Attempt: attempt,
			Message: "harness error: the specification tests were not validated because the code under test was absent from the probe",
			Detail:  []string{"expected an implementation file alongside " + path}})
		return tests
	}

	gate := CompileWorkspace(ctx, r.cfg.ScratchDir, probe, 90*time.Second, r.modulePath())
	if gate.Ran && !gate.OK && testFileFailedToCompile(gate.Output, testPaths(tests)) {
		// One retry, and only for a slip the message alone can fix.
		//
		// The general form of this retry was removed for recovering nothing in
		// fourteen attempts; see the note above. This is the narrow case it was
		// never able to help with anyway: an unused variable or a missing comma,
		// where the fault is inside the file and the compiler has already said
		// where. Losing the gate to one of those means the task is judged by a
		// compiler and two model opinions instead.
		if mechanicalTestError(gate.Output) {
			r.emit(Event{Kind: "tester", TaskID: task.ID, Attempt: attempt,
				Message: "independent tests have a mechanical slip — asking once for a corrected file",
				Detail:  splitLines(gate.Output)})

			fixed := r.writeSpecTests(ctx, task, api, pkg, path, attempt,
				deps+"\n\nYOUR PREVIOUS FILE DID NOT COMPILE:\n"+gate.Output+
					"\nReturn the same tests with ONLY that fixed. Change nothing else.",
				callables, taken)
			if len(fixed) > 0 {
				probe2 := NewWorkspace()
				probe2.Apply(base.Files())
				probe2.Apply(fixed)
				// Same bar the first pass was held to: the test file itself has
				// to be clean. Demanding a green workspace would throw away a
				// corrected file over an unrelated failure the first gate would
				// have let through.
				if g2 := CompileWorkspace(ctx, r.cfg.ScratchDir, probe2, 90*time.Second, r.modulePath()); g2.Ran &&
					(g2.OK || !testFileFailedToCompile(g2.Output, testPaths(fixed))) {
					r.emit(Event{Kind: "tester", TaskID: task.ID, Attempt: attempt,
						Status:  StatusVerified,
						Message: "the corrected file compiles — this task will be checked by execution after all"})
					return fixed
				}
			}
		}

		r.emit(Event{Kind: "tester", TaskID: task.ID, Attempt: attempt,
			Message: "independent tests do not compile — this task was not checked by execution",
			Detail:  splitLines(gate.Output)})
		return nil
	}
	return tests
}

// contractMatch counts how many of the architect's declared signatures a
// candidate actually exposes.
//
// Compared on identifier names rather than whole signatures: a candidate that
// declares New and Fire has honoured the contract's shape even if it spells a
// parameter differently, and holding it to the exact character sequence would
// make the comparison mostly noise.
func contractMatch(files []GeneratedFile, provides []string) int {
	if len(provides) == 0 {
		return 0
	}
	have := map[string]bool{}
	for _, line := range apiSignatureRe.FindAllString(PublicAPI(files), -1) {
		if m := declNameRe.FindStringSubmatch(strings.Join(strings.Fields(line), " ")); len(m) == 2 {
			have[m[1]] = true
		}
	}
	n := 0
	for _, sig := range provides {
		if m := declNameRe.FindStringSubmatch(strings.Join(strings.Fields(sig), " ")); len(m) == 2 && have[m[1]] {
			n++
		}
	}
	return n
}

// probeHasPackageUnderTest reports whether the workspace holds an
// implementation file in the same directory as the spec file about to be
// compiled — that is, whether the tests have anything to resolve against.
//
// Directory rather than package clause: the clause lives in model output that
// may be wrong, while the directory is assigned by the architect and is what
// the compiler actually groups by.
func probeHasPackageUnderTest(ws *Workspace, specPath string) bool {
	dir := path.Dir(SafeRelPath(specPath))
	for _, f := range ws.Files() {
		rel := SafeRelPath(f.Path)
		if rel == "" || isTestFilePath(rel) {
			continue
		}
		if !isGoPath(rel) && !isTypeScriptPath(rel) {
			continue
		}
		if path.Dir(rel) == dir {
			return true
		}
	}
	return false
}
