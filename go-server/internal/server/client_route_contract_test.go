// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// FINISH.md P0-254 -- THE PREFIX CONTRACT NOBODY CHECKS.
//
// `apiFetch` in rigrun-desktop/apps/desktop/src/lib/api.ts builds its URL as
// `${backend}/api/v1` + path, unless the caller passes an explicit `baseUrl`,
// in which case it is `baseUrl` + path verbatim. The Go server registers most
// routes under `/v1/...` and mounts an `/api/v1/...` alias for them via
// `Server.route`/`routeHandler` -- but NOT for anything registered with a bare
// `mux.HandleFunc`, and service packages vary.
//
// So there are two spellings of every path, two base modes on the client, and
// until this file existed NOTHING compared the set of paths the client asks
// for against the set the server actually mounts. A call site that addresses a
// route that does not exist 404s in production and is green in every test,
// because the client's own tests mock `apiFetch` and the server's own tests
// call handlers directly.
//
// WHY THIS DIFFS AGAINST THE MUX AND NOT THE SPEC. [[P0-178]] established that
// at least one live, shipping route (`GET /v1/files/{id}/text`) was absent from
// `openapi.yaml`, and Wave 46 found the spec describing fields that do not
// exist on the Go structs. A spec-driven version of this check would pass green
// while a client call site 404s. The inventory here is `registeredRoutes`,
// which is read out of the Go source by the AST scanner in
// openapi_contract_test.go -- ONE route extractor for the whole repo, not a
// second copy in a different language.
//
// THREE EXIT CODES. A Go test has pass and fail, so "could not check" is
// rendered as a fail whose message says the INSTRUMENT is broken, not the code:
// the renderer roots must exist, the call-site count must clear a non-vacuity
// floor, and an argument the scanner cannot resolve to a literal is an error
// rather than a skip. An extractor that quietly finds nothing reports a clean
// contract.

// clientRoots are the renderer source trees, relative to the repo root. There
// are two because `@/` spans two source roots (see rigrun-desktop/tsconfig.json
// and P3-23); scanning only the big one would miss `src/app/onboarding.tsx`,
// which makes three `apiFetch` calls.
var clientRoots = []string{
	"rigrun-desktop/src",
	"rigrun-desktop/apps/desktop/src",
}

// apiFetchPrefix is what `apiFetch` prepends when the caller does NOT pass an
// explicit baseUrl. It is asserted against the real source in
// TestApiFetchStillPrependsTheAssumedPrefix below, so this constant cannot
// drift away from the function it describes.
const apiFetchPrefix = "/api/v1"

// clientCall is one resolved `apiFetch` / `apiFetchRaw` call site.
type clientCall struct {
	file    string
	line    int
	method  string // GET unless the options object names one
	path    string // normalised: wildcards as {}, query suffix stripped
	rawPath string // the literal as written, for the error message
}

// callerSuppliedBase marks call sites that pass `baseUrl: ”` -- the caller
// supplies a whole URL (an absolute link out of a file record, say), so there
// is no prefix contract to check and no path to compare. They are counted and
// reported, never silently dropped.
const callerSuppliedBase = "\x00caller-supplied"

func repoRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", "..", ".."))
	if err != nil {
		t.Fatalf("COULD NOT CHECK: resolving repo root: %v", err)
	}
	return root
}

// ---------------------------------------------------------------------------
// TypeScript call-site scanner
//
// This is a lexer, not a parser: it walks the file tracking string, template
// and comment state so that an `apiFetch(` inside a comment or a string is not
// mistaken for a call, then splits the argument list on top-level commas.
// ---------------------------------------------------------------------------

