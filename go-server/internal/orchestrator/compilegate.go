// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// The compile gate.
//
// Dogfooding produced a task marked VERIFIED whose test file did not parse, and
// a pair of tasks that each met every criterion and together did not compile.
// Three different model families read that code and none of them noticed,
// because reading is not compiling.
//
// So the compiler runs BETWEEN the coder and the verifier. A task that does not
// build never reaches review; the compiler's own error goes straight back to
// the coder, which is both a better signal than any model's prose and free.
//
// The gate is advisory only for a language NOBODY WIRED UP — no toolchain
// matches the extension, or one does and has no compile step. There is no
// opinion to have about those, and blocking work over them would refuse tasks
// this gate was never meant to judge.
//
// A language that IS wired up and whose toolchain is missing from this machine
// is the opposite case, and it used to read identically. See GateResult.Refused:
// a Python build on a box with no interpreter, and a TypeScript build on a box
// with no Node, compiled nothing and reported their criteria met.

// GateResult is the outcome of compiling one attempt.
type GateResult struct {
	// Ran is false when no toolchain could judge this code.
	Ran bool
	// OK is true when it compiled.
	OK bool
	// Output is the compiler's message, fed verbatim to the coder on failure.
	Output string
	// Command is what was run, for display.
	Command string
	Skipped string
	// Refused is true when this code COULD NOT BE JUDGED HERE and the run must
	// not proceed as though it had been.
	//
	// P2-5. Skipped alone was the whole defect: every caller reads it as "no
	// opinion, carry on", which is the right answer for a language nobody wired
	// up and the wrong one for a language that is wired up and has no toolchain
	// behind it. A Python build on a box with no interpreter compiled nothing,
	// tested nothing, checked nothing against the request, and reported its
	// criteria met. Refused splits the two: no toolchain DEFINED is still
	// advisory; a toolchain defined and unusable stops the task.
	//
	// P2-6 widened it from Python's interpreter resolution to every language
	// this gate knows. The Python fix was scoped to resolveInterpreter to keep
	// one contended session small, which left Go and TypeScript with the
	// identical defect: `go` or `npx` absent returned an advisory Skipped, so a
	// Node-less user got the same silent pass for a TypeScript goal.
	Refused bool
}

// compileCommands answer exactly one question: does this code compile?
//
// `go vet`, not `go build`. Build skips _test.go files entirely, so a gate
// using it happily passed a package whose test called store.Add with one
// return value where it returns two — the code "compiled" and the project was
// still broken. Vet typechecks tests as well, which is the whole point: the
// tests are part of what the coder was asked to produce.
var compileCommands = map[string][]string{
	"go":     {"go", "vet", "./..."},
	"python": {"python", "-m", "compileall", "-q", "."},
	// Type-checking IS the compile step for TypeScript. Without an entry here a
	// .tsx task had no compile gate at all.
	"typescript": {"npx", "--no-install", "tsc", "--noEmit"},
}

// CompileCheck writes the code for a task (plus everything built before it) to
// a scratch directory and compiles it.
//
// Prior tasks are included because a task's code is only meaningful alongside
// the package it belongs to — compiling T2 alone would report every reference
// to T1 as undefined and produce a wall of false errors.
func CompileCheck(ctx context.Context, baseDir, taskID, code string, prior []TaskResult, timeout time.Duration) GateResult {
	files := ExtractFiles(taskID, code)
	if len(files) == 0 {
		return GateResult{Skipped: "no files were parsed out of this response"}
	}
	ws := NewWorkspace()
	ws.Seed(prior)
	ws.Apply(files)
	// The generated module: this entry point has no repository behind it.
	return CompileWorkspace(ctx, baseDir, ws, timeout, ModulePath)
}

