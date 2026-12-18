// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"time"
)

// The eval harness.
//
// Entry 1 is a real miss, recorded from a real run. A reviewer reading the trace
// spotted it before we did.
//
// T3 produced a 278-line parser. The verifier passed it 3/3, justifying the
// criterion "Parse returns an AST node or an error" with prose about the
// SIGNATURE — "Parse is defined as func Parse(input string) (ast.Node, error)"
// — which is a description of the shape, not of the behaviour. `go vet` passed
// it. The breaker passed it, and found four unrelated things. On a re-run
// against materially identical code, the same verifier returned 2/3 and named
// the actual defect: expect() accepted only TokenDelimiter while the lexer
// emits TokenOperator for "=", so `let x = 1` could never parse.
//
// Every gate in the chain passed a parser in which let-statements — half the
// language — were completely non-functional, and it surfaced by accident.
//
// The lesson is not that the verifier is bad. It is that `go vet` plus model
// opinion is a weak chain: compilation is nearly free as a signal, and opinions
// are nondeterministic on identical input, which that pair of runs demonstrates
// better than any argument could. Only EXECUTION distinguishes a parser that
// works from one that returns an error for every let-statement.
//
// So this entry asserts the property that would have caught it: tests written
// against the specification, run for real, fail on this code. It uses no model,
// so it can never flip.

// letStatementBug reproduces the T3 defect in miniature: the lexer classifies
// "=" one way and the parser expects another, so a let-statement always errors.
const letStatementBug = `package parser

type Token struct {
	Type    string
	Literal string
}

const (
	TokenDelimiter = "DELIM"
	TokenOperator  = "OP"
	TokenIdent     = "IDENT"
	TokenInt       = "INT"
	TokenKeyword   = "KEYWORD"
)

// Lex emits "=" as an OPERATOR.
func Lex(src string) []Token {
	var out []Token
	for _, f := range splitFields(src) {
		switch f {
		case "let":
			out = append(out, Token{Type: TokenKeyword, Literal: f})
		case "=":
			out = append(out, Token{Type: TokenOperator, Literal: f})
		case ";":
			out = append(out, Token{Type: TokenDelimiter, Literal: f})
		default:
			if f[0] >= '0' && f[0] <= '9' {
				out = append(out, Token{Type: TokenInt, Literal: f})
			} else {
				out = append(out, Token{Type: TokenIdent, Literal: f})
			}
		}
	}
	return out
}

func splitFields(s string) []string {
	var out []string
	cur := ""
	for _, r := range s {
		if r == ' ' {
			if cur != "" {
				out = append(out, cur)
				cur = ""
			}
			continue
		}
		out = append(out, string(r))
	}
	if cur != "" {
		out = append(out, cur)
	}
	return out
}

type Node struct {
	Kind  string
	Name  string
	Value string
}

// expect only accepts TokenDelimiter — this is the bug.
func expect(t Token, want string) bool { return t.Type == TokenDelimiter && want != "" }

// Parse returns an AST node or an error. It has the right SIGNATURE and is
// wrong: every let-statement fails, because "=" arrives as TokenOperator.
func Parse(input string) (*Node, error) {
	toks := Lex(input)
	if len(toks) == 0 {
		return nil, errEmpty
	}
	if toks[0].Type == TokenKeyword && toks[0].Literal == "let" {
		if len(toks) < 4 || !expect(toks[2], "=") {
			return nil, errBadLet
		}
		return &Node{Kind: "let", Name: toks[1].Literal, Value: toks[3].Literal}, nil
	}
	return &Node{Kind: "expr", Value: toks[0].Literal}, nil
}
`

const letStatementBugErrors = `package parser

import "errors"

var (
	errEmpty  = errors.New("empty input")
	errBadLet = errors.New("malformed let statement")
)
`

// A specification test — the kind a blind author writes from the criteria —
// calls Parse and checks the RESULT. It cannot be satisfied by a signature.
const letStatementSpecTest = `package parser

import "testing"

func TestLetStatementParses(t *testing.T) {
	node, err := Parse("let x = 1 ;")
	if err != nil {
		t.Fatalf("Parse(\"let x = 1 ;\") returned error %v, want a let node", err)
	}
	if node.Kind != "let" || node.Name != "x" || node.Value != "1" {
		t.Fatalf("Parse gave %+v, want a let node binding x to 1", node)
	}
}
`

// EVAL-1: execution catches what compilation and opinion did not.
func TestEval1_LetStatementBugIsCaughtByExecution(t *testing.T) {
	// P4-31: measured at 89s. See slowtest_test.go.
	realToolchainTest(t, 89*time.Second)
	if testing.Short() {
		t.Skip("runs the Go toolchain")
	}

	ws := NewWorkspace()
	ws.Apply([]GeneratedFile{
		{Path: "parser/parser.go", Content: letStatementBug, Lines: 100},
		{Path: "parser/errors.go", Content: letStatementBugErrors, Lines: 8},
	})

	// The chain that passed it: it compiles cleanly.
	gate := CompileWorkspace(context.Background(), t.TempDir(), ws, 90*time.Second, ModulePath)
	if !gate.Ran {
		t.Skipf("no Go toolchain available: %s", gate.Skipped)
	}
	if !gate.OK {
		t.Fatalf("fixture does not compile, so it does not reproduce the case:\n%s", gate.Output)
	}

	// The gate that catches it: tests written from the specification.
	ws.Apply([]GeneratedFile{
		{Path: "parser/parser_spec_test.go", Content: letStatementSpecTest, Lines: 14},
	})
	tests := RunWorkspaceTests(context.Background(), t.TempDir(), ws, 150*time.Second, ModulePath)
	if !tests.Ran {
		t.Skipf("no test runner available: %s", tests.Skipped)
	}
	if tests.OK {
		t.Fatal("the specification test PASSED against a parser where every let-statement errors; " +
			"the independent test gate does not actually catch this class of defect")
	}
	if !strings.Contains(tests.Output, "TestLetStatementParses") {
		t.Errorf("the failure does not name the failing test, so the coder cannot act on it:\n%s", tests.Output)
	}
}

// A coverage gap without the requested words quoted is an opinion, not a
// finding — there is nothing to check it against.
func TestCoverageReportDropsUnquotedGaps(t *testing.T) {
	got, err := ParseCoverageReport(`{"gaps":[
	  {"requested":"builtin functions len, first, rest and push","why":"no criterion calls any builtin"},
	  {"requested":"","why":"the design feels underspecified"}
	],"summary":"one gap"}`)
	if err != nil {
		t.Fatalf("ParseCoverageReport: %v", err)
	}
	if len(got.Gaps) != 1 {
		t.Fatalf("gaps = %+v, want only the quoted one", got.Gaps)
	}
	if got.Gaps[0].Requested != "builtin functions len, first, rest and push" {
		t.Errorf("wrong gap kept: %+v", got.Gaps[0])
	}
}

// Complete coverage must be expressible, or the reviewer will invent gaps to
// look useful.
func TestCoverageReportAcceptsNoGaps(t *testing.T) {
	got, err := ParseCoverageReport(`{"gaps":[],"summary":"every request element is checked"}`)
	if err != nil {
		t.Fatalf("ParseCoverageReport: %v", err)
	}
	if len(got.Gaps) != 0 {
		t.Errorf("gaps = %+v, want none", got.Gaps)
	}
	if got.Summary == "" {
		t.Error("summary was dropped")
	}
}

// EVAL-2: a task must not destroy an earlier task's file.
//
// Recorded from a real run: the architect assigned T6 "eval/builtin.go, lang.go,
// lang_test.go"; the coder wrote eval/evaluator.go as well, which belonged to
// T5. The workspace applies whole files, so T5's evaluator was erased along with
// the verdict that had been passed on it. Plan-time validation cannot catch this
// — it checks what the architect ASSIGNED, and this is what the coder DID.
func TestEval2_TaskCannotOverwriteAnotherTasksFile(t *testing.T) {
	prior := []TaskResult{{
		Task:   Task{ID: "T5"},
		Status: StatusVerified,
		Files: []GeneratedFile{
			{Path: "eval/evaluator.go", Content: "package eval // T5's work", Lines: 200},
			{Path: "eval/object.go", Content: "package eval", Lines: 40},
		},
	}}
	protected := ProtectedPaths(prior)

	allowed, rejected := SplitProtectedWrites([]GeneratedFile{
		{Path: "eval/builtin.go", Content: "package eval // assigned", Lines: 60},
		{Path: "lang.go", Content: "package lang // assigned", Lines: 30},
		{Path: "eval/evaluator.go", Content: "package eval // T6 CLOBBERING T5", Lines: 210},
	}, protected, "T6")

	if len(rejected) != 1 {
		t.Fatalf("rejected = %v, want exactly eval/evaluator.go", rejected)
	}
	if rejected["eval/evaluator.go"] != "T5" {
		t.Errorf("rejected owner = %q, want T5 so the message can name it", rejected["eval/evaluator.go"])
	}
	if len(allowed) != 2 {
		t.Fatalf("allowed = %d files, want the 2 legitimate writes", len(allowed))
	}
	for _, f := range allowed {
		if f.Path == "eval/evaluator.go" {
			t.Error("the clobbering write survived")
		}
	}

	// A task revising its OWN file must still be allowed, or no revision works.
	allowed, rejected = SplitProtectedWrites(
		[]GeneratedFile{{Path: "eval/evaluator.go", Content: "package eval // T5 revising", Lines: 205}},
		protected, "T5")
	if len(rejected) != 0 || len(allowed) != 1 {
		t.Errorf("a task was blocked from revising its own file: allowed=%d rejected=%v", len(allowed), rejected)
	}
}

// A finding whose expected and actual are the same thing is not a finding.
// Recorded verbatim from a breaker report.
func TestEval3_BreakerNonFindingsAreDropped(t *testing.T) {
	got, err := ParseAttackReport(`{"attacks":[
	  {"input":"1 + (2 + 3)","expected":"an AST where 2 + 3 is a sub-expression","actual":"an AST where 2 + 3 is a sub-expression","severity":"low"},
	  {"input":"- - 1","expected":"a valid AST","actual":"error: unexpected token -","severity":"high"}
	],"notes":""}`)
	if err != nil {
		t.Fatalf("ParseAttackReport: %v", err)
	}
	if len(got.Attacks) != 1 {
		t.Fatalf("attacks = %+v, want only the real one", got.Attacks)
	}
	if got.Attacks[0].Input != "- - 1" {
		t.Errorf("kept the wrong finding: %+v", got.Attacks[0])
	}
}

// EVAL-4: a spec file that does not compile must not be charged to the coder.
//
// Otherwise the coder spends its remaining attempts rewriting correct code to
// satisfy a broken test it never wrote and cannot see.
func TestEval4_BrokenSpecFileIsNotTheCodersFault(t *testing.T) {
	paths := []string{"parser/parser_spec_test.go"}

	compileErrInSpec := "# rigrun.local/app/parser [rigrun.local/app/parser.test]\n" +
		"parser/parser_spec_test.go:12:9: undefined: ParseAll\n" +
		"FAIL\trigrun.local/app/parser [build failed]"
	if !testFileFailedToCompile(compileErrInSpec, paths) {
		t.Error("a compile error in the generated spec file was blamed on the implementation")
	}

	// A real assertion failure IS the coder's problem — that is the whole point.
	realFailure := "--- FAIL: TestLetStatementParses (0.00s)\n" +
		"    parser_spec_test.go:9: Parse(\"let x = 1\") returned error, want a let node\n" +
		"FAIL"
	if testFileFailedToCompile(realFailure, paths) {
		t.Error("a genuine test failure was discarded as a broken spec file")
	}

	// A compile error elsewhere in the package is the code under test.
	compileErrInCode := "parser/parser.go:41:2: undefined: helper\nFAIL\trigrun.local/app/parser [build failed]"
	if testFileFailedToCompile(compileErrInCode, paths) {
		t.Error("a compile error in the implementation was excused as a spec-file problem")
	}
}

// EVAL-5: a failure in the coder's OWN test file must not be reported as a
// failure of the independent tests.
//
// Observed live: the gate printed "independent tests FAILED" with the failure
// at lexer_test.go:104 — the coder's own file. Both are real failures worth
// sending back, but naming the wrong one is the misattribution class that has
// cost this system more debugging time than any model error.
func TestEval5_FailureIsAttributedToTheRightTestFile(t *testing.T) {
	specPaths := []string{"lexer/lexer_spec_test.go"}

	ownTestFailure := "--- FAIL: TestNextToken (0.00s)\n" +
		"    lexer_test.go:104: input \"x @ y\" token 2: got ILLEGAL\nFAIL"
	if failuresNameSpecFile(ownTestFailure, specPaths) {
		t.Error("a failure in the coder's own test file was reported as an independent-test failure")
	}

	specFailure := "--- FAIL: TestLexerSpec (0.00s)\n" +
		"    lexer_spec_test.go:22: NextToken() gave DELIM, want OP\nFAIL"
	if !failuresNameSpecFile(specFailure, specPaths) {
		t.Error("a genuine independent-test failure was reported as the coder's own")
	}

	// Both failing: the independent signal is the stronger claim, so it wins.
	both := ownTestFailure + "\n" + specFailure
	if !failuresNameSpecFile(both, specPaths) {
		t.Error("with both failing, the independent failure should be named")
	}
}

// EVAL-6: a task must not be failed for another task's red tests.
//
// Observed verbatim: T2 wrote the AST, the suite reported
// "ok rigrun.local/app/ast 0.119s" for its own package, and the task was still
// failed three times, escalated, and marked unverified — because lexer_test.go,
// belonging to T1, was red. The architect's escalation said so explicitly:
// "the failure is not in your ast implementation; it is in the lexer
// implementation." The system had the right diagnosis and charged the wrong
// task anyway. The compile gate already applied this rule; the test gate did
// not, which is how a fix stops halfway.
func TestEval6_ForeignTestFailuresAreNotThisTasksFault(t *testing.T) {
	owned := []string{"ast/ast_test.go", "ast/ast_spec_test.go"}

	foreignOnly := "ok  \trigrun.local/app/ast\t0.119s\n" +
		"--- FAIL: TestNextToken (0.00s)\n" +
		"    lexer_test.go:235: delimiters: token 4: got DELIM_COMMA, want DELIM_LBRACE\n" +
		"FAIL\trigrun.local/app/lexer"
	foreign, allForeign := FailuresOutsideOwnedTests(foreignOnly, owned)
	if !allForeign {
		t.Error("a failure in another task's package was charged to this task")
	}
	if len(foreign) != 1 || foreign[0] != "lexer_test.go" {
		t.Errorf("foreign = %v, want [lexer_test.go] so the message can name it", foreign)
	}

	// Its own failure still counts, even alongside somebody else's.
	mixed := foreignOnly + "\n--- FAIL: TestAstString (0.00s)\n    ast_test.go:14: String() gave \"\", want \"let x\""
	if _, allForeign = FailuresOutsideOwnedTests(mixed, owned); allForeign {
		t.Error("this task's own test failure was excused as pre-existing")
	}

	// And a failure in its independent spec file is very much its own.
	spec := "--- FAIL: TestAstSpec (0.00s)\n    ast_spec_test.go:9: Node.String() gave \"\", want \"let x = 1\""
	if _, allForeign = FailuresOutsideOwnedTests(spec, owned); allForeign {
		t.Error("an independent-spec failure was excused as another task's problem")
	}
}

// EVAL-7: a dependency that does not COMPILE must block downstream work.
//
// Recorded from a full run: T3's parser failed to compile. T4 through T7 were
// started anyway, each inherited a project that could not build, each tried to
// repair the upstream file, each was correctly refused, and each then burned
// three attempts failing at something it was never allowed to fix. Forty
// minutes and ~262k completion tokens, decided the moment T3 went red — while
// the system printed "this task's files are clean; the project does not build
// because of earlier work" nine times. Knowing and scheduling anyway is the
// defect.
func TestEval7_NonCompilingDependencyBlocksDownstream(t *testing.T) {
	no, yes := false, true
	downstream := []Task{{ID: "T5", Needs: []string{"T3"}}}

	// Did not compile: not usable.
	broken := map[string]TaskResult{
		"T3": {Task: Task{ID: "T3"}, Status: StatusUnverified, Compiled: &no},
	}
	ready, waiting := splitReadyTasks(downstream, broken)
	if len(ready) != 0 {
		t.Error("a task was scheduled against a dependency that does not build")
	}
	if len(waiting) != 1 {
		t.Fatal("the blocked task was dropped rather than reported")
	}
	if got := missingDeps(downstream[0], broken); len(got) != 1 || got[0] != "T3" {
		t.Errorf("missingDeps = %v, want [T3] so the message can name the cause", got)
	}

	// Unverified but COMPILING is still usable — the code exists and builds, it
	// simply did not clear review. Blocking on that would stall most runs.
	unreviewed := map[string]TaskResult{
		"T3": {Task: Task{ID: "T3"}, Status: StatusUnverified, Compiled: &yes},
	}
	if ready, _ = splitReadyTasks(downstream, unreviewed); len(ready) != 1 {
		t.Error("compiling-but-unverified work blocked downstream; that is too strict")
	}

	// No compile information at all (no toolchain) must not block either.
	unknown := map[string]TaskResult{
		"T3": {Task: Task{ID: "T3"}, Status: StatusVerified},
	}
	if ready, _ = splitReadyTasks(downstream, unknown); len(ready) != 1 {
		t.Error("a task with no compile result blocked downstream; absence of a gate is not a failure")
	}
}

// EVAL-8: the test author must be reachable without a dedicated tester role.
//
// RoleTester is optional and unset on every deployment that predates it. When
// writeSpecTests was factored out of independentTests the verifier fallback was
// left behind, so the author became unreachable and the strongest gate in the
// system quietly did nothing for an entire ten-task run — every task logging
// "no independent tests were produced" while selection fell back to compiling
// and line count. A gate that silently does not run is worse than one that
// fails, so this pins the fallback.
func TestEval8_TestAuthorFallsBackToTheVerifierEndpoint(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SkipCompileGate = true })

	// Deployment with no tester configured — the common case.
	reg := backend.NewRoleRegistry()
	if err := reg.Set(backend.RoleCoder, "http://coder.invalid", "c"); err != nil {
		t.Fatal(err)
	}
	if err := reg.Set(backend.RoleVerifier, "http://verifier.invalid", "v"); err != nil {
		t.Fatal(err)
	}
	if err := reg.Set(backend.RoleBreaker, "http://breaker.invalid", "b"); err != nil {
		t.Fatal(err)
	}
	h.runner.cfg.Roles = reg

	if _, err := h.runner.roleEndpoint(backend.RoleTester); err == nil {
		t.Fatal("fixture is wrong: a tester role is configured, so the fallback is not exercised")
	}
	ep, err := h.runner.roleEndpoint(backend.RoleVerifier)
	if err != nil {
		t.Fatalf("verifier endpoint missing: %v", err)
	}
	if ep.Model != "v" {
		t.Fatalf("verifier endpoint = %q, want the configured one", ep.Model)
	}
	// writeSpecTests must not give up just because RoleTester is absent. With
	// unreachable hosts it returns nil either way, so the property under test
	// is that it TRIED the verifier — asserted by the endpoint resolution above
	// plus the call not panicking on an unset tester.
	if got := h.runner.writeSpecTests(context.Background(), Task{ID: "T1"},
		"func F() int", "x", "x/x_spec_test.go", 1, "", "", nil); got != nil {
		t.Errorf("unreachable endpoints should yield no tests, got %d", len(got))
	}
}

// EVAL-9: a task must be told the interface of the code it depends on.
//
// Recorded from a ten-task run: parser.go, parser_expressions.go and
// parser_statements.go were three tasks in one package. Each compiled alone
// against its dependencies, so each referenced functions that did not exist
// yet, and all three failed — nine attempts, nothing built, while the
// self-contained lexer and AST tasks passed first time. The coder was never
// shown what upstream actually exposed; it had to guess, and a near-miss guess
// does not compile.
func TestEval9_CoderIsShownItsDependenciesInterface(t *testing.T) {
	upstream := TaskResult{
		Task: Task{
			ID: "T1", Title: "Implement Lexer",
			Provides: []string{"func New(src string) *Lexer", "func (l *Lexer) NextToken() Token"},
		},
		Files: []GeneratedFile{{Path: "lexer/lexer.go", Content: "package lexer\n\nfunc New(src string) *Lexer { return nil }\n"}},
	}
	unrelated := TaskResult{
		Task:  Task{ID: "T9", Title: "Unrelated", Provides: []string{"func Irrelevant() bool"}},
		Files: []GeneratedFile{{Path: "z/z.go", Content: "package z\n"}},
	}
	task := Task{
		ID: "T2", Title: "Implement Parser", Needs: []string{"T1"},
		Provides: []string{"func Parse(src string) (ast.Node, error)"},
		Criteria: []Criterion{{ID: "T2-AC1", Text: "parses let statements"}},
	}

	got := coderUser(task, "", []TaskResult{upstream, unrelated}, "", nil, nil, "", "", "", "", "", ModulePath)

	if !strings.Contains(got, "func (l *Lexer) NextToken() Token") {
		t.Errorf("the coder was not shown its dependency's interface:\n%s", got)
	}
	if !strings.Contains(got, "EXPOSE EXACTLY THIS INTERFACE") ||
		!strings.Contains(got, "func Parse(src string) (ast.Node, error)") {
		t.Errorf("the coder was not told the contract it owes:\n%s", got)
	}
	// Only declared dependencies: showing every finished task would bury the
	// relevant interface and reintroduce the ordering-dependence that the
	// dependency closure exists to remove.
	if strings.Contains(got, "func Irrelevant() bool") {
		t.Error("an undeclared task's interface leaked into the prompt")
	}
}

// With no declared dependencies the old sequential contract stands: show
// everything built so far rather than nothing.
func TestEval9b_NoDeclaredDepsStillShowsPriorWork(t *testing.T) {
	prior := []TaskResult{{
		Task:  Task{ID: "T1", Title: "Lexer", Provides: []string{"func New(src string) *Lexer"}},
		Files: []GeneratedFile{{Path: "lexer/lexer.go", Content: "package lexer\n"}},
	}}
	task := Task{ID: "T2", Title: "Parser", Criteria: []Criterion{{ID: "A", Text: "x"}}}

	got := coderUser(task, "", prior, "", nil, nil, "", "", "", "", "", ModulePath)
	if !strings.Contains(got, "func New(src string) *Lexer") {
		t.Errorf("prior work was hidden from a task that declared no dependencies:\n%s", got)
	}
}

// EVAL-10: tool-prefixed compiler diagnostics must still be recognised.
//
// `go vet` prefixes some errors with the tool name — on Windows literally
// "vet.exe: internal\ratelimit\limiter_spec_test.go:33:6: ...". An anchored
// pattern matched none of them, which silently disabled three mechanisms at
// once: discarding a spec file that would not compile, showing the coder the
// offending source, and refusing to blame a task for another's error. A task
// was failed for a test file the blind author had written wrong.
func TestEval10_ToolPrefixedCompilerErrorsAreRecognised(t *testing.T) {
	specPaths := []string{"internal/ratelimit/limiter_spec_test.go"}

	vetPrefixed := "# rigrun.local/app/internal/ratelimit\n" +
		`vet.exe: internal\ratelimit\limiter_spec_test.go:33:6: multiple-value typ.FieldByName("mu")`
	if !testFileFailedToCompile(vetPrefixed, specPaths) {
		t.Error("a vet.exe-prefixed error in the spec file was not recognised; the coder gets blamed for it")
	}

	// The plain form must keep working.
	plain := "internal/ratelimit/limiter_spec_test.go:33:6: undefined: Foo\nFAIL [build failed]"
	if !testFileFailedToCompile(plain, specPaths) {
		t.Error("an unprefixed spec-file error stopped being recognised")
	}

	// An error elsewhere is still the implementation's problem, prefix or not.
	elsewhere := `vet.exe: internal\ratelimit\limiter.go:12:2: undefined: helper`
	if testFileFailedToCompile(elsewhere, specPaths) {
		t.Error("an implementation error was excused as a spec-file problem")
	}

	// And a real assertion failure is still a real failure.
	realFail := "--- FAIL: TestLimiter (0.00s)\n    limiter_spec_test.go:9: Allow() = false, want true\nFAIL"
	if testFileFailedToCompile(realFail, specPaths) {
		t.Error("a genuine test failure was discarded as a broken spec file")
	}

	// Ownership attribution must see prefixed errors too.
	owned := map[string]bool{"internal/ratelimit/limiter.go": true}
	foreign, allForeign := ErrorsOutsideOwnedFiles(`vet.exe: other/pkg/thing.go:4:1: oops`, owned)
	if !allForeign || len(foreign) != 1 {
		t.Errorf("prefixed foreign error not attributed: foreign=%v all=%v", foreign, allForeign)
	}
}

