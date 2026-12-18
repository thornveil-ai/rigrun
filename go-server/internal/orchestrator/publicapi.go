// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"fmt"
	gopath "path"
	"regexp"
	"sort"
	"strings"
)

// Public API extraction.
//
// This exists so a test can be written by something that never saw the
// implementation.
//
// Today the coder produces foo.go and foo_test.go in one response, and the
// workbench runs those tests and shows green. That green is close to
// worthless: a model that misread the specification writes tests encoding the
// same misreading, and they pass. It demonstrates self-consistency and is
// routinely mistaken for evidence.
//
// The fix is the one the verifier already uses — take away what would let the
// author agree with itself. A test author given the acceptance criteria and the
// SIGNATURES, with every function body removed, can write tests that compile
// and call the real thing, while having no way to encode the implementation's
// assumptions. When those tests pass, that is evidence.

var (
	goFuncRe  = regexp.MustCompile(`(?m)^func\s+(\([^)]*\)\s*)?([A-Za-z_]\w*)\s*(\[[^\]]*\])?\(`)
	goDeclRe  = regexp.MustCompile(`(?m)^(type|const|var)\s`)
	goPkgRe   = regexp.MustCompile(`(?m)^package\s+(\w+)`)
	goImportB = regexp.MustCompile(`(?m)^import\s*\(`)
)

// PublicAPI renders the declarations of a file set with function bodies removed.
//
// Signatures, type declarations, constants and the package clause survive;
// everything between a function's braces does not. Unexported functions are
// kept because a test lives in the same package and may legitimately call them,
// but their logic is stripped exactly like the rest.
// A file in a language this does not know is SKIPPED rather than passed
// through raw. Handing the blind author an unstripped implementation would
// destroy the one property that makes its tests evidence.
func PublicAPI(files []GeneratedFile) string {
	var b strings.Builder
	for _, f := range files {
		if isTestFilePath(f.Path) {
			// Test files are excluded deliberately: showing the author's tests
			// to the independent test author reintroduces exactly the agreement
			// this is meant to prevent.
			continue
		}
		var stripped string
		switch {
		case isGoPath(f.Path):
			stripped = strings.TrimSpace(stripGoBodies(f.Content))
		case isTypeScriptPath(f.Path):
			stripped = strings.TrimSpace(stripTSBodies(f.Content))
		default:
			continue
		}
		if stripped == "" {
			continue
		}
		b.WriteString("// " + f.Path + "\n")
		b.WriteString(stripped)
		b.WriteString("\n\n")
	}
	return strings.TrimSpace(b.String())
}

// stripGoBodies removes the contents of every top-level function body.
//
// Brace matching rather than a real parser: this runs on model output that may
// not compile, where go/parser would return nothing at all and leave the test
// author with no API to write against.
func stripGoBodies(src string) string {
	lines := strings.Split(src, "\n")
	var out []string

	// depth > 0 means we are inside a function body, swallowing lines until its
	// braces balance. Type and const blocks are NOT tracked this way — their
	// contents are part of the API and are kept verbatim.
	depth := 0
	for _, line := range lines {
		if depth > 0 {
			depth += braceDelta(line)
			continue
		}

		if goFuncRe.MatchString(line) && strings.Contains(line, "{") {
			// Emit the signature and an elided body. This covers the one-line
			// form `func f() int { return 42 }` as well as the usual multi-line
			// one; both must lose their logic, and treating the one-liner as a
			// plain line is what let `return 42` through.
			sig := line[:strings.Index(line, "{")+1]
			out = append(out, sig+" ... }")
			depth = braceDelta(line) // 0 for a one-liner, >0 while the body runs
			continue
		}

		out = append(out, line)
	}
	return strings.Join(out, "\n")
}

// braceDelta counts unbalanced braces on a line, ignoring those inside string
// or rune literals and line comments — a `{` in a format string must not be
// mistaken for the start of a block.
func braceDelta(line string) int {
	var (
		delta                int
		inStr, inRune, inRaw bool
		escaped              bool
	)
	for i := 0; i < len(line); i++ {
		c := line[i]
		switch {
		case escaped:
			escaped = false
		case c == '\\' && (inStr || inRune):
			escaped = true
		case inRaw:
			if c == '`' {
				inRaw = false
			}
		case inStr:
			if c == '"' {
				inStr = false
			}
		case inRune:
			if c == '\'' {
				inRune = false
			}
		case c == '`':
			inRaw = true
		case c == '"':
			inStr = true
		case c == '\'':
			inRune = true
		case c == '/' && i+1 < len(line) && line[i+1] == '/':
			return delta
		case c == '{':
			delta++
		case c == '}':
			delta--
		}
	}
	return delta
}