// CompileWorkspace compiles a run's dev area exactly as it stands.
//
// Separate from CompileCheck because what gets compiled is now the accumulated
// tree, not one response. Compiling a single response is what made a revision
// that touched one file look like a project that had lost four.
func CompileWorkspace(ctx context.Context, baseDir string, ws *Workspace, timeout time.Duration, module string) GateResult {
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	if ws == nil || ws.Empty() {
		return GateResult{Skipped: "no files were parsed out of this response"}
	}

	dir, err := os.MkdirTemp(baseDir, "gate-")
	if err != nil {
		return GateResult{Skipped: fmt.Sprintf("could not create a scratch directory: %v", err)}
	}
	defer func() { _ = os.RemoveAll(dir) }()

	if _, err := Materialize(ws.AsRun(), dir); err != nil {
		return GateResult{Skipped: fmt.Sprintf("could not write the files: %v", err)}
	}

	chain := detectToolchain(dir)
	if chain == nil {
		return GateResult{Skipped: "no compiler available for these files"}
	}
	argv, ok := compileCommands[chain.name]
	if !ok {
		return GateResult{Skipped: "no compile step defined for " + chain.name}
	}
	// The allowlist stores a SPELLING; resolve it to what this machine runs.
	// "python" is absent from PATH on Windows where `py` is the launcher, and
	// the old code read that absence as "no opinion" rather than "cannot judge".
	resolved, runnable := resolveInterpreter(argv)
	if !runnable {
		return GateResult{
			Refused: true,
			Skipped: "no " + chain.name + " interpreter could be found or executed on this machine, " +
				"so nothing about this code can be checked — not that it parses, not that it runs, " +
				"not that it does what was asked",
		}
	}
	argv = resolved
	// P2-6: the same refusal, for the two languages P2-5 deliberately left out.
	//
	// Reaching this line means a toolchain is DEFINED for these files —
	// detectToolchain matched the extension and compileCommands has an entry —
	// and the executable it needs is not on this machine. That is not "no
	// opinion". Nothing compiles the code, nothing runs it, nothing checks it
	// against the request, and every caller reads the old advisory Skipped as
	// permission to carry on: a Node-less box handed a TypeScript goal got
	// exactly the silent pass a Python goal got for everyone.
	//
	// Everything ABOVE this line stays advisory, and the split is the whole
	// point. No toolchain matched (chain == nil) or no compile step defined for
	// one that did is genuinely no opinion — nobody wired that language up, and
	// blocking work over it would refuse tasks this gate was never meant to
	// judge. A language that IS wired up and cannot run here is a refusal.
	if !commandAvailable(argv[0]) {
		return GateResult{
			Refused: true,
			Skipped: argv[0] + " is not installed on this machine, so nothing about this " +
				chain.name + " code can be checked — not that it compiles, not that it runs, " +
				"not that it does what was asked",
		}
	}
	if chain.setup != nil {
		if err := chain.setup(dir, module); err != nil {
			return GateResult{Skipped: fmt.Sprintf("could not prepare the project: %v", err)}
		}
	}

	run := runCommand(ctx, dir, argv, timeout)
	return GateResult{
		Ran:     true,
		OK:      run.Passed(),
		Output:  trimCompilerOutput(run.Output, dir),
		Command: run.Command,
	}
}

// trimCompilerOutput removes the scratch directory from paths and caps length.
//
// The absolute temp path is noise that also changes every run, which would make
// otherwise-identical revision prompts look different and defeat prefix caching.
func trimCompilerOutput(out, dir string) string {
	out = strings.ReplaceAll(out, dir+string(os.PathSeparator), "")
	out = strings.ReplaceAll(out, dir, "")
	const max = 8000
	if len(out) > max {
		return out[:max] + "\n… (truncated)"
	}
	return strings.TrimSpace(out)
}

func detectToolchain(dir string) *toolchain {
	exts := make(map[string]bool)
	_ = filepath.WalkDir(dir, func(_ string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			switch d.Name() {
			case "node_modules", ".git", "vendor", "__pycache__":
				return filepath.SkipDir
			}
			return nil
		}
		exts[strings.ToLower(filepath.Ext(d.Name()))] = true
		return nil
	})
	for i := range toolchains {
		if exts[toolchains[i].ext] {
			return &toolchains[i]
		}
	}
	return nil
}

// firstLine returns the first non-empty line, for a one-line progress message.
func firstLine(s string) string {
	for _, line := range strings.Split(s, "\n") {
		if t := strings.TrimSpace(line); t != "" {
			if len(t) > 120 {
				return t[:120] + "…"
			}
			return t
		}
	}
	return "build failed"
}

// splitLines turns a multi-line model or compiler output into display lines,
// dropping blanks so the activity feed does not gain empty rows.
func splitLines(s string) []string {
	var out []string
	for _, line := range strings.Split(strings.TrimSpace(s), "\n") {
		if t := strings.TrimSpace(line); t != "" {
			out = append(out, t)
		}
	}
	return out
}

