// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	gopath "path"
	"regexp"
	"sort"
	"strings"
)

// What every gate in this package assumed about the language it was judging.
//
// The compile gate learned TypeScript — `tsc --noEmit` then `vitest run`, both
// verified against the real toolchain. Everything AROUND that gate did not, and
// the measurement is in tsparity_test.go:
//
//	go         compiled=true/true  tester-asked=1  spec-tested=true      status=verified
//	typescript compiled=true/true  tester-asked=0  spec-tested=never ran  status=verified
//
// Both say verified. Only one of them was executed against tests written by an
// author that had never seen the implementation, which is the only gate here
// that is evidence rather than opinion. The TypeScript task did not fail that
// gate; the gate was never attempted, because three separate helpers answered
// "" for a .ts file and writeSpecTests returns nil on an empty surface before
// it reaches a model:
//
//	PublicAPI            skipped every file not ending in .go
//	independentTestPath  had no naming rule but foo.go -> foo_spec_test.go
//	PackageOf            looked for a `package` clause
//
// A gate that silently does not run, over a badge that says it did, is the
// exact shape this ledger keeps finding. This file is the language knowledge
// the rest of the package needs so that a .ts task is judged the same way.

// isGoPath reports whether a path is Go source.
func isGoPath(p string) bool { return strings.HasSuffix(strings.ToLower(p), ".go") }

// isTypeScriptPath reports whether a path is TypeScript or JavaScript source.
//
// JavaScript is included because the toolchain is the same one: tsc will
// type-check .js under allowJs and vitest runs it either way, so treating a
// .jsx component as "no known language" would put it back in the position
// .tsx was in — every gate absent, judged on model opinion, green badge.
func isTypeScriptPath(p string) bool {
	switch strings.ToLower(gopath.Ext(p)) {
	case ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs":
		return true
	}
	return false
}

// isTestFilePath reports whether a path is a test file, in either language.
//
// Go has one convention and the compiler enforces it. TypeScript has two by
// convention and vitest's default include covers both — *.test.ts and
// *.spec.ts, with the same forms for .tsx and the JavaScript extensions. A
// helper that only knew `_test.go` classified every TypeScript test file as
// production code, which is how the spec-test author's output was discarded
// before it could be run.
func isTestFilePath(p string) bool {
	l := strings.ToLower(SafeRelPath(p))
	if l == "" {
		l = strings.ToLower(p)
	}
	if strings.HasSuffix(l, "_test.go") {
		return true
	}
	if !isTypeScriptPath(l) {
		return false
	}
	base := l
	if i := strings.LastIndex(base, "/"); i >= 0 {
		base = base[i+1:]
	}
	stem := strings.TrimSuffix(base, gopath.Ext(base))
	return strings.HasSuffix(stem, ".test") || strings.HasSuffix(stem, ".spec")
}

// independentTSTestPath names the blind author's file for a TypeScript task.
//
// The suffix has to be one vitest's default include actually matches, or the
// file is written, type-checked and never executed — a gate that produces an
// artifact and no signal. `.spec.test.ts` matches `*.test.ts`, and the extra
// `.spec` keeps it from colliding with the coder's own `foo.test.ts`, which is
// the collision `_spec_test.go` avoids on the Go side.
//
// Returns "" when the file set holds nothing to test, exactly like the Go
// version: a task that produced only test files has no surface to write
// against, and inventing a path for one would produce a file importing
// something that does not exist.
func independentTSTestPath(files []GeneratedFile) string {
	for _, f := range files {
		p := SafeRelPath(f.Path)
		if p == "" || !isTypeScriptPath(p) || isTestFilePath(p) {
			continue
		}
		// A declaration file has no runtime behaviour to test.
		if strings.HasSuffix(strings.ToLower(p), ".d.ts") {
			continue
		}
		ext := gopath.Ext(p)
		return strings.TrimSuffix(p, ext) + ".spec.test" + ext
	}
	return ""
}