// EVAL-11: a task sharing a package must see what its dependency ALREADY
// DECLARED, not merely the contract the architect wrote down.
//
// Measured: T3 defined parseStatement, the architect's "provides" for T3 did
// not mention it, T4 could not see it and declared it again —
// "method Parser.parseStatement already declared at parser_expressions.go:52".
// Three identical attempts, and the four tasks downstream were never attempted.
// When two tasks share a package the thing that breaks is not a missing
// contract, it is a collision with code the coder did not know existed.
func TestEval11_CoderSeesRealDeclarationsNotJustProvides(t *testing.T) {
	upstream := TaskResult{
		Task: Task{
			ID: "T3", Title: "Parser expressions",
			// Contract names only the headline entry point...
			Provides: []string{"func (p *Parser) ParseExpression() ast.Node"},
		},
		// ...while the code also defines a helper the next task will collide with.
		Files: []GeneratedFile{{Path: "parser/parser_expressions.go", Content: `package parser

func (p *Parser) ParseExpression() ast.Node { return nil }

func (p *Parser) parseStatement() ast.Node { return nil }
`}},
	}
	task := Task{
		ID: "T4", Title: "Parser statements", Needs: []string{"T3"},
		Criteria: []Criterion{{ID: "T4-AC1", Text: "parses let statements"}},
	}

	got := coderUser(task, "", []TaskResult{upstream}, "", nil, nil, "", "", "", "", "", ModulePath)

	if !strings.Contains(got, "parseStatement") {
		t.Errorf("the coder cannot see the method it is about to redeclare:\n%s", got)
	}
	if !strings.Contains(got, "ParseExpression") {
		t.Errorf("the declared contract was dropped:\n%s", got)
	}
	if !strings.Contains(got, "NEVER declare them again") {
		t.Errorf("nothing warns against redeclaration:\n%s", got)
	}
}

// EVAL-12: the blind test author must know its dependencies' real type names.
//
// It sees only its own task's API surface, so it invented one — "undefined:
// ast.ExpressionStatement" — and the spec file failed to compile. That
// discards the check, so the strongest gate in the system simply did not run,
// on three separate tasks of one run.
func TestEval12_TestAuthorIsGivenDependencyTypes(t *testing.T) {
	deps := "  // from T2 (AST)\n  type ExpressionStatement struct\n  type LetStatement struct\n"
	got := testerUser(
		Task{ID: "T3", Title: "Parser", Criteria: []Criterion{{ID: "A", Text: "parses"}}},
		"func (p *Parser) Parse() ast.Node", "parser", "parser/parser_spec_test.go", deps,
		"  func (p *Parser) Parse() ast.Node\n", nil, ModulePath)

	if !strings.Contains(got, "ExpressionStatement") {
		t.Errorf("the author was not shown the types it must reference:\n%s", got)
	}
	if !strings.Contains(got, "do not invent others") {
		t.Errorf("nothing tells the author to stop inventing names:\n%s", got)
	}
	// Its own surface must still be there — that is what it writes against.
	if !strings.Contains(got, "func (p *Parser) Parse() ast.Node") {
		t.Errorf("the task's own API surface was lost:\n%s", got)
	}
}

// EVAL-13: an unusable verdict must be retried, and must never mark a task
// FAILED when its code compiles.
//
// Measured: T1 compiled and passed its blind specification tests, the verifier
// returned a verdict omitting both criteria, the coverage check correctly
// rejected it — and the task was marked FAILED on the first attempt with no
// retry. Being "failed" rather than "unverified", it then blocked all three
// downstream tasks. One malformed response ended a four-task run in four
// minutes. The breaker had a retry for exactly this; the verifier did not.
func TestEval13_UnusableVerdictIsRetriedThenUnverified(t *testing.T) {
	// First verdict omits a criterion; the second is well formed.
	t.Run("retry recovers", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { c.SkipCompileGate = true; c.SkipTests = true })
		h.architect.replies = []string{onePlanTask}
		h.coder.replies = []string{"internal/x.go\n```go\npackage x\n```"}
		h.verifier.replies = []string{`{"criteria":[],"summary":"oops"}`, passVerdict}
		h.breaker.replies = []string{cleanBreaker}

		res, err := h.runner.Run(context.Background(), "g", "")
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
		if got := res.Results[0].Status; got != StatusVerified {
			t.Errorf("status = %q, want verified — the retry produced a usable verdict", got)
		}
		if h.verifier.callCount() != 2 {
			t.Errorf("verifier called %d times, want 2", h.verifier.callCount())
		}
	})

	// Two bad verdicts: unverified, NOT failed, so downstream is not blocked.
	t.Run("two failures leave it unverified", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { c.SkipCompileGate = true; c.SkipTests = true })
		h.architect.replies = []string{onePlanTask}
		h.coder.replies = []string{"internal/x.go\n```go\npackage x\n```"}
		h.verifier.replies = []string{`{"criteria":[],"summary":"no"}`, `{"criteria":[],"summary":"no"}`}
		h.breaker.replies = []string{cleanBreaker}

		res, err := h.runner.Run(context.Background(), "g", "")
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
		got := res.Results[0].Status
		if got == StatusFailed {
			t.Error("a reviewer that could not format an answer marked the task FAILED, blocking everything downstream")
		}
		if got != StatusUnverified {
			t.Errorf("status = %q, want unverified — nothing reviewed this code, but it exists", got)
		}
		if res.Verified() {
			t.Error("a run with no usable verdict reported itself verified")
		}
	})
}

// EVAL-14: the blind test author sees FACTS, never the architect's contract.
//
// "provides" is aspirational until someone implements it — right for the coder,
// which is obliged to fulfil it, and wrong for the author, which can only call
// what exists. Measured: given both, the author wrote tests against Schema, Eq
// and table.Query — every one named in "provides", none present in the code —
// and the spec file failed to compile on three tasks of a single run. Each
// failure discards the check, so the strongest gate did not run at all.
func TestEval14_TestAuthorSeesFactsNotAspirations(t *testing.T) {
	upstream := TaskResult{
		Task: Task{
			ID: "T1", Title: "Types",
			// Declared but never written:
			Provides: []string{"type Schema struct", "func Eq(field string, v any) Predicate"},
		},
		Files: []GeneratedFile{{Path: "engine/types.go", Content: `package engine

type Record map[string]any

func NewTable(name string) *Table { return nil }
`}},
	}
	task := Task{ID: "T2", Title: "Predicates", Needs: []string{"T1"},
		Criteria: []Criterion{{ID: "A", Text: "filters records"}}}

	facts := dependencyFacts(task, []TaskResult{upstream})
	if strings.Contains(facts, "Schema") || strings.Contains(facts, "func Eq(") {
		t.Errorf("unimplemented contract leaked to the test author:\n%s", facts)
	}
	if !strings.Contains(facts, "func NewTable(name string) *Table") {
		t.Errorf("real declarations missing from the facts:\n%s", facts)
	}

	// The CODER still gets the contract — it is what it must implement.
	coder := coderUser(task, "", []TaskResult{upstream}, "", nil, nil, "", "", "", "", "", ModulePath)
	if !strings.Contains(coder, "Schema") {
		t.Errorf("the coder lost the declared contract:\n%s", coder)
	}
}