// gateCommand is what the compile gate actually ran, for display.
func gateCommand(g GateResult) string {
	if strings.TrimSpace(g.Command) != "" {
		return g.Command
	}
	return "build check"
}

// compileErrorRe matches a Go compiler location: path:line[:col]: message.
//
// Deliberately NOT anchored to the start of the line. `go vet` prefixes some
// diagnostics with the tool name — on Windows, literally
//
//	vet.exe: internal\ratelimit\limiter_spec_test.go:33:6: multiple-value ...
//
// and an anchored pattern silently matches none of them. That took out three
// separate mechanisms at once without a word: the guard that discards a spec
// file which failed to compile, the source excerpt handed back to the coder,
// and the check that stops one task being blamed for another's error. A task
// was failed for a test file the author itself had written wrong.
//
// A `something.go:12:` sequence is specific enough to find anywhere in a line;
// the one other thing that matches it is a test-failure log line, and every
// caller here checks for `--- FAIL:` before it looks for compiler locations.
var compileErrorRe = regexp.MustCompile(`([^\s:]+\.go):(\d+)(?::(\d+))?:\s*(.+)`)

// AnnotateCompileError appends the offending source lines to compiler output.
//
// Without this the coder is told "ast/ast_test.go:21:3: missing ',' before
// newline in composite literal" and never shown line 21. Observed: a task spent
// all three attempts and a cloud escalation on that exact error, reporting it
// at line 21, then 54, then 21 again — the model was rewriting the file from
// memory and reintroducing the same defect because it could not see it.
//
// A syntax error is trivially fixable once you can read the line. This turns a
// coordinate into evidence.
func AnnotateCompileError(output string, ws *Workspace) string {
	if ws == nil || strings.TrimSpace(output) == "" {
		return output
	}

	byPath := make(map[string]GeneratedFile)
	for _, f := range ws.Files() {
		byPath[f.Path] = f
	}

	var b strings.Builder
	b.WriteString(output)

	// Deduplicate: several errors on one line should not print it several times.
	shown := make(map[string]bool)
	var excerpts []string

	for _, d := range compilerDiagnostics(output) {
		rel, line := d.Path, d.Line
		if rel == "" || line == 0 {
			continue
		}
		file, ok := byPath[rel]
		if !ok {
			// The compiler names a package-qualified path the workspace does
			// not hold verbatim; match on suffix before giving up.
			for p, f := range byPath {
				if strings.HasSuffix(p, rel) || strings.HasSuffix(rel, p) {
					file, ok = f, true
					break
				}
			}
		}
		if !ok {
			continue
		}
		key := fmt.Sprintf("%s:%d", file.Path, line)
		if shown[key] {
			continue
		}
		shown[key] = true
		excerpts = append(excerpts, excerptAround(file, line))
	}

	if len(excerpts) == 0 {
		return b.String()
	}
	b.WriteString("\n\nTHE OFFENDING LINES (read these before rewriting anything):\n")
	for _, e := range excerpts {
		b.WriteString(e)
	}
	return b.String()
}

// excerptAround renders a numbered window of source centred on line.
func excerptAround(f GeneratedFile, line int) string {
	lines := strings.Split(f.Content, "\n")
	const ctx = 4
	from, to := line-ctx, line+ctx
	if from < 1 {
		from = 1
	}
	if to > len(lines) {
		to = len(lines)
	}
	if from > len(lines) {
		return ""
	}

	var b strings.Builder
	fmt.Fprintf(&b, "\n%s around line %d:\n", f.Path, line)
	for i := from; i <= to; i++ {
		marker := "  "
		if i == line {
			// The compiler points AT the line; say so unmistakably.
			marker = "->"
		}
		fmt.Fprintf(&b, "%s %4d | %s\n", marker, i, lines[i-1])
	}
	return b.String()
}