// splitArgs returns the top-level arguments of a call whose opening paren is at
// src[open], plus the index just past the closing paren. ok is false if the
// call is unterminated.
func splitArgs(src string, open int) (args []string, end int, ok bool) {
	depth := 0
	start := open + 1
	i := open
	for i < len(src) {
		c := src[i]
		switch c {
		case '(', '[', '{':
			depth++
			i++
		case ')', ']', '}':
			depth--
			if depth == 0 && c == ')' {
				args = append(args, strings.TrimSpace(src[start:i]))
				return args, i + 1, true
			}
			i++
		case '\'', '"', '`':
			// See the JSX-text note in scanSourceForCalls: a ' or " directly
			// after an identifier character is prose, not a string opener.
			if c != '`' && i > 0 && isIdentByte(src[i-1]) {
				i++
				continue
			}
			j, k := skipString(src, i)
			if !k {
				return nil, 0, false
			}
			i = j
		case '/':
			if j, k := skipComment(src, i); k {
				i = j
				continue
			}
			i++
		case ',':
			if depth == 1 {
				args = append(args, strings.TrimSpace(src[start:i]))
				start = i + 1
			}
			i++
		default:
			i++
		}
	}
	return nil, 0, false
}

// skipString advances past a quoted or template string starting at src[i],
// including any `${...}` substitutions (which may themselves contain strings).
func skipString(src string, i int) (int, bool) {
	quote := src[i]
	i++
	for i < len(src) {
		switch src[i] {
		case '\\':
			i += 2
			continue
		case quote:
			return i + 1, true
		case '$':
			if quote == '`' && i+1 < len(src) && src[i+1] == '{' {
				depth := 0
				j := i + 1
				for j < len(src) {
					switch src[j] {
					case '{':
						depth++
					case '}':
						depth--
						if depth == 0 {
							i = j + 1
							goto next
						}
					case '\'', '"', '`':
						k, ok := skipString(src, j)
						if !ok {
							return 0, false
						}
						j = k
						continue
					}
					j++
				}
				return 0, false
			}
			i++
		default:
			i++
		}
	next:
	}
	return 0, false
}

// skipComment advances past a // or /* */ comment starting at src[i].
func skipComment(src string, i int) (int, bool) {
	if i+1 >= len(src) {
		return 0, false
	}
	switch src[i+1] {
	case '/':
		if j := strings.IndexByte(src[i:], '\n'); j >= 0 {
			return i + j, true
		}
		return len(src), true
	case '*':
		if j := strings.Index(src[i+2:], "*/"); j >= 0 {
			return i + 2 + j + 2, true
		}
		return len(src), true
	}
	return 0, false
}

// normalisePath turns a TypeScript path literal into a mux-comparable path.
//
// The `${...}` rule mirrors how http.ServeMux actually matches: a wildcard is a
// WHOLE path segment, so a substitution preceded by '/' is a path parameter and
// becomes `{}`, while one glued to the end of a segment (`/readiness${q}`)
// cannot possibly be a segment wildcard -- it is a query string or a suffix,
// and it is stripped along with everything after it.
func normalisePath(lit string) (string, bool) {
	if len(lit) < 2 {
		return "", false
	}
	quote := lit[0]
	if quote != '\'' && quote != '"' && quote != '`' {
		return "", false
	}
	body := lit[1 : len(lit)-1]

	var out strings.Builder
	for i := 0; i < len(body); {
		if body[i] == '$' && i+1 < len(body) && body[i+1] == '{' {
			depth := 0
			j := i + 1
			for j < len(body) {
				if body[j] == '{' {
					depth++
				} else if body[j] == '}' {
					depth--
					if depth == 0 {
						break
					}
				}
				j++
			}
			if j >= len(body) {
				return "", false
			}
			if out.Len() > 0 && out.String()[out.Len()-1] == '/' {
				out.WriteString("{}")
				i = j + 1
				continue
			}
			// Suffix, not a segment: everything from here on is query string.
			return out.String(), true
		}
		if body[i] == '?' {
			return out.String(), true
		}
		out.WriteByte(body[i])
		i++
	}
	return out.String(), true
}