// EVAL-15: a task the blind tests never judged must not wear the tested badge.
//
// Across the thirteen-run series the specification file failed to compile on
// roughly half of all tasks. Every one of those was discarded — correctly, it
// is not the implementation's fault — and the task then went on to finish
// VERIFIED on the compiler plus two model opinions. That is the same chain
// EVAL-1 records passing a parser in which every let-statement was broken.
//
// So the run result has to carry which gates actually ran, and the one state
// that must never be inferred is "the tests did not fail" meaning "the tests
// passed". A skipped gate reports nothing, not success.
func TestEval15_UnrunSpecTestsAreNotAPass(t *testing.T) {
	h := newHarness(t, nil)
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\nfunc F() error { return nil }\n```"}
	// The author says something unusable, so no tests exist to run. This is by
	// far the most common way the gate goes quiet in practice.
	h.tester.replies = []string{"I would test this by considering the criteria."}
	h.verifier.replies = []string{`{"criteria":[{"id":"T1-AC1","met":true,"why":"it does"}],"summary":"ok"}`}
	h.breaker.replies = []string{cleanBreaker}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	got := res.Results[0]
	if got.SpecTested != nil {
		t.Errorf("SpecTested = %v, want nil — no test was ever executed against this code", *got.SpecTested)
	}

	// And the wire form must omit it rather than send false: a consumer reading
	// JSON cannot tell "did not run" from "ran and failed" once it is present.
	raw, err := json.Marshal(got)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if strings.Contains(string(raw), "spec_tested") {
		t.Errorf("an unjudged task serialised a spec_tested claim:\n%s", raw)
	}
}

// The other half of EVAL-15: when the tests DO run, the field must say so.
// Without this the assertion above passes for a build that never sets the
// field at all, which is exactly the bug it is meant to prevent.
func TestEval15_ExecutedSpecTestsAreRecorded(t *testing.T) {
	// P4-31: measured at 68s. See slowtest_test.go.
	realToolchainTest(t, 68*time.Second)
	h := newHarness(t, nil)
	ws := NewWorkspace()
	ws.Apply([]GeneratedFile{
		{Path: "go.mod", Content: "module rigrun.local/app\n\ngo 1.21\n"},
		{Path: "calc/calc.go", Content: "package calc\n\nfunc Add(a, b int) int { return a + b }\n"},
	})
	spec := []GeneratedFile{{Path: "calc/calc_spec_test.go", Content: `package calc

import "testing"

func TestAddSpec(t *testing.T) {
	if Add(2, 2) != 4 {
		t.Fatal("Add is wrong")
	}
}
`}}
	task := Task{ID: "T1", Title: "Add"}

	failure, tested := h.runner.runSpecTests(context.Background(), task, ws, spec, 1,
		[]string{"calc/calc_spec_test.go"})
	if failure != "" {
		t.Fatalf("passing spec tests reported a failure: %s", failure)
	}
	if tested == nil {
		t.Fatal("tests ran and passed, but the result claims nothing was executed")
	}
	if !*tested {
		t.Fatal("passing tests recorded as a failure")
	}
}

// EVAL-16: a task whose entire deliverable is tests must be refused.
//
// Run 1 of the series lost a task to this and the architect prompt gained a
// rule forbidding it. The rule did not hold: on a later two-task goal the
// architect produced T1 internal/retry/retry.go and T2 internal/retry/
// retry_test.go, with the tests owned by a task that writes no code.
//
// Prose in a prompt is a request. This is a plan the runner cannot verify —
// the blind test author derives its work from the task's own API surface, and
// a task with no implementation has none — so it is checked mechanically and
// handed back for one correction.
func TestEval16_TestOnlyTaskRejected(t *testing.T) {
	plan := Plan{Goal: "retry", Tasks: []Task{
		{ID: "T1", Title: "Retry", Files: []string{"internal/retry/retry.go"},
			Criteria: []Criterion{{ID: "T1-AC1", Text: "retries on error"}}},
		{ID: "T2", Title: "Tests", Needs: []string{"T1"}, Files: []string{"internal/retry/retry_test.go"},
			Criteria: []Criterion{{ID: "T2-AC1", Text: "covers the backoff schedule"}}},
	}}
	err := ValidatePlan(plan)
	if err == nil {
		t.Fatal("a task delivering only tests was accepted")
	}
	if !strings.Contains(err.Error(), "T2") || !strings.Contains(err.Error(), "retry_test.go") {
		t.Errorf("the rejection does not say which task or which file, so the correction pass has nothing to act on: %v", err)
	}

	// A task that ships tests ALONGSIDE its code is the shape we want, and must
	// not be caught by the same check.
	plan.Tasks = []Task{{ID: "T1", Title: "Retry",
		Files:    []string{"internal/retry/retry.go", "internal/retry/retry_test.go"},
		Criteria: []Criterion{{ID: "T1-AC1", Text: "retries on error"}}}}
	if err := ValidatePlan(plan); err != nil {
		t.Errorf("code-plus-tests in one task was rejected: %v", err)
	}
}

// EVAL-17: the specification tests must be compiled against the code they test.
//
// This is the root cause of the spec-file failure rate the whole thirteen-run
// series treated as a model problem. The validation probe was seeded with prior
// tasks only, so the reference candidate's own package was absent and every
// test calling this task's API failed with "undefined: X". Nine of them on one
// eight-task run — undefined: NewLexer, undefined: Program, undefined: Object —
// each naming a symbol the delivered code plainly declares.
//
// The tests were correct. They were discarded anyway, which silently disabled
// the only gate that executes anything, and the tasks went on to report
// verified on the compiler plus two model opinions.
//
// Asserted on the handoff rather than on a compiler run, because the defect was
// never in the compile step: it was in what got handed to it.
func TestEval17_SpecTestsSeeTheCodeTheyTest(t *testing.T) {
	ref := []GeneratedFile{{Path: "lang/lexer.go", Content: `package lang

type Lexer struct{}

func NewLexer(input string) *Lexer { return &Lexer{} }
`}}
	cands := []Candidate{{Files: ref}}
	task := Task{ID: "T1", Title: "Lexer", Provides: []string{"func NewLexer(input string) *Lexer"},
		Criteria: []Criterion{{ID: "T1-AC1", Text: "tokenises input"}}}

	r := &Runner{cfg: Config{SkipCompileGate: true}.withDefaults()}
	var handed []GeneratedFile
	r.gradeCandidates(context.Background(), task, nil, cands,
		func(impl []GeneratedFile, api, pkg, path, callables string, taken []string) []GeneratedFile {
			handed = impl
			return nil
		})

	if len(handed) == 0 {
		t.Fatal("the reference implementation was not handed to the spec-test writer, so its tests are validated against a workspace with no package under test")
	}
	var found bool
	for _, f := range handed {
		if f.Path == "lang/lexer.go" && strings.Contains(f.Content, "func NewLexer") {
			found = true
		}
	}
	if !found {
		t.Errorf("the implementation under test is missing from the handoff: %+v", handed)
	}
}

// The other half of EVAL-17: a probe missing the code under test must say so
// rather than blame the tests.
//
// The handoff assertion above guards the plumbing. This guards the outcome, so
// that any future caller which builds the workspace wrong is reported as a
// harness error instead of silently costing the run its strongest gate.
func TestEval17_MissingPackageIsAHarnessErrorNotABadTest(t *testing.T) {
	empty := NewWorkspace()
	if probeHasPackageUnderTest(empty, "lang/lexer_spec_test.go") {
		t.Error("an empty workspace was accepted as containing the package under test")
	}

	ws := NewWorkspace()
	ws.Apply([]GeneratedFile{{Path: "lang/lexer.go", Content: "package lang\n"}})
	if !probeHasPackageUnderTest(ws, "lang/lexer_spec_test.go") {
		t.Error("the implementation is present and was not recognised")
	}

	// A file in a DIFFERENT package does not count — that is exactly the state
	// the candidate path was in, with prior tasks seeded and this one absent.
	other := NewWorkspace()
	other.Apply([]GeneratedFile{{Path: "ast/ast.go", Content: "package ast\n"}})
	if probeHasPackageUnderTest(other, "lang/lexer_spec_test.go") {
		t.Error("a prior task's package was mistaken for the one under test")
	}

	// Nor do the tests themselves.
	onlyTests := NewWorkspace()
	onlyTests.Apply([]GeneratedFile{{Path: "lang/lexer_spec_test.go", Content: "package lang\n"}})
	if probeHasPackageUnderTest(onlyTests, "lang/lexer_spec_test.go") {
		t.Error("a test file was counted as the implementation it is meant to exercise")
	}
}

// EVAL-18: a run whose assembled project fails its own tests is not verified.
//
// Every task-level gate judges a task against the project as it stood when that
// task ran, and is structurally unable to see the failure that matters most at
// the end. T1 is verified; two waves later T6 changes a shared type and T1's
// tests go red. T1 already finished, its badge is already green, and nothing
// looks at it again — so the run reports 5/8 verified over a project that does
// not build its own test suite.
//
// The task results stay as they were: each WAS verified when it ran, and
// rewriting history would make the trace lie in the other direction. What must
// change is the run-level claim.
func TestEval18_RedProjectSuiteSinksTheRun(t *testing.T) {
	verified := []TaskResult{
		{Task: Task{ID: "T1"}, Status: StatusVerified},
		{Task: Task{ID: "T2"}, Status: StatusVerified},
	}

	green := RunResult{Results: verified, Suite: &SuiteState{Ran: true, OK: true}}
	if !green.Verified() {
		t.Error("every task verified and the project passes its tests, yet the run is not verified")
	}

	red := RunResult{Results: verified, Suite: &SuiteState{Ran: true, OK: false}}
	if red.Verified() {
		t.Error("the assembled project fails its own tests and the run still reports verified")
	}

	// A suite that could not run says nothing. It must not sink the run either —
	// that would make an absent toolchain look like a defect in the code.
	unknown := RunResult{Results: verified, Suite: &SuiteState{Ran: false}}
	if !unknown.Verified() {
		t.Error("a suite that never ran was treated as a failure")
	}
	none := RunResult{Results: verified}
	if !none.Verified() {
		t.Error("a run with no suite observation was treated as a failure")
	}
}

// EVAL-19: a standing failure is not reported as a regression.
//
// The project is tested after every wave, so a package that went red in wave one
// is red in every observation after it. Calling each of those a fresh regression
// buries the one report that means something under four that do not — and the
// word has to keep meaning "this worked before", or nobody will act on it.
func TestEval19_OnlyNewFailuresAreRegressions(t *testing.T) {
	w := newSuiteWatch()

	// Wave 1: lexer_test.go is already failing. Nothing regressed — there is no
	// earlier observation for it to have been green in.
	first := w.observe(TestGate{Ran: true, OK: false,
		Output: "--- FAIL: TestLex\n    lexer_test.go:12: bad token\nFAIL"})
	if len(first) != 0 {
		t.Errorf("the first observation reported regressions: %v", first)
	}

	// Wave 2: same failure, still standing.
	second := w.observe(TestGate{Ran: true, OK: false,
		Output: "--- FAIL: TestLex\n    lexer_test.go:12: bad token\nFAIL"})
	if len(second) != 0 {
		t.Errorf("a standing failure was reported as new: %v", second)
	}

	// Wave 3: a task lands and breaks something that was passing.
	third := w.observe(TestGate{Ran: true, OK: false,
		Output: "--- FAIL: TestLex\n    lexer_test.go:12: bad token\n" +
			"--- FAIL: TestParse\n    parser_test.go:40: nil node\nFAIL"})
	if len(third) != 1 || third[0] != "parser_test.go" {
		t.Errorf("the new failure was not identified as the regression: %v", third)
	}

	// A wave the toolchain could not judge must not erase what we knew.
	w.observe(TestGate{Ran: false, Skipped: "no toolchain"})
	if !w.failing["parser_test.go"] {
		t.Error("an unrunnable suite discarded the known failure set, so the next real run would report it as new")
	}
	if st := w.state(); st.Ran || st.OK {
		t.Error("a suite that could not run was recorded as having run")
	}
}

// EVAL-20: a writer must see its dependencies' dependencies.
//
// This is the class of failure that was HIDDEN behind the workspace defect in
// EVAL-17. With the probe fixed, the remaining spec-file failures could finally
// be read for what they were, and they were all one shape: an author inventing
// the members of a package two edges away.
//
// Measured on a seven-task interpreter — T6 depends on T4 and T5, and builds
// ast values that come from T2. The failures were "unknown field Value in
// struct literal of type ast.Identifier" (four times) and "obj.Inspect
// undefined". The compiler that judged the file had the ast package in front of
// it. The writer did not, because only DIRECT edges were shown.
func TestEval20_TransitiveDependenciesAreVisible(t *testing.T) {
	prior := []TaskResult{
		{Task: Task{ID: "T2", Title: "AST"}, Files: []GeneratedFile{{Path: "ast/ast.go", Content: `package ast

type Identifier struct {
	Name string
}
`}}},
		{Task: Task{ID: "T4", Title: "Parser", Needs: []string{"T2"}},
			Files: []GeneratedFile{{Path: "parser/parser.go", Content: `package parser

func Parse(src string) error { return nil }
`}}},
	}
	// T6 names only T4. The ast package is two edges away and it constructs
	// values from it regardless.
	task := Task{ID: "T6", Title: "Evaluator", Needs: []string{"T4"},
		Criteria: []Criterion{{ID: "T6-AC1", Text: "evaluates identifiers"}}}

	facts := dependencyFacts(task, prior)
	if !strings.Contains(facts, "Identifier") || !strings.Contains(facts, "Name string") {
		t.Errorf("the test author cannot see the type it must construct, so it will invent the field names:\n%s", facts)
	}

	// The coder has the same problem and the same fix.
	iface := dependencyInterfaces(task, prior)
	if !strings.Contains(iface, "Identifier") {
		t.Errorf("the coder cannot see a package its own code will import:\n%s", iface)
	}

	// A task with NO declared dependencies still sees everything — that is the
	// sequential contract and narrowing it would be a regression.
	loose := Task{ID: "T9", Title: "CLI"}
	if !strings.Contains(dependencyFacts(loose, prior), "Identifier") {
		t.Error("a task declaring no dependencies stopped seeing prior work")
	}
}

// EVAL-21: the independent author must not redeclare a name the package holds.
//
// The coder wrote TestEvalStringLen. The specification author, blind to it and
// working from the same criterion, chose the same obvious name. Both files land
// in one package and one namespace, so the spec file was discarded as broken —
// "TestEvalStringLen redeclared in this block" — and the strongest gate did not
// run on that task.
//
// Neither author was wrong. Only one of them was in a position to know, and it
// was not told. What it gets is IDENTIFIERS ONLY: enough to avoid the collision,
// nothing about how the code was tested, because that blindness is the whole
// reason the gate is worth anything.
func TestEval21_TestAuthorAvoidsNameCollisions(t *testing.T) {
	files := []GeneratedFile{
		{Path: "eval/builtins.go", Content: "package eval\n\nfunc Len(s string) int { return len(s) }\n"},
		{Path: "eval/builtins_test.go", Content: `package eval

import "testing"

func TestEvalStringLen(t *testing.T) {
	if Len("abc") != 3 {
		t.Fatal("secret reasoning about the implementation")
	}
}

func mkEnv() int { return 0 }
`},
	}

	taken := TakenNames(files)
	joined := strings.Join(taken, ",")
	if !strings.Contains(joined, "TestEvalStringLen") {
		t.Errorf("the taken test name was not reported: %v", taken)
	}
	if !strings.Contains(joined, "mkEnv") {
		t.Errorf("a helper shares the same namespace and was not reported: %v", taken)
	}
	// Names, never bodies. A leak here would hand the author the assumptions it
	// exists to be independent of.
	if strings.Contains(joined, "secret reasoning") || strings.Contains(joined, "Len(") {
		t.Errorf("test bodies leaked to the independent author: %v", taken)
	}
	// The implementation file is not the shared namespace at issue and its
	// declarations are already in the API surface.
	for _, n := range taken {
		if n == "Len" {
			t.Errorf("an implementation name was reported as a taken test name: %v", taken)
		}
	}

	prompt := testerUser(Task{ID: "T7", Title: "Builtins",
		Criteria: []Criterion{{ID: "A", Text: "len works"}}},
		"func Len(s string) int", "eval", "eval/builtins_spec_test.go", "", "", taken, ModulePath)
	if !strings.Contains(prompt, "TestEvalStringLen") {
		t.Errorf("the author was not told which names are spoken for:\n%s", prompt)
	}
}

// EVAL-22: an existing-repo build may write only what the plan assigned.
//
// The whole risk of pointing a build at a real project. The workspace applies
// WHOLE files, so a coder that decides to tidy an unrelated file has not made a
// bad edit to it — it has replaced it, and nothing in the run is tracking that
// file, reviewing it, or able to tell the user it changed.
//
// The rule is therefore the same one that already protects earlier tasks' work,
// extended to the repository: every repository file is protected EXCEPT the
// paths the plan assigned, because changing those is the entire point.
func TestEval22_RepoFilesOutsideThePlanAreProtected(t *testing.T) {
	base := &Baseline{
		Root:   "/repo",
		byPath: map[string]string{},
		Files: []GeneratedFile{
			{Path: "internal/api/router.go", Content: "package api\n"},
			{Path: "internal/auth/token.go", Content: "package auth\n"},
			{Path: "cmd/server/main.go", Content: "package main\n"},
		},
	}
	for _, f := range base.Files {
		base.byPath[f.Path] = f.Content
	}
	plan := Plan{Goal: "rate limit the API", Tasks: []Task{
		{ID: "T1", Title: "Limiter", Files: []string{"internal/api/limiter.go"},
			Criteria: []Criterion{{ID: "A", Text: "limits"}}},
		{ID: "T2", Title: "Wire it", Files: []string{"internal/api/router.go"},
			Criteria: []Criterion{{ID: "B", Text: "router uses the limiter"}}},
	}}

	protected := ProtectedRepoPaths(base, plan)
	if _, ok := protected["internal/api/router.go"]; ok {
		t.Error("the plan assigned router.go and it was protected anyway, so the build cannot change anything")
	}
	if _, ok := protected["internal/auth/token.go"]; !ok {
		t.Error("an unassigned repository file was left writable")
	}
	if _, ok := protected["cmd/server/main.go"]; !ok {
		t.Error("an unassigned repository file was left writable")
	}

	// And the rule has to actually stop a write, not merely describe one.
	allowed, rejected := SplitProtectedWrites([]GeneratedFile{
		{Path: "internal/api/router.go", Content: "package api // edited"},
		{Path: "internal/auth/token.go", Content: "package auth // helpfully rewritten"},
	}, protected, "T2")
	if len(allowed) != 1 || allowed[0].Path != "internal/api/router.go" {
		t.Errorf("the assigned file was not writable: %+v", allowed)
	}
	if rejected["internal/auth/token.go"] == "" {
		t.Error("a write to an unrelated repository file was allowed through")
	}
}

// EVAL-23: a coder editing an existing file must be shown that file.
//
// The workspace applies whole files. A coder asked to add a method to a file it
// has never seen will emit a file containing that method and nothing else, and
// the result compiles more often than it should — most of a package's symbols
// are not referenced by the rest of the project, so deleting them is silent.
//
// A summary is not a substitute. Signatures are enough to CALL a file and
// nowhere near enough to EDIT one: imports, unexported helpers, build tags and
// comments all have to survive, and none of them are in an API surface.
func TestEval23_CoderSeesTheFileItIsEditing(t *testing.T) {
	base := &Baseline{Root: "/repo", byPath: map[string]string{}}
	existing := "package api\n\nimport \"net/http\"\n\n// rateKey is the header we key limits on.\nconst rateKey = \"X-Client\"\n\nfunc Route(w http.ResponseWriter, r *http.Request) {}\n"
	base.Files = []GeneratedFile{{Path: "internal/api/router.go", Content: existing}}
	base.byPath["internal/api/router.go"] = existing

	task := Task{ID: "T2", Title: "Wire the limiter",
		Files:    []string{"internal/api/router.go", "internal/api/limiter.go"},
		Criteria: []Criterion{{ID: "B", Text: "router uses the limiter"}}}

	src := existingSources(base, task)
	if !strings.Contains(src, "rateKey") || !strings.Contains(src, "net/http") {
		t.Errorf("the current file was not shown in full:\n%s", src)
	}
	// limiter.go does not exist yet. Presenting an empty section for it would
	// tell the coder a file exists when it does not.
	if strings.Contains(src, "limiter.go") {
		t.Errorf("a file that does not exist was presented as existing:\n%s", src)
	}

	prompt := coderUser(task, "", nil, "", nil, nil, "", "", "", src, "", ModulePath)
	if !strings.Contains(prompt, "rateKey") {
		t.Errorf("the coder was not shown the file it is editing:\n%s", prompt)
	}
	if !strings.Contains(prompt, "DELETED") {
		t.Errorf("the coder was not warned that omitting a line removes it:\n%s", prompt)
	}

	// With no repository there is nothing to show, and the greenfield prompt
	// must not grow a section about editing files that do not exist.
	if got := existingSources(nil, task); got != "" {
		t.Errorf("a greenfield build produced an existing-file section: %q", got)
	}
}

// EVAL-24: the repository load must be bounded, and honest about it.
//
// Two failures, opposite directions. Reading a monorepo without limits ends the
// build in an out-of-memory crash. Truncating one silently is worse: the
// architect plans against a project it believes it has seen all of, assigns no
// task to the half it never saw, and every signal in the run stays green.
func TestEval24_BaselineIsBoundedAndSaysWhatItSkipped(t *testing.T) {
	dir := t.TempDir()
	write := func(rel, content string) {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("main.go", "package main\n")
	write("node_modules/left-pad/index.js", "module.exports = 1\n")
	write("assets/logo.png", string([]byte{0x00, 0x01, uint8(0x62), 0x00}))
	write("huge.txt", strings.Repeat("x", 4096))

	b, err := LoadBaseline(dir, BaselineLimits{MaxFileBytes: 1024, MaxTotalBytes: 1 << 20})
	if err != nil {
		t.Fatalf("LoadBaseline: %v", err)
	}

	got := map[string]bool{}
	for _, f := range b.Files {
		got[f.Path] = true
	}
	if !got["main.go"] {
		t.Error("the source file was not read")
	}
	if got["node_modules/left-pad/index.js"] {
		t.Error("node_modules was read into the build")
	}
	if got["assets/logo.png"] {
		t.Error("a binary was read as source")
	}
	if got["huge.txt"] {
		t.Error("a file over the per-file limit was read")
	}

	omitted := strings.Join(b.Omitted, "\n")
	if !strings.Contains(omitted, "huge.txt") {
		t.Errorf("the skipped file was not reported, so nothing tells the user it is missing:\n%s", omitted)
	}
	if !strings.Contains(omitted, "logo.png") {
		t.Errorf("the skipped binary was not reported:\n%s", omitted)
	}
}

// EVAL-25: a repository build must keep the repository's own module.
//
// The toolchain writes a go.mod before it builds, and it used to write ours
// unconditionally — right for a generated project, catastrophic for a real one.
// The user's go.mod is where their require directives live, so replacing it
// does not produce a build failure anyone can read: it produces a project where
// every third-party import is suddenly unresolvable, in a run the user started
// by asking for one small change.
func TestEval25_RepositoryModuleSurvives(t *testing.T) {
	repoGoMod := "module example.com/notes\n\ngo 1.21\n\nrequire github.com/x/y v1.2.3\n"
	base := &Baseline{Root: "/repo", byPath: map[string]string{}}
	base.Files = []GeneratedFile{{Path: "go.mod", Content: repoGoMod}}
	base.byPath["go.mod"] = repoGoMod

	if got := ModuleOf(base.Files); got != "example.com/notes" {
		t.Fatalf("module read as %q, want example.com/notes", got)
	}

	r := &Runner{cfg: Config{Baseline: base}.withDefaults()}
	if got := r.modulePath(); got != "example.com/notes" {
		t.Errorf("the run would build under %q, not the repository's own module", got)
	}

	// A greenfield run still builds under ours, whatever a model may have
	// written into the tree.
	plain := &Runner{cfg: Config{}.withDefaults()}
	if got := plain.modulePath(); got != ModulePath {
		t.Errorf("greenfield module = %q, want %q", got, ModulePath)
	}

	// And the coder is told the real one, because it writes the imports.
	prompt := coderUser(Task{ID: "T1", Title: "x", Criteria: []Criterion{{ID: "A", Text: "y"}}},
		"", nil, "", nil, nil, "", "", "", "", "", "example.com/notes")
	if !strings.Contains(prompt, "example.com/notes/internal/store") {
		t.Errorf("the coder was given the wrong module to import against:\n%s", prompt)
	}
	if strings.Contains(prompt, ModulePath) {
		t.Errorf("the generated module leaked into a repository build:\n%s", prompt)
	}
}

// EVAL-26: a retry that produces nothing must not discard a finished attempt.
//
// Recorded from a live run. A lexer task's attempt 2 compiled, passed the tests
// written blind against its specification, and met 3 of 3 criteria. One
// high-severity breaker finding sent it round again. Attempt 3 came back as
// prose with no file in it, and the task ended UNVERIFIED with "the coder never
// produced a parseable file".
//
// Working, reviewed code, thrown away by a retry that produced nothing at all —
// and the run's verified count paid for it. The loop exists to IMPROVE on a
// previous try; when it does not, the previous try is still what the task
// achieved.
func TestEval26_TaskEndsOnItsBestAttempt(t *testing.T) {
	yes, no := true, false
	finished := attemptOutcome{
		n: 2, parsed: true, compiled: true, specPassed: true, criteria: 3, total: 3,
		files:         []GeneratedFile{{Path: "lang/lexer.go", Content: "package lang\n\nfunc NewLexer(s string) *Lexer { return nil }\n"}},
		compiledKnown: &yes, specKnown: &yes,
		err: "1 high-severity finding(s) survived review",
	}
	barren := attemptOutcome{n: 3, err: "the coder never produced a parseable file"}

	if got := betterAttempt(finished, barren); got.n != 2 {
		t.Fatalf("the empty retry outranked a compiling, tested, fully-met attempt (kept %d)", got.n)
	}

	r := &Runner{cfg: Config{}.withDefaults()}
	// The result as the loop would leave it: attempt 3 wrote nothing, so the
	// three-state badges are unset and the error is attempt 3's.
	result := TaskResult{Task: Task{ID: "T1", Title: "Lexer"}, Status: StatusUnverified}
	out := r.concludeTask(result, finished, barren, "the coder never produced a parseable file")

	if len(out.Files) != 1 || out.Files[0].Path != "lang/lexer.go" {
		t.Errorf("the working code was not restored: %+v", out.Files)
	}
	if out.Compiled == nil || !*out.Compiled {
		t.Error("the restored attempt lost its compiled badge, so it reads weaker than it was")
	}
	if out.SpecTested == nil || !*out.SpecTested {
		t.Error("the restored attempt lost its tested badge — the strongest claim it had")
	}
	if !strings.Contains(out.Err, "high-severity") {
		t.Errorf("the reported reason is the empty retry's, not the real one: %q", out.Err)
	}

	// The ordinary case is unchanged: when the LAST attempt is the best one,
	// nothing is restored and nothing is renamed.
	weaker := attemptOutcome{n: 2, parsed: true, compiledKnown: &no,
		files: []GeneratedFile{{Path: "lang/lexer.go", Content: "package lang\n"}}}
	stronger := attemptOutcome{n: 3, parsed: true, compiled: true, criteria: 2, total: 3,
		compiledKnown: &yes,
		files:         []GeneratedFile{{Path: "lang/lexer.go", Content: "package lang // better\n"}}}
	plain := r.concludeTask(TaskResult{Task: Task{ID: "T1"}, Status: StatusUnverified,
		Files: stronger.files}, betterAttempt(weaker, stronger), stronger, "2 of 3 criteria not met")
	if len(plain.Files) != 1 || !strings.Contains(plain.Files[0].Content, "better") {
		t.Errorf("the last and best attempt was replaced by an earlier, weaker one: %+v", plain.Files)
	}
	if plain.Err != "2 of 3 criteria not met" {
		t.Errorf("the reason was rewritten on the ordinary path: %q", plain.Err)
	}

	// Execution outranks opinion: 3/3 from a model that read the code loses to
	// tests that ran and passed against code it never saw.
	opinion := attemptOutcome{n: 1, parsed: true, compiled: true, criteria: 3, total: 3}
	executed := attemptOutcome{n: 2, parsed: true, compiled: true, specPassed: true, criteria: 1, total: 3}
	if got := betterAttempt(opinion, executed); got.n != 2 {
		t.Error("a criterion count outranked tests that actually ran")
	}
}

// EVAL-27: a breaker finding is a claim until execution says otherwise.
//
// The breaker is the only gate with nothing mechanical behind it, and it is the
// one that sent a finished lexer — compiled, blind tests passed, 3 of 3 criteria
// met — round again on an assertion nobody checked. It does not report a
// feeling though: it reports an input, an expected result and an actual one,
// which is an executable claim.
//
// So the claim is executed, and the three outcomes must stay distinct. Merging
// "did not reproduce" into "reproduced" wastes attempts on imaginary defects;
// merging "could not be tested" into "did not reproduce" silently deletes a
// gate.
func TestEval27_AttackFindingsAreExecutedNotBelieved(t *testing.T) {
	claim := Attack{Input: "let x = 1", Expected: "a LetStatement", Actual: "an error", Severity: "high"}

	// Reproduced: the finding survives AND carries the failing output, because
	// a failing test is a better instruction to the coder than the prose that
	// predicted it.
	reproduced := AttackVerdict{Attack: claim, Checked: true, Reproduced: true,
		Output: "--- FAIL: TestClaim\n    lexer_attack_test.go:12: Parse returned error\n"}
	if !reproduced.Checked || !reproduced.Reproduced {
		t.Fatal("verdict shape wrong")
	}

	// Refuted: ran on exactly the named input, code did the expected thing.
	refuted := AttackVerdict{Attack: claim, Checked: true}
	if refuted.Reproduced {
		t.Fatal("verdict shape wrong")
	}

	// Unchecked: no test could be produced. NOT the same as refuted.
	unchecked := AttackVerdict{Attack: claim}
	if unchecked.Checked {
		t.Fatal("verdict shape wrong")
	}

	// The coder must be able to tell a fact from an allegation, because the
	// right response differs: fix the first, check the second. A prompt that
	// presents both as defects is how correct code gets churned into worse code
	// chasing a bug that was never there.
	proven := claim
	proven.Evidence = reproduced.Output
	withEvidence := coderUser(Task{ID: "T1", Title: "Lexer",
		Criteria: []Criterion{{ID: "A", Text: "parses let"}}},
		"", nil, "prev", nil, []Attack{proven}, "", "", "", "", "", ModulePath)
	if !strings.Contains(withEvidence, "EXECUTED AND REPRODUCED") {
		t.Errorf("a reproduced finding was not presented as fact:\n%s", withEvidence)
	}
	if !strings.Contains(withEvidence, "lexer_attack_test.go") {
		t.Errorf("the failing test output was not handed to the coder:\n%s", withEvidence)
	}

	withoutEvidence := coderUser(Task{ID: "T1", Title: "Lexer",
		Criteria: []Criterion{{ID: "A", Text: "parses let"}}},
		"", nil, "prev", nil, []Attack{claim}, "", "", "", "", "", ModulePath)
	if strings.Contains(withoutEvidence, "EXECUTED AND REPRODUCED") {
		t.Errorf("an unconfirmed claim was presented as an executed fact:\n%s", withoutEvidence)
	}
	if !strings.Contains(withoutEvidence, "claims to CHECK") {
		t.Errorf("an unconfirmed claim was not marked as a claim:\n%s", withoutEvidence)
	}

	// The confirmation author writes ONE test for ONE claim, and it must assert
	// the EXPECTED behaviour — a test asserting the broken behaviour passes when
	// the code is broken, which inverts the entire answer.
	prompt := attackTestUser(Task{ID: "T1", Title: "Lexer",
		Criteria: []Criterion{{ID: "A", Text: "parses let statements"}}},
		[]GeneratedFile{{Path: "lang/lexer.go", Content: "package lang\n\nfunc Parse(s string) (Node, error) { return nil, nil }\n"}},
		"lang", "lang/lexer_attack_test.go", claim, ModulePath)
	for _, want := range []string{"let x = 1", "a LetStatement", "parses let statements"} {
		if !strings.Contains(prompt, want) {
			t.Errorf("the confirmation author was not given %q:\n%s", want, prompt)
		}
	}
	if !strings.Contains(attackTestSystem, "EXPECTED behaviour, never the claimed broken one") {
		t.Error("the author is not told which way round to assert, so a passing test would mean nothing")
	}
}

// EVAL-28: a plan that promises a type nobody builds must be refused.
//
// Recorded from a live seven-task interpreter. T4's contract named
// ast.Program; the two tasks that own the ast package declared Node,
// Expression, Statement, Identifier and six literal types between them, and no
// Program. T4 failed with "undefined: ast.Program" on attempt 1, attempt 2 and
// attempt 3 — the identical error every time, because the missing type lives in
// a file T4 is not allowed to write.
//
// Three coder generations, a whole attempt budget and a red project suite, all
// decided the moment the plan was written. It is arithmetic, so it is checked
// where it costs nothing.
func TestEval28_UnsatisfiableContractsAreRefused(t *testing.T) {
	bad := Plan{Goal: "interpreter", Tasks: []Task{
		{ID: "T2", Title: "AST", Files: []string{"ast/ast.go"},
			Provides: []string{"type Node interface", "type Identifier struct"},
			Criteria: []Criterion{{ID: "A", Text: "declares node types"}}},
		{ID: "T4", Title: "Parser", Needs: []string{"T2"}, Files: []string{"parser/parser.go"},
			Provides: []string{"func (p *Parser) ParseProgram() *ast.Program"},
			Criteria: []Criterion{{ID: "B", Text: "parses a program"}}},
	}}

	holes := ContractHoles(bad)
	if len(holes) != 1 {
		t.Fatalf("holes = %+v, want exactly the ast.Program one", holes)
	}
	if holes[0].Task != "T4" || holes[0].Name != "Program" || holes[0].Package != "ast" {
		t.Errorf("the hole is described wrongly: %+v", holes[0])
	}
	if !contains(holes[0].Owners, "T2") {
		t.Errorf("the message does not name the task that would have to declare it: %+v", holes[0])
	}

	// REPAIRED, not refused and not merely reported.
	//
	// Both weaker designs shipped in one afternoon and both were wrong. A hard
	// rejection turned a probable defect into a build that would not start: the
	// architect produced this same hole twice on the same goal, the correction
	// pass did not clear it, and "build me an interpreter" answered "the
	// architect could not produce a usable plan". Downgrading it to a warning
	// then left the user reading a prediction of a failure the system had
	// decided not to prevent.
	//
	// There is no judgement in the fix. T4 promises ast.Program; T2 is the task
	// that writes the ast package; therefore T2 declares Program. Nothing else
	// could have, and nothing else it could mean.
	fixed, notes := RepairContractHoles(bad)
	if len(notes) == 0 {
		t.Fatal("the hole was not repaired")
	}
	if holes := ContractHoles(fixed); len(holes) != 0 {
		t.Errorf("repair left holes behind: %+v", holes)
	}
	if !containsDecl(fixed.Tasks[0].Provides, "Program") {
		t.Errorf("the owning task was not made to declare the type: %v", fixed.Tasks[0].Provides)
	}
	// And the edge, because a task calling another's package depends on it
	// whether or not the architect said so — without it the scheduler may run
	// both at once and compile T4 against a package that does not exist yet.
	if !contains(fixed.Tasks[1].Needs, "T2") {
		t.Errorf("the dependency on the package's owner was not added: %v", fixed.Tasks[1].Needs)
	}
	// A repaired plan is a valid plan.
	if err := ValidatePlan(fixed); err != nil {
		t.Errorf("the repaired plan does not validate: %v", err)
	}
	// Repair is idempotent: running it again changes nothing.
	again, more := RepairContractHoles(fixed)
	if len(more) != 0 {
		t.Errorf("repair was not idempotent: %v", more)
	}
	if len(again.Tasks[0].Provides) != len(fixed.Tasks[0].Provides) {
		t.Error("a second repair duplicated a contract entry")
	}

	// Adding it to the owning task's contract closes the hole.
	bad.Tasks[0].Provides = append(bad.Tasks[0].Provides, "type Program struct { Statements []Statement }")
	if holes := ContractHoles(bad); len(holes) != 0 {
		t.Errorf("declaring the type did not close the hole: %+v", holes)
	}
}

// The other half of EVAL-28: the check must not object to things it is not
// responsible for building.
//
// A contract naming http.Handler or time.Duration is completely ordinary. So is
// a task referring to a type in its OWN package, because "provides" states the
// contract rather than every declaration in the file. A check that rejects
// those would block correct plans, and a plan-time gate that cries wolf is one
// that gets turned off.
func TestEval28_ContractCheckIgnoresWhatItDoesNotBuild(t *testing.T) {
	fine := Plan{Goal: "api", Tasks: []Task{
		{ID: "T1", Title: "Store", Files: []string{"internal/store/store.go"},
			Provides: []string{"func New() *Store", "func (s *Store) Get(id string) (Note, error)"},
			Criteria: []Criterion{{ID: "A", Text: "stores notes"}}},
		{ID: "T2", Title: "Handler", Needs: []string{"T1"}, Files: []string{"internal/api/handler.go"},
			Provides: []string{
				"func NewHandler(s *store.Store) http.Handler",
				"func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request)",
				"type Handler struct",
			},
			Criteria: []Criterion{{ID: "B", Text: "serves notes"}}},
	}}
	if holes := ContractHoles(fine); len(holes) != 0 {
		t.Errorf("a correct plan was flagged: %+v", holes)
	}
	if err := ValidatePlan(fine); err != nil {
		t.Errorf("a correct plan was rejected: %v", err)
	}

	// store.Store IS owned by T1 and IS declared — via the receiver of its own
	// methods, which is how a task usually promises its main type.
	if got := declaredNames("func (s *Store) Get(id string) (Note, error)"); !contains(got, "Store") {
		t.Errorf("a receiver type was not counted as declared: %v", got)
	}
}

// EVAL-29: a not-met verdict that names a case can be refuted by running it.
//
// The verifier is the gate that flips. On materially identical code it returned
// 3/3 once and 2/3 the next time — the reason EVAL-1 exists — and every "not
// met" costs a coder generation whether or not it is true.
//
// It does not have to stay an opinion. A verdict that names an input, an
// expectation and what the code does instead is an executable claim, so it gets
// executed. Refutation is one-directional by design: execution can overturn a
// failure it contradicts, and can never turn a met criterion into a failure or
// soften one it could not test.
func TestEval29_RefutedVerdictsAreRestored(t *testing.T) {
	v := Verdict{Summary: "mostly", Criteria: []CriterionVerdict{
		{ID: "A", Met: true, Why: "handles it at line 12"},
		{ID: "B", Met: false, Why: "empty input panics",
			Input: `""`, Expected: "an error", Actual: "a panic"},
		{ID: "C", Met: false, Why: "the Flush method is not implemented at all"},
	}}

	// B is checkable; C is not, and must not be.
	if _, ok := v.Criteria[0].Claim(); ok {
		t.Error("a MET criterion produced a claim to execute")
	}
	if _, ok := v.Criteria[1].Claim(); !ok {
		t.Error("a not-met verdict naming an input produced no claim")
	}
	if _, ok := v.Criteria[2].Claim(); ok {
		t.Error("a structural objection with no input was turned into a test — there is nothing to run")
	}
	claim, _ := v.Criteria[1].Claim()
	if claim.Criterion != "B" || claim.Severity != "high" {
		t.Errorf("the claim lost its link to the criterion: %+v", claim)
	}

	// Refuting B restores it and leaves everything else exactly as judged.
	out := applyRefutations(v, map[string]bool{"B": true})
	if !out.Criteria[1].Met {
		t.Error("a refuted objection was not restored")
	}
	if !strings.Contains(out.Criteria[1].Why, "empty input panics") {
		t.Error("the reviewer's original reasoning was erased instead of annotated")
	}
	if !strings.Contains(out.Criteria[1].Why, "refuted") {
		t.Error("the trace does not record that this was overturned by execution")
	}
	if out.Criteria[2].Met {
		t.Error("an untested objection was softened — refutation must only ever act on evidence")
	}
	if out.Criteria[0].Why != "handles it at line 12" {
		t.Error("an untouched criterion was rewritten")
	}
	if out.Passed() {
		t.Error("the verdict passed while C is still not met")
	}

	// Refuting everything checkable AND the structural one would pass — proving
	// the gate still works, and that nothing here bypasses it.
	all := applyRefutations(v, map[string]bool{"B": true, "C": true})
	if !all.Passed() {
		t.Error("a verdict with every criterion met did not pass")
	}

	// The verifier has to be ASKED for the case, or there is nothing to run.
	for _, want := range []string{"TURNED INTO A TEST AND RUN", `"input"`, `"expected"`, `"actual"`} {
		if !strings.Contains(verifierSystem, want) {
			t.Errorf("the verifier prompt does not ask for %q", want)
		}
	}
}

// EVAL-30: the verifier is a panel, and a close call says so.
//
// EVAL-1 is the reason. On materially identical code the same verifier returned
// 3 of 3 once and 2 of 3 the next time, which makes one verdict a sample rather
// than a measurement — and every wrong "not met" costs a coder generation.
//
// A panel is cheap: a verifier pass is a few thousand completion tokens against
// a coder attempt's tens of thousands. What it must not do is launder a
// disagreement into a clean-looking result, so the split is reported.
func TestEval30_VerifierVotesAndReportsTheSplit(t *testing.T) {
	task := Task{ID: "T1", Title: "Parser", Criteria: []Criterion{
		{ID: "T1-AC1", Text: "parses let statements"},
		{ID: "T1-AC2", Text: "reports an error on bad input"},
	}}

	votes := []vote{
		{verdict: Verdict{Summary: "ok", Criteria: []CriterionVerdict{
			{ID: "T1-AC1", Met: true, Why: "handles it at line 40"},
			{ID: "T1-AC2", Met: false, Why: "swallows the error", Input: `"let"`, Expected: "an error", Actual: "nil"},
		}}},
		{verdict: Verdict{Summary: "ok", Criteria: []CriterionVerdict{
			{ID: "T1-AC1", Met: true, Why: "handles it at line 40"},
			{ID: "T1-AC2", Met: true, Why: "returns err at line 61"},
		}}},
		{verdict: Verdict{Summary: "ok", Criteria: []CriterionVerdict{
			{ID: "T1-AC1", Met: false, Why: "only handles the single-token form"},
			{ID: "T1-AC2", Met: true, Why: "returns err at line 61"},
		}}},
	}

	j := mergeVotes(task, votes)
	if j.Votes != 3 {
		t.Fatalf("votes = %d", j.Votes)
	}
	if len(j.Verdict.Criteria) != 2 {
		t.Fatalf("criteria = %d, want one entry per criterion", len(j.Verdict.Criteria))
	}
	// AC1 is 2-1 met, AC2 is 2-1 met. Majority carries both.
	for _, c := range j.Verdict.Criteria {
		if !c.Met {
			t.Errorf("%s lost a 2-1 majority: %+v", c.ID, c)
		}
	}
	// Both were close, and both must say so.
	if len(j.Split) != 2 {
		t.Errorf("the panel disagreed on two criteria and reported %v", j.Split)
	}
	if !strings.Contains(strings.Join(j.Split, " "), "T1-AC2 2-1") {
		t.Errorf("the split is not reported in a readable form: %v", j.Split)
	}

	// Criteria stay in the task's own order, so the trace reads like the plan.
	if j.Verdict.Criteria[0].ID != "T1-AC1" || j.Verdict.Criteria[1].ID != "T1-AC2" {
		t.Errorf("the panel reordered the criteria: %+v", j.Verdict.Criteria)
	}

	// A tie goes to NOT MET. An even panel has not established anything, and
	// another attempt is cheaper than an unmet criterion wearing a green badge.
	tied := mergeVotes(Task{ID: "T1", Criteria: []Criterion{{ID: "A", Text: "x"}}}, []vote{
		{verdict: Verdict{Criteria: []CriterionVerdict{{ID: "A", Met: true, Why: "yes"}}}},
		{verdict: Verdict{Criteria: []CriterionVerdict{{ID: "A", Met: false, Why: "no"}}}},
	})
	if tied.Verdict.Passed() {
		t.Error("an evenly split panel passed a criterion")
	}

	// When the panel decides NOT MET, the objection it keeps must be the one
	// that names a concrete case — that is the one execution can settle.
	withCase := mergeVotes(Task{ID: "T1", Criteria: []Criterion{{ID: "A", Text: "x"}}}, []vote{
		{verdict: Verdict{Criteria: []CriterionVerdict{{ID: "A", Met: false, Why: "feels wrong"}}}},
		{verdict: Verdict{Criteria: []CriterionVerdict{
			{ID: "A", Met: false, Why: "empty input", Input: `""`, Expected: "an error", Actual: "a panic"}}}},
	})
	if _, ok := withCase.Verdict.Criteria[0].Claim(); !ok {
		t.Error("the panel kept an objection with nothing to run over one that names an input")
	}
}

// EVAL-31: a task whose project will not build must not claim it compiled.
//
// The gate compiles the whole tree, so one broken file fails every task after
// it. That is correctly not charged to those tasks — a parser wrote two good
// files and burned three attempts on a syntax error in an earlier task's test
// file — and the fix was to let the task proceed when every error names a file
// it does not own.
//
// Proceeding is right. Reporting COMPILED is not, and for three runs it did:
// the code forced the gate green so the task could continue, then fell into the
// branch that stamps compiled=true on a green gate. The comment above it said
// "deliberately NOT marked compiled" while the next fifteen lines marked it
// compiled. Nothing had proved this task builds — the only reason the gate went
// green is that somebody else broke the project first.
func TestEval31_ForeignBuildFailureIsNotAPass(t *testing.T) {
	// P4-31: measured at 70s. See slowtest_test.go.
	realToolchainTest(t, 70*time.Second)
	h := newHarness(t, func(c *Config) {
		c.SkipCompileGate = false
		c.SkipTests = true
		c.ScratchDir = t.TempDir()
	})
	h.architect.replies = []string{`{"goal":"g","tasks":[
      {"id":"T1","title":"broken","files":["broken/broken.go"],
       "criteria":[{"id":"T1-AC1","text":"exists"}]},
      {"id":"T2","title":"clean","files":["clean/clean.go"],
       "criteria":[{"id":"T2-AC1","text":"exists"}]}]}`}
	// No declared dependencies, so the plan runs sequentially and T2 is seeded
	// with everything before it — including T1's broken file. That is exactly
	// the situation the foreign-error path exists for, and declaring the edge
	// would instead have T2 BLOCKED before it ever compiled.

	// T1 leaves a syntax error behind; T2 is perfectly good and cannot fix it.
	//
	// T1 gets three identical broken answers because it WILL retry — it does not
	// compile, which is the whole setup. Running the fake model out of replies
	// instead would have T2 receive an empty response and fail for a completely
	// different reason, which is how the first draft of this entry passed while
	// testing nothing.
	broken := "broken/broken.go\n```go\npackage broken\n\nfunc Bad( {\n```"
	clean := "clean/clean.go\n```go\npackage clean\n\nfunc Fine() int { return 1 }\n```"
	h.coder.replies = []string{broken, broken, broken, clean}
	// T1 never reaches a reviewer: it fails the compile gate on every attempt.
	h.verifier.replies = []string{
		`{"criteria":[{"id":"T2-AC1","met":true,"why":"it is there"}],"summary":"ok"}`,
	}
	h.breaker.replies = []string{cleanBreaker}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}

	var t2 *TaskResult
	for i := range res.Results {
		if res.Results[i].Task.ID == "T2" {
			t2 = &res.Results[i]
		}
	}
	if t2 == nil {
		t.Fatal("T2 never ran, so the foreign-error path was not exercised")
	}
	// Guard against a vacuous pass. If T2 were BLOCKED by T1 rather than run
	// against a broken project, it would carry no attempts, no compiled badge,
	// and every assertion below would hold without testing anything.
	if len(t2.Attempts) == 0 {
		t.Fatalf("T2 was blocked rather than run, so nothing here exercises the foreign-error path: %+v", t2)
	}
	if t2.Compiled != nil && *t2.Compiled {
		t.Error("a task claimed COMPILED while the project it belongs to does not build")
	}
	// It must still have been allowed to proceed — the whole point of the
	// foreign-error path is that it does not burn attempts on somebody else's
	// defect.
	if len(t2.Attempts) > 1 {
		t.Errorf("T2 retried %d times over a defect it does not own", len(t2.Attempts))
	}
}

// EVAL-32: something in the run has to read the request.
//
// This is the critique the whole system was open to, and it was correct: the
// criteria are the architect's words, the verifier grades against those
// criteria, the blind test author writes from those criteria, and the breaker
// attacks the code those criteria produced. Every gate is downstream of one
// author's reading of the request, so a plan can be executed perfectly, every
// task verified, the assembled project green — and the delivered thing can
// still not be what was asked for, with every signal in the system green.
//
// The acceptance gate is the one artifact not derived from the architect. It
// only has value if it is honest about not running, and if a failure actually
// counts against the run — otherwise it is a green sticker on the same chain.
func TestEval32_AcceptanceReadsTheRequestAndCounts(t *testing.T) {
	verified := []TaskResult{{Task: Task{ID: "T1"}, Status: StatusVerified}}

	// Passing acceptance over verified tasks: a verified run.
	pass := RunResult{Results: verified, Acceptance: &Acceptance{Ran: true, OK: true}}
	if !pass.Verified() {
		t.Error("everything passed and the run is not verified")
	}

	// Failing acceptance sinks it, however green the tasks are. A well-executed
	// misunderstanding is not a verified run.
	fail := RunResult{Results: verified,
		Suite:      &SuiteState{Ran: true, OK: true},
		Acceptance: &Acceptance{Ran: true, OK: false}}
	if fail.Verified() {
		t.Error("every task met its criteria, the suite was green, the delivered thing does not do what was asked — and the run reported verified")
	}

	// A gate that could not run is unknown, not a failure and not a pass.
	unknown := RunResult{Results: verified,
		Acceptance: &Acceptance{Skipped: "no acceptance test was produced"}}
	if !unknown.Verified() {
		t.Error("an acceptance check that never ran was treated as a failure")
	}
	if unknown.Acceptance.Ran || unknown.Acceptance.OK {
		t.Error("a skipped acceptance reads as having run")
	}

	// The same rule on the stored run, because that is what the UI reads.
	stored := StoredRun{State: RunCompleted, Results: verified,
		Acceptance: &Acceptance{Ran: true, OK: false}}
	if stored.Verified() {
		t.Error("the persisted run disagrees with the in-memory one about what verified means")
	}

	// The author must be given the REQUEST, verbatim, and told not to work from
	// the plan — that separation is the entire point of this gate.
	goal := "a rate limiter that returns 429 with Retry-After when a client exceeds its quota"
	prompt := acceptanceUser(goal,
		[]GeneratedFile{{Path: "api/limiter.go", Content: "package api\n\nfunc Allow(client string) bool { return true }\n"}},
		nil, "api", "api/limiter_acceptance_test.go", ModulePath)
	if !strings.Contains(prompt, goal) {
		t.Errorf("the request was not handed to the acceptance author verbatim:\n%s", prompt)
	}
	if !strings.Contains(prompt, "func Allow(client string) bool") {
		t.Errorf("the acceptance author cannot see what the project exposes:\n%s", prompt)
	}
	for _, want := range []string{"ORIGINALLY REQUESTED", "you have not seen the plan"} {
		if !strings.Contains(acceptanceSystem, want) {
			t.Errorf("the acceptance author is not told to work from the request alone: missing %q", want)
		}
	}

	// And it must be told to cover the WHOLE request.
	//
	// The first version asked for "one end-to-end test" and got exactly that: on
	// a request naming a lexer, a parser, an evaluator, closures, arrays, index
	// expressions, string literals, if/else, propagating errors and four
	// builtins, it wrote a single closure test. That test was excellent — a
	// closure returning a closure over a captured variable, through the public
	// API — and it passed, and it said nothing whatsoever about the other nine
	// capabilities.
	//
	// A green acceptance that sampled one tenth of the request is the most
	// dangerous signal this system can emit, because it is the one check the
	// reader trusts most.
	for _, want := range []string{"COVER THE WHOLE REQUEST", "one test function per capability"} {
		if !strings.Contains(acceptanceSystem, want) {
			t.Errorf("the acceptance author is not told to cover every capability: missing %q", want)
		}
	}
}

// EVAL-33: no gate may go quiet.
//
// The single most expensive class of defect in this system's history is not a
// gate that was wrong — it is a gate that silently did not run while the result
// still reported as though it had. The specification tests were discarded on
// half of all tasks by a workspace defect. The compile-error regex matched
// nothing because of a tool prefix, disabling three mechanisms at once. A task
// claimed COMPILED because the gate had been forced green so it could proceed.
// Every one of those was invisible in the result and obvious in the trace.
//
// So the trace is the contract. A successful task must leave evidence from every
// gate that judged it, and a run must leave evidence from the two that judge the
// whole: the assembled suite, and the request. Adding a gate means adding it
// here; removing one means deleting a line, which is a decision somebody has to
// make on purpose.
func TestEval33_EveryGateLeavesEvidence(t *testing.T) {
	// P4-31: measured at 186s. See slowtest_test.go.
	realToolchainTest(t, 186*time.Second)
	// The real toolchain, deliberately. A harness with the compile gate switched
	// off cannot tell a chain that ran from one that did not, which is precisely
	// the confusion this entry exists to prevent.
	h := newHarness(t, func(c *Config) {
		c.SkipCompileGate = false
		c.ScratchDir = t.TempDir()
	})
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\nfunc F() error { return nil }\n```"}
	h.verifier.replies = []string{passVerdict}
	h.breaker.replies = []string{cleanBreaker}
	// The specification author writes a real test against the real API.
	h.tester.replies = []string{
		"internal/x_spec_test.go\n```go\npackage x\n\nimport \"testing\"\n\nfunc TestFSpec(t *testing.T) {\n	if F() != nil {\n		t.Fatal(\"F should return nil\")\n	}\n}\n```",
	}

	var kinds []string
	h.runner.OnEvent = func(e Event) { kinds = append(kinds, e.Kind) }
	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	seen := strings.Join(kinds, ",")

	// Every gate, named. A gate that stops emitting is a gate nobody can audit.
	for _, gate := range []string{"plan", "coder", "tester", "verifier", "breaker", "task_done", "acceptance"} {
		if !strings.Contains(seen, gate) {
			t.Errorf("no %q evidence in the trace — a gate ran silently or not at all: %v", gate, kinds)
		}
	}

	// And the three-state fields must be exactly that. A run where the badges
	// are all nil is a run where nothing mechanical judged anything, and it must
	// not be indistinguishable from one where everything passed.
	r := res.Results[0]
	if r.Status != StatusVerified {
		t.Fatalf("the happy path did not verify, so the chain was not exercised: %s / %s", r.Status, r.Err)
	}
	if r.Compiled == nil || !*r.Compiled {
		t.Errorf("a VERIFIED task carries no compiler evidence: %v", r.Compiled)
	}
	if r.SpecTested == nil || !*r.SpecTested {
		t.Errorf("a VERIFIED task carries no execution evidence, so its badge rests on model opinion alone: %v", r.SpecTested)
	}
	// And at run level, the two gates that judge the whole thing.
	if res.Suite == nil {
		t.Error("no whole-project suite was observed — a later task could break an earlier one and nothing would look")
	}
	if res.Acceptance == nil {
		t.Error("nothing checked the finished project against the request")
	}
}

// EVAL-34: a second reader must not mark a live run as failed.
//
// Found by running two servers against one build store, which is what happens
// the moment the desktop app is open and anything else is also running. The
// loader assumed a record in the "running" state belonged to a process that was
// gone — "the process that owned it is gone" is what the comment said — and it
// wrote that assumption straight to disk. A build actively executing in another
// process was marked FAILED, persisted as failed, and shown as failed in the
// second server for the rest of its life, because runs are loaded once and
// served from memory.
//
// The live run corrected the file on its next write, so the corruption was
// transient and invisible. That is the worst combination available, and it is
// the same defect this whole system keeps finding: a confident claim about
// something the code cannot actually observe.
func TestEval34_ALiveRunSurvivesAnotherReader(t *testing.T) {
	dir := t.TempDir()
	first, err := NewRunStore(dir)
	if err != nil {
		t.Fatalf("NewRunStore: %v", err)
	}
	run, createErr := first.Create("test-user", "conv", "goal", "", "", samplePlan())
	if createErr != nil {
		t.Fatalf("RunStore.Create: %v", createErr)
	}
	first.Heartbeat(run.ID)

	// A second server opens the same store while the first is mid-run.
	second, err := NewRunStore(dir)
	if err != nil {
		t.Fatalf("second NewRunStore: %v", err)
	}
	got, ok := second.Get(run.ID)
	if !ok {
		t.Fatal("the second reader lost the run entirely")
	}
	if got.State != RunRunning {
		t.Errorf("a reader marked a live run %q — it is executing in another process right now", got.State)
	}

	// And it must not have written that opinion to disk, because the run's real
	// owner is the only thing entitled to change its state.
	reread, err := NewRunStore(dir)
	if err != nil {
		t.Fatalf("third NewRunStore: %v", err)
	}
	again, _ := reread.Get(run.ID)
	if again.State != RunRunning {
		t.Errorf("the reader persisted its guess: the record now says %q", again.State)
	}

	// A genuinely abandoned run still has to be cleaned up, or every launch
	// shows a spinner that never resolves.
	stale, err := NewRunStore(dir)
	if err != nil {
		t.Fatalf("stale NewRunStore: %v", err)
	}
	dead, createErr := stale.Create("test-user", "conv", "goal", "", "", samplePlan())
	if createErr != nil {
		t.Fatalf("RunStore.Create: %v", createErr)
	}
	stale.mu.Lock()
	stale.runs[dead.ID].HeartbeatAt = time.Now().Add(-2 * heartbeatStale)
	stale.persistLocked(stale.runs[dead.ID])
	stale.mu.Unlock()

	after, err := NewRunStore(dir)
	if err != nil {
		t.Fatalf("after NewRunStore: %v", err)
	}
	recovered, _ := after.Get(dead.ID)
	if recovered.State != RunFailed {
		t.Errorf("an abandoned run stayed %q, so it will spin forever", recovered.State)
	}
	if !strings.Contains(recovered.Error, "interrupted") {
		t.Errorf("the recovered run does not say why it ended: %q", recovered.Error)
	}

	// Records written before the heartbeat existed carry no stamp, and those are
	// abandoned by definition — whatever wrote them is long gone.
	if runIsLive(StoredRun{State: RunRunning}) {
		t.Error("a record with no heartbeat was treated as live")
	}
}

// EVAL-35: a finished task is published when it finishes, not when its wave does.
//
// Waves run several tasks at once, and results used to be published together
// after the whole wave joined. A task that finished in two minutes therefore
// stayed invisible until its slowest sibling finished, which on a real run is
// most of an hour.
//
// Watched live: T6 emitted task_done, and the panel went on reporting "0/8
// verified" because the completed work had not been handed to anything that
// could show it. The run was correct and the account of it was wrong — which,
// for a system whose whole claim is that you can watch it work, is the failure
// that matters.
func TestEval35_ResultsArePublishedAsTheyFinish(t *testing.T) {
	h := newHarness(t, nil)
	// T1 and T2 are independent and share the first wave; T3 depends on T1.
	//
	// The third task is not decoration. A plan where NO task declares a
	// dependency runs down the sequential path and never touches runWave at all
	// — the first version of this entry did exactly that, passed against the
	// batching defect it was written to catch, and proved nothing.
	h.architect.replies = []string{`{"goal":"g","tasks":[
      {"id":"T1","title":"one","needs":[],"files":["a/a.go"],
       "criteria":[{"id":"T1-AC1","text":"exists"}]},
      {"id":"T2","title":"two","needs":[],"files":["b/b.go"],
       "criteria":[{"id":"T2-AC1","text":"exists"}]},
      {"id":"T3","title":"three","needs":["T1"],"files":["c/c.go"],
       "criteria":[{"id":"T3-AC1","text":"exists"}]}]}`}
	h.coder.replies = []string{
		"a/a.go\n```go\npackage a\n```",
		"b/b.go\n```go\npackage b\n```",
		"c/c.go\n```go\npackage c\n```",
	}
	h.verifier.replies = []string{
		`{"criteria":[{"id":"T1-AC1","met":true,"why":"there"}],"summary":"ok"}`,
		`{"criteria":[{"id":"T2-AC1","met":true,"why":"there"}],"summary":"ok"}`,
		`{"criteria":[{"id":"T3-AC1","met":true,"why":"there"}],"summary":"ok"}`,
	}
	h.breaker.replies = []string{cleanBreaker, cleanBreaker, cleanBreaker}

	// Record the order of task_done events against result deliveries. Every
	// task_done must be followed by that task's result — not held back.
	var mu sync.Mutex
	var log []string
	h.runner.OnEvent = func(e Event) {
		if e.Kind != "task_done" {
			return
		}
		mu.Lock()
		log = append(log, "done:"+e.TaskID)
		mu.Unlock()
	}
	h.runner.OnTaskResult = func(tr TaskResult) {
		mu.Lock()
		log = append(log, "result:"+tr.Task.ID)
		mu.Unlock()
	}

	if _, err := h.runner.Run(context.Background(), "g", ""); err != nil {
		t.Fatalf("Run: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(log) != 6 {
		t.Fatalf("expected a done and a result for each of three tasks, got %v", log)
	}
	// THE PROPERTY, RESTATED — the previous one was too strong and went red on a
	// loaded machine for a reason that is not the defect.
	//
	// It read "within the first wave, no task may report done while an
	// ALREADY-FINISHED task's result is still unpublished", and enforced that by
	// refusing two adjacent `done:` entries. But `OnTaskDone` and `OnTaskResult`
	// are separate callbacks: T2 can fire done, and T1 can fire done before T2's
	// result callback is scheduled, with publish-on-completion working perfectly.
	// Measured in a full `go test ./...`:
	//
	//     [done:T2 done:T1 result:T2 result:T1 done:T3 result:T3]
	//
	// The old rule called that batching. It is the opposite: BOTH wave-1 results
	// were published BEFORE wave 2 started. Green in isolation, red under load,
	// and the product was right both times — FINISH.md P0-1627 is the same shape
	// twice in internal/sandbox, and this is the third and fourth instance.
	//
	// What batching actually looks like, and what this now forbids:
	//
	//     [done:T1 done:T2 done:T3 result:T1 result:T2 result:T3]
	//
	// So the rule is about WAVES, which is what the defect was about: no task may
	// start a LATER wave while an earlier wave's result is still unpublished.
	// Interleaving inside one wave is scheduling, not batching.
	firstWave := map[string]bool{"T1": true, "T2": true}
	unpublished := map[string]bool{}
	for _, entry := range log {
		id := entry[strings.Index(entry, ":")+1:]
		if strings.HasPrefix(entry, "result:") {
			delete(unpublished, id)
			continue
		}
		if firstWave[id] {
			unpublished[id] = true
			continue
		}
		if len(unpublished) > 0 {
			t.Errorf("task %s of a LATER wave finished while %d first-wave result(s) "+
				"were still unpublished — results are batched to the end of the wave: %v",
				id, len(unpublished), log)
			break
		}
	}
}

// EVAL-36: an opinion nobody could execute does not outrank execution.
//
// Recorded live. T4 compiled, passed the tests written blind against its
// specification, and had two of its three breaker findings refuted by
// execution. It was marked UNVERIFIED by the third — which was never executed
// at all, because the confirmation budget stops after three. A constant chosen
// to bound cost was deciding a correctness verdict. T7 lost its badge the same
// way, to a finding whose test would not build.
//
// The rule that fell out of it is narrower than "unconfirmed findings are
// harmless", and the narrowing matters. Execution outranks opinion — which says
// nothing whatsoever when there is no execution. So a finding is set aside only
// when the code it accuses has ALREADY cleared the compiler and the blind tests;
// with either missing, or with the confirmation machinery unavailable, the
// finding blocks exactly as it did before. Otherwise switching tests off would
// quietly switch the adversarial gate off with them.
func TestEval36_UnexaminedFindingsYieldToExecution(t *testing.T) {
	// The decision, in the same shape the loop computes it.
	setAside := func(confirmable, compiled, specPassed bool) bool {
		return confirmable && compiled && specPassed
	}

	if !setAside(true, true, true) {
		t.Error("a task that compiled and passed blind tests was still blocked by an unexecuted claim")
	}
	// Each leg is load-bearing.
	if setAside(false, true, true) {
		t.Error("the confirmation gate was unavailable, so there is no evidence either way — the finding must block")
	}
	if setAside(true, false, true) {
		t.Error("no compiler judged this code; an unexecuted claim is the strongest signal present")
	}
	if setAside(true, true, false) {
		t.Error("no blind test judged this code; an unexecuted claim is the strongest signal present")
	}

	// And the split itself: reproduced findings block, refuted ones vanish,
	// unexamined ones are carried separately so the caller can decide.
	reproduced := AttackVerdict{Checked: true, Reproduced: true}
	refuted := AttackVerdict{Checked: true}
	unexamined := AttackVerdict{}
	if !reproduced.Reproduced || !reproduced.Checked {
		t.Error("a reproduced finding must be both checked and reproduced")
	}
	if refuted.Reproduced {
		t.Error("a refuted finding must not read as reproduced")
	}
	if unexamined.Checked {
		t.Error("an unexamined finding must not read as checked — that is the whole distinction")
	}
}

// EVAL-37: no list may reach a client as null.
//
// Go marshals a nil slice as null. A task whose breaker findings were all
// refuted therefore produced {"attacks": null}, and `attacks.length` took the
// build panel down in the middle of a live run — the refutation gate working
// correctly for the first time is what broke the viewer.
//
// Nine slice fields in this package carry no omitempty and could each do the
// same. Rather than fix nine and maintain a list that goes stale, the contract
// is enforced generically and asserted here on a WHOLE run, so a field added
// later is covered without anybody remembering to come back.
//
// -------------------------------------------------------------------------
// NARROWED UNDER FINISH.md P0-982, AND THE NARROWING IS THE POINT
// -------------------------------------------------------------------------
//
// The assertion used to be "any null under any key", which is strictly wider
// than both this entry's title and what EnsureLists actually guarantees:
// EnsureLists touches slices and maps and nothing else (see jsonlists.go).
// It passed only because no pointer field in the fixture happened to be nil.
//
// P0-982 made StoredRun.EndedAt a *time.Time, so a RUNNING build now sends
// "ended_at": null — which is the CORRECT spelling of "has not ended", and
// the only one a client cannot misread. (As a non-pointer time.Time tagged
// `,omitempty` it shipped "0001-01-01T00:00:00Z" instead; `,omitempty` does
// not omit a struct, and build-message-card.tsx read that year-1 timestamp
// as a real end and computed an elapsed time of minus 2022 years.)
//
// Two gates cannot both be right there, so the wider one was wrong. A null
// LIST is a crash waiting for `.map`; a null POINTER is a fact. The check is
// now exactly its own title: it reads the Go type and flags a null only at a
// key whose Go field is a slice or a map. No allow-list, and a slice field
// added later is still covered.
func TestEval37_NoListSerialisesAsNull(t *testing.T) {
	// A run in the most nil-heavy state it can reach: nothing populated that
	// does not have to be.
	run := StoredRun{
		ID: "run_x", Goal: "g", State: RunRunning,
		Plan: Plan{Goal: "g", Tasks: []Task{{ID: "T1", Title: "t"}}},
		Results: []TaskResult{{
			Task:   Task{ID: "T1", Title: "t"},
			Status: StatusUnverified,
			Attempts: []Attempt{{
				N:       1,
				Verdict: &Verdict{Summary: "s"},
				Attacks: &AttackReport{Notes: "n"},
			}},
		}},
	}

	// Without normalisation this is exactly the payload that crashed the panel.
	before, err := json.Marshal(run)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if !bytes.Contains(before, []byte(`"attacks":null`)) {
		t.Fatal("the fixture no longer reproduces the original defect, so this entry proves nothing — rebuild it")
	}

	EnsureLists(&run)
	after, err := json.Marshal(run)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}

	// Walk the whole document. A null at a LIST-VALUED key is a field some
	// client will eventually call .length or .map on.
	listKeys := listValuedJSONKeys(reflect.TypeOf(StoredRun{}), 0, map[reflect.Type]bool{})
	if len(listKeys) < 5 {
		t.Fatalf("COULD NOT CHECK: only %d list-valued json keys found on StoredRun (%v); "+
			"the type walk is broken and this gate is measuring nothing", len(listKeys), listKeys)
	}
	nulls := nullsAtListKeys(t, after, listKeys)
	if len(nulls) > 0 {
		t.Errorf("these list fields reached the client as null: %v", nulls)
	}

	// And the specific one that broke it, stated plainly.
	if !bytes.Contains(after, []byte(`"attacks":[]`)) {
		t.Errorf("an empty finding list is not an empty list:\n%s", after)
	}
}

// The other half of EVAL-37: the store is where the contract is owed.
//
// Normalising inside Get and List rather than at each call site means a new
// endpoint cannot forget to do it — and forgetting is the whole failure mode.
func TestEval37_TheStoreNormalisesOnTheWayOut(t *testing.T) {
	store, err := NewRunStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewRunStore: %v", err)
	}
	run, createErr := store.Create("test-user", "conv", "goal", "", "", samplePlan())
	if createErr != nil {
		t.Fatalf("RunStore.Create: %v", createErr)
	}
	// A result carrying every nil a real one can carry.
	store.AppendResult(run.ID, TaskResult{
		Task:     Task{ID: "T1", Title: "t"},
		Status:   StatusUnverified,
		Attempts: []Attempt{{N: 1, Attacks: &AttackReport{}}},
	})

	got, ok := store.Get(run.ID)
	if !ok {
		t.Fatal("run vanished")
	}
	raw, err := json.Marshal(got)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	// P0-982: `:null` anywhere is too wide — StoredRun.EndedAt is a
	// *time.Time and a running build legitimately sends "ended_at": null.
	listKeys := listValuedJSONKeys(reflect.TypeOf(StoredRun{}), 0, map[reflect.Type]bool{})
	if nulls := nullsAtListKeys(t, raw, listKeys); len(nulls) > 0 {
		t.Errorf("the store handed out a null list at %v:\n%s", nulls, raw)
	}

	list := store.List()
	if len(list) != 1 {
		t.Fatalf("list = %d runs", len(list))
	}
	rawList, err := json.Marshal(list[0])
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if nulls := nullsAtListKeys(t, rawList, listKeys); len(nulls) > 0 {
		t.Errorf("the list endpoint handed out a null list at %v:\n%s", nulls, rawList)
	}
}

// listValuedJSONKeys returns the json names of every field in a type tree
// whose Go type is a slice or a map — the fields for which `null` is an
// accident rather than a statement. Byte slices are excluded: they marshal
// as a base64 string, not as an array.
//
// Introduced by P0-982 so that EVAL-37 asserts its own title rather than the
// wider "no nulls at all", which forbade the correct spelling of an optional
// timestamp. Derived from the type, so it needs no maintenance.
func listValuedJSONKeys(t reflect.Type, depth int, seen map[reflect.Type]bool) map[string]bool {
	out := map[string]bool{}
	if t == nil || depth > 12 || seen[t] {
		return out
	}
	seen[t] = true
	defer delete(seen, t)

	switch t.Kind() {
	case reflect.Pointer, reflect.Slice, reflect.Array:
		return listValuedJSONKeys(t.Elem(), depth+1, seen)
	case reflect.Map:
		return listValuedJSONKeys(t.Elem(), depth+1, seen)
	case reflect.Struct:
		for i := 0; i < t.NumField(); i++ {
			f := t.Field(i)
			if f.PkgPath != "" {
				continue // unexported, never marshalled
			}
			name := f.Name
			if tag := f.Tag.Get("json"); tag != "" {
				if tag == "-" {
					continue
				}
				if comma := strings.Index(tag, ","); comma >= 0 {
					if comma > 0 {
						name = tag[:comma]
					}
				} else {
					name = tag
				}
			}
			ft := f.Type
			for ft.Kind() == reflect.Pointer {
				ft = ft.Elem()
			}
			if (ft.Kind() == reflect.Slice && ft.Elem().Kind() != reflect.Uint8) || ft.Kind() == reflect.Map {
				out[name] = true
			}
			for k, v := range listValuedJSONKeys(f.Type, depth+1, seen) {
				out[k] = v
			}
		}
	}
	return out
}

// nullsAtListKeys walks a marshalled document and returns the paths at which a
// list-valued key carries null.
func nullsAtListKeys(t *testing.T, raw []byte, listKeys map[string]bool) []string {
	t.Helper()
	var doc any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("COULD NOT CHECK: re-decoding the marshalled run: %v", err)
	}
	var found []string
	var walk func(path, key string, v any)
	walk = func(path, key string, v any) {
		switch node := v.(type) {
		case nil:
			if listKeys[key] {
				found = append(found, path)
			}
		case map[string]any:
			for k, sub := range node {
				walk(path+"."+k, k, sub)
			}
		case []any:
			for i, sub := range node {
				walk(fmt.Sprintf("%s[%d]", path, i), key, sub)
			}
		}
	}
	walk("run", "", doc)
	sort.Strings(found)
	return found
}