// ErrorsOutsideOwnedFiles reports whether every compiler error names a file the
// task did not write.
//
// The gate compiles the whole accumulated tree, which is what makes a task's
// code meaningful alongside its dependencies. The cost is that ONE broken file
// fails every task after it: a parser task wrote two correct files and still
// could not pass, because an earlier task had left a syntax error in its test
// file. It burned three attempts and a cloud escalation on a defect it did not
// cause and could not see.
//
// A task is judged on its own output. Pre-existing breakage is reported, and it
// still stops the run being called verified, but it does not make this task
// look like the one that failed.
func ErrorsOutsideOwnedFiles(output string, owned map[string]bool) (foreign []string, allForeign bool) {
	if len(owned) == 0 {
		return nil, false
	}
	var sawAny bool
	seen := map[string]bool{}
	for _, d := range compilerDiagnostics(output) {
		rel := d.Path
		if rel == "" {
			continue
		}
		sawAny = true
		if isOwned(rel, owned) {
			// At least one error is this task's own doing.
			return nil, false
		}
		if !seen[rel] {
			seen[rel] = true
			foreign = append(foreign, rel)
		}
	}
	return foreign, sawAny && len(foreign) > 0
}

// isOwned matches a compiler path against the task's own paths, tolerating the
// package-qualified prefixes the compiler sometimes prints.
func isOwned(rel string, owned map[string]bool) bool {
	if owned[rel] {
		return true
	}
	for p := range owned {
		if strings.HasSuffix(p, rel) || strings.HasSuffix(rel, p) {
			return true
		}
	}
	return false
}

// TestGate runs a workspace's tests and reports the failures.
//
// Distinct from the compile gate: compiling proves the code is well-formed,
// running the tests proves it does what the criteria say — but only when the
// tests were written by something that could not see the implementation. See
// publicapi.go for why that distinction is the whole point.
type TestGate struct {
	// Ran is false when no toolchain could run tests.
	Ran bool
	// OK is true when every test passed.
	OK      bool
	Output  string
	Command string
	Skipped string
}

// RunWorkspaceTests materialises the workspace and runs its test suite.
func RunWorkspaceTests(ctx context.Context, baseDir string, ws *Workspace, timeout time.Duration, module string) TestGate {
	if timeout <= 0 {
		timeout = 120 * time.Second
	}
	if ws == nil || ws.Empty() {
		return TestGate{Skipped: "nothing to test"}
	}

	dir, err := os.MkdirTemp(baseDir, "tests-")
	if err != nil {
		return TestGate{Skipped: fmt.Sprintf("could not create a scratch directory: %v", err)}
	}
	defer func() { _ = os.RemoveAll(dir) }()

	if _, err := Materialize(ws.AsRun(), dir); err != nil {
		return TestGate{Skipped: fmt.Sprintf("could not write the files: %v", err)}
	}

	report := RunTestsIn(ctx, dir, timeout, module)
	if len(report.Runs) == 0 {
		return TestGate{Skipped: "no test runner available for these files"}
	}

	var b strings.Builder
	ok := true
	var cmd string
	for _, c := range report.Runs {
		if cmd == "" {
			cmd = c.Command
		}
		if !c.Passed() {
			ok = false
		}
		b.WriteString(c.Output)
		b.WriteString("\n")
	}
	return TestGate{
		Ran:     true,
		OK:      ok,
		Output:  trimCompilerOutput(b.String(), dir),
		Command: cmd,
	}
}

// goTestFailureRe matches a Go test failure log line: "  file_test.go:12: msg".
var goTestFailureRe = regexp.MustCompile(`(?m)^\s+(\S+_test\.go):(\d+):`)