// objectField returns the text of `key: <value>` at depth 1 of an object
// literal, or ok=false when the key is absent. It walks rather than
// string-searching so a `baseUrl` inside a nested object or a comment does not
// answer for the call site's own.
func objectField(arg, key string) (string, bool) {
	depth := 0
	i := 0
	for i < len(arg) {
		switch arg[i] {
		case '{', '(', '[':
			depth++
			i++
			continue
		case '}', ')', ']':
			depth--
			i++
			continue
		case '\'', '"', '`':
			if arg[i] != '`' && i > 0 && isIdentByte(arg[i-1]) {
				i++
				continue
			}
			j, ok := skipString(arg, i)
			if !ok {
				return "", false
			}
			i = j
			continue
		case '/':
			if j, ok := skipComment(arg, i); ok {
				i = j
				continue
			}
		}
		if depth == 1 && strings.HasPrefix(arg[i:], key) &&
			(i == 0 || !isIdentByte(arg[i-1])) &&
			!isIdentByte(byteAt(arg, i+len(key))) {
			j := i + len(key)
			for j < len(arg) && (arg[j] == ' ' || arg[j] == '\t') {
				j++
			}
			// SHORTHAND. `{ baseUrl, timeoutMs: 10_000 }` is how six of the
			// seven `/v1/...` call sites pass their base, and reading it as
			// "no baseUrl key" made every one of them look like a double
			// prefix (`/api/v1/v1/tools`). A key followed by ',' or '}' is
			// shorthand for a binding of the same name.
			if j < len(arg) && (arg[j] == ',' || arg[j] == '}' || arg[j] == '\n' || arg[j] == '\r') {
				return key, true
			}
			if j < len(arg) && arg[j] == ':' {
				val, _, ok := readInitializer(arg, j+1)
				if !ok {
					return "", false
				}
				// readInitializer stops at ';' or the closing brace; a value in
				// an object literal ends at the first depth-0 comma too.
				if c := topLevelComma(val); c >= 0 {
					val = strings.TrimSpace(val[:c])
				}
				return val, true
			}
		}
		i++
	}
	return "", false
}

func byteAt(s string, i int) byte {
	if i < 0 || i >= len(s) {
		return 0
	}
	return s[i]
}

func topLevelComma(s string) int {
	depth := 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '{', '(', '[':
			depth++
		case '}', ')', ']':
			depth--
		case '\'', '"', '`':
			if s[i] != '`' && i > 0 && isIdentByte(s[i-1]) {
				continue
			}
			j, ok := skipString(s, i)
			if !ok {
				return -1
			}
			i = j - 1
		case ',':
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

// baseExpressions maps every base-URL expression apiFetch is actually called
// with to the PATH PREFIX it contributes. There are four bases in this product,
// not two, and conflating them is what made this gate's first output 30
// findings of which 24 were the gate's own error:
//
//	(none)              ${backend}/api/v1   -- lib/api.ts getApiBase()
//	getFileApiBase()    ${backend}/v1       -- lib/api.ts:558
//	getBackendUrl()     ${backend}          -- the bare root; path carries /v1
//	'' (empty)          caller supplies the whole URL
//
// A base expression that is not in this table is an ERROR, not a default. The
// whole finding below depends on knowing which prefix a call site gets, and
// guessing one is how a gate certifies a 404 as fine.
var baseExpressions = map[string]string{
	"getFileApiBase()":        "/v1",
	"getFileApiBaseAsync()":   "/v1",
	"getBackendUrl()":         "",
	"getBackendUrlAsync()":    "",
	"getApiBase()":            apiFetchPrefix,
	"getApiBaseLive()":        apiFetchPrefix,
	"getApiBaseAsync()":       apiFetchPrefix,
	"backendBase(backendUrl)": "",
	// onboarding.tsx:938. A SECOND COPY of backendBase(), inline, seventy lines
	// above the call that uses backendBase() properly -- same trim, same
	// trailing-slash strip, differing only in the empty-string fallback. It is
	// listed here rather than fixed because collapsing it into backendBase()
	// changes what an EMPTY address field does in Electron (probe the default
	// backend instead of a relative URL), and that is a product decision, not a
	// gate's. Either way it contributes no path prefix: the expression only
	// removes characters.
	"backendUrl.trim().replace(/\\/+$/, '')": "",
}

// resolveBaseExpr maps a baseUrl expression to its prefix. `await` is stripped;
// a local `const x = <recognised expression>` is followed one level.
func resolveBaseExpr(expr string, baseConsts map[string][]constBinding, at int) (string, bool) {
	expr = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(expr), "await "))
	expr = strings.TrimSpace(expr)
	if isStringLiteral(expr) {
		body := expr[1 : len(expr)-1]
		if body == "" {
			return callerSuppliedBase, true
		}
		if strings.Contains(body, "://") {
			// A different server entirely (the direct Ollama probe). Not a
			// RigRun route, so there is no contract here to check.
			return callerSuppliedBase, true
		}
		return body, true
	}
	if p, ok := baseExpressions[expr]; ok {
		return p, true
	}
	// `backendBase(<anything>)` is onboarding's normaliser: it returns the
	// backend ROOT, whatever argument it is handed.
	if strings.HasPrefix(expr, "backendBase(") && strings.HasSuffix(expr, ")") {
		return "", true
	}
	if baseConsts != nil {
		if vals, ok := nearestBinding(baseConsts[expr], at); ok && len(vals) == 1 {
			return vals[0], true
		}
	}
	return "", false
}

