// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

// P2-3: does a TypeScript goal get the same verification rigour as a Go one?
//
// The compile gate for TypeScript landed and was never run against real work.
// "It exists" is the claim this repository keeps producing and this ledger
// keeps disproving — a ClamAV client whose Scan returned clean when it could
// not connect, a streaming registry whose cleanup looped over an empty map.
// So this MEASURES rather than asserts: it drives runTask, once in Go and once
// in TypeScript, over the same task shape, and reads which gates fired.
//
// The gates a task can be judged by, in descending strength:
//
//  1. the independent spec tests — written by an author that never saw the
//     implementation, then executed against it. The only one that is evidence
//     rather than opinion.
//  2. the compiler.
//  3. the verifier and the breaker, which are model opinions.
//
// Parity means the same rows are populated for both languages. It does NOT
// mean the same verdict; a verdict is a property of the model, not of this
// code.

// gateTrace is what actually ran for one task.
type gateTrace struct {
	lang string
	// compileRan is whether a real compiler judged the code.
	compileRan bool
	compileOK  bool
	// testerCalled is whether the blind test author was ASKED at all. Zero here
	// means the strongest gate in the system was never even attempted.
	testerCalled int
	// specTested is the three-state badge the UI renders: true (ran, passed),
	// false (ran, failed), nil (never ran).
	specTested *bool
	// verifier and breaker are the model opinions.
	verifierCalled int
	breakerCalled  int
	status         TaskStatus
	events         []string
}

func (g gateTrace) String() string {
	spec := "never ran"
	if g.specTested != nil {
		spec = fmt.Sprintf("%v", *g.specTested)
	}
	count := func(n int) string {
		if n < 0 {
			return "n/a (live)"
		}
		return fmt.Sprintf("%d", n)
	}
	return fmt.Sprintf("%-16s compiled=%v/%v  tester-asked=%s  spec-tested=%s  verifier=%s  breaker=%s  status=%s",
		g.lang, g.compileRan, g.compileOK, count(g.testerCalled), spec, count(g.verifierCalled), count(g.breakerCalled), g.status)
}

// parityCase is one language's fixtures for the identical task.
type parityCase struct {
	lang string
	// implPath and impl are what the coder returns.
	implPath, impl string
	// specReply is what the blind test author returns, written against the
	// surface it would have been shown. It must exercise the implementation
	// for real — a spec file that asserts nothing measures nothing.
	specReply func(path string) string
}

func goParityCase() parityCase {
	impl := "package slug\n\nimport \"strings\"\n\n" +
		"// Slugify lowercases s and joins its words with single hyphens.\n" +
		"func Slugify(s string) string {\n" +
		"\tvar b strings.Builder\n" +
		"\tdash := false\n" +
		"\tfor _, r := range strings.ToLower(strings.TrimSpace(s)) {\n" +
		"\t\tif (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {\n" +
		"\t\t\tif dash && b.Len() > 0 {\n\t\t\t\tb.WriteByte('-')\n\t\t\t}\n" +
		"\t\t\tb.WriteRune(r)\n\t\t\tdash = false\n\t\t\tcontinue\n\t\t}\n" +
		"\t\tdash = true\n\t}\n" +
		"\treturn b.String()\n}\n"
	return parityCase{
		lang:     "go",
		implPath: "slug/slug.go",
		impl:     impl,
		specReply: func(path string) string {
			return path + "\n" + fence("go",
				"package slug\n\nimport \"testing\"\n\n"+
					"func TestSpecSlugifyJoinsWords(t *testing.T) {\n"+
					"\tif got := Slugify(\"  Hello   World  \"); got != \"hello-world\" {\n"+
					"\t\tt.Errorf(\"Slugify = %q, want hello-world\", got)\n\t}\n}\n")
		},
	}
}

func tsParityCase() parityCase {
	impl := "// Slugify lowercases s and joins its words with single hyphens.\n" +
		"export function slugify(s: string): string {\n" +
		"  return s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');\n" +
		"}\n"
	return parityCase{
		lang:     "typescript",
		implPath: "slug/slug.ts",
		impl:     impl,
		specReply: func(path string) string {
			return path + "\n" + fence("ts",
				"import { describe, it, expect } from 'vitest';\n"+
					"import { slugify } from './slug';\n\n"+
					"describe('spec: slugify', () => {\n"+
					"  it('joins words with single hyphens', () => {\n"+
					"    expect(slugify('  Hello   World  ')).toBe('hello-world');\n"+
					"  });\n});\n")
		},
	}
}