// PackageOf returns the package clause of the first file that declares one.
func PackageOf(files []GeneratedFile) string {
	for _, f := range files {
		if m := goPkgRe.FindStringSubmatch(f.Content); len(m) == 2 {
			return m[1]
		}
	}
	return ""
}

// CallableList enumerates exactly what a test may call, one per line.
//
// The API surface already contains this, embedded in a block of Go. Presenting
// it again as a flat list is not redundancy: a model reading a code block
// reconstructs the names it EXPECTS to find, and Go has strong conventions
// about what a constructor is called, so it writes NewLexer for a package whose
// constructor is New and the file does not compile.
//
// Measured on one run of a seven-task interpreter: ten spec files failed to
// build, and every failure was a detail the surface stated plainly — NewLexer,
// NewParser and NewEnvironment invented against a package using New; a field
// compared to nil that was a value type; a *Identifier passed where Identifier
// was wanted; a call to Eval with the wrong arity. None of them were reasoning
// failures. They were a list that had to be read out of prose.
func CallableList(files []GeneratedFile) string {
	var out []string
	for _, line := range apiSignatureRe.FindAllString(PublicAPI(files), -1) {
		s := strings.TrimSuffix(strings.Join(strings.Fields(line), " "), "{ ... }")
		s = strings.TrimSpace(s)
		if s == "" || !strings.HasPrefix(s, "func ") {
			continue
		}
		out = append(out, "  "+s)
	}
	if len(out) == 0 {
		// Nothing matched the Go declaration shapes. In a TypeScript task that
		// is not "no callables", it is "a different grammar" — and answering ""
		// there reintroduces the invented-name failure this list exists to stop,
		// where an import of `slugify` from a module exporting `toSlug` throws
		// the whole spec file away.
		return tsCallableList(files)
	}
	sort.Strings(out)
	return strings.Join(out, "\n") + "\n"
}

// TakenNames lists the top-level names already declared in a file set's TEST
// files, so an independent author does not redeclare one.
//
// Names only — never bodies, never signatures beyond the identifier. The test
// author is kept blind to the implementation on purpose, and the whole value of
// that blindness would be lost if "here is what exists" quietly became "here is
// how it was tested". An identifier tells it nothing about behaviour; it tells
// it only which words are already spoken for.
//
// Needed because the two files land in the same package and Go has one
// namespace for them. Observed: the coder wrote TestEvalStringLen, the
// specification author independently chose the same obvious name for the same
// criterion, and the whole spec file was discarded as broken — "TestEvalStringLen
// redeclared in this block". Both were right. The package simply cannot hold
// two, and only one of them was in a position to know that.
func TakenNames(files []GeneratedFile) []string {
	seen := map[string]bool{}
	var out []string
	for _, f := range files {
		if !isTestFilePath(f.Path) {
			continue
		}
		for _, line := range strings.Split(f.Content, "\n") {
			m := declNameRe.FindStringSubmatch(strings.TrimSpace(line))
			if len(m) != 2 || m[1] == "" || seen[m[1]] {
				continue
			}
			seen[m[1]] = true
			out = append(out, m[1])
		}
	}
	sort.Strings(out)
	return out
}