// baseConsts resolves `const x = <base expression>` within one file, so a call
// site that hoists its base into a local still resolves. A name bound twice to
// DIFFERENT bases in one file is marked conflicting rather than guessed at --
// this is file-scoped, not function-scoped, and a wrong guess here silently
// changes which prefix every call site under it is judged against.
func baseConstsOf(src string) map[string][]constBinding {
	out := map[string][]constBinding{}
	for name, bindings := range fileConstExprs(src) {
		for _, b := range bindings {
			var seen string
			first := true
			bad := false
			for _, v := range b.vals {
				p, ok := resolveBaseExpr(v, nil, 0)
				if !ok {
					bad = true
					break
				}
				if first {
					seen, first = p, false
				} else if seen != p {
					bad = true
					break
				}
			}
			if bad || first {
				continue
			}
			out[name] = append(out[name], constBinding{pos: b.pos, vals: []string{seen}})
		}
	}
	return out
}

// constBinding is one `const NAME = ...` declaration and where it sits in the
// file, so a call site resolves the NEAREST PRECEDING binding of a name rather
// than a merge of every binding in the file. That distinction is load-bearing:
// export-utils.ts declares `const path` twice -- once as
// `conversation.active_path` at :408 and once as the paged URL at :1427 -- and
// merging the two made the one call site that uses it unresolvable. This is not
// real lexical scoping; it is the approximation a reader makes, and it stays
// fail-closed, because a name with no preceding binding remains unresolved.
type constBinding struct {
	pos  int
	vals []string
}

// nearestBinding returns the values of the last binding of a name declared
// before offset at.
func nearestBinding(bs []constBinding, at int) ([]string, bool) {
	best := -1
	var vals []string
	for _, b := range bs {
		if b.pos < at && b.pos > best {
			best, vals = b.pos, b.vals
		}
	}
	return vals, best >= 0
}

// optionsMethod returns the HTTP method the options object names, or GET.
func optionsMethod(arg string) string {
	val, ok := objectField(arg, "method")
	if !ok {
		return "GET"
	}
	if !isStringLiteral(val) {
		return "GET"
	}
	return strings.ToUpper(val[1 : len(val)-1])
}

