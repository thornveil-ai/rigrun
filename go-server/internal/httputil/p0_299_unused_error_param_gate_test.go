// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package httputil

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-299 — A FUNCTION THAT TAKES AN ERROR AND DOES NOT USE IT
// ---------------------------------------------------------------------------
//
// ProblemValidationInvalidBody(err error) discarded err at 61 call sites and
// answered every one of them "Request body is malformed or contains invalid
// JSON". Nothing could catch it: Go does not warn about an unused PARAMETER
// the way it refuses an unused local, so the signature advertised a dependency
// the body did not have and the compiler was content. Sixty-one callers
// carefully threaded an error into a function that threw it away.
//
// That is the class, not the instance. `func f(err error)` whose body never
// mentions `err` is a lie that reads as care, and the spelling that tells the
// truth already exists and costs one character: `func f(_ error)`.
//
// So this gate asks the AST, over the two trees the row scopes it to. An
// intentional discard is allowed — it just has to be TYPED OUT, either as `_`
// or as an entry below with a reason.
// ---------------------------------------------------------------------------

// deliberateUnusedErrorParams names functions that take an error and do not use
// it ON PURPOSE, with the reason. Use `_ error` in preference to an entry here;
// this list is for cases where the name documents the parameter at call sites.
//
// The list may SHRINK freely. Growing it is a decision somebody types out.
var deliberateUnusedErrorParams = map[string]string{}

type unusedErrParam struct {
	Rel   string
	Line  int
	Func  string
	Param string
}

func (u unusedErrParam) String() string {
	return fmt.Sprintf("%s:%d  %s(%s error) — never mentions %s", u.Rel, u.Line, u.Func, u.Param, u.Param)
}

// TestNoFunctionTakesAnErrorAndIgnoresIt is the structural half of P0-299.
func TestNoFunctionTakesAnErrorAndIgnoresIt(t *testing.T) {
	t.Parallel()

	root := moduleRootForHTTPUtilTest(t)
	subjects := []string{
		filepath.Join(root, "internal", "httputil"),
		filepath.Join(root, "internal", "server"),
	}

	var offenders []unusedErrParam
	var unparsed []string

	for _, subject := range subjects {
		if _, err := os.Stat(subject); err != nil {
			// Exit 2, not a pass. A subject that is not on disk is a subject
			// this gate did not check.
			t.Fatalf("COULD NOT CHECK: subject %s does not exist: %v", subject, err)
		}
		err := filepath.WalkDir(subject, func(path string, d os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				switch d.Name() {
				case "testdata", "node_modules", "vendor":
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
				return nil
			}
			rel, relErr := filepath.Rel(root, path)
			if relErr != nil {
				rel = path
			}
			rel = filepath.ToSlash(rel)

			src, readErr := os.ReadFile(path)
			if readErr != nil {
				return readErr
			}
			found, findErr := findUnusedErrorParams(rel, src)
			if findErr != nil {
				unparsed = append(unparsed, rel+": "+findErr.Error())
				return nil
			}
			for _, f := range found {
				if _, ok := deliberateUnusedErrorParams[f.Func]; ok {
					continue
				}
				offenders = append(offenders, f)
			}
			return nil
		})
		if err != nil {
			t.Fatalf("COULD NOT CHECK: walking %s: %v", subject, err)
		}
	}

	if len(unparsed) > 0 {
		sort.Strings(unparsed)
		t.Fatalf("COULD NOT CHECK %d file(s):\n  %s", len(unparsed), strings.Join(unparsed, "\n  "))
	}

	if len(offenders) > 0 {
		sort.Slice(offenders, func(i, j int) bool {
			if offenders[i].Rel != offenders[j].Rel {
				return offenders[i].Rel < offenders[j].Rel
			}
			return offenders[i].Line < offenders[j].Line
		})
		lines := make([]string, 0, len(offenders))
		for _, o := range offenders {
			lines = append(lines, o.String())
		}
		t.Errorf("%d function(s) take an error and never use it:\n  %s\n\n"+
			"This is P0-299. ProblemValidationInvalidBody(err error) discarded err at 61 call sites "+
			"and told every user their JSON was malformed, including the ones whose JSON parsed fine. "+
			"Either USE the error, or rename the parameter to `_ error` so the signature stops "+
			"advertising a dependency the body does not have.",
			len(offenders), strings.Join(lines, "\n  "))
	}
}