// EVAL-38: a test that crashes itself is evidence about the test.
//
// Found on the first existing-repository run. The rate limiter was fine. Its
// criterion was not: "the limiter does not grow indefinitely" describes a
// private map, and the blind author can only see the public surface — so it
// reached around the surface with reflection, which panics on unexported
// fields:
//
//	panic: reflect.Value.Interface: cannot return value obtained from unexported field
//
// That was reported as FAILS TESTS WRITTEN INDEPENDENTLY FROM THE SPEC, and the
// coder spent two attempts rewriting correct code against a test that could
// never pass, whatever it wrote.
//
// Same category as a spec file that will not compile, and treated the same way:
// discarded, not charged to the implementation. Narrow on purpose — a genuine
// panic in the code under test is a real defect and must keep counting as one.
func TestEval38_ASelfCrashingBlindTestIsNotADefect(t *testing.T) {
	paths := []string{"internal/limiter/limiter_spec_test.go"}

	reflective := "--- FAIL: TestPruneRemovesInactiveBucketsSpec (0.12s)\n" +
		"panic: reflect.Value.Interface: cannot return value obtained from unexported field [recovered]\n" +
		"    limiter_spec_test.go:44 +0x24a\n"
	if !specTestPanicked(reflective, paths) {
		t.Error("a reflection panic in the blind test was charged to the implementation")
	}

	// Copied from the run, not invented. The first draft of this fixture left
	// the stack frame out, the assertion failed, and the temptation was to
	// loosen the attribution rule to make it pass — which would have let a real
	// panic escape. The real output names the file; the fabricated one did not.
	zeroValue := "--- FAIL: TestPruneRemovesInactiveBucketsSpec (0.12s)\n" +
		"panic: reflect: call of reflect.Value.Interface on zero Value [recovered]\n" +
		"C:/Users/Jesse/AppData/Local/Temp/tests-1622518515/internal/limiter/limiter_spec_test.go:71 +0x153\n"
	if !specTestPanicked(zeroValue, paths) {
		t.Error("the second shape of the same authoring mistake was not recognised")
	}

	// A REAL panic in the implementation must still count. This is the line
	// between a broken test and a broken program, and getting it wrong in this
	// direction would hide genuine crashes.
	realPanic := "--- FAIL: TestAllowSpec\npanic: runtime error: index out of range [3] with length 2\n" +
		"    limiter.go:61\n"
	if specTestPanicked(realPanic, paths) {
		t.Error("a genuine panic in the code under test was excused as a broken test")
	}
	nilMap := "--- FAIL: TestAllowSpec\npanic: assignment to entry in nil map\n"
	if specTestPanicked(nilMap, paths) {
		t.Error("a nil-map panic in the implementation was excused as a broken test")
	}

	// Unattributed reflection panics are not claimed either — unattributed
	// evidence is not evidence, and guessing would let a real panic escape.
	if specTestPanicked("panic: reflect: call of reflect.Value.Interface on zero Value", []string{"other/thing_spec_test.go"}) {
		t.Error("a panic with no tie to this author's file was attributed to it anyway")
	}

	// And the author is told not to do it in the first place.
	if !strings.Contains(testerSystem, "NEVER use reflect") {
		t.Error("the blind author is not forbidden from reaching around the surface")
	}
}

