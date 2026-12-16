// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// FINISH.md P0-289 -- A SHARED HANDLER AT TWO URLS IS NOT AN ALIAS UNLESS THE
// WILDCARD NAMES MATCH, AND NOTHING CHECKED THAT.
//
// `POST /v1/conversations/{id}/messages/{msg_id}/regenerate` and
// `POST /api/v1/conversations/{id}/messages/{msgId}/regenerate` were bound to
// the SAME function, handleChatRegenerateMessage, which reads
// r.PathValue("msgId"). Under the /v1 pattern that name does not exist, so the
// read returned "" and the route answered, verbatim through the real mux:
//
//	PROBE regenerate-v1    status=404 detail="Message with id '' not found."
//	PROBE regenerate-apiv1 status=201
//
// It compiled, it was registered, it had a handler, every route-inventory gate
// in this repo counted it as present, and it could not work. The declaration
// file route-single-spelling.txt even listed the pair as a deliberate
// exception, which made the broken half look considered.
//
// This test closes the class rather than the instance: for every registration
// whose pattern AND handler both resolve to literals, every r.PathValue("x")
// the handler reads must be a wildcard the pattern declares.
//
// THREE EXIT CODES. A Go test has pass and fail, so "could not check" is a
// failure whose message says the INSTRUMENT is broken: the scan root must
// exist, and the resolved counts must clear non-vacuity floors. An extractor
// that quietly finds nothing certifies a clean contract.

// pathValueExceptions declares handler/pattern pairs where a handler reads a
// wildcard the pattern does not declare AND that is correct. It is empty, and
// it should stay empty: the only legitimate shape is one handler mounted at
// both a wildcard and a wildcard-less pattern, and this repo has none. An entry
// here must say why an empty PathValue is the right answer for that route.
var pathValueExceptions = map[string]string{}

type pvRegistration struct {
	pattern string
	handler string
	file    string
	line    int
}

// pvScanner collects registrations and the PathValue names each function reads.
type pvScanner struct {
	regs       []pvRegistration
	pathValues map[string]map[string]bool // function name -> names it reads
	files      int
}

// pvRegisterFuncs are the selector names that mount a handler on a pattern.
// "Handle" is absent on purpose: its handler argument is a wrapped
// http.HandlerFunc(...) expression rather than a method value, so the handler
// name does not resolve and a guess would be worse than a skip.
var pvRegisterFuncs = map[string]bool{
	"route":      true,
	"HandleFunc": true,
}

// pvLiteral handles "lit" and "a" + "b", which is how the prefix-aliasing
// helpers spell their patterns.
func pvLiteral(expr ast.Expr) (string, bool) {
	switch e := expr.(type) {
	case *ast.BasicLit:
		if e.Kind != token.STRING {
			return "", false
		}
		s, err := strconv.Unquote(e.Value)
		return s, err == nil
	case *ast.BinaryExpr:
		if e.Op != token.ADD {
			return "", false
		}
		l, ok := pvLiteral(e.X)
		if !ok {
			return "", false
		}
		r, ok := pvLiteral(e.Y)
		if !ok {
			return "", false
		}
		return l + r, true
	}
	return "", false
}

// pvHandlerName returns the bare function name of a method value like
// s.handleFoo or svc.handleBar.
func pvHandlerName(expr ast.Expr) (string, bool) {
	if sel, ok := expr.(*ast.SelectorExpr); ok {
		if _, isIdent := sel.X.(*ast.Ident); isIdent {
			return sel.Sel.Name, true
		}
	}
	if id, ok := expr.(*ast.Ident); ok {
		return id.Name, true
	}
	return "", false
}

// pvWildcards returns the wildcard names a ServeMux pattern declares.
func pvWildcards(pattern string) map[string]bool {
	out := map[string]bool{}
	for _, seg := range strings.Split(pattern, "/") {
		if strings.HasPrefix(seg, "{") && strings.HasSuffix(seg, "}") {
			name := strings.TrimSuffix(strings.TrimPrefix(seg, "{"), "}")
			out[strings.TrimSuffix(name, "...")] = true
		}
	}
	return out
}