var (
	// A function declaration that opens a body on the same line.
	tsFuncRe = regexp.MustCompile(`^\s*(export\s+)?(default\s+)?(declare\s+)?(async\s+)?function\s*\*?\s*[A-Za-z_$][\w$]*`)
	// A class or object method: `  async handle(x: string): void {`. Deliberately
	// requires leading whitespace, so a bare call at top level is not mistaken
	// for a declaration.
	tsMethodRe = regexp.MustCompile(`^\s+(public\s+|private\s+|protected\s+|readonly\s+|static\s+|abstract\s+|override\s+|async\s+|get\s+|set\s+|\*\s*)*[A-Za-z_$][\w$]*\s*(<[^>]*>)?\s*\([^;]*$`)
	// An arrow function bound to a name, with a block body.
	tsArrowBlockRe = regexp.MustCompile(`^\s*(export\s+)?(const|let|var)\s+[A-Za-z_$][\w$]*[^=]*=\s*(async\s*)?(\([^)]*\)|[A-Za-z_$][\w$]*)\s*(:[^=]+)?=>\s*\{`)
	// An arrow function with an EXPRESSION body, all on one line. Its body is
	// the implementation and must not survive: leaking it to the blind author
	// is precisely what the whole gate exists to prevent.
	tsArrowExprRe = regexp.MustCompile(`^(\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*[^=]*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>)\s*(.+)$`)
	// A type-only declaration whose body IS the interface and must be kept.
	tsTypeDeclRe = regexp.MustCompile(`^\s*(export\s+)?(declare\s+)?(abstract\s+)?(interface|type|enum|class|namespace|module)\s`)
)

// stripTSBodies removes the contents of every function body in a TS/JS file.
//
// The same brace-matching approach as stripGoBodies, and for the same reason:
// this runs on model output that may not parse, where a real parser would
// return nothing and leave the test author with no API to write against.
//
// Interfaces, type aliases, enums and class declarations are kept verbatim —
// they ARE the surface. Their method bodies are not.
func stripTSBodies(src string) string {
	lines := strings.Split(src, "\n")
	out := make([]string, 0, len(lines))

	// depth > 0 means we are swallowing a function body until its braces
	// balance. Type and class declarations are not tracked this way: their
	// contents are part of the API, and only the bodies nested inside them go.
	depth := 0
	for _, line := range lines {
		if depth > 0 {
			depth += braceDelta(line)
			continue
		}

		if tsTypeDeclRe.MatchString(line) {
			out = append(out, line)
			continue
		}

		if idx := strings.Index(line, "{"); idx >= 0 &&
			(tsFuncRe.MatchString(line) || tsArrowBlockRe.MatchString(line) || tsMethodRe.MatchString(line)) {
			out = append(out, line[:idx+1]+" ... }")
			depth = braceDelta(line)
			continue
		}

		if m := tsArrowExprRe.FindStringSubmatch(line); m != nil && !strings.Contains(m[2], "{") {
			out = append(out, m[1]+" ...;")
			continue
		}

		out = append(out, line)
	}
	return strings.Join(out, "\n")
}

// tsExportedRe pulls the declaration line of anything a test could import.
var tsExportedRe = regexp.MustCompile(`(?m)^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?|class|const|let|var|interface|type|enum)\s+[^\n]*`)

// tsCallableList enumerates the exported surface, one entry per line.
//
// The same reason the Go version exists: a model reading a code block
// reconstructs the names it EXPECTS rather than the ones present, and imports
// `slugify` from a module that exports `toSlug`. In TypeScript that is not even
// a type error at the call site — it is a failed import, and the whole spec
// file is discarded.
func tsCallableList(files []GeneratedFile) string {
	seen := map[string]bool{}
	var out []string
	for _, f := range files {
		p := SafeRelPath(f.Path)
		if p == "" || !isTypeScriptPath(p) || isTestFilePath(p) {
			continue
		}
		for _, line := range tsExportedRe.FindAllString(stripTSBodies(f.Content), -1) {
			s := strings.TrimSpace(strings.TrimSuffix(strings.Join(strings.Fields(line), " "), "{ ... }"))
			s = strings.TrimSpace(strings.TrimSuffix(s, "...;"))
			if s == "" || seen[s] {
				continue
			}
			seen[s] = true
			out = append(out, "  "+s+"   (from './"+strings.TrimSuffix(gopath.Base(p), gopath.Ext(p))+"')")
		}
	}
	if len(out) == 0 {
		return ""
	}
	sort.Strings(out)
	return strings.Join(out, "\n") + "\n"
}

