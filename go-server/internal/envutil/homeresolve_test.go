// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package envutil

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-293 — THE GATE THAT GUARDS DATA DIRS COULD ONLY SEE ONE SPELLING
// ---------------------------------------------------------------------------
//
// P5-26's structural gate (TestNoStoreResolvesItsOwnDataDir) matched source
// text with ONE regular expression:
//
//	filepath\.Join\(\s*\w*[Hh]ome\w*\s*,\s*"\.rigrun"
//
// That names a call, which is the right instinct, but it names exactly one way
// of writing the defect. Four other ways compile to the same thing and were
// invisible to it:
//
//	home + "/.rigrun/audit"                      string concatenation
//	fmt.Sprintf("%s/.rigrun/x", home)            format string
//	filepath.Join(\n  home,\n  ".rigrun")        the call, wrapped
//	dir, _ := os.UserHomeDir(); Join(dir, ...)   a variable not named "home"
//
// The first is not hypothetical. internal/cli/consent.go:699 is
// `auditDir := homeDir + "/.rigrun/audit"`, one of the two sites P0-293 names,
// and the regex has never been able to see it.
//
// The fifth blind spot points the other way: the old scanner skipped a line
// only when the TRIMMED line began with "//", so the same construct in a
// TRAILING comment matched and would have been reported as code. Missing real
// code and reporting a comment as code are [[P0-284]]'s two failures, and this
// gate had one of each.
//
// The fix is to stop matching text. findHomeResolutions parses the file and
// asks the AST: comments never reach the walk, prose in a log message cannot
// match, and each of the spellings above is one rule rather than one regex
// trying to be all of them.
// ---------------------------------------------------------------------------

// homeIshName matches an identifier a human would use for a home directory.
// It is a NAMING heuristic and deliberately not the only way in: any variable
// assigned from os.UserHomeDir() joins the set regardless of its name, which
// is what covers `dir, _ := os.UserHomeDir()`.
var homeIshName = regexp.MustCompile(`(?i)home`)

// rigrunInLiteral matches a string literal that names the profile directory,
// with or without a leading separator, in either slash convention.
var rigrunInLiteral = regexp.MustCompile(`(?:^|[/\\])\.rigrun(?:$|[/\\])|^\.rigrun$`)

type homeFinding struct {
	Line int
	Kind string
	Text string
}

func (f homeFinding) String() string {
	return fmt.Sprintf("%d [%s] %s", f.Line, f.Kind, f.Text)
}

// findHomeResolutions returns every place in src that builds a path into
// ~/.rigrun out of a home directory, identified by SYNTAX rather than by
// spelling.
//
// It returns an error the caller must treat as "could not check" rather than
// as a clean file. A source file this gate cannot parse is a file it has not
// checked, and the two must never look the same.
func findHomeResolutions(filename string, src []byte) ([]homeFinding, error) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, filename, src, 0)
	if err != nil {
		return nil, fmt.Errorf("parsing %s: %w", filename, err)
	}

	// Pass 1: every identifier that holds a home directory. Name-based, plus
	// data-flow from os.UserHomeDir() so an unhelpfully-named variable counts.
	homes := map[string]bool{}
	ast.Inspect(file, func(n ast.Node) bool {
		as, ok := n.(*ast.AssignStmt)
		if !ok {
			return true
		}
		for _, rhs := range as.Rhs {
			if !isUserHomeDirCall(rhs) {
				continue
			}
			for _, lhs := range as.Lhs {
				if id, ok := lhs.(*ast.Ident); ok && id.Name != "_" {
					homes[id.Name] = true
				}
			}
		}
		return true
	})

	mentionsHome := func(e ast.Expr) bool {
		found := false
		ast.Inspect(e, func(n ast.Node) bool {
			switch v := n.(type) {
			case *ast.Ident:
				if homes[v.Name] || homeIshName.MatchString(v.Name) {
					found = true
				}
			case *ast.CallExpr:
				if isUserHomeDirCall(v) {
					found = true
				}
			}
			return !found
		})
		return found
	}

	var out []homeFinding
	add := func(pos token.Pos, kind string, e ast.Expr) {
		p := fset.Position(pos)
		out = append(out, homeFinding{Line: p.Line, Kind: kind, Text: exprText(fset, src, e)})
	}

	ast.Inspect(file, func(n ast.Node) bool {
		switch v := n.(type) {
		case *ast.CallExpr:
			switch {
			case isSelector(v.Fun, "filepath", "Join"), isSelector(v.Fun, "path", "Join"):
				// A join offends when one argument names the profile directory
				// and another carries a home directory.
				if anyLiteralNamesRigrun(v.Args) && anyArgMentionsHome(v.Args, mentionsHome) {
					add(v.Pos(), "filepath.Join", v)
				}
			case isSelector(v.Fun, "fmt", "Sprintf"):
				if len(v.Args) > 0 && literalNamesRigrun(v.Args[0]) && anyArgMentionsHome(v.Args[1:], mentionsHome) {
					add(v.Pos(), "fmt.Sprintf", v)
				}
			}
		case *ast.BinaryExpr:
			if v.Op != token.ADD {
				return true
			}
			// Concatenation: one side names the profile dir, the other a home.
			if (literalNamesRigrun(v.X) && mentionsHome(v.Y)) || (literalNamesRigrun(v.Y) && mentionsHome(v.X)) {
				add(v.Pos(), "string concatenation", v)
			}
		}
		return true
	})

	sort.Slice(out, func(i, j int) bool { return out[i].Line < out[j].Line })
	return out, nil
}

