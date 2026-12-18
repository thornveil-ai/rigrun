// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// verdict_gate_test.go - P0-50, the structural half.
//
// The acceptance criterion is "a command that prints a failure exits non-zero,
// enforced structurally rather than command by command", and the word doing all
// the work is STRUCTURALLY. Nineteen commands had this defect. Fixing nineteen
// by hand produces a twentieth, because the thing that went wrong is an
// OMISSION: the handler computed the verdict correctly, printed it correctly,
// and then failed to return an error, and nothing about that shape looks wrong
// in review.
//
// So there are two halves and neither is sufficient alone:
//
//  1. RUNTIME (verdict.go + main.go's exitOnError). Every failure verdict is
//     recorded as it is produced, and a handler that returns nil after
//     producing one still fails the process. This is what makes the fix apply
//     to commands nobody has written yet.
//
//  2. SOURCE (this file). The runtime half only works if failure verdicts
//     actually go through the helpers, so this asserts that they do: a
//     failure-verdict marker string may not be produced anywhere in package cli
//     except through verdict.go, unless the site carries a FAIL-OPEN-EXEMPT
//     comment saying why.
//
// WHY AST AND NOT GREP. The repo has precedent for both --
// internal/server/elite/detached_context_test.go parses the package, and
// scripts/spec-gate.mjs asks a tool rather than reimplementing it. A grep was
// tried first here and is wrong for a specific reason: half the occurrences of
// "[FAIL]" in this package are inside COMMENTS explaining the bug, including
// the ones in errors.go and audit_cmd.go written by the wave that found it. A
// grep-based gate would have to be taught to skip them and would then be a
// worse Go parser than the one in the standard library. The AST sees string
// literals and nothing else, which is exactly the set that can reach a user.
//
// WHY IT IS NOT A BEHAVIOURAL TEST INSTEAD. There is a behavioural test too --
// vulnscan_exit_test.go compiles the binary and reads the real exit code. But a
// behavioural suite can only cover the commands somebody remembered to write a
// case for, and the defect is definitionally in the command nobody thought
// about. This test needs no case per command: a twentieth instance fails it the
// moment it is written.

package cli

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// verdictHelpers are the functions in verdict.go that record a failure. A
// marker string is allowed to appear inside a call to one of these.
var verdictHelpers = map[string]bool{
	"FailBadge":     true,
	"FailPrintln":   true,
	"FailPrintf":    true,
	"RecordFailure": true,
}

// exemptMarker is the opt-out. It carries its justification inline, in the
// shape Wave 23A used for PINNING-EXEMPT in the mobile lint: the reason lives
// next to the code it excuses, where the next reader will see it, rather than
// in a list somewhere that rots.
const exemptMarker = "FAIL-OPEN-EXEMPT:"

// minJustification is the length a reason has to reach before it counts as one.
// Low enough not to be a writing exercise, high enough that "ok" does not pass.
const minJustification = 40