// tsProjectContext is the TypeScript counterpart of goProjectContext.
//
// Sending the Go one to a TypeScript author is not merely useless: it states a
// module path to qualify imports with, insists go.mod exists, and warns about
// trailing commas in composite literals. Every line of it is false here, and a
// prompt that is confidently wrong about the project is worse than a shorter
// one that says nothing.
func tsProjectContext() string {
	return "\nPROJECT FACTS (these are not negotiable):\n" +
		"- This is a TypeScript project. Import the code under test by RELATIVE path, with no\n" +
		"  file extension: `import { thing } from './module'`.\n" +
		"- Tests run under vitest. Import what you use explicitly — `import { describe, it, expect }\n" +
		"  from 'vitest'` — rather than relying on globals, which are not enabled here.\n" +
		"- Do not add dependencies. Only the packages the project already installs are resolvable.\n" +
		"\nWHAT THE TYPE-CHECKER WILL ENFORCE:\n" +
		"- strict mode is on. An implicit `any`, an unchecked null, or a value of the wrong type\n" +
		"  is an error, not a warning, and a file with one is not executed at all.\n" +
		"- Import only names the surface actually exports. A missing export is a failed import,\n" +
		"  and the whole file is discarded with every good test in it.\n" +
		"- USE NAMED IMPORTS. `import { Thing } from './thing'`, never `import Thing from './thing'`,\n" +
		"  unless the surface literally shows `export default`. A module with no default export is\n" +
		"  not a module missing one, and the fix for a failed default import is NEVER to add a\n" +
		"  default export: that permanently widens a module's public API with a name nothing calls.\n"
}

// projectContext returns the facts that are true of the project a file belongs
// to, rather than the facts that are true of Go.
func projectContext(path, module string) string {
	if isTypeScriptPath(path) {
		return tsProjectContext()
	}
	return goProjectContext(module)
}

// projectContextForFiles picks the context from a task's assigned paths.
//
// The architect assigns the paths, so this is known before a single line is
// written. It matters most for the CODER: a coder told the Go module path,
// that go.mod exists, and that every composite literal needs a trailing comma
// is being lied to three times before it starts on a .tsx component.
//
// Mixed tasks resolve to Go, which is the conservative answer: the Go block's
// advice is wrong for TypeScript but harmless, whereas dropping it from a task
// that really is Go loses the single most common cause of a Go file failing to
// build.
func projectContextForFiles(files []string, module string) string {
	sawTS := false
	for _, p := range files {
		if isGoPath(p) {
			return goProjectContext(module)
		}
		if isTypeScriptPath(p) {
			sawTS = true
		}
	}
	if sawTS {
		return tsProjectContext()
	}
	return goProjectContext(module)
}

// tscDiagnosticRe matches a TypeScript compiler diagnostic.
//
//	src/slug.ts(12,5): error TS2322: Type 'number' is not assignable to 'string'.
//
// Deliberately strict — the `(line,col): error TSnnnn:` shape and nothing
// looser. The looser `file.ts:12:3` form appears in vitest's failure output
// too, and matching that would classify every genuine TEST FAILURE as "the
// spec file would not compile", which discards exactly the signal the gate
// exists to produce. That is the same mistake testFileFailedToCompile records
// having made once already, in Go, for the same reason.
var tscDiagnosticRe = regexp.MustCompile(`([^\s(]+\.(?:tsx?|jsx?|mts|cts|mjs|cjs))\((\d+),(\d+)\):\s*(?:error|warning)\s+TS\d+:\s*(.+)`)