func isUserHomeDirCall(e ast.Expr) bool {
	call, ok := e.(*ast.CallExpr)
	if !ok {
		return false
	}
	return isSelector(call.Fun, "os", "UserHomeDir")
}

func isSelector(e ast.Expr, pkg, name string) bool {
	sel, ok := e.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != name {
		return false
	}
	id, ok := sel.X.(*ast.Ident)
	return ok && id.Name == pkg
}

func literalNamesRigrun(e ast.Expr) bool {
	lit, ok := e.(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return false
	}
	s, err := strconv.Unquote(lit.Value)
	if err != nil {
		s = lit.Value
	}
	return rigrunInLiteral.MatchString(s)
}

func anyLiteralNamesRigrun(args []ast.Expr) bool {
	for _, a := range args {
		if literalNamesRigrun(a) {
			return true
		}
	}
	return false
}

func anyArgMentionsHome(args []ast.Expr, mentionsHome func(ast.Expr) bool) bool {
	for _, a := range args {
		if literalNamesRigrun(a) {
			continue
		}
		if mentionsHome(a) {
			return true
		}
	}
	return false
}

func exprText(fset *token.FileSet, src []byte, e ast.Expr) string {
	start := fset.Position(e.Pos()).Offset
	end := fset.Position(e.End()).Offset
	if start < 0 || end > len(src) || start >= end {
		return ""
	}
	return strings.Join(strings.Fields(string(src[start:end])), " ")
}

// p0293AdversarialSource is the fixture P0-284 requires of a gate that reads
// source. Every OFFENDER below compiles to the same defect; the old regex saw
// exactly one of them, and matched one thing that is not code at all.
var p0293AdversarialSource = "package adversarial\n" + `
import (
	"fmt"
	"log"
	"os"
	"path/filepath"
)

func joinSpelling() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".rigrun", "feedback.db") // OFFENDER
}

func concatSpelling() string {
	homeDir, _ := os.UserHomeDir()
	return homeDir + "/.rigrun/audit" // OFFENDER
}

func sprintfSpelling() string {
	home, _ := os.UserHomeDir()
	return fmt.Sprintf("%s/.rigrun/state.json", home) // OFFENDER
}

func wrappedSpelling() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(
		home,
		".rigrun",
		"chat",
	) // OFFENDER
}

func unhelpfullyNamedVariable() string {
	dir, _ := os.UserHomeDir()
	return filepath.Join(dir, ".rigrun", "keys") // OFFENDER
}

// NOT code: filepath.Join(home, ".rigrun", "in-a-comment")
func trailingCommentIsNotCode() string {
	return "ok" // filepath.Join(home, ".rigrun", "trailing")
}

func proseIsNotCode() {
	log.Printf("set the [cache] section in ~/.rigrun/config.toml to fix this")
}

func unrelatedHomeJoinIsNotTheDefect() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "go", "pkg", "mod")
}
`