// fence wraps content in a code fence without embedding backticks in a literal.
func fence(lang, body string) string {
	tick := strings.Repeat("`", 3)
	return tick + lang + "\n" + body + tick + "\n"
}

// traceTask drives the real runTask and records which gates fired.
func traceTask(t *testing.T, scratch string, c parityCase) gateTrace {
	t.Helper()

	h := newHarness(t, func(cfg *Config) {
		cfg.SkipCompileGate = false
		cfg.ScratchDir = scratch
		cfg.MaxAttempts = 1
		cfg.SkipUIReview = true
	})

	h.coder.replies = []string{c.implPath + "\n" + fence("", c.impl)}
	h.verifier.replies = []string{`{"criteria":[{"id":"T1-AC1","met":true,"why":"ok"}],"summary":"ok"}`}
	h.breaker.replies = []string{`{"attacks":[]}`}

	// The tester's reply has to name the path the runner asks for, and that
	// path is chosen inside the runner. Resolve it the same way the runner
	// does. An empty answer here is itself a finding: it means the runner has
	// nowhere to put a blind test for this language.
	specPath := independentTestPath([]GeneratedFile{{Path: c.implPath, Content: c.impl}})
	if specPath == "" {
		h.tester.replies = []string{""}
	} else {
		h.tester.replies = []string{c.specReply(specPath)}
	}

	trace := gateTrace{lang: c.lang}
	h.runner.OnEvent = func(e Event) {
		trace.events = append(trace.events, fmt.Sprintf("[%s] %s", e.Kind, e.Message))
	}

	task := Task{
		ID:       "T1",
		Title:    "Slugify a string",
		Detail:   "Lowercase the input and join its words with single hyphens.",
		Files:    []string{c.implPath},
		Criteria: []Criterion{{ID: "T1-AC1", Text: `Slugifying "  Hello   World  " returns "hello-world".`}},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	res := h.runner.runTask(ctx, task, "", nil)

	trace.status = res.Status
	trace.specTested = res.SpecTested
	trace.testerCalled = h.tester.callCount()
	trace.verifierCalled = h.verifier.callCount()
	trace.breakerCalled = h.breaker.callCount()
	if len(res.Attempts) > 0 && res.Attempts[0].Compile != nil {
		trace.compileRan = res.Attempts[0].Compile.Ran
		trace.compileOK = res.Attempts[0].Compile.OK
	}
	return trace
}

// TestTSParityMeasuredAgainstGo is the P2-3 measurement AND its regression test.
//
// It fails on the state that shipped. For a TypeScript task the blind test
// author was never called: PublicAPI skipped every non-.go file and
// independentTestPath returned "", so writeSpecTests returned nil before it
// reached a model. The task then finished with SpecTested nil — the three-state
// badge for "the strongest gate in the system never ran" — while still
// reporting the same status as a Go task that was executed against tests
// written blind.
func TestTSParityMeasuredAgainstGo(t *testing.T) {
	// P4-31: measured at 190s. See slowtest_test.go.
	realToolchainTest(t, 190*time.Second)
	if !commandAvailable("go") {
		t.Skip("no Go toolchain to compare against")
	}
	if !commandAvailable("npx") {
		t.Skip("npx not installed — the TypeScript side cannot be measured")
	}
	repo := desktopRepoForTest(t)
	if _, err := os.Stat(filepath.Join(repo, "node_modules", "vitest")); err != nil {
		t.Skip("no node_modules to lend — the TypeScript gates cannot run")
	}

	scratch := t.TempDir()
	// Node resolves node_modules by walking up, so one junction at the scratch
	// base serves every probe created underneath it. This is what Run does.
	if err := LinkNodeModules(scratch, repo); err != nil {
		t.Fatalf("LinkNodeModules: %v", err)
	}

	start := time.Now()
	goTrace := traceTask(t, scratch, goParityCase())
	tsTrace := traceTask(t, scratch, tsParityCase())

	t.Logf("MEASURED in %v:\n  %s\n  %s", time.Since(start).Round(time.Second), goTrace, tsTrace)

	// 1. The compiler has to judge both. This part already worked.
	if !goTrace.compileRan {
		t.Fatal("the Go compile gate did not run — the comparison has no baseline")
	}
	if !tsTrace.compileRan {
		t.Errorf("no compiler judged the TypeScript task; events were:\n%s",
			strings.Join(tsTrace.events, "\n"))
	}

	// 2. The blind test author has to be ASKED for both. This is the gap: for
	//    TypeScript it was never called, so there was nothing to run.
	if goTrace.testerCalled == 0 {
		t.Fatal("the Go blind test author was never called — the comparison has no baseline")
	}
	if tsTrace.testerCalled == 0 {
		t.Error("the blind test author was NEVER ASKED for the TypeScript task. " +
			"The strongest gate in the system does not exist for TypeScript: the task " +
			"finishes on a type-checker and two model opinions while wearing the same " +
			"badge as a task that was executed against tests written blind.")
	}

	// 3. And it has to have actually EXECUTED. nil is "never ran", and nothing
	//    downstream may collapse nil into false.
	if goTrace.specTested == nil {
		t.Fatal("the Go spec gate never ran — the comparison has no baseline")
	}
	if tsTrace.specTested == nil {
		t.Errorf("SpecTested is nil for the TypeScript task: tests written without "+
			"sight of the implementation were never executed against it. Events:\n%s",
			strings.Join(tsTrace.events, "\n"))
	}

	// 4. Same rigour means the same verdict SHAPE, not the same verdict. Both
	//    fixtures are correct implementations of the same criterion, so a pass
	//    in one and a failure in the other is a defect in the harness, not in
	//    the code under test.
	if goTrace.specTested != nil && tsTrace.specTested != nil &&
		*goTrace.specTested && !*tsTrace.specTested {
		t.Errorf("the same correct implementation passed its blind tests in Go and failed in TypeScript:\n%s",
			strings.Join(tsTrace.events, "\n"))
	}
}

// The blind author must not be able to see the implementation.
//
// This is the property that makes its tests evidence rather than agreement, and
// it is the one that fails silently: a surface that leaks bodies still produces
// a spec file, still compiles, still runs, and still reports a pass — while
// testing a restatement of the code instead of the criteria. PublicAPI enforces
// it for Go by stripping bodies; the TypeScript path had no stripper at all,
// so this checks the new one actually removes logic rather than merely running.
func TestTSPublicAPIHidesTheImplementation(t *testing.T) {
	src := "" +
		"import { z } from 'zod';\n" +
		"\n" +
		"export interface Options { strict: boolean; max: number }\n" +
		"\n" +
		"export type Result = { ok: true } | { ok: false; reason: string };\n" +
		"\n" +
		"export function slugify(s: string, o?: Options): string {\n" +
		"  const SECRET_PIVOT = 42;\n" +
		"  return s.trim().toLowerCase();\n" +
		"}\n" +
		"\n" +
		"export const shout = (s: string): string => s.toUpperCase() + '!!!';\n" +
		"\n" +
		"export const build = (n: number) => {\n" +
		"  const INTERNAL_SEED = 'do-not-leak';\n" +
		"  return n * 2;\n" +
		"};\n" +
		"\n" +
		"export class Store {\n" +
		"  private items: string[] = [];\n" +
		"  add(v: string): void {\n" +
		"    this.items.push(v.padStart(9, 'X'));\n" +
		"  }\n" +
		"}\n"

	api := PublicAPI([]GeneratedFile{{Path: "src/slug.ts", Content: src}})
	if strings.TrimSpace(api) == "" {
		t.Fatal("PublicAPI produced nothing for a TypeScript file — the blind test author " +
			"is handed an empty surface and writeSpecTests returns nil before reaching a model")
	}

	// Every one of these is implementation. If any survives, the author can
	// agree with the code instead of with the criteria.
	for _, leaked := range []string{
		"SECRET_PIVOT",
		"INTERNAL_SEED",
		"toLowerCase",
		"toUpperCase",
		"padStart",
		"n * 2",
	} {
		if strings.Contains(api, leaked) {
			t.Errorf("the surface leaks the implementation: %q survives stripping\n%s", leaked, api)
		}
	}

	// And the surface has to still BE a surface. Stripping everything would
	// pass the test above and leave the author with nothing to call.
	for _, kept := range []string{
		"export function slugify(s: string, o?: Options): string",
		"export interface Options",
		"export type Result",
		"export class Store",
		"export const shout",
		"export const build",
		"add(v: string): void",
	} {
		if !strings.Contains(api, kept) {
			t.Errorf("the surface lost a declaration a test needs: %q\n%s", kept, api)
		}
	}
}

// A TypeScript test file must be recognised as one.
//
// The spec author's output was filtered by a `_test.go` suffix, so every file a
// TypeScript author could return was discarded as "an improved implementation"
// and the gate produced nothing even once it was reached.
func TestTSTestFilesAreRecognised(t *testing.T) {
	for _, p := range []string{
		"src/slug.test.ts", "src/slug.spec.ts", "src/Widget.test.tsx",
		"src/Widget.spec.tsx", "src/slug.spec.test.ts", "pkg/thing_test.go",
	} {
		if !isTestFilePath(p) {
			t.Errorf("%q was not recognised as a test file", p)
		}
	}
	for _, p := range []string{
		"src/slug.ts", "src/Widget.tsx", "pkg/thing.go", "src/testing.ts",
		"src/spec.ts", "README.md",
	} {
		if isTestFilePath(p) {
			t.Errorf("%q was mistaken for a test file", p)
		}
	}

	// And the path chosen for the blind author must be one vitest will actually
	// collect. A file written, type-checked and never executed is a gate that
	// produces an artifact and no signal.
	got := independentTestPath([]GeneratedFile{{Path: "src/slug.ts"}})
	if got != "src/slug.spec.test.ts" {
		t.Errorf("independentTestPath for TypeScript = %q, want src/slug.spec.test.ts", got)
	}
	if !isTestFilePath(got) {
		t.Errorf("the path chosen for the blind author, %q, is not recognised as a test file", got)
	}
}

// A tsc diagnostic has to be readable by the rules that decide who is to blame.
//
// Every attribution rule in compilegate.go was written against one Go regex and
// matched nothing in tsc output. Most of those defaults are conservative; one
// is not — testFileFailedToCompile answering false means a spec file that would
// not type-check is reported as the IMPLEMENTATION failing, and the coder is
// sent to rewrite code that was never the problem.
func TestTSCDiagnosticsAreAttributed(t *testing.T) {
	tsc := "src/slug.spec.test.ts(4,22): error TS2554: Expected 1 arguments, but got 2.\n"

	if got := compilerDiagnostics(tsc); len(got) != 1 || got[0].Path != "src/slug.spec.test.ts" || got[0].Line != 4 {
		t.Fatalf("tsc diagnostic not parsed: %+v", got)
	}
	if !testFileFailedToCompile(tsc, []string{"src/slug.spec.test.ts"}) {
		t.Error("a spec file that does not type-check was not recognised as such — " +
			"the implementation would be blamed for the test author's mistake")
	}
	if testFileFailedToCompile(tsc, []string{"src/other.spec.test.ts"}) {
		t.Error("a diagnostic in somebody else's file was charged to this spec file")
	}

	// A vitest FAILURE is not a compile error. Matching the looser file:line:col
	// shape would classify every genuine assertion failure as a broken spec
	// file and discard exactly the signal the gate exists to produce.
	vitest := " FAIL  src/slug.spec.test.ts > spec: slugify > joins words\n" +
		"AssertionError: expected 'hello world' to be 'hello-world'\n" +
		" ❯ src/slug.spec.test.ts:6:38\n"
	if testFileFailedToCompile(vitest, []string{"src/slug.spec.test.ts"}) {
		t.Error("a real test failure was classified as a spec file that would not compile — " +
			"the one signal this gate exists to produce would be thrown away")
	}

	// And a failure in another task's suite is not this task's failure.
	if _, allForeign := FailuresOutsideOwnedTests(
		" FAIL  src/other.test.ts > something\n", []string{"src/slug.spec.test.ts"}); !allForeign {
		t.Error("a red vitest suite belonging to another task was charged to this one")
	}
}

// TestTSParityLiveStack is the same measurement against the REAL models.
//
// The scripted measurement above proves the wiring: the blind author is asked,
// its file is kept, and it is executed. What it cannot prove is the part that
// actually breaks — whether a real coder and a real test author, given a real
// TypeScript task, produce files this pipeline can parse, type-check and run.
// That is what "unmeasured on real work" meant, and a fixture cannot close it.
//
//	RIGRUN_LIVE_STACK=1 go test ./internal/orchestrator/ -run TestTSParityLive -v -timeout 40m
func TestTSParityLiveStack(t *testing.T) {
	if os.Getenv("RIGRUN_LIVE_STACK") != "1" {
		t.Skip("set RIGRUN_LIVE_STACK=1 to run against the real stack")
	}
	if !commandAvailable("npx") {
		t.Skip("npx not installed")
	}
	repo := desktopRepoForTest(t)
	if _, err := os.Stat(filepath.Join(repo, "node_modules", "vitest")); err != nil {
		t.Skip("no node_modules to lend")
	}

	reg := backend.RoleRegistryFromEnv()
	if !reg.Complete() {
		t.Skipf("incomplete role registry from env; configured: %+v", reg.List())
	}

	scratch := t.TempDir()
	if err := LinkNodeModules(scratch, repo); err != nil {
		t.Fatalf("LinkNodeModules: %v", err)
	}

	runner, err := NewRunner(NewClient(15*time.Minute), Config{
		Architect:    Endpoint{BaseURL: "http://unused.invalid", Model: "none"},
		Roles:        reg,
		MaxAttempts:  2,
		ScratchDir:   scratch,
		SkipUIReview: true,
		// EscalateAfter negative disables the cloud architect, which is not
		// configured here. A run that silently tried to reach it would fail for
		// a reason that has nothing to do with the language under test.
		EscalateAfter: -1,
	})
	if err != nil {
		t.Fatalf("NewRunner: %v", err)
	}
	runner.OnEvent = func(e Event) {
		t.Logf("[%-9s] %s %s", e.Kind, e.Status, e.Message)
	}

	task := Task{
		ID:    "T1",
		Title: "Parse a duration string",
		Detail: "Write src/duration.ts exporting parseDuration(input: string): number, " +
			"which returns the number of MILLISECONDS described by a string of the form " +
			"<integer><unit> where unit is one of ms, s, m, h. It must throw an Error for " +
			"empty input, a missing unit, a negative value, and an unknown unit.",
		Files:    []string{"src/duration.ts"},
		Provides: []string{"export function parseDuration(input: string): number"},
		Criteria: []Criterion{
			{ID: "T1-AC1", Text: `parseDuration("250ms") returns 250 and parseDuration("2s") returns 2000.`},
			{ID: "T1-AC2", Text: `parseDuration("5m") returns 300000 and parseDuration("1h") returns 3600000.`},
			{ID: "T1-AC3", Text: `parseDuration throws an Error for "", "10", "-5s" and "7d".`},
		},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 35*time.Minute)
	defer cancel()

	start := time.Now()
	res := runner.runTask(ctx, task, "", nil)
	elapsed := time.Since(start)

	// The call counters belong to the scripted harness; in a live run the roles
	// are real endpoints and the events above are the record of who was asked.
	trace := gateTrace{lang: "typescript(live)", status: res.Status, specTested: res.SpecTested,
		testerCalled: -1, verifierCalled: -1, breakerCalled: -1}
	if len(res.Attempts) > 0 && res.Attempts[0].Compile != nil {
		trace.compileRan = res.Attempts[0].Compile.Ran
		trace.compileOK = res.Attempts[0].Compile.OK
	}
	t.Logf("LIVE MEASURED in %v: %s", elapsed.Round(time.Second), trace)
	for _, a := range res.Attempts {
		for _, f := range a.SpecTests {
			t.Logf("blind spec file %s:\n%s", f.Path, f.Content)
		}
	}
	for _, f := range res.Files {
		t.Logf("delivered %s:\n%s", f.Path, f.Content)
	}

	// The one claim this test makes. Whether the model's code is CORRECT is a
	// property of the model; whether the strongest gate in the system was
	// applied to it is a property of this package, and that is what was
	// unmeasured.
	if res.SpecTested == nil {
		t.Error("SpecTested is nil after a real TypeScript run: tests written without sight " +
			"of the implementation were never executed against it")
	}
	if trace.compileRan == false {
		t.Error("no compiler judged a real TypeScript task")
	}
}

// desktopRepoForTest locates rigrun-desktop RELATIVE TO THE TREE UNDER TEST.
//
// FINISH.md P0-68(2). Five tests hardcoded the literal `C:\rigrun\rigrun-desktop`
// to borrow its node_modules. That path is absolute, so it resolves to the
// DEVELOPER'S LIVE CHECKOUT no matter which tree the test was compiled from —
// including the materialised tree that check-fresh-clone builds from git alone.
// The gate exists to answer "is the repository complete?", and these tests
// answered it by reaching outside the repository, which is the same class of
// lie the gate was written to catch.
//
// It also cost the gate its budget. node_modules is gitignored, so a clone
// never has one; but because the absolute path DID resolve, the npx-driven
// tests ran anyway, inside a `go test ./...` where packages compete for CPU,
// and internal/orchestrator hit `panic: test timed out after 10m0s` at 603s.
//
// Deriving the path from the working directory (go test runs each package in
// its own source directory) changes nothing where the borrow was legitimate —
// in a real checkout this resolves to exactly the same place — and turns it
// into an honest skip everywhere else.
func desktopRepoForTest(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Skipf("cannot locate the tree under test: %v", err)
	}
	// <repo>/go-server/internal/orchestrator -> <repo>/rigrun-desktop
	return filepath.Join(wd, "..", "..", "..", "rigrun-desktop")
}