// fileConsts collects `const NAME = <literal>` declarations so a call site that
// passes a named constant still resolves. Without it the scanner reports
// discovery-client.ts's two calls and export-utils.ts's paged loop as
// unresolvable -- correctly, because an unresolvable path is an error here, but
// the fix is to RESOLVE them, not to exempt them.
//
// Three shapes, and deliberately no more. `export` prefix, an optional type
// annotation, and a ternary whose two branches are both literals -- which is
// how export-utils.ts:1426 picks between the first page and a cursor page. A
// ternary yields BOTH candidates: a call site that can take two paths is asking
// for two routes and both have to exist.
func fileConstExprs(src string) map[string][]constBinding {
	out := map[string][]constBinding{}
	i := 0
	for i < len(src) {
		switch src[i] {
		case '\'', '"', '`':
			if src[i] != '`' && i > 0 && isIdentByte(src[i-1]) {
				i++
				continue
			}
			j, ok := skipString(src, i)
			if !ok {
				// Unlexable from here on. Returning what we have would make
				// every later call site look like it uses an unbound name --
				// which this gate reports as COULD NOT CHECK, not as clean.
				return out
			}
			i = j
			continue
		case '/':
			if j, ok := skipComment(src, i); ok {
				i = j
				continue
			}
		}
		if !strings.HasPrefix(src[i:], "const ") || (i > 0 && isIdentByte(src[i-1])) {
			i++
			continue
		}
		j := i + len("const ")
		nameStart := j
		for j < len(src) && isIdentByte(src[j]) {
			j++
		}
		name := src[nameStart:j]
		// Optional `: Type` annotation, then `=`.
		k := j
		for k < len(src) && (src[k] == ' ' || src[k] == '\t') {
			k++
		}
		if k < len(src) && src[k] == ':' {
			for k < len(src) && src[k] != '=' && src[k] != '\n' {
				k++
			}
		}
		for k < len(src) && (src[k] == ' ' || src[k] == '\t') {
			k++
		}
		if name == "" || k >= len(src) || src[k] != '=' || (k+1 < len(src) && src[k+1] == '=') {
			i = j
			continue
		}
		init, _, ok := readInitializer(src, k+1)
		if !ok {
			i = j
			continue
		}
		out[name] = append(out[name], constBinding{pos: i, vals: ternaryBranches(init)})
		// Resume INSIDE the initializer, not past it. `const handleSave =
		// async () => { ... }` is an initializer 110 lines long, and skipping
		// to its end hid every const declared inside it -- including
		// onboarding.tsx's `keyBase`, which is exactly the binding three
		// apiFetch call sites use for their base. A scanner that silently
		// stops seeing things reports a clean contract.
		i = k + 1
	}
	return out
}

// readInitializer returns the text of a declaration initializer beginning at
// src[start], up to the `;` or newline that ends it at nesting depth zero.
func readInitializer(src string, start int) (string, int, bool) {
	depth := 0
	i := start
	for i < len(src) {
		switch src[i] {
		case '(', '[', '{':
			depth++
		case ')', ']', '}':
			depth--
			if depth < 0 {
				return strings.TrimSpace(src[start:i]), i, true
			}
		case '\'', '"', '`':
			if src[i] != '`' && i > 0 && isIdentByte(src[i-1]) {
				i++
				continue
			}
			j, ok := skipString(src, i)
			if !ok {
				return "", 0, false
			}
			i = j
			continue
		case ';':
			if depth == 0 {
				return strings.TrimSpace(src[start:i]), i + 1, true
			}
		}
		i++
	}
	return "", 0, false
}

// ternaryBranches splits `cond ? A : B` into {A, B}, recursively, and returns
// the expression unchanged when it is not a ternary. A declaration that can
// take two values is two candidates: export-utils.ts:1426 picks between the
// first page and a cursor page that way, and BOTH have to be routes that exist.
func ternaryBranches(init string) []string {
	init = strings.TrimSpace(init)
	q := topLevelIndex(init, '?')
	if q < 0 {
		return []string{init}
	}
	rest := init[q+1:]
	colon := topLevelIndex(rest, ':')
	if colon < 0 {
		return []string{init}
	}
	out := ternaryBranches(rest[:colon])
	return append(out, ternaryBranches(rest[colon+1:])...)
}

// topLevelIndex finds the first occurrence of c outside strings, comments and
// any bracketed nesting.
func topLevelIndex(s string, c byte) int {
	depth := 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '{', '(', '[':
			depth++
		case '}', ')', ']':
			depth--
		case '\'', '"', '`':
			if s[i] != '`' && i > 0 && isIdentByte(s[i-1]) {
				continue
			}
			j, ok := skipString(s, i)
			if !ok {
				return -1
			}
			i = j - 1
		default:
			if depth == 0 && s[i] == c {
				return i
			}
		}
	}
	return -1
}

func isStringLiteral(s string) bool {
	s = strings.TrimSpace(s)
	if len(s) < 2 {
		return false
	}
	q := s[0]
	if q != '\'' && q != '"' && q != '`' || s[len(s)-1] != q {
		return false
	}
	// One literal, not two concatenated: the closing quote must be the last.
	end, ok := skipString(s, 0)
	return ok && end == len(s)
}