// UsageExamples returns passing test files as evidence of how the API is called.
//
// A signature does not carry a calling convention. `Rand func() float64` tells
// you a callback returns a number; it does not tell you whether returning 0
// means "no jitter" or "no delay at all". The acceptance author, given only
// signatures, guessed the first — and the package implemented full jitter, where
// the value SCALES the backoff. Its test asked for three delays and got
// `0s 0s 0s`, and a correct retry package was reported as not doing what was
// asked. One line of a test that already passed would have settled it:
//
//	p.Rand = func() float64 { return 1.0 }
//	if got := p.Delay(1); got != 100*time.Millisecond {
//
// Blind specification tests come first. They were written from the criteria
// without sight of the implementation and still pass, which makes them the least
// circular evidence available about how the thing is meant to be driven.
//
// Bounded by bytes rather than by count: one enormous table-driven file would
// otherwise crowd out three small informative ones.
func UsageExamples(preferred, fallback []GeneratedFile, budget int) []GeneratedFile {
	seen := map[string]bool{}
	var out []GeneratedFile
	spent := 0

	take := func(files []GeneratedFile) {
		for _, f := range files {
			if !strings.HasSuffix(f.Path, "_test.go") {
				continue
			}
			rel := SafeRelPath(f.Path)
			if seen[rel] || strings.TrimSpace(f.Content) == "" {
				continue
			}
			if spent+len(f.Content) > budget {
				continue
			}
			seen[rel] = true
			spent += len(f.Content)
			out = append(out, f)
		}
	}
	take(preferred)
	take(fallback)
	return out
}

// CallableListByPackage lists what the project exposes, grouped by the package
// that exposes it, with the import path needed to reach it.
//
// CallableList returns a flat, sorted list of bare signatures under the heading
// "everything the finished project exposes". On a single-package build that is
// exactly right. On a multi-package one it is a trap, and the first multi-package
// project to finish walked straight into it: the acceptance author saw
//
//	func Recoverer(next http.Handler) http.Handler
//
// wrote its test in package api, called Recoverer unqualified, and the file did
// not compile — `undefined: Recoverer`. The function existed and worked. It
// simply lived in internal/httputil, and nothing in what the author was shown
// said so. The whole acceptance file was discarded over it, so a REST service
// that had passed four out of four tasks and every blind test was never checked
// against the request at all.
//
// Grouping is by directory rather than by the package clause, because the import
// path is what a test file actually needs and the clause does not carry it.
func CallableListByPackage(files []GeneratedFile, module, home string) string {
	type pkg struct {
		name  string
		sigs  []string
		impor string
	}
	byDir := map[string]*pkg{}

	for _, f := range files {
		rel := SafeRelPath(f.Path)
		if rel == "" || !strings.HasSuffix(rel, ".go") || strings.HasSuffix(rel, "_test.go") {
			continue
		}
		dir := gopath.Dir(rel)
		p := byDir[dir]
		if p == nil {
			p = &pkg{name: PackageOf([]GeneratedFile{f})}
			if module != "" && dir != "." {
				p.impor = module + "/" + dir
			}
			byDir[dir] = p
		}
		if p.name == "" {
			p.name = PackageOf([]GeneratedFile{f})
		}
		p.sigs = append(p.sigs, signaturesOf(f)...)
	}

	dirs := make([]string, 0, len(byDir))
	for d := range byDir {
		dirs = append(dirs, d)
	}
	sort.Strings(dirs)

	var b strings.Builder
	for _, d := range dirs {
		p := byDir[d]
		if len(p.sigs) == 0 {
			continue
		}
		sort.Strings(p.sigs)
		switch {
		case p.name == home:
			// Named explicitly, because "this one needs no qualifier" is the
			// distinction the author has to act on.
			fmt.Fprintf(&b, "\npackage %s — YOUR TEST LIVES HERE. Call these directly.\n", p.name)
		case p.impor != "":
			fmt.Fprintf(&b, "\npackage %s — import %q and call these as %s.Name\n", p.name, p.impor, p.name)
		default:
			fmt.Fprintf(&b, "\npackage %s — call these as %s.Name\n", p.name, p.name)
		}
		for _, s := range p.sigs {
			b.WriteString("  " + s + "\n")
		}
	}
	return strings.TrimSpace(b.String())
}

// signaturesOf pulls the exported signatures out of one file.
func signaturesOf(f GeneratedFile) []string {
	var out []string
	stripped := stripGoBodies(f.Content)
	for _, line := range apiSignatureRe.FindAllString(stripped, -1) {
		s := strings.TrimSuffix(strings.Join(strings.Fields(line), " "), "{ ... }")
		s = strings.TrimSpace(s)
		if s == "" || !strings.HasPrefix(s, "func ") {
			continue
		}
		out = append(out, s)
	}
	return out
}