// findUnusedErrorParams returns each function in src that declares a parameter
// of the predeclared type `error` and never references it.
//
// Named receivers, results and variadics are all considered; a parameter named
// `_` is the honest spelling of a deliberate discard and is never reported.
func findUnusedErrorParams(filename string, src []byte) ([]unusedErrParam, error) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, filename, src, 0)
	if err != nil {
		return nil, fmt.Errorf("parsing: %w", err)
	}

	var out []unusedErrParam
	ast.Inspect(file, func(n ast.Node) bool {
		fn, ok := n.(*ast.FuncDecl)
		if !ok || fn.Body == nil || fn.Type.Params == nil {
			return true
		}

		// Names used anywhere in the body.
		used := map[string]bool{}
		ast.Inspect(fn.Body, func(bn ast.Node) bool {
			if id, ok := bn.(*ast.Ident); ok {
				used[id.Name] = true
			}
			return true
		})

		name := fn.Name.Name
		if fn.Recv != nil && len(fn.Recv.List) > 0 {
			name = receiverTypeName(fn.Recv.List[0].Type) + "." + name
		}

		for _, field := range fn.Type.Params.List {
			if !isErrorType(field.Type) {
				continue
			}
			for _, id := range field.Names {
				if id.Name == "_" || used[id.Name] {
					continue
				}
				out = append(out, unusedErrParam{
					Rel:   filename,
					Line:  fset.Position(fn.Pos()).Line,
					Func:  name,
					Param: id.Name,
				})
			}
		}
		return true
	})
	return out, nil
}

// isErrorType reports whether e is the predeclared `error` identifier, or
// `...error`. A named type called error from another package is not it.
func isErrorType(e ast.Expr) bool {
	switch v := e.(type) {
	case *ast.Ident:
		return v.Name == "error"
	case *ast.Ellipsis:
		return isErrorType(v.Elt)
	}
	return false
}

func receiverTypeName(e ast.Expr) string {
	switch v := e.(type) {
	case *ast.StarExpr:
		return receiverTypeName(v.X)
	case *ast.Ident:
		return v.Name
	case *ast.IndexExpr:
		return receiverTypeName(v.X)
	}
	return "?"
}

// TestTheUnusedErrorGateActuallyDetects is the gate auditing its own output
// before anyone trusts a finding from it — the rule a newly-built source gate
// earns its verdicts with. Both directions: the shapes it must catch, and the
// shapes it must not.
func TestTheUnusedErrorGateActuallyDetects(t *testing.T) {
	t.Parallel()

	const fixture = `package fixture

import "fmt"

// CAUGHT: the P0-299 shape exactly.
func discards(err error) string { return "always the same sentence" }

// CAUGHT: a method, and a second parameter.
type S struct{}

func (s *S) alsoDiscards(name string, err error) string { return name }

// CAUGHT: variadic.
func variadicDiscards(errs ...error) string { return "nope" }

// NOT caught: an honest discard, spelled out.
func honest(_ error) string { return "documented" }

// NOT caught: it uses the error.
func uses(err error) string { return fmt.Sprintf("%v", err) }

// NOT caught: uses it only inside a nested closure.
func usesInClosure(err error) func() string {
	return func() string { return err.Error() }
}

// NOT caught: the parameter is not an error at all.
func notAnError(err string) string { return "x" }
`

	found, ferr := findUnusedErrorParams("fixture.go", []byte(fixture))
	if ferr != nil {
		t.Fatalf("COULD NOT CHECK: %v", ferr)
	}

	caught := map[string]bool{}
	for _, f := range found {
		caught[f.Func] = true
	}

	for _, want := range []string{"discards", "S.alsoDiscards", "variadicDiscards"} {
		if !caught[want] {
			t.Errorf("the gate is blind to %s; it found %v", want, found)
		}
	}
	for _, mustNot := range []string{"honest", "uses", "usesInClosure", "notAnError"} {
		if caught[mustNot] {
			t.Errorf("the gate reported %s, which is not the defect; it found %v", mustNot, found)
		}
	}
	if len(found) != 3 {
		t.Errorf("expected exactly 3 findings in the fixture, got %d: %v", len(found), found)
	}
}

// moduleRootForHTTPUtilTest walks up from this source file to go.mod.
func moduleRootForHTTPUtilTest(t *testing.T) string {
	t.Helper()
	_, self, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("COULD NOT CHECK: runtime.Caller failed")
	}
	dir := filepath.Dir(self)
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("COULD NOT CHECK: no go.mod above %s", filepath.Dir(self))
		}
		dir = parent
	}
}