// TestFailureVerdictsGoThroughTheLedger is the gate.
func TestFailureVerdictsGoThroughTheLedger(t *testing.T) {
	fset := token.NewFileSet()
	pkgs, err := parser.ParseDir(fset, ".", func(fi os.FileInfo) bool {
		name := fi.Name()
		if strings.HasSuffix(name, "_test.go") {
			return false
		}
		// verdict.go declares the marker vocabulary itself.
		return name != "verdict.go"
	}, parser.ParseComments)
	if err != nil {
		t.Fatalf("parsing package cli: %v", err)
	}

	type offence struct {
		pos     token.Position
		literal string
	}
	var offences []offence
	usedExemptions := map[token.Position]bool{}
	allExemptions := map[token.Position]*ast.CommentGroup{}

	for _, pkg := range pkgs {
		for _, file := range pkg.Files {
			// Every FAIL-OPEN-EXEMPT comment in this file, and where it ends.
			exemptions := map[int]*ast.CommentGroup{} // end line -> group
			for _, group := range file.Comments {
				if !strings.Contains(group.Text(), exemptMarker) {
					continue
				}
				exemptions[fset.Position(group.End()).Line] = group
				allExemptions[fset.Position(group.Pos())] = group
			}

			// Literals inside a call to a verdict helper are the sanctioned way.
			allowed := map[token.Pos]bool{}
			ast.Inspect(file, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				name, ok := call.Fun.(*ast.Ident)
				if !ok || !verdictHelpers[name.Name] {
					return true
				}
				for _, arg := range call.Args {
					ast.Inspect(arg, func(inner ast.Node) bool {
						if lit, ok := inner.(*ast.BasicLit); ok && lit.Kind == token.STRING {
							allowed[lit.Pos()] = true
						}
						return true
					})
				}
				return true
			})

			// Now every string literal, with the enclosing statement and
			// declaration tracked so an exemption can attach to either.
			var stack []ast.Node
			ast.Inspect(file, func(n ast.Node) bool {
				if n == nil {
					stack = stack[:len(stack)-1]
					return false
				}
				stack = append(stack, n)

				lit, ok := n.(*ast.BasicLit)
				if !ok || lit.Kind != token.STRING {
					return true
				}
				text, err := stringLiteralValue(lit.Value)
				if err != nil || !ContainsFailureVerdictMarker(text) {
					return true
				}
				if allowed[lit.Pos()] {
					return true
				}

				if group := findExemption(fset, stack, lit, exemptions); group != nil {
					usedExemptions[fset.Position(group.Pos())] = true
					if reason := justification(group.Text()); len(reason) < minJustification {
						offences = append(offences, offence{
							pos: fset.Position(group.Pos()),
							literal: fmt.Sprintf("exemption with no usable reason (%q). "+
								"An exemption is a claim that a fail-open is correct; "+
								"say why in at least %d characters", reason, minJustification),
						})
					}
					return true
				}

				offences = append(offences, offence{pos: fset.Position(lit.Pos()), literal: text})
				return true
			})
		}
	}

	for pos, group := range allExemptions {
		if usedExemptions[pos] {
			continue
		}
		offences = append(offences, offence{
			pos: pos,
			literal: "FAIL-OPEN-EXEMPT comment that exempts nothing. A stale exemption " +
				"reads as a sanctioned fail-open that is not there; delete it. (" +
				firstLine(group.Text()) + ")",
		})
	}

	if len(offences) > 0 {
		var b strings.Builder
		fmt.Fprintf(&b, "%d failure-verdict string(s) in package cli do not go through the "+
			"verdict ledger:\n\n", len(offences))
		for _, o := range offences {
			fmt.Fprintf(&b, "  %s:%d: %s\n", filepath.Base(o.pos.Filename), o.pos.Line, o.literal)
		}
		b.WriteString("\nA command that PRINTS a failure must FAIL the process. Nineteen did not,\n" +
			"and one of them was the vulnerability scanner: it exited 0 with CRITICAL\n" +
			"findings on the screen (P0-50).\n\n" +
			"Route the verdict through internal/cli/verdict.go:\n" +
			"  status = FailBadge(redStyle.Render, \"[FAIL]\")   a marker in a row or field\n" +
			"  FailPrintln(red.Render(\"... FAILED\"))            the whole line is the verdict\n" +
			"  RecordFailure(check, finding)                    a count, a bool, a --json field\n\n" +
			"If this really is a deliberate fail-open, or the string is a heading, a\n" +
			"help text or an input being matched rather than output, put a\n" +
			exemptMarker + " comment immediately above the statement (or on the\n" +
			"enclosing func) saying why. See preflight.go and intel_cmd.go for the two\n" +
			"that are genuinely by design.")
		t.Fatal(b.String())
	}
}

// findExemption returns the FAIL-OPEN-EXEMPT comment covering this literal, if
// any: one ending on the line above the literal, one ending on the line above
// the innermost enclosing statement (which is how a literal in the middle of a
// multi-line call is covered), or the doc comment of the enclosing declaration
// (which is how a function that is fail-open THROUGHOUT is covered, rather than
// repeating the same reasoning at four call sites).
func findExemption(fset *token.FileSet, stack []ast.Node, lit *ast.BasicLit, exemptions map[int]*ast.CommentGroup) *ast.CommentGroup {
	litLine := fset.Position(lit.Pos()).Line
	if g, ok := exemptions[litLine-1]; ok {
		return g
	}
	if g, ok := exemptions[litLine]; ok {
		return g
	}

	for i := len(stack) - 1; i >= 0; i-- {
		switch node := stack[i].(type) {
		case ast.Stmt:
			line := fset.Position(node.Pos()).Line
			if g, ok := exemptions[line-1]; ok {
				return g
			}
		case *ast.FuncDecl:
			if node.Doc != nil && strings.Contains(node.Doc.Text(), exemptMarker) {
				return node.Doc
			}
		case *ast.GenDecl:
			if node.Doc != nil && strings.Contains(node.Doc.Text(), exemptMarker) {
				return node.Doc
			}
			line := fset.Position(node.Pos()).Line
			if g, ok := exemptions[line-1]; ok {
				return g
			}
		}
	}
	return nil
}