// vitestFailureRe matches the file named by a failing vitest suite.
//
//	FAIL  src/slug.spec.test.ts > spec: slugify > joins words
//	× src/slug.spec.test.ts > spec: slugify > joins words 4ms
var vitestFailureRe = regexp.MustCompile(`(?m)^\s*(?:FAIL|×|✗|x)\s+(\S+\.(?:tsx?|jsx?|mts|cts|mjs|cjs))`)

// diagnostic is one compiler location, in whichever language produced it.
type diagnostic struct {
	Path string
	Line int
	Msg  string
}

// compilerDiagnostics parses build output from any toolchain this package runs.
//
// Every attribution rule in compilegate.go was written against one Go regex —
// whether an error is the task's own, whether it is only in the coder's tests,
// whether it is a mechanical slip, which line to quote back. None of them
// matched a single character of tsc output, so for TypeScript they all returned
// the same answer regardless of what the compiler said. Some of those defaults
// are conservative and one is not: testFileFailedToCompile answering false
// means a broken SPEC file is reported as the implementation failing, and the
// coder is sent to rewrite code that was never the problem.
func compilerDiagnostics(output string) []diagnostic {
	var out []diagnostic
	for _, m := range compileErrorRe.FindAllStringSubmatch(output, -1) {
		out = append(out, diagnostic{Path: normalizeDiagPath(m[1]), Line: atoiSafe(m[2]), Msg: m[4]})
	}
	for _, m := range tscDiagnosticRe.FindAllStringSubmatch(output, -1) {
		out = append(out, diagnostic{Path: normalizeDiagPath(m[1]), Line: atoiSafe(m[2]), Msg: m[4]})
	}
	return out
}

func normalizeDiagPath(p string) string {
	return SafeRelPath(strings.ReplaceAll(p, `\`, "/"))
}

func atoiSafe(s string) int {
	n := 0
	for _, c := range s {
		if c < '0' || c > '9' {
			return 0
		}
		n = n*10 + int(c-'0')
	}
	return n
}

// tsSelfContainedSlip reports whether a tsc diagnostic is fixable from its own
// text, in the same narrow sense selfContainedSlip means it for Go.
//
// Kept as narrow as its Go counterpart and for the identical measured reason: a
// general "show it the error and ask again" retry recovered nothing in fourteen
// attempts, because the failures it targeted had causes upstream of the author.
// A missing comma does not. `Cannot find name 'X'` is excluded — that is the
// 0-for-14 class, where the author reached for something that does not exist.
//
// "has no default export" (TS1192) IS included, and it looks at first like the
// excluded class. It is not, and the distinction is P2-7. The author was not
// reaching for something that does not exist: the thing exists, it is on the
// callable list the author was handed, and the author asked for it in the wrong
// FORM — a default import of a module that exports by name. Everything needed to
// fix that is in the diagnostic plus the surface the author already has.
//
// Leaving it out is what made the loop widen a module's API. An unrecognised
// slip means the specification file is not corrected; the failure then travels
// to the CODER as a fact about the code, and the coder resolves it the only way
// it can — by adding the export the import demanded. The test's habit rewrote
// the product. Correcting the test is the cheaper repair and the right one.
func tsSelfContainedSlip(msg string) bool {
	for _, form := range []string{
		" expected.",                              // ',' expected.  /  ')' expected.
		"Unterminated string literal",             //
		"Unterminated template literal",           //
		"Declaration or statement expected",       //
		"Unexpected token",                        //
		"is declared but its value is never read", // TS6133
		"is declared but never used",              // TS6196
		"All imports in import declaration are unused",
		"has no default export", // TS1192 — see above; the fix belongs to the test
	} {
		if strings.Contains(msg, form) {
			return true
		}
	}
	return false
}