// EVAL-39: a task may not take a file the plan gave to another task.
//
// ProtectedPaths covers files an earlier task has ALREADY written, which leaves
// a task free to reach FORWARD into one that has not run yet. Measured on the
// first existing-repository run: T2 was assigned internal/api/handler.go,
// changed NewHandler's signature, found the call site in cmd/server/main.go
// broken — and wrote main.go, which the plan had given to T3.
//
// Everything after that followed from it. T2 invented store.NewStore for a
// package it had never been shown (the repo declares store.New), the project
// stopped compiling, T3 had nothing left to do and was blocked, and the failure
// landed on a file nobody had reviewed as T2's work.
//
// Ownership is a property of the PLAN, not of what has happened so far.
func TestEval39_ForwardReachIntoAnotherTasksFile(t *testing.T) {
	// P4-31: measured at 22s. See slowtest_test.go.
	realToolchainTest(t, 22*time.Second)
	h := newHarness(t, func(c *Config) {
		c.SkipCompileGate = false
		c.SkipTests = true
		c.ScratchDir = t.TempDir()
	})
	h.architect.replies = []string{`{"goal":"g","tasks":[
      {"id":"T1","title":"handler","files":["api/handler.go"],
       "criteria":[{"id":"T1-AC1","text":"handles"}]},
      {"id":"T2","title":"entry point","needs":["T1"],"files":["cmd/main.go"],
       "criteria":[{"id":"T2-AC1","text":"starts"}]}]}`}
	// T1 writes its own file AND reaches forward into T2's.
	h.coder.replies = []string{
		"api/handler.go\n```go\npackage api\n\nfunc Serve() {}\n```\n" +
			"cmd/main.go\n```go\npackage main\n\nfunc main() {}\n```",
		"api/handler.go\n```go\npackage api\n\nfunc Serve() {}\n```",
	}
	h.verifier.replies = []string{
		`{"criteria":[{"id":"T1-AC1","met":true,"why":"it does"}],"summary":"ok"}`,
		`{"criteria":[{"id":"T1-AC1","met":true,"why":"it does"}],"summary":"ok"}`,
	}
	h.breaker.replies = []string{cleanBreaker, cleanBreaker}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}

	var t1 *TaskResult
	for i := range res.Results {
		if res.Results[i].Task.ID == "T1" {
			t1 = &res.Results[i]
		}
	}
	if t1 == nil {
		t.Fatal("T1 missing")
	}
	for _, f := range t1.Files {
		if SafeRelPath(f.Path) == "cmd/main.go" {
			t.Errorf("T1 kept a file the plan assigned to T2: %v",
				func() []string {
					var p []string
					for _, x := range t1.Files {
						p = append(p, x.Path)
					}
					return p
				}())
		}
	}
	// Its own file must still be there — the rule rejects a specific write, not
	// the whole response.
	var ownFile bool
	for _, f := range t1.Files {
		if SafeRelPath(f.Path) == "api/handler.go" {
			ownFile = true
		}
	}
	if !ownFile {
		t.Error("rejecting the forward reach also threw away the task's own work")
	}
}

// EVAL-40: the acceptance test must go where it cannot form an import cycle.
//
// Recorded from the first existing-repository run. The path rule was "the
// shallowest file", which is correct for one generated package and wrong for a
// real layout: it put the end-to-end test in internal/limiter, the test
// imported internal/api to drive the HTTP handler, and internal/api already
// imports internal/limiter.
//
//	import cycle not allowed in test
//
// The run's only check against the user's own words could not be compiled, for a
// reason with nothing to do with the code under test.
//
// The package that imports the most others is the front door, and putting the
// test there cannot cycle: everything it reaches already sits below it.
func TestEval40_AcceptanceTestAvoidsImportCycles(t *testing.T) {
	files := []GeneratedFile{
		{Path: "internal/limiter/limiter.go", Content: "package limiter\n\nimport \"sync\"\n"},
		{Path: "internal/store/store.go", Content: "package store\n"},
		{Path: "internal/api/handler.go", Content: "package api\n\nimport (\n" +
			"	\"example.com/notes/internal/limiter\"\n" +
			"	\"example.com/notes/internal/store\"\n)\n"},
	}

	got, pkg := acceptanceTarget(files)
	if !strings.HasPrefix(got, "internal/api/") {
		t.Errorf("the test went to %q — it belongs in the package that drives the others", got)
	}
	if pkg != "api" {
		t.Errorf("package = %q, want the package of the file it sits beside", pkg)
	}
	if strings.HasPrefix(got, "internal/limiter/") {
		t.Error("the test was placed in a package its own imports depend on, which is the cycle this avoids")
	}

	// The path and the package must come from the SAME file.
	//
	// They used to be computed apart: the path rule picked cmd/server, which
	// genuinely imports the most packages, while the name came from PackageOf
	// over the whole build and said "api". The file landed in a main package
	// declaring package api and would not build —
	//	found packages main (main.go) and api (main_acceptance_test.go)
	// — so the run's only check against the user's own words was lost to a
	// disagreement between two halves of one decision.
	withMain := append(files, GeneratedFile{
		Path: "cmd/server/main.go",
		Content: "package main\n\nimport (\n" +
			"	\"example.com/notes/internal/api\"\n" +
			"	\"example.com/notes/internal/store\"\n)\n",
	})
	got, pkg = acceptanceTarget(withMain)
	if strings.HasPrefix(got, "cmd/") {
		t.Errorf("the test was put in a main package: %q", got)
	}
	if pkg == "main" {
		t.Error("the test was told to declare package main")
	}
	if !strings.HasPrefix(got, "internal/api/") || pkg != "api" {
		t.Errorf("path %q and package %q disagree or point at the wrong place", got, pkg)
	}

	// A single-package project still works.
	single := []GeneratedFile{{Path: "lang/api.go", Content: "package lang\n"}}
	if got, pkg := acceptanceTarget(single); got != "lang/api_acceptance_test.go" || pkg != "lang" {
		t.Errorf("single-package target = %q / %q", got, pkg)
	}

	// Nothing to test is not a crash.
	if got, _ := acceptanceTarget(nil); got != "" {
		t.Errorf("empty build produced a path: %q", got)
	}
	if got, _ := acceptanceTarget([]GeneratedFile{{Path: "README.md", Content: "hi"}}); got != "" {
		t.Errorf("a project with no Go files produced a path: %q", got)
	}
}

// EVAL-41: a signature change and its call sites are one task.
//
// The plan-level cause of the first existing-repository failure. T2 was told to
// add rate limiting to the API handler; T3 to "update the server entry point".
// T2 changed NewHandler from one argument to two, main.go still passed one, the
// project stopped compiling before T3 ever ran, and T3 was then blocked because
// its dependency did not build. Nothing either task could have done differently
// would have helped: the split GUARANTEED a broken intermediate state.
//
// The prompt already forbade splitting a mechanism whose halves share a private
// convention. A function signature and its callers are the most common instance
// of that, and on an existing project it is the one that actually happens —
// because the callers are already there to break.
func TestEval41_SignatureAndCallersStayTogether(t *testing.T) {
	for _, want := range []string{
		"CHANGING A SIGNATURE AND FIXING ITS CALLERS IS ONE TASK",
		"SAME task",
	} {
		if !strings.Contains(architectSystem, want) {
			t.Errorf("the architect is not told to keep a signature with its callers: missing %q", want)
		}
	}

	// And the rule it generalises is still there, since this is a special case
	// of it rather than a replacement.
	if !strings.Contains(architectSystem, "NEVER SPLIT A MECHANISM WHOSE HALVES SHARE A PRIVATE CONVENTION") {
		t.Error("the general rule was lost while adding the specific one")
	}

	// The failure it prevents, in the shape the scheduler sees it: a task whose
	// dependency did not build is blocked, so splitting the change guarantees
	// the second half never runs.
	done := map[string]TaskResult{
		"T2": {Task: Task{ID: "T2"}, Status: StatusUnverified, Compiled: boolp(false)},
	}
	t3 := Task{ID: "T3", Needs: []string{"T2"}}
	if missing := missingDeps(t3, done); len(missing) == 0 {
		t.Error("a task whose dependency does not build was treated as ready — the broken intermediate state would go unnoticed")
	}
}

// EVAL-42: a test file has one home, and it is derived rather than requested.
//
// The architect is asked for implementation paths. Gemini listed no test files
// at all across six tasks, for a goal that explicitly asked for table-driven
// tests — so the coder invented a location. On a task owning TWO packages there
// were two plausible homes and no reason to prefer either:
//
//	T1 files: [token/token.go, lexer/lexer.go]
//	coder wrote TestNextToken (a test of lexer.Lexer) into token/token_test.go
//
// It compiled, failed its own tests, and took three attempts and an escalation.
//
// Asking the architect to list test paths would be another rule to forget, and
// today has been a catalogue of rules stated and then violated. foo.go owns
// foo_test.go, in the package foo.go already lives in — nothing to remember.
func TestEval42_TestFilesAreDerivedAndOwned(t *testing.T) {
	files := []string{"token/token.go", "lexer/lexer.go"}

	got := ImpliedTestPaths(files)
	want := []string{"token/token_test.go", "lexer/lexer_test.go"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("implied tests = %v, want %v", got, want)
	}

	// A file that IS a test does not spawn another one.
	if got := ImpliedTestPaths([]string{"lexer/lexer_test.go"}); len(got) != 0 {
		t.Errorf("a test file implied its own test: %v", got)
	}
	// Non-Go files are not Go tests.
	if got := ImpliedTestPaths([]string{"README.md", "go.mod"}); len(got) != 0 {
		t.Errorf("non-Go files implied tests: %v", got)
	}

	// The coder is TOLD where they go, in the same breath as its own files.
	task := Task{ID: "T1", Title: "Lexer", Files: files,
		Criteria: []Criterion{{ID: "A", Text: "lexes"}}}
	prompt := coderUser(task, "", nil, "", nil, nil, "", "", "", "", "", ModulePath)
	for _, want := range []string{"token/token_test.go", "lexer/lexer_test.go", "and nowhere else"} {
		if !strings.Contains(prompt, want) {
			t.Errorf("the coder was not told where tests go: missing %q", want)
		}
	}

	// And the architect is told to stop creating the ambiguity in the first
	// place, since one package per task removes the choice entirely.
	if !strings.Contains(architectSystem, "ONE PACKAGE PER TASK") {
		t.Error("the architect may still span packages in a single task")
	}
	if pkgs := PackagesOf(files); len(pkgs) != 2 {
		t.Errorf("a two-package task was not detected as one: %v", pkgs)
	}
	if pkgs := PackagesOf([]string{"lexer/lexer.go", "lexer/token.go"}); len(pkgs) != 1 {
		t.Errorf("a single-package task was reported as spanning packages: %v", pkgs)
	}
}

// EVAL-43: a call that never came back is not a verdict on the code.
//
// The coder-error path bypassed best-attempt entirely and called failTask, which
// is the one status that BLOCKS dependents. Measured on a live run: a Pratt
// parser compiled on attempts 1 and 2, attempt 3 was cut off mid-stream by the
// request timeout, and the task was marked FAILED — so the two tasks waiting on
// it were never attempted. One transport error cost three of six tasks.
//
// EVAL-26 already established that a task ends on its best attempt. This is the
// same principle applied to the path that went around it: a timeout is a fact
// about the connection, not about the parser.
func TestEval43_ATransportErrorKeepsTheBestAttempt(t *testing.T) {
	yes := true
	good := attemptOutcome{
		n: 2, parsed: true, compiled: true, criteria: 3, total: 4,
		compiledKnown: &yes,
		files:         []GeneratedFile{{Path: "parser/parser.go", Content: "package parser\n"}},
		err:           "1 of 4 criteria not met",
	}
	// Attempt 3 never returned: nothing parsed, nothing compiled.
	timedOut := attemptOutcome{n: 3, err: "context deadline exceeded"}

	if got := betterAttempt(good, timedOut); got.n != 2 {
		t.Fatalf("a timed-out attempt outranked a compiling one (kept %d)", got.n)
	}

	r := &Runner{cfg: Config{}.withDefaults()}
	out := r.concludeTask(
		TaskResult{Task: Task{ID: "T3", Title: "Parser"}, Status: StatusUnverified},
		good, timedOut, "attempt 3 did not complete: context deadline exceeded")

	// UNVERIFIED, not FAILED. This is the whole point: failed blocks every
	// dependent, and the parser's code exists and compiles.
	if out.Status != StatusUnverified {
		t.Errorf("status = %q — a task with compiling code must not block its dependents", out.Status)
	}
	if len(out.Files) != 1 || out.Files[0].Path != "parser/parser.go" {
		t.Errorf("the compiling attempt's code was lost: %+v", out.Files)
	}
	if out.Compiled == nil || !*out.Compiled {
		t.Error("the restored attempt lost its compiled badge")
	}

	// And the scheduler must agree: unverified does not block, failed does.
	unverified := map[string]TaskResult{"T3": out}
	if missing := missingDeps(Task{ID: "T5", Needs: []string{"T3"}}, unverified); len(missing) != 0 {
		t.Errorf("a dependent was blocked by an unverified task that compiles: %v", missing)
	}
	failed := map[string]TaskResult{"T3": {Task: Task{ID: "T3"}, Status: StatusFailed}}
	if missing := missingDeps(Task{ID: "T5", Needs: []string{"T3"}}, failed); len(missing) == 0 {
		t.Error("a genuinely failed dependency stopped blocking, which is the opposite mistake")
	}
}