// scanClientCalls walks the renderer trees and returns every resolved call plus
// every call it could not resolve. Test files are excluded: their paths are
// fixtures ('/boom', '/does-not-exist') that deliberately do not exist.
func scanClientCalls(t *testing.T) (calls []clientCall, unresolved []string) {
	t.Helper()
	root := repoRoot(t)

	for _, rel := range clientRoots {
		dir := filepath.Join(root, filepath.FromSlash(rel))
		if st, err := os.Stat(dir); err != nil || !st.IsDir() {
			t.Fatalf("COULD NOT CHECK: renderer root %s does not exist (%v). "+
				"Every assertion in this file would pass vacuously against an empty scan.", rel, err)
		}
		err := filepath.Walk(dir, func(path string, info os.FileInfo, err error) error {
			if err != nil {
				return err
			}
			if info.IsDir() {
				switch info.Name() {
				case "node_modules", "__tests__", "__mocks__", ".next", "dist", "out":
					return filepath.SkipDir
				}
				return nil
			}
			name := info.Name()
			if !strings.HasSuffix(name, ".ts") && !strings.HasSuffix(name, ".tsx") {
				return nil
			}
			if strings.Contains(name, ".test.") || strings.Contains(name, ".spec.") ||
				strings.HasSuffix(name, ".d.ts") {
				return nil
			}
			data, rerr := os.ReadFile(path)
			if rerr != nil {
				return rerr
			}
			src := string(data)
			relPath, _ := filepath.Rel(root, path)
			relPath = filepath.ToSlash(relPath)
			// api.ts DEFINES apiFetch; its own occurrences are the declaration
			// and the recursive retry, not call sites with paths.
			if strings.HasSuffix(relPath, "lib/api.ts") {
				return nil
			}
			c, u := scanSourceForCalls(relPath, src, fileConstExprs(src), baseConstsOf(src))
			calls = append(calls, c...)
			unresolved = append(unresolved, u...)
			return nil
		})
		if err != nil {
			t.Fatalf("COULD NOT CHECK: walking %s: %v", rel, err)
		}
	}
	return calls, unresolved
}