// justification returns the text after the exemption marker.
func justification(comment string) string {
	i := strings.Index(comment, exemptMarker)
	if i < 0 {
		return ""
	}
	return strings.TrimSpace(comment[i+len(exemptMarker):])
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return strings.TrimSpace(s[:i])
	}
	return strings.TrimSpace(s)
}

// stringLiteralValue unquotes a Go string literal, raw or interpreted.
func stringLiteralValue(v string) (string, error) {
	if strings.HasPrefix(v, "`") {
		return strings.Trim(v, "`"), nil
	}
	return strconv.Unquote(v)
}

// TestDispatchConsultsTheVerdictLedger asserts the runtime half is wired.
//
// The source gate above proves the verdicts are recorded. It proves nothing
// about anyone READING the recording -- which is precisely the failure `rigrun
// doctor` shipped with, where the handler computed "N health check(s) failed"
// correctly and main.go threw the result away. So the dispatch is asserted
// directly, in main.go, the same way P0-47 asserted it.
func TestDispatchConsultsTheVerdictLedger(t *testing.T) {
	root := moduleRootForExitTest(t)
	source, err := os.ReadFile(filepath.Join(root, "main.go"))
	if err != nil {
		t.Fatalf("reading main.go: %v", err)
	}
	text := string(source)

	if !strings.Contains(text, "cli.PrintedFailureVerdict()") {
		t.Fatal("main.go never calls cli.PrintedFailureVerdict, so a handler that " +
			"printed [FAIL] and returned nil still exits 0. The verdict ledger is " +
			"recording into a void (P0-50).")
	}
	if !strings.Contains(text, "os.Exit(cli.GetExitCode(err))") {
		t.Fatal("main.go does not exit with cli.GetExitCode(err), so the eight " +
			"categorised exit codes in errors.go are unreachable while the docs " +
			"describe them as distinguishable (P0-50).")
	}
	if strings.Contains(text, "os.Exit(1)\n\t}\n}") {
		t.Fatal("exitOnError still hardcodes os.Exit(1)")
	}
}

// TestVerdictLedgerRecordsAndClears covers the mechanism itself, including the
// half that stops the fix degenerating into "always fail".
func TestVerdictLedgerRecordsAndClears(t *testing.T) {
	ResetFailureVerdicts()
	t.Cleanup(ResetFailureVerdicts)

	if err := PrintedFailureVerdict(); err != nil {
		t.Fatalf("a command that produced no verdict must succeed, got: %v", err)
	}

	RecordFailure("RA-5 vulnerability scan", "3 CRITICAL")
	err := PrintedFailureVerdict()
	if err == nil {
		t.Fatal("a recorded failure verdict must produce an error")
	}
	if !IsVerificationFailure(err) {
		t.Fatalf("a failed check is a VerificationFailedError, got %T", err)
	}
	if code := GetExitCode(err); code != ExitSecurityError {
		t.Fatalf("GetExitCode = %d, want %d (ExitSecurityError)", code, ExitSecurityError)
	}
	if !strings.Contains(err.Error(), "RA-5") {
		t.Fatalf("the error should name the finding, got: %v", err)
	}

	ResetFailureVerdicts()
	if err := PrintedFailureVerdict(); err != nil {
		t.Fatalf("after reset the ledger must be empty, got: %v", err)
	}
}

// TestFailBadgeStillRendersWhatItRecords keeps the helper honest: it must be a
// drop-in for style.Render, or converting a site would change the display.
func TestFailBadgeStillRendersWhatItRecords(t *testing.T) {
	ResetFailureVerdicts()
	t.Cleanup(ResetFailureVerdicts)

	if got := FailBadge(nil, "[FAIL]"); got != "[FAIL]" {
		t.Fatalf("FailBadge(nil, ...) = %q, want the marker unchanged", got)
	}
	rendered := FailBadge(func(s ...string) string { return "<" + strings.Join(s, "") + ">" }, "NON-COMPLIANT")
	if rendered != "<NON-COMPLIANT>" {
		t.Fatalf("FailBadge dropped the styling: %q", rendered)
	}
	if FailureVerdictCount() != 2 {
		t.Fatalf("FailBadge recorded %d verdicts, want 2", FailureVerdictCount())
	}
}