// FailuresOutsideOwnedTests reports whether every failing test belongs to a
// file this task does not own.
//
// The suite runs the whole project, which is what makes a regression visible at
// all — but it also means one broken package fails every task after it. Observed
// verbatim: T2 wrote the AST, its own package reported "ok
// rigrun.local/app/ast 0.119s", and the task was failed three times, escalated,
// and finally marked unverified because lexer_test.go — T1's file — was red.
// The architect's escalation even said so: "the failure is not in your ast
// implementation; it is in the lexer implementation." The system had the right
// diagnosis and charged the wrong task anyway.
//
// This is the same rule the compile gate already applies. It was written for
// `go vet` and never extended to `go test`, which is how a fix stops halfway.
func FailuresOutsideOwnedTests(output string, owned []string) (foreign []string, allForeign bool) {
	if len(owned) == 0 {
		return nil, false
	}
	seen := map[string]bool{}
	var sawAny bool

	// Both runners, because the rule is about attribution and not about Go.
	// vitest names the failing suite's file on its FAIL and × lines; matching
	// only `  file_test.go:12:` meant a TypeScript task inherited the blame for
	// every red suite in the project, which is the exact misattribution this
	// function was written to stop.
	matches := goTestFailureRe.FindAllStringSubmatch(output, -1)
	matches = append(matches, vitestFailureRe.FindAllStringSubmatch(output, -1)...)

	for _, m := range matches {
		named := strings.ReplaceAll(m[1], `\`, "/")
		if i := strings.LastIndex(named, "/"); i >= 0 {
			named = named[i+1:]
		}
		sawAny = true

		mine := false
		for _, p := range owned {
			base := p
			if i := strings.LastIndex(p, "/"); i >= 0 {
				base = p[i+1:]
			}
			if base == named {
				mine = true
				break
			}
		}
		if mine {
			// At least one failure is this task's own.
			return nil, false
		}
		if !seen[named] {
			seen[named] = true
			foreign = append(foreign, named)
		}
	}
	return foreign, sawAny && len(foreign) > 0
}

// specTestPanicked reports whether a test file broke ITSELF rather than finding
// a defect.
//
// A blind test author can only see the public surface. When a criterion is
// written in terms of something the surface does not expose — "the limiter does
// not grow indefinitely", which is a statement about a private map — the author
// has one move left, and it reaches around the surface with reflection. That
// panics:
//
//	panic: reflect.Value.Interface: cannot return value obtained from unexported field
//
// Measured on the first existing-repository run. The rate limiter was fine. Its
// blind test poked at unexported state, panicked, and the task was reported as
// FAILING TESTS WRITTEN INDEPENDENTLY FROM THE SPEC — so the coder spent two
// attempts rewriting correct code against a test that could never pass.
//
// This is the same category as a spec file that will not compile: evidence about
// the test, not about the code. It is deliberately narrow — only reflection
// panics, which production code in this position does not do, and only when the
// stack names the spec file. A genuine panic in the implementation is a real
// defect and must keep counting as one.
func specTestPanicked(output string, paths []string) bool {
	if !strings.Contains(output, "panic: reflect") {
		return false
	}
	for _, p := range paths {
		base := p
		if i := strings.LastIndex(p, "/"); i >= 0 {
			base = p[i+1:]
		}
		name := strings.TrimSuffix(base, ".go")
		// The failing test function is named after the file's subject, and the
		// FAIL line names the test. Either the file or a test from it appearing
		// in the output ties the panic to this author's work.
		if base != "" && (strings.Contains(output, base) || strings.Contains(output, name)) {
			return true
		}
	}
	// A reflection panic with no attribution is still far more likely to be the
	// test than the code — but unattributed evidence is not evidence, and
	// guessing here would let a real panic escape.
	return false
}

// ErrorsOnlyInOwnTests reports whether every compile error names a test file
// this task wrote itself.
//
// The gate runs `go vet ./...`, which typechecks tests as well as code — on
// purpose, since a test that will not build is part of what the coder was asked
// to produce. But it means a stray comma in a table-driven test sinks an
// implementation that is perfectly sound, and the task then reports
// compiled=false, which BLOCKS every dependent.
//
// Measured on a seven-task run: the evaluator failed three attempts, two of them
// on `missing ',' before newline in composite literal` in its own test files —
// the exact mistake goProjectContext warns about by name. Its implementation
// was never shown to be broken, and the task that depended on it was never
// attempted.
//
// The coder's own tests are supporting material, not the deliverable. The
// deliverable is judged by tests written independently of it, and those are
// unaffected by a comma in a file the author wrote for itself.
func ErrorsOnlyInOwnTests(output string, owned map[string]bool) (tests []string, onlyTests bool) {
	if len(owned) == 0 {
		return nil, false
	}
	seen := map[string]bool{}
	var sawAny bool
	for _, d := range compilerDiagnostics(output) {
		rel := d.Path
		if rel == "" {
			continue
		}
		sawAny = true
		if !owned[rel] || !isTestFilePath(rel) {
			// An error in the implementation, or in somebody else's file. Either
			// way this is not the narrow case.
			return nil, false
		}
		if !seen[rel] {
			seen[rel] = true
			tests = append(tests, rel)
		}
	}
	return tests, sawAny && len(tests) > 0
}

// mechanicalTestError reports whether a compile failure is a one-line slip the
// author can fix from the message alone.
//
// The distinction matters because a general "show it the error and ask again"
// retry already existed here and was DELETED: 0 recoveries in 14 attempts, at
// 50-100k completion tokens per run. Every failure it targeted had a cause
// upstream of the author — criteria demanding functions a later task would
// write, a contract naming types nobody had implemented — and none of those are
// fixable by showing a model its own error message.
//
// These are different in kind. An unused variable, an unused import, a missing
// comma in a composite literal: the fault is entirely inside the file, the fix
// is mechanical, and the compiler has already said exactly where. Measured: an
// event bus spec file was thrown away for `ch declared and not used`, so the
// strongest gate in the system did not run and the task verified on a compiler
// and two model opinions instead.
//
// Deliberately narrow. `undefined: X` is excluded because that is the 0-for-14
// class — it means the author reached for something that does not exist, which
// is a reasoning failure, not a typing one.
func mechanicalTestError(output string) bool {
	diags := compilerDiagnostics(output)
	if len(diags) == 0 {
		return false
	}
	for _, d := range diags {
		if !selfContainedSlip(d.Msg) {
			// A slip riding along with a real failure is the real failure.
			// Retrying spends a generation to fail on the second error.
			return false
		}
	}
	return true
}

// selfContainedSlip reports whether one diagnostic is fixable from its own text.
//
// The line is the COMPILER PHASE, not a list of messages. A parser error is by
// definition about the characters in the file — a missing comma, an unclosed
// brace — so the author has everything needed to fix it. A type-check error
// means the author reached for something that does not exist, which is usually
// because a later task was going to write it, and no amount of showing a model
// its own error message conjures the symbol.
//
// This started as a hand-written list of the two messages I had personally seen,
// and the very next run produced `expected ';', found ','` — the same family of
// punctuation slip, a different sentence from go/parser — so the gate went
// silent on precisely the case the retry existed to catch. Matching the phase
// rather than the phrasing is what makes that not recur.
func selfContainedSlip(msg string) bool {
	// Parser diagnostics.
	for _, form := range []string{
		"expected ",      // expected ';', found ','  /  expected declaration
		"unexpected ",    // unexpected newline, unexpected semicolon
		"missing ",       // missing ',' in composite literal
		"not terminated", // string literal not terminated
		"illegal ",       // illegal character
		"non-declaration statement outside function body",
	} {
		if strings.Contains(msg, form) {
			return true
		}
	}
	// Type-check diagnostics that are nonetheless entirely local: the offending
	// line names something the file itself introduced and then never used.
	for _, form := range []string{
		"declared and not used",
		"imported and not used",
	} {
		if strings.Contains(msg, form) {
			return true
		}
	}
	// A misspelling the compiler has already corrected.
	//
	// Go says, in full: `entryA.value undefined (type *list.Element has no field
	// or method value, but does have Value)`. That is a type-check error and by
	// the phase rule it would not retry — but the phase rule is a proxy for the
	// real question, which is whether the author has what it needs to fix this
	// without knowing anything it did not already know. Here the diagnostic
	// carries its own answer.
	//
	// Distinct from bare `undefined: NewSubscriber`, which stays excluded: that
	// one offers no alternative because there is none, and it usually means a
	// later task was going to write the thing. That is the class a general retry
	// already failed on fourteen times out of fourteen.
	if strings.Contains(msg, "but does have") {
		return true
	}
	// vet's signature checks, which also print the correct form:
	//
	//	wrong signature for TestDiffReceiptsPackMismatch, must be:
	//	    func TestDiffReceiptsPackMismatch(t *testing.T)
	//	method Foo.Write(p []byte) should have signature Write([]byte) (int, error)
	//
	// Caught live on the first repository-mode run. The author has everything it
	// needs — the diagnostic contains the answer verbatim — and without this a
	// blind test file is thrown away over a missing *testing.T.
	for _, form := range []string{"must be:", "should have signature"} {
		if strings.Contains(msg, form) {
			return true
		}
	}
	// The same phase rule, in the other compiler's wording. tsc says "',' expected."
	// where go/parser says "expected ';', found ','", and a rule that only knows
	// one phrasing goes silent on precisely the case it exists to catch — which
	// is the mistake this function records having already made once, when the
	// Go list was hand-written from two observed messages.
	return tsSelfContainedSlip(msg)
}