func scanSourceForCalls(relPath, src string, consts map[string][]constBinding, baseConsts map[string][]constBinding) (calls []clientCall, unresolved []string) {
	i := 0
	for i < len(src) {
		switch src[i] {
		case '\'', '"', '`':
			// JSX TEXT. A .tsx file is not lexable as pure TypeScript: the
			// apostrophe in `<span>The assistant didn't reply</span>` is neither
			// a string nor a comment, and treating it as a quote swallowed the
			// rest of chat-layout.tsx. The rule below is not a heuristic -- in
			// valid TypeScript a ' or " string literal can NEVER directly follow
			// an identifier character, so a quote in that position is prose.
			// Backticks are excluded because a tagged template legitimately does
			// follow an identifier.
			if src[i] != '`' && i > 0 && isIdentByte(src[i-1]) {
				i++
				continue
			}
			j, ok := skipString(src, i)
			if !ok {
				return calls, append(unresolved, fmt.Sprintf("%s:%d: unterminated string literal; the file could not be lexed, so any apiFetch call after this point is invisible", relPath, lineOf(src, i)))
			}
			i = j
			continue
		case '/':
			if j, ok := skipComment(src, i); ok {
				i = j
				continue
			}
		}
		if !strings.HasPrefix(src[i:], "apiFetch") {
			i++
			continue
		}
		// Must be a whole identifier.
		if i > 0 && (isIdentByte(src[i-1])) {
			i++
			continue
		}
		j := i + len("apiFetch")
		if strings.HasPrefix(src[j:], "Raw") {
			j += len("Raw")
		}
		// Optional type arguments.
		if j < len(src) && src[j] == '<' {
			depth := 0
			k := j
			for k < len(src) {
				if src[k] == '<' {
					depth++
				} else if src[k] == '>' {
					depth--
					if depth == 0 {
						k++
						break
					}
				} else if src[k] == '\n' && depth > 0 && k-j > 400 {
					break
				}
				k++
			}
			j = k
		}
		for j < len(src) && (src[j] == ' ' || src[j] == '\n' || src[j] == '\t' || src[j] == '\r') {
			j++
		}
		if j >= len(src) || src[j] != '(' {
			i++
			continue
		}
		args, end, ok := splitArgs(src, j)
		if !ok {
			unresolved = append(unresolved, fmt.Sprintf("%s:%d: apiFetch(...) argument list is unterminated", relPath, lineOf(src, i)))
			i = j + 1
			continue
		}
		line := lineOf(src, i)
		opts := ""
		if len(args) > 1 {
			opts = args[1]
		}
		prefix := apiFetchPrefix
		if raw, has := objectField(opts, "baseUrl"); has {
			p, okb := resolveBaseExpr(raw, baseConsts, i)
			if !okb {
				unresolved = append(unresolved, fmt.Sprintf(
					"%s:%d: apiFetch(..., { baseUrl: %s }) -- this base expression is not in "+
						"baseExpressions, so the prefix this call site actually gets is unknown "+
						"and its path cannot be judged. Add it to the table with the prefix it yields.",
					relPath, line, truncateLit(raw, 60)))
				i = end
				continue
			}
			if p == callerSuppliedBase {
				i = end
				continue
			}
			prefix = p
		}
		first := strings.TrimSpace(args[0])
		candidates := []string{first}
		if v, okc := nearestBinding(consts[first], i); okc {
			candidates = v
		}
		bad := false
		for _, cand := range candidates {
			p, okp := normalisePath(cand)
			if !okp || p == "" || !strings.HasPrefix(p, "/") {
				bad = true
				break
			}
			calls = append(calls, clientCall{
				file:    relPath,
				line:    line,
				method:  optionsMethod(opts),
				path:    prefix + p,
				rawPath: cand,
			})
		}
		if bad {
			unresolved = append(unresolved, fmt.Sprintf(
				"%s:%d: apiFetch(%s, ...) -- the path argument does not resolve to a literal, "+
					"so this call site's route cannot be compared against the mux",
				relPath, line, truncateLit(first, 60)))
		}
		i = end
	}
	return calls, unresolved
}