func scanPathValueContract(t *testing.T) *pvScanner {
	t.Helper()

	root := goServerRoot(t)
	if st, err := os.Stat(root); err != nil || !st.IsDir() {
		t.Fatalf("INSTRUMENT BROKEN: scan root %q does not resolve to a directory: %v", root, err)
	}

	sc := &pvScanner{pathValues: map[string]map[string]bool{}}
	fset := token.NewFileSet()

	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			switch info.Name() {
			case "archive", "node_modules", ".git", "vendor", "testdata", "dist", "build":
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		f, perr := parser.ParseFile(fset, path, nil, 0)
		if perr != nil {
			return nil // not this gate's job; the build owns syntax
		}
		sc.files++

		// Pass A: registrations.
		ast.Inspect(f, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok || len(call.Args) < 2 {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || !pvRegisterFuncs[sel.Sel.Name] {
				return true
			}
			pattern, ok := pvLiteral(call.Args[0])
			if !ok || !strings.Contains(pattern, "{") {
				return true
			}
			handler, ok := pvHandlerName(call.Args[1])
			if !ok {
				return true
			}
			pos := fset.Position(call.Pos())
			sc.regs = append(sc.regs, pvRegistration{
				pattern: pattern, handler: handler,
				file: pos.Filename, line: pos.Line,
			})
			return true
		})

		// Pass B: r.PathValue("x") reads, per enclosing function.
		for _, decl := range f.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok || len(call.Args) != 1 {
					return true
				}
				sel, ok := call.Fun.(*ast.SelectorExpr)
				if !ok || sel.Sel.Name != "PathValue" {
					return true
				}
				name, ok := pvLiteral(call.Args[0])
				if !ok || name == "" {
					return true
				}
				if sc.pathValues[fn.Name.Name] == nil {
					sc.pathValues[fn.Name.Name] = map[string]bool{}
				}
				sc.pathValues[fn.Name.Name][name] = true
				return true
			})
		}
		return nil
	})
	if err != nil {
		t.Fatalf("INSTRUMENT BROKEN: walking %s: %v", root, err)
	}
	return sc
}

// TestRoutePathValuesMatchTheirPattern is the P0-289 gate.
func TestRoutePathValuesMatchTheirPattern(t *testing.T) {
	sc := scanPathValueContract(t)

	// Non-vacuity floors. These are the "could not check" arm: an extractor
	// that resolved nothing would otherwise report a clean contract. The
	// numbers sit far below what the tree holds, so ordinary growth never trips
	// them and a broken scanner always does.
	if sc.files < 100 {
		t.Fatalf("INSTRUMENT BROKEN: parsed only %d Go files; expected the whole go-server tree", sc.files)
	}
	if len(sc.regs) < 60 {
		t.Fatalf("INSTRUMENT BROKEN: resolved only %d wildcard registrations; the pattern extractor is not matching", len(sc.regs))
	}
	if len(sc.pathValues) < 40 {
		t.Fatalf("INSTRUMENT BROKEN: found PathValue reads in only %d functions; the read extractor is not matching", len(sc.pathValues))
	}
	if _, ok := sc.pathValues["handleChatRegenerateMessage"]; !ok {
		t.Fatalf("INSTRUMENT BROKEN: handleChatRegenerateMessage reads r.PathValue and the scanner did not see it")
	}

	var violations []string
	for _, reg := range sc.regs {
		reads := sc.pathValues[reg.handler]
		if len(reads) == 0 {
			continue // handler resolves no literal PathValue reads of its own
		}
		declared := pvWildcards(reg.pattern)
		for name := range reads {
			if declared[name] {
				continue
			}
			key := reg.handler + " " + reg.pattern
			if why, excused := pathValueExceptions[key]; excused {
				t.Logf("declared exception: %s (%s)", key, why)
				continue
			}
			violations = append(violations, reg.handler+" reads r.PathValue("+strconv.Quote(name)+
				") but is registered at "+strconv.Quote(reg.pattern)+
				" which declares no such wildcard ("+
				filepath.Base(reg.file)+":"+strconv.Itoa(reg.line)+")")
		}
	}

	if len(violations) > 0 {
		sort.Strings(violations)
		t.Errorf("%d route(s) read a path wildcard their own pattern does not declare.\n"+
			"Every one answers with an EMPTY string where an id belongs, which presents\n"+
			"as a 404 for a route that is registered and compiles (P0-289).\n\n  %s",
			len(violations), strings.Join(violations, "\n  "))
	}
}