// EVAL-44: a comma in the coder's own test is not a broken implementation.
//
// The compile gate runs `go vet ./...`, which typechecks tests as well as code.
// That is deliberate — a test that will not build is part of what the coder was
// asked to produce — but it means a stray comma sinks an implementation that is
// fine, and the task then reports compiled=false, which BLOCKS every dependent.
//
// Measured on a seven-task run: the evaluator spent two of three attempts on
// "missing ',' before newline in composite literal" in its OWN test files, the
// exact mistake the prompt warns about by name. Its implementation was never
// shown to be broken. The task depending on it was never attempted, and the run
// ended 5 of 7.
//
// The coder's tests are supporting material. The deliverable is judged by tests
// written independently of it, and those are unaffected by a comma in a file
// their author never saw.
func TestEval44_ABrokenOwnTestDoesNotSinkTheCode(t *testing.T) {
	owned := map[string]bool{
		"evaluator/evaluator.go":      true,
		"evaluator/builtins.go":       true,
		"evaluator/builtins_test.go":  true,
		"evaluator/evaluator_test.go": true,
	}

	// The real output, from the run.
	onlyTests := "vet.exe: evaluator" + string(rune(92)) + "builtins_test.go:25:6: missing ',' before newline in composite literal\n"
	got, only := ErrorsOnlyInOwnTests(onlyTests, owned)
	if !only {
		t.Error("an error confined to the coder's own test file was treated as a broken implementation")
	}
	if len(got) != 1 || got[0] != "evaluator/builtins_test.go" {
		t.Errorf("the wrong file was identified for dropping: %v", got)
	}

	// An error in the IMPLEMENTATION is not excused. This is the line between
	// "the test is broken" and "the code is broken", and getting it wrong in
	// this direction would let real defects through wearing a green badge.
	inCode := "vet.exe: evaluator" + string(rune(92)) + "builtins.go:26:39: unterminated string literal\n"
	if _, only := ErrorsOnlyInOwnTests(inCode, owned); only {
		t.Error("a syntax error in the implementation was excused as a broken test")
	}

	// A mixture is not the narrow case either — one real error is enough.
	mixed := onlyTests + inCode
	if _, only := ErrorsOnlyInOwnTests(mixed, owned); only {
		t.Error("an implementation error was excused because a test file also failed")
	}

	// Nor is somebody else's test file.
	foreign := "vet.exe: parser" + string(rune(92)) + "parser_test.go:9:2: missing ','\n"
	if _, only := ErrorsOnlyInOwnTests(foreign, owned); only {
		t.Error("another task's broken test was claimed as this task's to drop")
	}

	// And dropping actually removes it, so the recompile sees a clean tree.
	ws := NewWorkspace()
	ws.Apply([]GeneratedFile{
		{Path: "evaluator/builtins.go", Content: "package evaluator\n"},
		{Path: "evaluator/builtins_test.go", Content: "package evaluator\n // broken\n"},
	})
	ws.Remove("evaluator/builtins_test.go")
	for _, f := range ws.Files() {
		if SafeRelPath(f.Path) == "evaluator/builtins_test.go" {
			t.Error("Remove left the file in the workspace")
		}
	}
	if len(ws.Files()) != 1 {
		t.Errorf("Remove took the implementation with it: %d files left", len(ws.Files()))
	}
}

// EVAL-45: a rejection must be readable afterwards.
//
// The blind specification tests were applied to a throwaway probe workspace and
// discarded, so the strongest gate in the system produced verdicts nobody could
// audit. Measured: an event bus was failed three times by
// TestSpec_AC3_UnsubscribeStopsDelivery, and the file that failed it existed
// nowhere in the record — whether the code had a race or the test asserted
// something a buffered channel cannot promise was simply unanswerable.
//
// It also makes the gate self-defeating exactly where it matters most: deciding
// whether a FAILING blind test is right is impossible once the test is gone,
// and that judgement is the largest remaining category of unexplained failure.
func TestEval45_TheBlindTestsAreKept(t *testing.T) {
	// P4-31: the most expensive single test in the tree, and still only 17%
	// of its package. See slowtest_test.go for the measurement, the decision
	// and the two options that were rejected.
	realToolchainTest(t, 315*time.Second)
	h := newHarness(t, func(c *Config) {
		c.SkipCompileGate = false
		c.ScratchDir = t.TempDir()
	})
	h.architect.replies = []string{onePlanTask}
	h.coder.replies = []string{"internal/x.go\n```go\npackage x\n\nfunc F() error { return nil }\n```"}
	h.tester.replies = []string{
		"internal/x_spec_test.go\n```go\npackage x\n\nimport \"testing\"\n\nfunc TestFSpec(t *testing.T) {\n	if F() != nil {\n		t.Fatal(\"F should return nil\")\n	}\n}\n```",
	}
	h.verifier.replies = []string{passVerdict}
	h.breaker.replies = []string{cleanBreaker}

	res, err := h.runner.Run(context.Background(), "g", "")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	r := res.Results[0]
	if len(r.Attempts) == 0 {
		t.Fatal("no attempts recorded")
	}

	var found *GeneratedFile
	for i := range r.Attempts {
		for j := range r.Attempts[i].SpecTests {
			if strings.HasSuffix(r.Attempts[i].SpecTests[j].Path, "_spec_test.go") {
				found = &r.Attempts[i].SpecTests[j]
			}
		}
	}
	if found == nil {
		t.Fatal("the tests that judged this task were not kept — a rejection cannot be reviewed")
	}
	if !strings.Contains(found.Content, "TestFSpec") {
		t.Errorf("the kept file is not the test that ran:\n%s", found.Content)
	}

	// Kept on a PASS as well as a failure. A reader comparing the two needs
	// both, and storing only failures would quietly bias the record.
	if r.Status != StatusVerified {
		t.Fatalf("fixture should have verified, got %s", r.Status)
	}
}

// EVAL-46: the acceptance author must not assert two things that cannot both
// hold.
//
// Recorded on the first run of the first sweep. The request asked for
// exponential backoff WITH a maximum delay, and the acceptance test demanded
// that the delay strictly grow on every attempt AND never exceed the cap. Those
// are contradictory the moment the cap binds — which is what a cap is.
//
//	policy_acceptance_test.go:23: delay must grow: attempt 5 delay 250ms <= prev 250ms
//
// Every task verified, the suite was green, and the run reported the goal as
// unmet on a test nothing could pass. This matters more than an ordinary false
// negative: the acceptance gate is the only check that reads the user's own
// words, so it is the one a reader trusts most.
func TestEval46_AcceptanceAssertionsMustBeConsistent(t *testing.T) {
	for _, want := range []string{
		"YOUR ASSERTIONS MUST BE CONSISTENT WITH EACH OTHER",
		"assert the limit and assert growth only up to it",
	} {
		if !strings.Contains(acceptanceSystem, want) {
			t.Errorf("the acceptance author is not warned about self-contradicting assertions: missing %q", want)
		}
	}
	// The rule it must not have displaced: covering the whole request is still
	// the primary instruction.
	if !strings.Contains(acceptanceSystem, "COVER THE WHOLE REQUEST") {
		t.Error("the coverage rule was lost while adding the consistency one")
	}
}

// EVAL-47: only a mechanical slip earns a second generation.
//
// A general "here is your error, try again" retry lived here before and was
// removed for recovering 0 of 14 attempts at 50-100k completion tokens each.
// Reintroducing it narrowly is only defensible if the narrowness is enforced,
// so this pins the boundary rather than the feature: the unused-variable class
// retries, the undefined-symbol class — which is what the deleted retry kept
// failing on — must not.
func TestEval47MechanicalErrorsOnly(t *testing.T) {
	cases := []struct {
		name   string
		output string
		want   bool
	}{
		{
			// The measured case: an event bus spec file discarded whole, so the
			// task verified on a compiler and two model opinions.
			name:   "unused variable",
			output: `vet.exe: internal\eventbus\bus_spec_test.go:117:2: ch declared and not used`,
			want:   true,
		},
		{
			name:   "unused import",
			output: "internal/cache/lru_spec_test.go:8:2: \"sync\" imported and not used",
			want:   true,
		},
		{
			name:   "missing comma",
			output: "internal/ini/parse_spec_test.go:42:31: missing ',' before newline in composite literal",
			want:   true,
		},
		{
			// The one the first version of this check MISSED, live, on the very
			// next sweep. Same family of punctuation slip as the case above, a
			// different sentence out of go/parser — and because the check was a
			// hand-written list of messages rather than a rule about compiler
			// phase, the blind gate went silent on the exact case the retry was
			// written to catch.
			name:   "expected semicolon found comma",
			output: `internal\iniconf\config_spec_test.go:52:15: expected ';', found ','`,
			want:   true,
		},
		{
			name:   "expected declaration",
			output: "internal/ini/parse_spec_test.go:7:1: expected declaration, found 'if'",
			want:   true,
		},
		{
			name:   "unclosed string",
			output: "internal/ini/parse_spec_test.go:19:20: string literal not terminated",
			want:   true,
		},
		{
			name:   "unexpected newline",
			output: "internal/ini/parse_spec_test.go:30:9: unexpected newline, expecting comma or }",
			want:   true,
		},
		{
			// The 0-for-14 class. The author reached for something that does not
			// exist — usually because a later task was going to write it — and no
			// amount of showing it the message conjures the symbol.
			name:   "undefined symbol",
			output: "internal/bus/bus_spec_test.go:31:12: undefined: NewSubscriber",
			want:   false,
		},
		{
			name:   "wrong argument count",
			output: "internal/bus/bus_spec_test.go:20:19: not enough arguments in call to New",
			want:   false,
		},
		{
			// A slip riding along with a real failure is the real failure. Retrying
			// spends a generation to fail on the second error.
			name: "mechanical plus semantic",
			output: "internal/bus/bus_spec_test.go:11:2: ch declared and not used\n" +
				"internal/bus/bus_spec_test.go:31:12: undefined: NewSubscriber",
			want: false,
		},
		{
			// Type-check, not parser: the author reached for a type that is not
			// there. Superficially close to the parser family and deliberately
			// excluded.
			name:   "wrong type in assignment",
			output: "internal/bus/bus_spec_test.go:14:9: cannot use \"x\" (untyped string constant) as int value in assignment",
			want:   false,
		},
		{
			name:   "nothing mechanical at all",
			output: "internal/bus/bus_spec_test.go:9:6: cannot use x (variable of type int) as string value",
			want:   false,
		},
		{
			name:   "empty",
			output: "",
			want:   false,
		},
	}
	for _, c := range cases {
		if got := mechanicalTestError(c.output); got != c.want {
			t.Errorf("%s: mechanicalTestError = %v, want %v", c.name, got, c.want)
		}
	}
}

// EVAL-48: the base URL a provider documents must work.
//
// Every provider documents its base URL with /v1 on the end; this codebase's
// convention is that the caller appends /v1/chat/completions. Pasting the
// documented value therefore built /api/v1/v1/chat/completions, and OpenRouter
// answers that with its marketing homepage under a 404 — so a whole sweep
// planned zero tasks in two seconds and the error was a wall of HTML.
//
// Both spellings have to resolve to the same endpoint.
func TestEval48BaseURLNormalization(t *testing.T) {
	cases := []struct{ in, want string }{
		{"https://openrouter.ai/api/v1", "https://openrouter.ai/api"},
		{"https://openrouter.ai/api/v1/", "https://openrouter.ai/api"},
		{"https://openrouter.ai/api", "https://openrouter.ai/api"},
		{"  https://openrouter.ai/api/v1  ", "https://openrouter.ai/api"},
		// Some people paste the whole endpoint out of a curl example.
		{"https://openrouter.ai/api/v1/chat/completions", "https://openrouter.ai/api"},
		// Local servers, with and without the suffix.
		{"http://100.64.0.1:8087", "http://100.64.0.1:8087"},
		{"http://100.64.0.1:8087/v1", "http://100.64.0.1:8087"},
		{"http://127.0.0.1:8000/", "http://127.0.0.1:8000"},
		// A v1 that is not the last segment belongs to the caller, not to us.
		{"https://proxy.internal/v1/upstream/openai", "https://proxy.internal/v1/upstream/openai"},
		{"", ""},
	}
	for _, c := range cases {
		if got := NormalizeBaseURL(c.in); got != c.want {
			t.Errorf("NormalizeBaseURL(%q) = %q, want %q", c.in, got, c.want)
		}
	}

	// The property that actually matters: documented and bare forms hit one URL.
	a := NormalizeBaseURL("https://openrouter.ai/api/v1") + "/v1/chat/completions"
	b := NormalizeBaseURL("https://openrouter.ai/api") + "/v1/chat/completions"
	if a != b || a != "https://openrouter.ai/api/v1/chat/completions" {
		t.Errorf("documented and bare forms differ: %q vs %q", a, b)
	}
}

// EVAL-53: the acceptance author is shown how the API is called.
//
// It was shown signatures only. `Rand func() float64` does not say whether
// returning 0 means "no jitter" or "no delay at all", so a test asked for three
// growing delays with Rand returning 0, got `0s 0s 0s`, and reported a correct
// full-jitter retry package as not doing what was asked. The package's own
// passing test contained the answer in one line.
func TestEval53AcceptanceSeesUsage(t *testing.T) {
	spec := []GeneratedFile{{
		Path:    "internal/retry/policy_spec_test.go",
		Content: "package retry\n\nfunc TestSpec(t *testing.T) {\n\tp.Rand = func() float64 { return 1.0 }\n}\n",
	}}
	own := []GeneratedFile{
		{Path: "internal/retry/policy.go", Content: "package retry\n\ntype Policy struct{}\n"},
		{Path: "internal/retry/policy_test.go", Content: "package retry\n\nfunc TestOwn(t *testing.T) {}\n"},
	}

	usage := UsageExamples(spec, own, 24000)
	if len(usage) != 2 {
		t.Fatalf("got %d usage files, want 2 (the spec test and the coder's own test)", len(usage))
	}
	// Blind spec tests first: least circular evidence available.
	if !strings.Contains(usage[0].Path, "spec_test") {
		t.Errorf("first example is %s, want the blind specification test", usage[0].Path)
	}
	// Implementation files are not usage examples.
	for _, f := range usage {
		if !strings.HasSuffix(f.Path, "_test.go") {
			t.Errorf("%s is not a test file and must not be offered as a usage example", f.Path)
		}
	}

	prompt := acceptanceUser("build a retry package", own, usage, "retry",
		"internal/retry/acceptance_test.go", "rigrun.local/app")
	if !strings.Contains(prompt, "return 1.0") {
		t.Error("the calling convention never reached the acceptance author")
	}
	// And it must be framed so the examples cannot become a rubber stamp: they
	// define how to call, never what is correct.
	if !strings.Contains(prompt, "Do NOT read them for what is correct") {
		t.Error("usage examples were shown without the warning that keeps them from defining correctness")
	}

	// The budget is a byte budget, so one huge file cannot crowd out the rest.
	big := []GeneratedFile{{Path: "a_test.go", Content: strings.Repeat("x", 500)}}
	if got := UsageExamples(big, nil, 100); len(got) != 0 {
		t.Errorf("a file over budget was included anyway: %d files", len(got))
	}
}

// EVAL-54: "acceptance failed and nothing else did" is reported as such.
//
// It is not a pass and does not soften OK. But every measured instance of that
// exact combination was the acceptance test misusing the API, and collapsing it
// into the same message as "acceptance failed and so did the suite" throws away
// the first thing a reader needs to know.
func TestEval54OnlyGateFailed(t *testing.T) {
	yes, no := true, false
	green := []TaskResult{{
		Task: Task{ID: "T1"}, Status: StatusVerified,
		Compiled: &yes, SpecTested: &yes,
	}}
	okSuite := &SuiteState{Ran: true, OK: true}

	if !allOtherGatesPassed(green, okSuite) {
		t.Error("a fully green run was not recognised as such")
	}

	// Every one of these must withhold the claim.
	cases := []struct {
		name  string
		done  []TaskResult
		suite *SuiteState
	}{
		{"suite is red", green, &SuiteState{Ran: true, OK: false}},
		// Unknown is not green. This is the whole three-state rule.
		{"suite never ran", green, &SuiteState{Ran: false, OK: false}},
		{"no suite at all", green, nil},
		{"no tasks", nil, okSuite},
		{"a task is unverified", []TaskResult{{Task: Task{ID: "T1"}, Status: StatusUnverified, Compiled: &yes, SpecTested: &yes}}, okSuite},
		{"a task did not compile", []TaskResult{{Task: Task{ID: "T1"}, Status: StatusVerified, Compiled: &no, SpecTested: &yes}}, okSuite},
		{"compilation unknown", []TaskResult{{Task: Task{ID: "T1"}, Status: StatusVerified, Compiled: nil, SpecTested: &yes}}, okSuite},
		{"blind tests failed", []TaskResult{{Task: Task{ID: "T1"}, Status: StatusVerified, Compiled: &yes, SpecTested: &no}}, okSuite},
		// The event bus case: the gate went silent, so nothing was checked by
		// execution and this claim has no standing.
		{"blind gate never ran anywhere", []TaskResult{{Task: Task{ID: "T1"}, Status: StatusVerified, Compiled: &yes, SpecTested: nil}}, okSuite},
	}
	for _, c := range cases {
		if allOtherGatesPassed(c.done, c.suite) {
			t.Errorf("%s: claimed every other gate passed when it did not", c.name)
		}
	}
}

// EVAL-55: the attack report is bounded by what an attack report is.
//
// Measured across eight runs, the report used 200, 396, 659, 704, 748, 1144 and
// 1197 completion tokens. Twice in those same eight it ran to the 200000 ceiling
// instead and was truncated mid-object — 25% of runs, roughly forty minutes
// each, and on BOTH occasions every finding afterwards failed to become a test.
// So the run paid forty minutes and lost the breaker gate entirely, while the
// event log blamed "not valid JSON".
//
// The ceiling is not the guardrail people assume. Before the budgets were
// raised, the same runaway truncated in seconds and the re-ask recovered it.
func TestEval55BreakerReportBudget(t *testing.T) {
	c := Config{}.withDefaults()

	if c.BreakerReportMaxTokens <= 0 {
		t.Fatal("the attack report has no ceiling of its own")
	}
	// Large enough that a model which reasons before answering is not clipped.
	const largestObserved = 1197
	if c.BreakerReportMaxTokens < largestObserved*10 {
		t.Errorf("report ceiling %d is too tight against a largest-observed report of %d",
			c.BreakerReportMaxTokens, largestObserved)
	}
	// Small enough that a runaway is cut off in minutes, not tens of minutes.
	if c.BreakerReportMaxTokens >= c.BreakerMaxTokens {
		t.Errorf("report ceiling %d is not smaller than the test-writing ceiling %d — "+
			"the whole point is that a one-line-findings object and a generated test file "+
			"are different artifacts", c.BreakerReportMaxTokens, c.BreakerMaxTokens)
	}
	// The breaker's test writing keeps its large budget: that one emits code.
	if c.BreakerMaxTokens < 100000 {
		t.Errorf("test-writing ceiling dropped to %d; that role emits whole files", c.BreakerMaxTokens)
	}

	// An explicit setting is honoured, so this stays tunable.
	custom := Config{BreakerReportMaxTokens: 5000}.withDefaults()
	if custom.BreakerReportMaxTokens != 5000 {
		t.Errorf("explicit report ceiling was overwritten with %d", custom.BreakerReportMaxTokens)
	}
}

// EVAL-56: a re-ask after a runaway does not get the same budget again.
func TestEval56RetryBudgetAfterTruncation(t *testing.T) {
	// Truncation means this sample does not terminate. Handing it the same
	// ceiling buys a second full-length runaway — that is how one bad generation
	// became eighty minutes rather than forty.
	if got := retryReportBudget(24000, true); got >= 24000 {
		t.Errorf("after truncation the retry got %d, want less than 24000", got)
	}
	// Ordinary malformed JSON is genuinely stochastic and recovers, so it is
	// left alone.
	if got := retryReportBudget(24000, false); got != 24000 {
		t.Errorf("after ordinary bad JSON the retry got %d, want the full 24000", got)
	}
	// Never zero: a budget of nothing produces nothing, which would convert a
	// recoverable failure into a guaranteed one.
	for _, base := range []int{1, 2, 0} {
		if got := retryReportBudget(base, true); got <= 0 {
			t.Errorf("retryReportBudget(%d, true) = %d, must never be zero", base, got)
		}
	}
}

// EVAL-57: the acceptance author is told to anchor assertions in the request.
//
// Three distinct causes have now produced the same symptom — a correct project
// reported as not doing what was asked:
//
//	A  a guessed calling convention (Rand()=0 under full jitter)
//	B  an assertion contradicting the request's explicit words
//	C  two assertions that cannot both hold (growth plus a cap)
//
// B is this one. A request said callbacks run "on transition"; the test built a
// single transition and demanded the entry callback fire twice, which requires
// construction to count as a transition. The rule asking for the request's words
// in failure messages already existed and was treated as formatting advice. It
// is the mechanism: a message forced to quote "on transition" makes the
// contradiction visible while it is being written.
func TestEval57AcceptanceAnchorsAssertions(t *testing.T) {
	for _, want := range []string{
		"THIS IS NOT DECORATION",
		"delete the assertion",
		"on transition",
	} {
		if !strings.Contains(acceptanceSystem, want) {
			t.Errorf("the acceptance author is not told %q", want)
		}
	}

	// All three causes must stay named. Each was paid for with a run that
	// reported working software as broken, and a rule with its reproduction
	// deleted is a rule that gets softened by the next person who reads it.
	for _, cause := range []string{
		"full jitter",   // A
		"on transition", // B
		"maximum delay", // C
	} {
		if !strings.Contains(acceptanceSystem, cause) {
			t.Errorf("the measured reproduction for %q is no longer in the prompt", cause)
		}
	}
}

// EVAL-58: a role's token budget must be servable by the model that role runs on.
//
// The single worst defect the run series produced, and it was invisible because
// its symptom read like a pass.
//
// writeAttackTest runs on the TESTER endpoint but was handed BreakerMaxTokens.
// When the breaker ceiling was raised to 200000, every one of those calls became
// a request a 131072-window model cannot serve:
//
//	max_tokens=200000 cannot be greater than max_model_len=max_total_tokens=131072
//
// vLLM rejects it with a 400 before generating anything. The caller returned nil
// on error without saying why, so the run reported "could not turn a finding
// into a test" and then "no finding reproduced" — which a reader takes to mean
// the code withstood attack. It means no attack was ever run. Verified across
// runs with breaker reports of 615, 1053 and 200611 tokens: 100% failure, wholly
// independent of the runaway.
func TestEval58AttackTestBudgetIsServable(t *testing.T) {
	// Asserting the CONSTANT is not enough, and the first version of this test
	// proved it: re-tying the call site back to r.cfg.BreakerMaxTokens left the
	// test green, because a good number existing says nothing about the good
	// number being used. This drives the real call path against a server that
	// enforces a window, which is the only thing that would have caught it.
	const window = 131072
	fence := "```"
	file := "internal/x/x_attack_test.go" + "\n" + fence + "go" + "\n" +
		"package x" + "\n" + "\n" + "func TestAttack(t *testing.T) {}" + "\n" + fence

	var rejected, served int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		asked, _ := req["max_tokens"].(float64)
		w.Header().Set("Content-Type", "application/json")

		if int(asked) > window {
			// vLLM's refusal, in its own words.
			rejected++
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{
				"message": "max_tokens=" + strconv.Itoa(int(asked)) +
					" cannot be greater than max_model_len=max_total_tokens=" +
					strconv.Itoa(window) + ". Please request fewer output tokens.",
				"type": "BadRequestError", "code": 400,
			}})
			return
		}
		served++
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{
			"message":       map[string]any{"content": file},
			"finish_reason": "stop",
		}}})
	}))
	defer srv.Close()

	reg := backend.NewRoleRegistry()
	for _, role := range []backend.Role{backend.RoleCoder, backend.RoleVerifier, backend.RoleBreaker, backend.RoleTester} {
		if err := reg.Set(role, srv.URL, "local-model"); err != nil {
			t.Fatalf("registry: %v", err)
		}
	}
	runner, err := NewRunner(NewClient(10*time.Second), Config{Roles: reg, SkipTests: true,
		Architect: Endpoint{BaseURL: srv.URL, Model: "local-model"}})
	if err != nil {
		t.Fatalf("NewRunner: %v", err)
	}

	tests := runner.writeAttackTest(context.Background(), Task{ID: "T1"},
		[]GeneratedFile{{Path: "internal/x/x.go", Content: "package x" + "\n"}},
		"x", "internal/x/x_attack_test.go", 1,
		Attack{Input: "New(0)", Expected: "an error", Actual: "panic", Severity: "high"})

	if len(tests) == 0 {
		t.Fatalf("no attack test was produced against a %d-window model "+
			"(rejected=%d served=%d) - this is the failure that disabled the "+
			"breaker gate for the entire run series while reporting "+
			"'no finding reproduced'", window, rejected, served)
	}
	if served == 0 {
		t.Error("the endpoint never served a request it could actually satisfy")
	}
}

// EVAL-59: an over-large budget is clamped, not fatal.
//
// The specific mismatch above is fixed, but the CLASS recurs the moment anyone
// points a role at a smaller model. A configuration mismatch should cost a
// slower call, never a silently disabled gate.
func TestEval59BudgetCeilingRecovery(t *testing.T) {
	// The server states its own limit; that is more reliable than any number
	// this process could guess about a model it does not host.
	cases := []struct {
		name     string
		upstream string
		want     int
		ok       bool
	}{
		{
			name:     "vllm phrasing",
			upstream: "max_tokens=200000 cannot be greater than max_model_len=max_total_tokens=131072. Please request fewer output tokens.",
			want:     131072, ok: true,
		},
		{
			name:     "without the max_total_tokens alias",
			upstream: "max_tokens=90000 cannot be greater than max_model_len=32768",
			want:     32768, ok: true,
		},
		{
			name:     "an unrelated failure is not a budget problem",
			upstream: "model not found",
			ok:       false,
		},
	}
	for _, c := range cases {
		got, ok := budgetCeilingFrom(&EndpointError{Upstream: c.upstream, StatusCode: 400})
		if ok != c.ok || (c.ok && got != c.want) {
			t.Errorf("%s: got (%d, %v), want (%d, %v)", c.name, got, ok, c.want, c.ok)
		}
	}

	// A non-endpoint error must not be mistaken for one.
	if _, ok := budgetCeilingFrom(errors.New("context deadline exceeded")); ok {
		t.Error("a plain error was read as a budget rejection")
	}
}