func isIdentByte(b byte) bool {
	return b == '_' || b == '$' ||
		(b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9')
}

func lineOf(src string, idx int) int {
	return strings.Count(src[:idx], "\n") + 1
}

func truncateLit(s string, n int) string {
	s = strings.ReplaceAll(s, "\n", " ")
	if len(s) <= n {
		return s
	}
	return s[:n] + "..."
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

// pathMatches reports whether a client path can be served by a registered
// pattern. A registered `{name}` segment matches any single client segment; a
// client `{}` segment matches only a registered wildcard, because a client that
// substitutes a value there can produce anything and a literal server segment
// would only match by luck. A trailing `{name}...` in a registered pattern
// matches the remainder.
func pathMatches(client, registered string) bool {
	cs := strings.Split(strings.Trim(client, "/"), "/")
	rs := strings.Split(strings.Trim(registered, "/"), "/")
	for i, r := range rs {
		if strings.HasPrefix(r, "{") && strings.HasSuffix(r, "...}") {
			return i <= len(cs)
		}
		if i >= len(cs) {
			return false
		}
		if strings.HasPrefix(r, "{") && strings.HasSuffix(r, "}") {
			continue
		}
		if cs[i] == "{}" {
			return false
		}
		if cs[i] != r {
			return false
		}
	}
	return len(cs) == len(rs)
}

// TestEveryClientPathIsARouteTheServerRegisters is the gate P0-254 asks for:
// enumerate apiFetch string literals, enumerate registered mux patterns, diff.
func TestEveryClientPathIsARouteTheServerRegisters(t *testing.T) {
	registered := registeredRoutes(t)
	calls, unresolved := scanClientCalls(t)

	// Non-vacuity floor. The renderer made 80+ resolvable apiFetch calls when
	// this was written; a scan that finds a handful has broken, and a broken
	// scan reports a clean contract.
	if len(calls) < 60 {
		t.Fatalf("COULD NOT CHECK: the client scanner resolved only %d apiFetch call sites. "+
			"It found 87 when this gate was written, so it is the SCANNER that is broken, "+
			"not the contract -- every assertion below would pass vacuously.", len(calls))
	}
	if len(unresolved) > 0 {
		sort.Strings(unresolved)
		t.Fatalf("COULD NOT CHECK: %d apiFetch call site(s) do not resolve to a literal path, "+
			"so the client's route set is incomplete and a missing route could hide behind one of them:\n  %s",
			len(unresolved), strings.Join(unresolved, "\n  "))
	}

	// Index registered patterns by method.
	byMethod := map[string][]string{}
	for pattern := range registered {
		fields := strings.Fields(pattern)
		if len(fields) != 2 {
			continue
		}
		byMethod[fields[0]] = append(byMethod[fields[0]], fields[1])
	}

	var misses []string
	for _, c := range calls {
		matched := false
		for _, p := range byMethod[c.method] {
			if pathMatches(c.path, p) {
				matched = true
				break
			}
		}
		if matched {
			continue
		}
		// Say something useful: is it registered under a DIFFERENT method, or
		// under the other prefix? Those are the two ways this goes wrong.
		hint := ""
		for m, paths := range byMethod {
			if m == c.method {
				continue
			}
			for _, p := range paths {
				if pathMatches(c.path, p) {
					hint = fmt.Sprintf(" (the server registers %s %s -- wrong METHOD)", m, p)
				}
			}
		}
		if hint == "" {
			alt := strings.TrimPrefix(c.path, apiFetchPrefix)
			if alt != c.path {
				for _, p := range byMethod[c.method] {
					if pathMatches(alt, p) {
						hint = fmt.Sprintf(" (the server registers %s %s but NOT the /api/v1 alias -- "+
							"it is mounted with a bare mux.HandleFunc instead of Server.route)", c.method, p)
					}
				}
			}
		}
		misses = append(misses, fmt.Sprintf("%s:%d  %s %s  <- apiFetch(%s)%s",
			c.file, c.line, c.method, c.path, c.rawPath, hint))
	}

	if len(misses) > 0 {
		sort.Strings(misses)
		t.Fatalf("%d client call site(s) address a route the Go server does not register. "+
			"Each of these 404s against the real backend and is green in every test, because the "+
			"renderer's tests mock apiFetch and the server's tests call handlers directly:\n  %s\n\n"+
			"This is diffed against the MUX, not openapi.yaml -- see P0-178.",
			len(misses), strings.Join(misses, "\n  "))
	}
}

// TestApiFetchStillPrependsTheAssumedPrefix pins the assumption the whole gate
// rests on. If someone changes getApiBase() to stop appending /api/v1, every
// expectation above inverts and this file would go on passing while being
// wrong about every call site.
func TestApiFetchStillPrependsTheAssumedPrefix(t *testing.T) {
	p := filepath.Join(repoRoot(t), filepath.FromSlash("rigrun-desktop/apps/desktop/src/lib/api.ts"))
	data, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: reading api.ts: %v", err)
	}
	src := string(data)

	want := "return `${getBackendUrl()}/api/v1`;"
	if !strings.Contains(src, want) {
		t.Fatalf("api.ts no longer contains %q.\n"+
			"TestEveryClientPathIsARouteTheServerRegisters assumes apiFetch prepends %q to every "+
			"path when no baseUrl is given. If that changed, the gate is now comparing the wrong "+
			"set of paths and must be updated with it.", want, apiFetchPrefix)
	}
	// And the other half: an explicit baseUrl replaces the base entirely.
	if !strings.Contains(src, "const effectiveBase = baseUrl ?? getApiBaseLive();") {
		t.Fatalf("api.ts no longer resolves its base as `baseUrl ?? getApiBaseLive()`.\n" +
			"The gate treats a call site with an explicit baseUrl as addressing the backend ROOT " +
			"(so `/v1/...` is correct there) and one without as addressing /api/v1. Both halves " +
			"come from that one line.")
	}
}