// TestTheDetectorSeesEverySpellingOfTheDefect is the adversarial-input audit.
func TestTheDetectorSeesEverySpellingOfTheDefect(t *testing.T) {
	t.Parallel()

	got, err := findHomeResolutions("adversarial.go", []byte(p0293AdversarialSource))
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}

	wantKinds := map[string]bool{
		"filepath.Join":        false,
		"string concatenation": false,
		"fmt.Sprintf":          false,
	}
	for _, f := range got {
		if _, ok := wantKinds[f.Kind]; ok {
			wantKinds[f.Kind] = true
		}
	}
	for kind, seen := range wantKinds {
		if !seen {
			t.Errorf("the detector is blind to %q; findings were %v", kind, got)
		}
	}

	// Five offenders, one per spelling. Anything else is a miss or a false
	// positive, and both are gate defects.
	if len(got) != 5 {
		t.Errorf("expected 5 offenders in the fixture, got %d:\n  %v", len(got), got)
	}

	// The three negatives. A construct in a comment, prose in a log message,
	// and an unrelated join off the home directory must not be reported.
	for _, f := range got {
		if strings.Contains(f.Text, "in-a-comment") || strings.Contains(f.Text, "trailing") {
			t.Errorf("a construct inside a COMMENT was reported as code: %v", f)
		}
		if strings.Contains(f.Text, "config.toml") {
			t.Errorf("prose in a log message was reported as code: %v", f)
		}
		if strings.Contains(f.Text, `"pkg"`) {
			t.Errorf("an unrelated home join was reported as the defect: %v", f)
		}
	}
}

// TestTheOldRegexWasBlindToFourOfThem pins WHY the regex was replaced, so
// nobody reverts to it believing the two equivalent. It runs the old
// expression, with the old line-based comment rule, over the same fixture.
func TestTheOldRegexWasBlindToFourOfThem(t *testing.T) {
	t.Parallel()

	oldRegex := regexp.MustCompile(`filepath\.Join\(\s*\w*[Hh]ome\w*\s*,\s*"\.rigrun"`)
	var realHits, commentHits int
	for _, line := range strings.Split(p0293AdversarialSource, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "//") {
			continue // the old scanner's ONLY comment rule
		}
		if !oldRegex.MatchString(line) {
			continue
		}
		if strings.Contains(line, "trailing") {
			commentHits++
		} else {
			realHits++
		}
	}

	if realHits >= 5 {
		t.Fatalf("the old regex found %d/5 real offenders — this test's premise is stale and the AST replacement needs re-justifying", realHits)
	}
	if commentHits == 0 {
		t.Errorf("the old regex no longer matches the trailing-comment line; the false-positive half of P0-284 is unpinned")
	}
	t.Logf("old regex: %d of 5 real offenders, plus %d match(es) that are COMMENTS. AST detector: 5 and 0.", realHits, commentHits)
}

// TestTheDetectorSeesTheP0293Instance is the row itself, pinned -- AMENDED
// 2026-09-14, and the amendment is the interesting part.
//
// It used to assert TWO sites in consent.go: a filepath.Join (the AU-9 consent
// HMAC key) and a string concatenation, `auditDir := homeDir + "/.rigrun/audit"`.
// The concatenation was the half the old regex could never see, which is why
// P3-488 pinned it here.
//
// THAT SITE IS GONE. It was the path construction inside writeAuditLog, the
// second unsigned audit sink, and P0-320 removed the whole function: consent
// events now go through security.GlobalAuditLogger, which resolves its own
// path. So this test was failing because the defect it pins was FIXED, and the
// record has to say so rather than be made green by loosening the assertion.
//
// What remains pinned is the detector's CAPABILITY, which is what P3-488 was
// about and which does not depend on consent.go still being an offender:
//
//   - the concatenation syntax is exercised against the adversarial fixture
//     above (TestTheDetectorSeesEverySpellingOfTheDefect), where it always belonged;
//   - consent.go's surviving filepath.Join site must still be seen here;
//   - and the removed site must STAY removed, because a second audit sink
//     reappearing is P0-320 returning.
func TestTheDetectorSeesTheP0293Instance(t *testing.T) {
	t.Parallel()

	root := moduleRootForTest(t)
	path := filepath.Join(root, "internal", "cli", "consent.go")
	src, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	found, err := findHomeResolutions(path, src)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}

	var sawJoin bool
	for _, f := range found {
		t.Logf("internal/cli/consent.go:%v", f)
		if f.Kind == "filepath.Join" {
			sawJoin = true
		}
	}
	if !sawJoin {
		t.Errorf("the detector does not see consent.go's filepath.Join site (the consent HMAC key)")
	}
	if len(found) == 0 {
		t.Errorf("the detector found NOTHING in consent.go; it resolves the home directory for the AU-9 key and that must remain visible to the gate")
	}
	if strings.Contains(string(src), `"/.rigrun/audit"`) {
		t.Errorf("consent.go composes an audit directory under the home again. " +
			"That was P0-320's second, unsigned, unchained audit sink; it is not a path this " +
			"file is allowed to build.")
	}
}