// EVAL-60: the acceptance test gets the same mechanical recovery as the blind test.
//
// The recovery was wired into one of the two paths that need it. Measured on the
// event bus goal, in a single run: the blind tester wrote `ch declared and not
// used`, recovered on one re-ask, and the recovered test then caught a real
// defect. The acceptance author made the IDENTICAL slip in its own file four
// lines further down and was thrown away — so the one check in the whole run
// that reads the user's own words never ran, over an unused variable.
//
// Losing it costs more than losing any other gate: every other check grades work
// against criteria the architect wrote.
func TestEval60AcceptanceRecoversMechanicalSlips(t *testing.T) {
	// Both paths must agree on what is recoverable, or the asymmetry returns in
	// a different shape.
	recoverable := []string{
		`internal\eventbus\eventbus_acceptance_test.go:99:2: ch declared and not used`,
		"internal/x/x_acceptance_test.go:52:15: expected ';', found ','",
	}
	for _, out := range recoverable {
		if !mechanicalTestError(out) {
			t.Errorf("acceptance would not recover from a slip the blind gate recovers from:\n  %s", out)
		}
	}

	// And neither path may recover from an author reaching for something that is
	// not there. For acceptance that is not even a failure — "the entry point
	// the request describes was never built" is the most useful answer this gate
	// can give, and rewriting it away would destroy exactly that.
	unrecoverable := []string{
		"internal/x/x_acceptance_test.go:31:12: undefined: NewSubscriber",
		"internal/x/x_acceptance_test.go:20:19: not enough arguments in call to New",
	}
	for _, out := range unrecoverable {
		if mechanicalTestError(out) {
			t.Errorf("acceptance would rewrite away a real answer:\n  %s", out)
		}
	}
}

// EVAL-61: on a multi-package project, the surface says which package.
//
// The first multi-package build to finish was lost to this. A REST service
// passed four of four tasks with every blind test green, and its acceptance file
// failed to compile with `undefined: Recoverer` — a function that existed and
// worked, in internal/httputil, while the test was written in package api.
//
// The author was shown a flat sorted list of bare signatures under the heading
// "everything the finished project exposes". Nothing in it carried a package, so
// there was no way to know a qualifier was needed. The whole file was discarded,
// and the one check that reads the user's own words never ran.
func TestEval61SurfaceIsPackageQualified(t *testing.T) {
	built := []GeneratedFile{
		{Path: "internal/api/handler.go", Content: "package api\n\nfunc NewRouter() http.Handler { return nil }\n"},
		{Path: "internal/httputil/httputil.go", Content: "package httputil\n\nfunc Recoverer(next http.Handler) http.Handler { return nil }\n"},
		{Path: "internal/store/store.go", Content: "package store\n\nfunc New() *Store { return nil }\n"},
	}
	const module = "rigrun.local/app"

	got := CallableListByPackage(built, module, "api")

	// The import path is the thing the test file actually needs.
	if !strings.Contains(got, `import "rigrun.local/app/internal/httputil"`) {
		t.Errorf("no import path for the package that broke the build:\n%s", got)
	}
	if !strings.Contains(got, "httputil.Name") {
		t.Errorf("no indication that httputil symbols need qualifying:\n%s", got)
	}
	// And the author's own package must be marked as needing none, because that
	// is the distinction it has to act on.
	if !strings.Contains(got, "YOUR TEST LIVES HERE") {
		t.Errorf("the author's own package is not identified:\n%s", got)
	}
	// A symbol must not be listed without its package anywhere.
	for _, sym := range []string{"Recoverer", "NewRouter", "New"} {
		if !strings.Contains(got, sym) {
			t.Errorf("%s vanished from the surface entirely:\n%s", sym, got)
		}
	}

	// The prompt has to carry it through, or the grouping is decoration.
	prompt := acceptanceUser("build a REST service", built, nil, "api",
		"internal/api/handler_acceptance_test.go", module)
	if !strings.Contains(prompt, `import "rigrun.local/app/internal/httputil"`) {
		t.Error("the package-qualified surface never reached the acceptance author")
	}
	if !strings.Contains(prompt, "must be imported and called with") {
		t.Error("the author is shown packages but never told to qualify across them")
	}
}

// EVAL-62: a claim that was never executed is never described as reproduced.
//
// A query-engine task was failed with "2 high-severity finding(s) reproduced
// when executed" while both of those claims carried the event "could not turn a
// finding into a test — kept as an unconfirmed claim". Nothing had been
// executed. The message asserted the single thing the run knew to be false.
//
// The BLOCKING is defensible: the task's blind gate returned no verdict, so
// nothing vouched for the code and an unexecuted claim had nothing to lose to.
// The DESCRIPTION was not. This system's whole argument is that execution
// outranks opinion, and it cannot make that argument in language that dresses an
// opinion up as an execution.
func TestEval62UnexecutedClaimsNotCalledReproduced(t *testing.T) {
	// The failure text is built from two counts, so pin the shape of all three
	// cases rather than one string.
	cases := []struct {
		name              string
		landed            int
		blockedUnexecuted int
		mustSay           []string
		mustNotSay        []string
	}{
		{
			name: "genuinely reproduced", landed: 2, blockedUnexecuted: 0,
			mustSay: []string{"reproduced when executed"},
		},
		{
			// The measured case.
			name: "none executed", landed: 2, blockedUnexecuted: 2,
			mustSay:    []string{"could NOT be executed", "nothing else vouches"},
			mustNotSay: []string{"reproduced when executed"},
		},
		{
			name: "some of each", landed: 3, blockedUnexecuted: 1,
			mustSay: []string{"reproduced when executed", "could not be executed"},
		},
	}

	for _, c := range cases {
		got := attackFailureReason(c.landed, c.blockedUnexecuted)
		for _, want := range c.mustSay {
			if !strings.Contains(got, want) {
				t.Errorf("%s: %q does not mention %q", c.name, got, want)
			}
		}
		for _, never := range c.mustNotSay {
			if strings.Contains(got, never) {
				t.Errorf("%s: %q claims execution that never happened", c.name, got)
			}
		}
	}
}

// EVAL-63: a slip the compiler has already corrected is recoverable.
//
// Found the moment the breaker gate started working at all. The first attack
// test this system ever succeeded in writing failed on:
//
//	entryA.value undefined (type *list.Element has no field or method value, but does have Value)
//
// A capitalisation slip, with the correction supplied in the same sentence. By
// the compiler-phase rule that is a type-check error and would not retry — but
// the phase rule is a proxy for the real question, which is whether the author
// already has what it needs. Here the diagnostic carries its own answer.
//
// This matters more than it looks: an unconfirmed claim BLOCKS a task when
// nothing else vouches for the code, so a lower-case v can fail a task outright.
func TestEval63CompilerSuggestedFixesRetry(t *testing.T) {
	// The measured case, verbatim from the live run.
	suggested := `internal\cache\cache_attack_test.go:19:20: entryA.value undefined ` +
		"(type *list.Element has no field or method value, but does have Value)"
	if !mechanicalTestError(suggested) {
		t.Error("a correction the compiler supplied itself was treated as unrecoverable")
	}

	// vet's signature diagnostics, caught live on the first repository-mode run.
	// The correct form is printed inside the error itself.
	sig := `cmd\tessera\diff_test.go:8:1: wrong signature for TestDiffReceiptsPackMismatch, must be: func TestDiffReceiptsPackMismatch(t *testing.T)`
	if !mechanicalTestError(sig) {
		t.Error("a vet signature error carrying its own correction was treated as unrecoverable")
	}

	// The line stays where it was for everything else. A bare undefined offers no
	// alternative because there is none — usually a later task was going to write
	// the thing — and that is the class a general retry failed on 14 times of 14.
	for _, msg := range []string{
		"internal/bus/bus_attack_test.go:31:12: undefined: NewSubscriber",
		"internal/bus/bus_attack_test.go:20:19: not enough arguments in call to New",
		"internal/bus/bus_attack_test.go:9:6: cannot use x (variable of type int) as string value",
	} {
		if mechanicalTestError(msg) {
			t.Errorf("still-unrecoverable diagnostic was marked retryable:\n  %s", msg)
		}
	}

	// And a suggestion riding along with a genuine failure is still the genuine
	// failure — the all-diagnostics-must-qualify rule has to survive this.
	mixed := "a_test.go:19:20: x.value undefined (type T has no field or method value, but does have Value)\n" +
		"a_test.go:31:12: undefined: NewSubscriber"
	if mechanicalTestError(mixed) {
		t.Error("a suggestion alongside a real failure was treated as recoverable")
	}
}

// EVAL-64: a task adding a NEW file to an existing package is told what that
// package already declares.
//
// Found on the first repository-mode run against real code. The task was "add a
// diff subcommand", the new file was cmd/tessera/diff.go, and the coder wrote
// its own canonicalJSON helper. The package already had one at
// cmd/tessera/main.go:601, so the build broke on:
//
//	cmd\tessera\main.go:601:6: canonicalJSON redeclared in this block
//
// existingSources shows only the files a task SAYS IT WILL TOUCH, so a task
// creating a new file saw nothing of the package it was joining. Two harms: the
// collision itself, and the blame — Go reports a redeclaration at one of the two
// sites, it picked the user's untouched file, and the run announced
// "pre-existing errors in cmd/tessera/main.go" about a file that vets clean.
func TestEval64CoderSeesPackageNeighbours(t *testing.T) {
	base := &Baseline{
		Root: `C:\tessera`,
		Files: []GeneratedFile{
			{Path: "cmd/tessera/main.go", Content: "package main\n\n" +
				"type receipt struct {\n\tPack string\n\tReport map[string]any\n\tDigest string\n}\n\n" +
				"func canonicalJSON(v any) ([]byte, error) { return nil, nil }\n" +
				"func readReceiptFile(path string) (*receipt, error) { return nil, nil }\n"},
			// A different package: its names do not collide and must not be listed.
			{Path: "rulestest/rules.go", Content: "package rulestest\n\nfunc Unrelated() {}\n"},
		},
	}
	task := Task{ID: "T1", Title: "Implement diff", Files: []string{"cmd/tessera/diff.go"}}

	got := packageNeighbours(base, task)

	for _, want := range []string{"canonicalJSON", "readReceiptFile", "cmd/tessera"} {
		if !strings.Contains(got, want) {
			t.Errorf("the coder is not told about %q:\n%s", want, got)
		}
	}
	// The SHAPE, not merely the name.
	//
	// A name list said canonicalJSON was taken and the run still failed, three
	// attempts later, on `r1.Metrics undefined (type *receipt has no field or
	// method Metrics)`. The real struct keeps its metrics inside a
	// Report map[string]any. Knowing a type exists is worthless without knowing
	// what is in it.
	if !strings.Contains(got, "Report map[string]any") {
		t.Errorf("the coder is told the receipt type exists but not what it contains:\n%s", got)
	}
	if !strings.Contains(got, "A field that is not listed here does not exist") {
		t.Errorf("the shape is shown without saying it is exhaustive:\n%s", got)
	}
	// Bodies stay out: the coder needs the data's shape, not the logic.
	if strings.Contains(got, "return nil, nil") {
		t.Errorf("function bodies leaked into the neighbours block:\n%s", got)
	}

	if !strings.Contains(got, "Do NOT declare any of these again") {
		t.Errorf("names are listed without saying they are taken:\n%s", got)
	}
	// A name from another package is not a collision and listing it would teach
	// the coder that a symbol it cannot call exists.
	if strings.Contains(got, "Unrelated") {
		t.Errorf("a different package's names were included:\n%s", got)
	}

	// It must reach the coder through THE REAL RUN PATH, not merely through a
	// direct call to coderUser.
	//
	// The first version of this test called coderUser itself, and unwiring the
	// argument in run.go left it green. That is the precise defect this codebase
	// keeps producing — a finished component with nothing calling it — so the
	// assertion has to be that the runner passes it, not that the function works.
	var coderPrompt string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		for _, m := range req.Messages {
			if m.Role == "user" && strings.Contains(m.Content, "TASK T1") && coderPrompt == "" {
				coderPrompt = m.Content
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{
			"message":       map[string]any{"content": "no files"},
			"finish_reason": "stop",
		}}})
	}))
	defer srv.Close()

	reg := backend.NewRoleRegistry()
	for _, role := range []backend.Role{backend.RoleCoder, backend.RoleVerifier, backend.RoleBreaker, backend.RoleTester} {
		if err := reg.Set(role, srv.URL, "m"); err != nil {
			t.Fatalf("registry: %v", err)
		}
	}
	runner, err := NewRunner(NewClient(10*time.Second), Config{
		Roles: reg, SkipTests: true, Baseline: base, MaxAttempts: 1,
		Architect: Endpoint{BaseURL: srv.URL, Model: "m"},
	})
	if err != nil {
		t.Fatalf("NewRunner: %v", err)
	}
	runner.runTask(context.Background(), task, "", nil)

	if coderPrompt == "" {
		t.Fatal("the coder was never called")
	}
	if !strings.Contains(coderPrompt, "canonicalJSON") {
		t.Error("packageNeighbours is computed but the runner never passes it to the coder")
	}

	// A task EDITING a file it declares must not be told its own file's names
	// are off-limits — that would forbid it from re-emitting them.
	editing := Task{ID: "T2", Files: []string{"cmd/tessera/main.go"}}
	if out := packageNeighbours(base, editing); strings.Contains(out, "canonicalJSON") {
		t.Errorf("a task editing main.go was told not to redeclare main.go's own names:\n%s", out)
	}

	// Greenfield builds have no baseline and must be unaffected.
	if out := packageNeighbours(nil, task); out != "" {
		t.Errorf("a greenfield build got a neighbours block: %q", out)
	}
}

// EVAL-65: "pre-existing" is proven, not inferred from where the caret landed.
//
// The compile gate excuses a task when every error names a file it does not
// own. That rule exists for a good reason — one broken file otherwise fails
// every task after it — but it reads the compiler's CHOICE OF LOCATION as
// evidence of cause, and for a redeclaration those are different things: Go
// reports the collision at one of the two sites and may pick the innocent one.
//
// Measured against a real repository. A new file declared canonicalJSON, the
// package already had one, and the error landed on the user's untouched
// main.go. The run announced "pre-existing errors in cmd/tessera/main.go" about
// a file that vets clean on its own, excused the task that caused it, and sent
// the user looking for a bug in their own code.
//
// The check is one extra compile: build the same tree WITHOUT this task's files.
// Clean without them means the breakage arrived with them.
func TestEval65PreExistingIsVerified(t *testing.T) {
	// P4-31: measured at 93s. See slowtest_test.go.
	realToolchainTest(t, 93*time.Second)
	dir := t.TempDir()

	base := []GeneratedFile{{
		Path:    "pkg/main.go",
		Content: "package pkg\n\nfunc canonicalJSON() int { return 1 }\n",
	}}
	// A new file that redeclares a name the package already has.
	colliding := GeneratedFile{
		Path:    "pkg/diff.go",
		Content: "package pkg\n\nfunc canonicalJSON() int { return 2 }\n",
	}

	full := NewWorkspace()
	full.Apply(base)
	full.Apply([]GeneratedFile{colliding})
	gate := CompileWorkspace(context.Background(), dir, full, 90*time.Second, ModulePath)
	if !gate.Ran {
		t.Skip("no Go toolchain available")
	}
	if gate.OK {
		t.Fatal("the fixture does not reproduce a redeclaration")
	}

	// The old rule's premise: every error names a file the task does not own.
	owned := map[string]bool{"pkg/diff.go": true}
	_, allForeign := ErrorsOutsideOwnedFiles(gate.Output, owned)
	if !allForeign {
		t.Skip("this toolchain reports the collision at the new file, so the misattribution cannot arise")
	}

	// The verification that has to override it: without the task's file, the
	// project is clean, so the breakage is the task's.
	without := NewWorkspace()
	without.Apply(base)
	baseGate := CompileWorkspace(context.Background(), dir, without, 90*time.Second, ModulePath)
	if !baseGate.Ran || !baseGate.OK {
		t.Fatalf("the baseline should compile on its own:\n%s", baseGate.Output)
	}

	// Now assert what the RUNNER does with that, not merely that the facts hold.
	//
	// A logging test would have passed against the bug. Twice today a test that
	// exercised a helper instead of the wiring stayed green while the feature
	// was disconnected, so this drives runTask and reads the events it emits.
	var served int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		served++
		w.Header().Set("Content-Type", "application/json")
		body := "pkg/diff.go\n```go\n" + colliding.Content + "```"
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{
			"message":       map[string]any{"content": body},
			"finish_reason": "stop",
		}}})
	}))
	defer srv.Close()

	reg := backend.NewRoleRegistry()
	for _, role := range []backend.Role{backend.RoleCoder, backend.RoleVerifier, backend.RoleBreaker, backend.RoleTester} {
		if err := reg.Set(role, srv.URL, "m"); err != nil {
			t.Fatalf("registry: %v", err)
		}
	}

	var events []Event
	runner, err := NewRunner(NewClient(30*time.Second), Config{
		Roles: reg, MaxAttempts: 1, SkipTests: true, SkipBreaker: true,
		ScratchDir: dir,
		Architect:  Endpoint{BaseURL: srv.URL, Model: "m"},
	})
	if err != nil {
		t.Fatalf("NewRunner: %v", err)
	}
	runner.OnEvent = func(e Event) { events = append(events, e) }

	prior := []TaskResult{{Task: Task{ID: "T0"}, Status: StatusVerified, Files: base}}
	runner.runTask(context.Background(), Task{ID: "T1", Files: []string{"pkg/diff.go"}}, "", prior)

	var excused, blamed bool
	for _, e := range events {
		if strings.Contains(e.Message, "the project does not build because of earlier work") {
			excused = true
		}
		if strings.Contains(e.Message, "the breakage is this task's") {
			blamed = true
		}
	}
	if excused && !blamed {
		t.Error("the task was excused as 'earlier work' for a collision it caused, " +
			"and the user's untouched file was named as the defect")
	}
	if !blamed {
		t.Error("the runner never verified the pre-existing claim against a build without this task")
	}
}

// EVAL-66: a finding whose fields are not all strings is still a finding.
//
// Every field of an Attack is prose and the prompt asks for prose, but a model
// describing an input sometimes writes the value itself: ["a","b"] for a list,
// 2 for a count. Strict decoding rejected the whole report on the first such
// field, and the caller then failed the TASK with "adversarial pass did not
// complete" — for a JSON shape, about code that was never the problem.
//
// Measured on the first Python run: two of four tasks lost that way, one to
// `cannot unmarshal array` and one to `cannot unmarshal number`.
func TestEval66AttackFieldsTolerateShapes(t *testing.T) {
	raw := `{"attacks":[
	  {"input":["a","b"],"expected":2,"actual":1,"severity":"high"},
	  {"input":{"n":3,"mode":"strict"},"expected":"an error","actual":true,"severity":"medium"},
	  {"input":"plain","expected":"x","actual":"y","severity":"low"}
	]}`

	report, err := ParseAttackReport(raw)
	if err != nil {
		t.Fatalf("a report with non-string fields was rejected outright: %v", err)
	}
	if len(report.Attacks) != 3 {
		t.Fatalf("kept %d findings, want 3", len(report.Attacks))
	}

	// An array becomes a readable list, not Go syntax and not JSON.
	if got := report.Attacks[0].Input; got != "a, b" {
		t.Errorf("array input rendered as %q, want %q", got, "a, b")
	}
	// A whole number is an integer, because these strings get pasted into tests.
	if got := report.Attacks[0].Expected; got != "2" {
		t.Errorf("numeric expected rendered as %q, want %q", got, "2")
	}
	// An object is rendered by key, sorted so the same finding reads the same
	// way twice.
	if got := report.Attacks[1].Input; got != "mode: strict, n: 3" {
		t.Errorf("object input rendered as %q", got)
	}
	if got := report.Attacks[1].Actual; got != "true" {
		t.Errorf("bool actual rendered as %q, want %q", got, "true")
	}
	// Plain strings are untouched.
	if got := report.Attacks[2].Input; got != "plain" {
		t.Errorf("string input was altered to %q", got)
	}

	// Coercion must not invent a finding. An input that carries no readable
	// content is still dropped, exactly as before.
	empty, err := ParseAttackReport(`{"attacks":[{"input":[],"expected":"x","actual":"y","severity":"high"}]}`)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(empty.Attacks) != 0 {
		t.Errorf("an empty input was kept as a finding: %+v", empty.Attacks)
	}
}

// EVAL-67: race-detector availability is asked of the toolchain, not guessed.
//
// The detector is the only check that can judge "safe for concurrent use" —
// reading the code just shows a mutex and proves nothing — so getting this
// wrong is expensive in both directions.
//
// The old guard read os.Getenv("CGO_ENABLED") and looked for gcc on PATH. Go
// keeps both CGO_ENABLED and CC in its OWN persisted config, which the
// environment does not reflect:
//
//	pinned CC, gcc not on PATH   -> answered "no", detector silently skipped
//	gcc on PATH, go env CGO=0    -> answered "yes", every Go run then failed
//	                                with "-race requires cgo"
//
// The second is the dangerous one: a missing check turned into a broken build.
// Measured here — this machine has CC pinned to a MinGW gcc that is not on PATH.
func TestEval67RaceGuardAsksToolchain(t *testing.T) {
	// P4-31: measured at 45s. See slowtest_test.go.
	realToolchainTest(t, 45*time.Second)
	if !commandAvailable("go") {
		t.Skip("no Go toolchain")
	}

	cgo := goEnv("CGO_ENABLED")
	cc := goEnv("CC")
	got := raceDetectorAvailable()

	// Whatever this machine is configured as, the answer has to MATCH what the
	// toolchain would actually do — that is the whole contract.
	wantPossible := cgo == "1" && cc != ""
	if wantPossible && !got {
		t.Errorf("cgo is enabled and CC is %q, but the guard says the detector is unavailable", cc)
	}
	if cgo == "0" && got {
		t.Error("go env reports CGO_ENABLED=0, yet the guard would add -race — " +
			"every Go run would fail with \"-race requires cgo\"")
	}

	// And the guard must not depend on the process environment, which is what
	// made it wrong before. Clearing the variable must not change the answer.
	t.Setenv("CGO_ENABLED", "")
	if again := raceDetectorAvailable(); again != got {
		t.Errorf("the answer changed with the environment variable cleared (%v -> %v); "+
			"it is reading the environment instead of the toolchain", got, again)
	}
	t.Logf("CGO_ENABLED=%q CC=%q raceDetectorAvailable=%v", cgo, cc, got)
}

// EVAL-68: a TypeScript repository build is actually type-checked.
//
// Before this, a .tsx file matched no toolchain: the run reported "no recognised
// toolchain — nothing was executed", every gate was absent, and the task was
// judged on two model opinions while showing a green badge. That is worse than
// refusing the task, because it looks like success.
//
// The hard part is not the command, it is node_modules. Type-checking React
// needs @types/react, the tsconfig's types, and every dependency's .d.ts files,
// and the baseline loader excludes node_modules — correctly, since it is often
// hundreds of thousands of files. So the workspace gets the source and none of
// the types, and tsc either cannot start or invents thousands of errors about
// missing modules.
//
// This drives the real path: a scratch base, a real junction to a real
// node_modules, and a real tsc run over a file with a real type error.
func TestEval68TypeScriptRepoIsChecked(t *testing.T) {
	// P4-31: measured at 15s. See slowtest_test.go.
	realToolchainTest(t, 15*time.Second)
	repo := desktopRepoForTest(t)
	if _, err := os.Stat(filepath.Join(repo, "node_modules")); err != nil {
		t.Skip("no node_modules to lend")
	}
	if !commandAvailable("npx") {
		t.Skip("npx not installed")
	}

	// A toolchain must be found for .tsx at all.
	scratch := t.TempDir()
	work := filepath.Join(scratch, "probe")
	if err := os.MkdirAll(filepath.Join(work, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	// Deliberately wrong: a number where a string is required.
	bad := "export function greet(name: string): string { return name; }\n" +
		"export const broken: string = greet(42);\n"
	if err := os.WriteFile(filepath.Join(work, "src", "probe.ts"), []byte(bad), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(work, "tsconfig.json"),
		[]byte(`{"compilerOptions":{"strict":true,"noEmit":true,"skipLibCheck":true},"include":["src"]}`), 0o600); err != nil {
		t.Fatal(err)
	}

	chain := detectToolchain(work)
	if chain == nil {
		t.Fatal("no toolchain matched a .ts file — a front-end task would have no gate at all")
	}
	if chain.name != "typescript" {
		t.Fatalf("a .ts file selected the %q toolchain", chain.name)
	}

	// The junction has to make the repository's dependencies visible.
	if err := LinkNodeModules(scratch, repo); err != nil {
		t.Fatalf("LinkNodeModules: %v", err)
	}
	if _, err := os.Stat(filepath.Join(scratch, "node_modules")); err != nil {
		t.Fatalf("node_modules was not linked into the scratch base: %v", err)
	}
	// Node resolves by walking UP, so the link belongs at the base and must be
	// reachable from a workspace nested under it.
	if _, err := os.Stat(filepath.Join(scratch, "node_modules", "typescript")); err != nil {
		t.Fatalf("typescript is not reachable through the link: %v", err)
	}

	// And the gate must actually FAIL on code that does not type-check. A gate
	// that passes everything is the thing being replaced.
	ws := NewWorkspace()
	ws.Apply([]GeneratedFile{
		{Path: "src/probe.ts", Content: bad},
		{Path: "tsconfig.json", Content: `{"compilerOptions":{"strict":true,"noEmit":true,"skipLibCheck":true},"include":["src"]}`},
	})
	gate := CompileWorkspace(context.Background(), scratch, ws, 180*time.Second, ModulePath)
	if !gate.Ran {
		t.Fatalf("the TypeScript gate did not run: %s", gate.Skipped)
	}
	if gate.OK {
		t.Errorf("tsc passed code that assigns a number to a string:\n%s", gate.Output)
	}
	if !strings.Contains(gate.Output, "not assignable") && !strings.Contains(gate.Output, "error TS") {
		t.Errorf("the failure does not look like a type error:\n%s", gate.Output)
	}
	t.Logf("gate output: %s", firstLine(gate.Output))
}

// EVAL-69: a resumed run keeps verified work and only retries what failed.
//
// The measured wall this exists for: success collapses with task count. Five of
// five single-task runs verified completely; two eight-task runs managed four of
// sixteen between them. The coder is never the problem — the failures are
// integration, where a later task is built against an earlier one that did not
// land. Eight tasks in one shot is past the ceiling. Eight tasks as resumed
// increments, each verified before the next, is a smaller question entirely.
//
// The contract has four parts, and getting any of them wrong makes resuming
// worse than starting over.
func TestEval69ResumeKeepsVerifiedWork(t *testing.T) {
	yes := true
	plan := Plan{
		Goal: "build a thing",
		Tasks: []Task{
			{ID: "T1", Files: []string{"a/a.go"}},
			{ID: "T2", Files: []string{"b/b.go"}, Needs: []string{"T1"}},
			{ID: "T3", Files: []string{"c/c.go"}},
		},
	}

	completed := []TaskResult{
		// Verified with files: carries forward.
		{
			Task: Task{ID: "T1"}, Status: StatusVerified, Compiled: &yes, SpecTested: &yes,
			Files: []GeneratedFile{{Path: "a/a.go", Content: "package a\n"}},
		},
		// Unverified: must NOT carry. Building the next increment on code
		// nothing vouches for is the failure resuming is meant to prevent.
		{
			Task: Task{ID: "T2"}, Status: StatusUnverified,
			Files: []GeneratedFile{{Path: "b/b.go", Content: "package b\n"}},
		},
		// Verified but no files: nothing to build on, whatever the status says.
		{Task: Task{ID: "T3"}, Status: StatusVerified},
		// Verified but no longer in the plan — the user edited it out, and it
		// must not reappear because an old run happened to finish it.
		{
			Task: Task{ID: "T9"}, Status: StatusVerified,
			Files: []GeneratedFile{{Path: "z/z.go", Content: "package z\n"}},
		},
	}

	runner := &Runner{cfg: Config{Completed: completed}}
	carried := runner.carriedResults(plan)

	if len(carried) != 1 {
		var ids []string
		for _, c := range carried {
			ids = append(ids, c.Task.ID)
		}
		t.Fatalf("carried %v, want only T1", ids)
	}
	if carried[0].Task.ID != "T1" {
		t.Errorf("carried %s, want T1", carried[0].Task.ID)
	}

	// The carried work has to seed the workspace, or later tasks cannot see it
	// and the resume buys nothing.
	ws := NewWorkspace()
	runner.seedWorld(ws, carried)
	found := false
	for _, f := range ws.Files() {
		if SafeRelPath(f.Path) == "a/a.go" {
			found = true
		}
	}
	if !found {
		t.Error("carried files did not reach the workspace — later tasks would not see T1's code")
	}

	// And a task that needs a carried one must be schedulable immediately,
	// rather than waiting forever on work that is already finished.
	done := map[string]TaskResult{}
	for _, c := range carried {
		done[c.Task.ID] = c
	}
	wave, _ := splitReadyTasks([]Task{plan.Tasks[1]}, done)
	if len(wave) != 1 || wave[0].ID != "T2" {
		t.Errorf("T2 needs T1 which is carried, but the scheduler did not release it: %+v", wave)
	}

	// No prior work is the ordinary case and must be untouched.
	empty := &Runner{cfg: Config{}}
	if got := empty.carriedResults(plan); got != nil {
		t.Errorf("a fresh run carried %d results", len(got))
	}
}

// EVAL-70: a resumed build SHOWS the work it kept.
//
// Carried results never passed through OnTaskResult, so the store stayed empty
// and a resumed build read "0 verified" until something new finished. The run
// told the user their finished work was kept and the panel then showed none of
// it — a worse first impression than never offering to continue.
func TestEval70ResumePublishesCarriedWork(t *testing.T) {
	yes := true
	plan := Plan{Goal: "g", Tasks: []Task{
		{ID: "T1", Files: []string{"a/a.go"}},
		{ID: "T2", Files: []string{"b/b.go"}},
	}}
	completed := []TaskResult{{
		Task: Task{ID: "T1"}, Status: StatusVerified, Compiled: &yes, SpecTested: &yes,
		Files: []GeneratedFile{{Path: "a/a.go", Content: "package a\n"}},
	}}

	reg := backend.NewRoleRegistry()
	for _, role := range []backend.Role{backend.RoleCoder, backend.RoleVerifier, backend.RoleBreaker, backend.RoleTester} {
		if err := reg.Set(role, "http://127.0.0.1:1", "m"); err != nil {
			t.Fatal(err)
		}
	}
	runner, err := NewRunner(NewClient(time.Second), Config{
		Roles: reg, Completed: completed, MaxAttempts: 1, SkipTests: true, SkipBreaker: true,
		Architect: Endpoint{BaseURL: "http://127.0.0.1:1", Model: "m"},
	})
	if err != nil {
		t.Fatalf("NewRunner: %v", err)
	}

	var published []TaskResult
	runner.OnTaskResult = func(tr TaskResult) { published = append(published, tr) }

	// Endpoints are unreachable on purpose: T2 will fail fast, and what matters
	// is that T1 was published regardless.
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	runner.RunPlan(ctx, plan, "")

	var sawCarried bool
	for _, p := range published {
		if p.Task.ID == "T1" && p.Status == StatusVerified {
			sawCarried = true
		}
	}
	if !sawCarried {
		t.Error("the carried task was never published, so a resumed build would show 0 verified " +
			"immediately after telling the user its work was kept")
	}
}

// EVAL-71: the TypeScript TEST gate runs too, not only the type-checker.
//
// Half a gate is its own hazard. `tsc --noEmit` proves the code type-checks and
// says nothing about whether it works, so a task could compile cleanly, fail
// every test it shipped, and still be judged on two model opinions — with a
// green compile badge making that look deliberate.
//
// Verified against the real toolchain rather than assumed: vitest resolves
// through the node_modules junction with no config in the workspace, runs the
// generated tests, and exits non-zero when one fails.
func TestEval71TypeScriptTestsActuallyRun(t *testing.T) {
	// P4-31: measured at 35s. See slowtest_test.go.
	realToolchainTest(t, 35*time.Second)
	repo := desktopRepoForTest(t)
	if _, err := os.Stat(filepath.Join(repo, "node_modules", "vitest")); err != nil {
		t.Skip("vitest not installed in the lending repository")
	}
	if !commandAvailable("npx") {
		t.Skip("npx not installed")
	}

	scratch := t.TempDir()
	if err := LinkNodeModules(scratch, repo); err != nil {
		t.Fatalf("LinkNodeModules: %v", err)
	}

	// The test chain must include a test command, not just a compile one.
	var chain *toolchain
	for i := range toolchains {
		if toolchains[i].ext == ".ts" {
			chain = &toolchains[i]
			break
		}
	}
	if chain == nil {
		t.Fatal("no .ts toolchain")
	}
	if len(chain.commands) < 2 {
		t.Fatal("the TypeScript chain has no test step — a task would type-check and never be run")
	}

	work := filepath.Join(scratch, "work", "src")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatal(err)
	}
	write := func(name, body string) {
		if err := os.WriteFile(filepath.Join(work, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("add.ts", "export function add(a: number, b: number): number { return a + b; }\n")
	// One passing, one failing: a gate that cannot fail is not a gate.
	write("add.test.ts", "import { describe, it, expect } from 'vitest';\n"+
		"import { add } from './add';\n\n"+
		"describe('add', () => {\n"+
		"  it('adds', () => { expect(add(2, 3)).toBe(5); });\n"+
		"  it('fails on purpose', () => { expect(add(2, 2)).toBe(5); });\n"+
		"});\n")

	report := RunTestsIn(context.Background(), filepath.Join(scratch, "work"), 180*time.Second, ModulePath)
	if report.Skipped != "" {
		t.Fatalf("the TypeScript suite was skipped: %s", report.Skipped)
	}
	if len(report.Runs) == 0 {
		t.Fatal("no commands ran")
	}

	var ranTests bool
	for _, run := range report.Runs {
		if strings.Contains(run.Command, "vitest") {
			ranTests = true
			if run.Passed() {
				t.Error("vitest passed a suite containing a deliberately failing test")
			}
			if !strings.Contains(run.Output, "expected 4 to be 5") && !strings.Contains(run.Output, "failed") {
				t.Errorf("the failure does not look like a test failure:\n%s", firstLine(run.Output))
			}
		}
	}
	if !ranTests {
		t.Errorf("vitest never ran; commands were: %v", report.Runs)
	}
}

// EVAL-72: a missing gate is reported, with what it costs.
//
// Configuration on this project fails QUIETLY, and every example was found by
// running the thing rather than reading it. Python is not on PATH here, so a
// Python build ran with no compile gate, no test gate and no acceptance gate —
// and reported "2/4 tasks, 14/14 criteria", numbers produced entirely by model
// opinion with nothing executed. The race detector was absent, so a worker-pool
// goal that asked in as many words for race-detector tests passed without one.
//
// A user cannot fix what they are not told about, and "python: not found" is
// not telling them: it names a program, not a consequence. The contract is that
// every gap states what goes UNCHECKED and one thing to do about it.
func TestEval72ReadinessNamesTheCost(t *testing.T) {
	// P4-31: measured at 27s. See slowtest_test.go.
	realToolchainTest(t, 27*time.Second)
	got := CheckReadiness(desktopRepoForTest(t))

	if len(got.Capabilities) == 0 {
		t.Fatal("readiness reported nothing at all")
	}

	// Everything the run loop can gate on has to be represented, or a user can
	// be missing a gate the report never mentions.
	for _, want := range []string{"Go toolchain", "Race detector", "Python toolchain", "TypeScript checking"} {
		found := false
		for _, c := range got.Capabilities {
			if c.Name == want {
				found = true
			}
		}
		if !found {
			t.Errorf("%q is never reported, so its absence would be invisible", want)
		}
	}

	// The load-bearing rule: a gap explains itself in consequences.
	for _, c := range got.Capabilities {
		if c.Cost == "" {
			t.Errorf("%q has no stated cost — a user cannot judge whether to care", c.Name)
		}
		if !c.Available {
			if c.Fix == "" {
				t.Errorf("%q is missing and offers no fix", c.Name)
			}
			// "not found" names a program. The cost must name an outcome.
			if len(c.Cost) < 40 {
				t.Errorf("%q states its cost as %q, which is too terse to act on", c.Name, c.Cost)
			}
		}
	}

	// Languages must list only what can be checked END TO END. Claiming a
	// language whose gates cannot run is the exact false-confidence this
	// replaces.
	for _, lang := range got.Languages {
		var backing *Capability
		for i := range got.Capabilities {
			if strings.HasPrefix(got.Capabilities[i].Name, lang) ||
				strings.Contains(got.Capabilities[i].Name, lang) {
				backing = &got.Capabilities[i]
				break
			}
		}
		if backing == nil || !backing.Available {
			t.Errorf("%q is listed as checkable but its toolchain is not available", lang)
		}
	}

	// And the count of quiet failures must match reality, since that number is
	// the one a user is meant to react to.
	want := 0
	for _, c := range got.Capabilities {
		if !c.Available && !c.Blocking {
			want++
		}
	}
	if got.Silent != want {
		t.Errorf("silently_degraded = %d, want %d", got.Silent, want)
	}
}

// EVAL-73: auto-setup produces a stack that actually works.
//
// Configuration by hand is eleven fields and a mistyped port reports only
// "unreachable", which a new user cannot distinguish from a server that is not
// running. Scanning is better — but only if what it produces is correct, and
// the first version was not. Run live against this machine it:
//
//   - assigned nomic-embed-text as the BREAKER, a model that returns vectors,
//     asked to find bugs. Every call would fail while the setup looked right.
//   - put all four roles on one Ollama server that happened to list four
//     models, leaving three dedicated model servers idle — a model reviewing
//     its own work, which is the exact failure the three-role design prevents.
//   - handed the coder a 4B model while a 27B checked it, which is backwards:
//     the coder writes every line.
//
// An auto-setup that confidently produces a broken stack is worse than making
// the user type it, so each of those is pinned here.
func TestEval73AutoSetupIsUsable(t *testing.T) {
	found := []Discovered{
		{BaseURL: "http://127.0.0.1:11434", Host: "127.0.0.1",
			Models: []string{"gemma4:e4b", "gemma4:12b"}},
		{BaseURL: "http://10.0.0.5:8087", Host: "10.0.0.5", Models: []string{"qwen3.8-27b"}},
		{BaseURL: "http://10.0.0.5:8088", Host: "10.0.0.5", Models: []string{"muse-glimmer-30b"}},
	}

	got := AssignRoles(found)
	if len(got) != 4 {
		t.Fatalf("assigned %d roles, want 4", len(got))
	}
	byRole := map[string]RoleAssignment{}
	for _, a := range got {
		byRole[a.Role] = a
	}

	// The coder writes everything, so it gets the largest model available.
	if byRole["coder"].Model != "muse-glimmer-30b" {
		t.Errorf("coder is %q; the largest model on the network is muse-glimmer-30b", byRole["coder"].Model)
	}

	// Checks must be independent. With four models available, the verifier and
	// breaker must not be the coder.
	for _, role := range []string{"verifier", "breaker", "tester"} {
		if byRole[role].Model == byRole["coder"].Model {
			t.Errorf("%s uses the coder's own model — a model reviewing its own work", role)
		}
	}

	// Endpoints are spread rather than piled onto whichever host listed most.
	hosts := map[string]bool{}
	for _, a := range got {
		hosts[a.BaseURL] = true
	}
	if len(hosts) < 3 {
		t.Errorf("four roles landed on %d endpoints; three were available", len(hosts))
	}

	// Every assignment explains itself, because a user who disagrees needs to
	// know what it was for.
	for _, a := range got {
		if strings.TrimSpace(a.Why) == "" {
			t.Errorf("%s was assigned with no explanation", a.Role)
		}
	}

	// An embedding server answers /v1/models exactly like a chat server and
	// must never be offered as a role.
	for _, id := range []string{"nomic-embed-text:latest", "bge-large-en", "text-embedding-3-small", "all-minilm-l6-v2"} {
		if !isEmbeddingModel(id) {
			t.Errorf("%q would be offered as a chat model", id)
		}
	}
	for _, id := range []string{"qwen3.8-27b", "gemma4-26b-a4b", "llama4-maverick"} {
		if isEmbeddingModel(id) {
			t.Errorf("%q was wrongly excluded as an embedding model", id)
		}
	}

	// One model is NOT a setup. This assertion is the reverse of what it was.
	//
	// It used to require that a single model be spread over all four roles with
	// "the checks are weaker because a model is reviewing its own work" recorded
	// in Why — on the reasoning that saying so plainly beat refusing to start.
	// That was wrong, and wrong in the expensive direction: the stack RAN, and
	// reported exactly the same green criteria-met badges as a genuine
	// three-model stack, so the weakness was invisible at the only moment it
	// mattered. A verifier that is the same model as the coder agrees with
	// itself; grading your own work is not a weaker check, it is not a check.
	//
	// INFERENCE-DISCOVERY-DESIGN.md §4 and §9 decision 3: the honest answer is
	// a gate that states the requirement and names the remedies, not a stack
	// assembled anyway. See TestAgenticGateNotReadyOnOneModel.
	solo := AssignRoles([]Discovered{{BaseURL: "http://127.0.0.1:8000", Models: []string{"only-model"}}})
	if solo != nil {
		t.Fatalf("a single model produced %d roles: %+v", len(solo), solo)
	}

	// Nothing found is not a broken stack, it is no stack.
	if none := AssignRoles(nil); none != nil {
		t.Errorf("assigned %d roles from nothing", len(none))
	}
}

// EVAL-74: the interface reviewer must be able to say no, and to say yes.
//
// Every other gate in this package asks whether code is CORRECT. This one asks
// whether a control should exist, and nothing else does — a button can compile,
// pass every test, do exactly what its author intended, and still make the
// product worse. The case that produced it: a list reading "Show past builds
// (78)" at the foot of every conversation, showing every build ever run. It
// worked perfectly and was wrong in four ways, none of which a compiler can see.
//
// The failure mode of a reviewer like this is not being too harsh, it is being
// uniform. Measured on the first live run: it ruled "narrow" on a known-bad
// change AND on a known-good one, because the prompt told it narrow was usually
// right. A verdict that never varies carries no information and the next person
// stops reading it. After recalibration it separated them correctly.
func TestEval74UIAdvocateContract(t *testing.T) {
	// It has to be TOLD it may approve, or it converges on withholding.
	for _, must := range []string{
		"YOU MUST BE ABLE TO APPROVE",
		"Test your own objection before ruling",
	} {
		if !strings.Contains(uiAdvocateSystem, must) {
			t.Errorf("the reviewer is not told: %q — it will rule the same way every time", must)
		}
	}

	// The case AGAINST is written first. Asked second it is a formality
	// rationalising a decision already made.
	against := strings.Index(uiAdvocateSystem, "case AGAINST first")
	if against < 0 {
		t.Error("the reviewer is not required to argue against the change before ruling")
	}

	// Three rulings, because most bad additions are a good idea at the wrong
	// scope. A yes/no gate pushes those through as yes.
	for _, r := range []string{"approve", "narrow", "reject"} {
		if !strings.Contains(uiAdvocateSystem, r) {
			t.Errorf("ruling %q is not offered", r)
		}
	}

	// Silence is not consent. A reviewer that fails must not read as approval —
	// that is a gate shaped like protection, which is worse than none.
	for _, bad := range []string{"", "  ", "maybe", "APPROVED WITH CHANGES", "yes"} {
		// The REAL normaliser, not a copy of it. Reimplementing the rule here
		// was the first version of this test, and it stayed green when the
		// production default was flipped to "approve".
		if normalizeVerdict(UIVerdict{Ruling: bad}).Approved() {
			t.Errorf("an unparseable ruling %q was treated as approval", bad)
		}
	}
	// A real ruling survives normalisation untouched.
	if got := normalizeVerdict(UIVerdict{Ruling: "reject", Because: "no"}); got.Ruling != "reject" || got.Because != "no" {
		t.Errorf("a valid verdict was altered: %+v", got)
	}

	// And the helpers mean what they say.
	if !(UIVerdict{Ruling: "approve"}).Approved() {
		t.Error("approve does not read as approved")
	}
	if (UIVerdict{Ruling: "narrow"}).Approved() {
		t.Error("narrow was treated as approval — the most common correct ruling would ship unchanged")
	}
	if !(UIVerdict{Ruling: "reject"}).Rejected() {
		t.Error("reject does not read as rejected")
	}
}

// EVAL-75: the interface review actually runs, from every exit path.
//
// The reviewer was written, tested against known-good and known-bad changes,
// and had ZERO callers — which is the defect this codebase produced five
// separate times in one day: a finished component nothing invokes. Testing the
// reviewer in isolation would have passed while it never ran on a single build.
//
// runTask returns from three places today and will grow more, so the call is a
// deferred hook on a named return rather than three copies. This drives the
// real function and reads what came back.
func TestEval75UIReviewRunsFromRunTask(t *testing.T) {
	// P4-31: measured at 19s. See slowtest_test.go.
	realToolchainTest(t, 19*time.Second)
	const NL = "\n"
	FENCE := strings.Repeat("`", 3)
	uiFile := "src/features/chat/components/thing.tsx"

	var sawReviewPrompt bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Messages []struct {
				Role, Content string
			} `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)

		isReview := false
		for _, m := range req.Messages {
			if strings.Contains(m.Content, "argue against user interface changes") {
				isReview = true
				sawReviewPrompt = true
			}
		}
		w.Header().Set("Content-Type", "application/json")
		// The coder returns a real component, so runTask has files to review.
		// Without this the test exercises nothing: an empty result cannot be
		// argued about, and the assertion below would pass vacuously.
		body := "src/features/chat/components/thing.tsx" + NL + FENCE + "tsx" + NL +
			"export const A = () => <button>x</button>;" + NL + FENCE
		if isReview {
			body = `{"against":"it duplicates an existing control","for":"it is closer to hand",` +
				`"ruling":"narrow","because":"the need is real but the scope is wrong","simpler":"reuse the existing one"}`
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{
			"message":       map[string]any{"content": body},
			"finish_reason": "stop",
		}}})
	}))
	defer srv.Close()

	reg := backend.NewRoleRegistry()
	for _, role := range []backend.Role{backend.RoleCoder, backend.RoleVerifier, backend.RoleBreaker, backend.RoleTester} {
		if err := reg.Set(role, srv.URL, "m"); err != nil {
			t.Fatal(err)
		}
	}
	runner, err := NewRunner(NewClient(20*time.Second), Config{
		Roles: reg, MaxAttempts: 1, SkipTests: true, SkipBreaker: true,
		Architect: Endpoint{BaseURL: srv.URL, Model: "m"},
	})
	if err != nil {
		t.Fatalf("NewRunner: %v", err)
	}

	// Drive the REAL entry point and read what it returned.
	//
	// The first version of this called reviewInterfaceWork directly, so
	// unwiring the hook inside runTask left the test green — the fifth time in
	// one day that testing a helper instead of its wiring hid exactly the
	// defect the test existed for. The assertion has to be on runTask's output.
	res := runner.runTask(context.Background(), Task{ID: "T1", Title: "Add a button", Files: []string{uiFile}}, "", nil)

	if res.UIReview == nil {
		t.Fatal("runTask produced a .tsx file and attached no interface review — " +
			"the reviewer exists but nothing calls it")
	}
	v := res.UIReview
	if !sawReviewPrompt {
		t.Error("the adversarial prompt was never sent — something else answered")
	}
	if v.Approved() {
		t.Errorf("a 'narrow' ruling was read as approval: %+v", v)
	}
	if v.Against == "" {
		t.Error("the verdict carries no argument against, which is the whole point")
	}

	// Non-interface work must not be reviewed: a data layer argued about as if
	// it were a control is noise, and noise is how a reviewer gets ignored.
	if got := runner.reviewInterfaceWork(context.Background(), Task{ID: "T3"}, nil,
		[]GeneratedFile{{Path: "internal/store/store.go", Content: "package store"}},
		map[string]bool{"internal/store/store.go": true}); got != nil {
		t.Errorf("a Go file was sent for interface review: %+v", got)
	}
	if touchesInterface([]GeneratedFile{{Path: "src/lib/util.ts"}}) {
		t.Error(".ts is treated as an interface file; it may be anything and guessing produces noise")
	}
	for _, p := range []string{"a.tsx", "b.jsx", "c.vue", "d.svelte"} {
		if !touchesInterface([]GeneratedFile{{Path: p}}) {
			t.Errorf("%s is not recognised as user-facing", p)
		}
	}
}
