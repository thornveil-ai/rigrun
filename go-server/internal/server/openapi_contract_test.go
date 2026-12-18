// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// P1-41. THE SPEC DESCRIBES THE ROUTES THAT EXIST, AND SAYS WHICH IT DOES NOT.
//
// ref-absent: docs/stages/stage-02-api-contract.md — internal planning document,
//   gitignored by /docs/* (.gitignore:47). The convention it set is quoted below.
// openapi.yaml was written as a PLAN. docs/stages/stage-02-api-contract.md set
// the convention -- "every new planned endpoint has a path entry with x-status:
// planned" -- and 47 of 65 operations carried that marker. Nineteen of them
// described routes the server has never registered, including GET /v1/config,
// all four /v1/security/* reads and POST /v1/chat/completions/{id}/cancel.
//
// That is not a documentation nit, because
// rigrun-desktop/packages/shared/src/generated/api-types.ts is GENERATED from
// this file and re-exported by @rigrun/shared. A path that does not exist
// becomes an importable TypeScript type for a request that 404s.
//
// This file makes two things true and keeps them true:
//
//  1. NO FICTION. Every operation in the spec is a route the server registers.
//     The nineteen that were not are gone -- deleted, not repointed, because
//     GET /version's documented body (git_commit, go_version, spec_version) is
//     not what handlePublicVersion returns, and moving a wrong shape onto a
//     real path turns a 404 into a 200 that lies.
//
//  2. A STATED BOUNDARY. 346 registered routes are still undocumented. Padding
//     the spec with 346 hasty stubs would be worse than the gap, so the gap is
//     written down instead: openapi-undocumented.txt lists every one of them,
//     and the test below fails if a route appears that is neither documented
//     nor on that list. The boundary cannot silently grow, and a reviewer who
//     wants to know what is missing has the answer in a file rather than in a
//     count.
//
// What this file does NOT claim: that the 83 documented operations have
// correct SCHEMAS. Path-and-method agreement is what is mechanically
// checkable across the whole surface. Shape agreement is checked where a
// single Go struct backs the response and can be reflected -- routingapi's
// three schemas (P1-39) and the two added here -- and nowhere else. That
// limit is stated in the spec's own description rather than left for a reader
// to discover.

const undocumentedInventoryFile = "openapi-undocumented.txt"

// routeHelperFile is where Server.route and Server.routeHandler are defined.
// The scanner's one skip-rule is scoped to it; see routeScanner.walk.
const routeHelperFile = "internal/server/server.go"

// capabilityHelperFile is where httputil.RegisterUnavailable is defined.
//
// P0-442 added it: a capability that was not wired answered a bare
// `404 page not found`, indistinguishable from a typo, so it now claims its
// own route PREFIX and answers a typed 501. The pattern it hands to
// HandleFunc is a loop variable over its own variadic parameter, which the
// scanner cannot resolve -- the same shape as route/routeHandler, in a
// different package.
//
// These are deliberately NOT recorded as routes. The inventory is of
// documented OPERATIONS, and a subtree fallback is not one: when the
// capability IS wired, the real handlers register the documented paths and
// this helper is never called. Recording the prefix would put a route in the
// inventory that exists only when the feature does not.
const capabilityHelperFile = "internal/httputil/problems_capability.go"

// goServerRoot is the repository directory holding openapi.yaml.
func goServerRoot(t *testing.T) string {
	t.Helper()
	// internal/server -> go-server
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolving go-server root: %v", err)
	}
	return root
}

// ROUTE INVENTORY
//
// The routes are read out of the source rather than off a running mux, because
// there is no running mux that has them all: internal/server registers most of
// them in setupRoutes, and eleven service packages register the rest from
// cmd/serve/main.go against srv.Mux(). Standing all of that up in a test means
// constructing eleven services with their stores, and http.ServeMux cannot be
// enumerated anyway.
//
// So this is a static read, and it is FAIL-CLOSED: a registration whose pattern
// it cannot resolve to a literal fails the test rather than being skipped. An
// extractor that quietly under-counts would report a clean inventory while the
// route it could not parse went undocumented, which is the whole failure mode.

var routeMethods = map[string]bool{
	"GET": true, "POST": true, "PUT": true, "PATCH": true,
	"DELETE": true, "HEAD": true, "OPTIONS": true,
}

// sortedRouteMethods renders routeMethods for an error message, so a reader
// who tripped the check is told the vocabulary rather than sent to find it.
func sortedRouteMethods() string {
	out := make([]string, 0, len(routeMethods))
	for m := range routeMethods {
		out = append(out, m)
	}
	sort.Strings(out)
	return strings.Join(out, "/")
}

// registrarNames are the calls that mount a handler. route and routeHandler are
// this package's own helpers, which additionally mount an /api/v1 alias.
var registrarNames = map[string]bool{
	"Handle": true, "HandleFunc": true, "route": true, "routeHandler": true,
}

type routeScanner struct {
	binds  map[string][]string // loop variable -> its literal values
	fn     string              // enclosing function name
	file   string
	routes map[string]string // "METHOD /path" -> source file
	errs   []string
}

// resolvePattern returns every literal value the expression can take.
func (sc *routeScanner) resolvePattern(expr ast.Expr) ([]string, bool) {
	switch e := expr.(type) {
	case *ast.BasicLit:
		if e.Kind != token.STRING {
			return nil, false
		}
		s, err := strconv.Unquote(e.Value)
		if err != nil {
			return nil, false
		}
		return []string{s}, true
	case *ast.Ident:
		vals, ok := sc.binds[e.Name]
		return vals, ok
	case *ast.BinaryExpr:
		if e.Op != token.ADD {
			return nil, false
		}
		left, ok := sc.resolvePattern(e.X)
		if !ok {
			return nil, false
		}
		right, ok := sc.resolvePattern(e.Y)
		if !ok {
			return nil, false
		}
		out := make([]string, 0, len(left)*len(right))
		for _, a := range left {
			for _, b := range right {
				out = append(out, a+b)
			}
		}
		return out, true
	}
	return nil, false
}

// literalStringSlice recognises `[]string{"/v1", "/api/v1"}`, which is how
// internal/server/projects mounts both prefixes.
func literalStringSlice(expr ast.Expr) ([]string, bool) {
	cl, ok := expr.(*ast.CompositeLit)
	if !ok {
		return nil, false
	}
	at, ok := cl.Type.(*ast.ArrayType)
	if !ok {
		return nil, false
	}
	if id, ok := at.Elt.(*ast.Ident); !ok || id.Name != "string" {
		return nil, false
	}
	out := make([]string, 0, len(cl.Elts))
	for _, el := range cl.Elts {
		lit, ok := el.(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING {
			return nil, false
		}
		s, err := strconv.Unquote(lit.Value)
		if err != nil {
			return nil, false
		}
		out = append(out, s)
	}
	return out, true
}

func (sc *routeScanner) record(name string, pattern string) {
	fields := strings.Fields(pattern)
	if len(fields) != 2 || !routeMethods[fields[0]] {
		// FINISH.md P0-178. This used to `return` here, and the comment said
		// "mux.Handle is also used for prefix mounts, which have no method and
		// no operation."
		//
		// That is a description of the shape, not a reason to stop counting it.
		// A method-less registration is a REACHABLE route -- `/favicon.ico` is
		// one, public and answering 204 -- and dropping it meant this file's
		// stated guarantee ("a route that is registered and is neither
		// documented nor listed fails the build") was false for an entire
		// class. A prefix mount, a static asset tree or an SPA catch-all added
		// tomorrow would have entered the server invisible to every check here.
		//
		// So it is recorded under an explicit ANY method instead. It cannot
		// match an openapi.yaml operation -- OpenAPI has no such verb -- which
		// is correct: the only way to satisfy the gate for one of these is to
		// declare it in openapi-undocumented.txt deliberately.
		if len(fields) == 1 && !strings.ContainsAny(pattern, " \t") {
			sc.routes["ANY "+pattern] = sc.file
			return
		}

		// P0-196. The second silent exclusion, and it survived P0-178's fix
		// because it sits INSIDE it: the lines below used to read
		//
		//	if pattern == "" || strings.ContainsAny(pattern, " \t") { return }
		//
		// so the ANY branch caught only the single-token shape, and every
		// OTHER pattern that reached here -- a two-token pattern whose first
		// token is not in routeMethods -- was dropped on the floor exactly the
		// way method-less ones had been. Measured, not reasoned: three probe
		// registrations added to a real file in this tree,
		//
		//	mux.HandleFunc("TRACE /v1/zz-probe-trace", h)
		//	mux.HandleFunc("get /v1/zz-probe-lowercase", h)
		//	mux.HandleFunc("PSOT /v1/zz-probe-typo", h)
		//
		// left BOTH directions of this gate passing. The first is a reachable
		// route nobody declared. The other two are worse than undeclared: Go's
		// ServeMux compares r.Method to the pattern's method verbatim, so a
		// lowercase or mistyped verb registers a route that can never match
		// any request, and the gate that exists to notice unregistered
		// surfaces could not notice a handler that is unreachable either.
		//
		// So an unclassifiable pattern is an error now, like an unresolvable
		// one. There is deliberately no way to declare a strange method in
		// openapi-undocumented.txt: OpenAPI's verb set and routeMethods are
		// the vocabulary, and widening it is a decision to make here, in
		// source, rather than by writing a line in a list.
		sc.errs = append(sc.errs, fmt.Sprintf(
			"%s: %s.%s(%q) registers a pattern this test cannot classify. "+
				"A route pattern is either \"<METHOD> /path\" with METHOD one of %s, or a bare "+
				"method-less path. This is neither -- a mistyped or lowercased verb registers a "+
				"handler no request can ever reach, and an unlisted verb is a reachable route the "+
				"inventory would miss. Fix the verb, or add it to routeMethods if it is genuinely "+
				"wanted.",
			sc.file, sc.fn, name, pattern, sortedRouteMethods()))
		return
	}
	sc.routes[pattern] = sc.file
	if name == "route" || name == "routeHandler" {
		if i := strings.Index(pattern, " /v1/"); i >= 0 {
			sc.routes[pattern[:i]+" /api"+pattern[i+1:]] = sc.file
		}
	}
}

func (sc *routeScanner) walk(n ast.Node) {
	switch node := n.(type) {
	case *ast.FuncDecl:
		saved := sc.fn
		sc.fn = node.Name.Name
		if node.Body != nil {
			sc.walk(node.Body)
		}
		sc.fn = saved
		return

	case *ast.RangeStmt:
		saved := sc.binds
		sc.binds = make(map[string][]string, len(saved)+1)
		for k, v := range saved {
			sc.binds[k] = v
		}
		if vals, ok := literalStringSlice(node.X); ok {
			if id, ok := node.Value.(*ast.Ident); ok {
				sc.binds[id.Name] = vals
			}
		}
		if node.Body != nil {
			sc.walk(node.Body)
		}
		sc.binds = saved
		return

	case *ast.CallExpr:
		name := ""
		switch fun := node.Fun.(type) {
		case *ast.SelectorExpr:
			name = fun.Sel.Name
		case *ast.Ident:
			name = fun.Name
		}
		if registrarNames[name] && len(node.Args) > 0 {
			patterns, ok := sc.resolvePattern(node.Args[0])
			switch {
			case ok:
				for _, p := range patterns {
					sc.record(name, p)
				}
			case (sc.fn == "route" || sc.fn == "routeHandler") && sc.file == routeHelperFile,
				sc.fn == "RegisterUnavailable" && sc.file == capabilityHelperFile:
				// The helpers themselves: the pattern is their parameter. The
				// call sites are what get recorded.
				//
				// P0-196. The file check is new. This exemption is the only
				// place in the scanner where an unresolvable pattern is
				// SKIPPED rather than reported, and it was keyed on a function
				// name alone -- so any function anywhere under go-server that
				// happened to be called `route` inherited the licence to
				// register routes the inventory would never see. That is the
				// same shape as the exclusions this wave is about: a rule that
				// quietly switches the check off, scoped by something nobody
				// is watching. Scoped to the one file that defines the two
				// helpers, moving them fails loudly and says so.
			default:
				sc.errs = append(sc.errs, fmt.Sprintf(
					"COULD NOT CHECK -- %s: %s.%s(...) is called with a pattern this test cannot "+
						"resolve to a literal. This is not a claim that your code is wrong. "+
						"The route inventory would silently miss it. Either use a literal pattern, "+
						"or teach routeScanner.resolvePattern the new shape.",
					sc.file, sc.fn, name))
			}
		}
	}

	// Default: recurse into immediate children.
	ast.Inspect(n, func(c ast.Node) bool {
		if c == nil {
			return false
		}
		if c == n {
			return true
		}
		sc.walk(c)
		return false
	})
}

// registeredRoutes returns every "METHOD /path" the server mounts.
func registeredRoutes(t *testing.T) map[string]string {
	t.Helper()

	root := goServerRoot(t)
	sc := &routeScanner{routes: map[string]string{}}

	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			switch info.Name() {
			// archive/ is retired code that is not built; the rest are not Go.
			case "archive", "node_modules", ".git", "vendor", "testdata", "dist", "build":
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		fset := token.NewFileSet()
		f, perr := parser.ParseFile(fset, path, nil, 0)
		if perr != nil {
			// A file that does not parse is not a file whose routes can be
			// trusted to be absent.
			return fmt.Errorf("parsing %s: %w", path, perr)
		}
		rel, _ := filepath.Rel(root, path)
		sc.file = filepath.ToSlash(rel)
		sc.binds = map[string][]string{}
		sc.fn = ""
		sc.walk(f)
		return nil
	})
	if err != nil {
		t.Fatalf("walking go-server: %v", err)
	}

	if len(sc.errs) > 0 {
		t.Fatalf("the route inventory is not complete, so nothing below can be trusted:\n  %s",
			strings.Join(sc.errs, "\n  "))
	}
	if len(sc.routes) < 100 {
		t.Fatalf("only %d routes found; the extractor is broken and every assertion below would pass vacuously",
			len(sc.routes))
	}
	return sc.routes
}

// specOperations returns every "METHOD /path" openapi.yaml documents.
func specOperations(t *testing.T) map[string]bool {
	t.Helper()

	data, err := os.ReadFile(filepath.Join(goServerRoot(t), "openapi.yaml"))
	if err != nil {
		t.Fatalf("reading openapi.yaml: %v", err)
	}
	var spec map[string]any
	if err := yaml.Unmarshal(data, &spec); err != nil {
		t.Fatalf("openapi.yaml does not parse: %v", err)
	}
	paths, ok := spec["paths"].(map[string]any)
	if !ok {
		t.Fatal("openapi.yaml has no paths section")
	}

	ops := map[string]bool{}
	for path, raw := range paths {
		item, ok := raw.(map[string]any)
		if !ok {
			t.Fatalf("paths.%s is not a mapping", path)
		}
		for method := range item {
			upper := strings.ToUpper(method)
			if routeMethods[upper] {
				ops[upper+" "+path] = true
				continue
			}
			// P0-196. The `continue` here used to be unconditional, which is
			// the registration-side silent exclusion mirrored onto the spec:
			// a path item keyed `trace:`, `$ref:` or a typo like `pots:` was
			// skipped, so an operation that no handler backs would never be
			// caught by TestEveryDocumentedOperationIsRegistered and would
			// still be generated into api-types.ts as an importable type for
			// a request that 404s. Only keys OpenAPI defines as non-operation
			// fields are allowed to be skipped; anything else is a decision to
			// make in source.
			if specPathItemFields[method] {
				continue
			}
			t.Errorf("openapi.yaml paths.%s has a key %q that is neither an HTTP method this "+
				"test knows (%s) nor an OpenAPI path-item field. It is being SKIPPED, so nothing "+
				"checks whether a handler backs it. Fix the key, or teach routeMethods / "+
				"specPathItemFields what it is.", path, method, sortedRouteMethods())
		}
	}
	return ops
}

// specPathItemFields are the keys an OpenAPI 3 Path Item Object may carry that
// are not operations. Everything else in a path item is an operation, and an
// operation this test cannot see is an operation nothing checks.
var specPathItemFields = map[string]bool{
	"$ref": true, "summary": true, "description": true,
	"servers": true, "parameters": true,
}

// TestEveryDocumentedOperationIsRegistered is the no-fiction assertion.
//
// It is the one that fails if a path is added to the spec ahead of its
// handler, which is how nineteen operations for routes that do not exist got
// in and stayed in.
func TestEveryDocumentedOperationIsRegistered(t *testing.T) {
	t.Parallel()

	registered := registeredRoutes(t)
	var missing []string
	for op := range specOperations(t) {
		if _, ok := registered[op]; !ok {
			missing = append(missing, op)
		}
	}
	sort.Strings(missing)

	if len(missing) > 0 {
		t.Errorf("openapi.yaml documents %d operation(s) that no handler is registered for:\n  %s\n\n"+
			"A documented path that does not exist becomes a generated TypeScript type in "+
			"rigrun-desktop/packages/shared/src/generated/api-types.ts for a request that 404s. "+
			"Register the route, or remove the operation and record it in %s.",
			len(missing), strings.Join(missing, "\n  "), undocumentedInventoryFile)
	}
}

// TestUndocumentedRoutesAreTheOnesDeclaredUndocumented is the stated boundary.
//
// Both directions are checked. A new route that is neither documented nor
// listed fails, so the undocumented surface cannot grow in silence. A listed
// route that no longer exists also fails, so the list cannot become its own
// piece of fiction -- which is exactly what happened to the spec.
func TestUndocumentedRoutesAreTheOnesDeclaredUndocumented(t *testing.T) {
	t.Parallel()

	registered := registeredRoutes(t)
	documented := specOperations(t)

	inventoryPath := filepath.Join(goServerRoot(t), undocumentedInventoryFile)
	raw, err := os.ReadFile(inventoryPath)
	if err != nil {
		t.Fatalf("reading %s: %v", undocumentedInventoryFile, err)
	}

	declared := map[string]bool{}
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		declared[line] = true
	}

	var undeclared, stale, both []string
	for op := range registered {
		if documented[op] {
			if declared[op] {
				both = append(both, op)
			}
			continue
		}
		if !declared[op] {
			undeclared = append(undeclared, op)
		}
	}
	for op := range declared {
		if _, ok := registered[op]; !ok {
			stale = append(stale, op)
		}
	}
	sort.Strings(undeclared)
	sort.Strings(stale)
	sort.Strings(both)

	if len(undeclared) > 0 {
		t.Errorf("%d registered route(s) are neither documented in openapi.yaml nor listed in %s:\n  %s\n\n"+
			"Document them, or add them to the list. The point of the list is that the undocumented "+
			"surface is a number somebody chose, not one that drifted.",
			len(undeclared), undocumentedInventoryFile, strings.Join(undeclared, "\n  "))
	}
	if len(stale) > 0 {
		t.Errorf("%s lists %d route(s) the server does not register:\n  %s\n\n"+
			"Remove them. A stale inventory of the gap is the same defect as a stale spec.",
			undocumentedInventoryFile, len(stale), strings.Join(stale, "\n  "))
	}
	if len(both) > 0 {
		t.Errorf("%d route(s) are documented in openapi.yaml AND listed as undocumented in %s:\n  %s\n\n"+
			"Remove them from the list.",
			len(both), undocumentedInventoryFile, strings.Join(both, "\n  "))
	}
}

// SCHEMA FIDELITY, WHERE IT IS CHECKABLE
//
// Same technique as internal/server/routingapi/openapi_contract_test.go: the
// spec is compared to the Go struct by reflection, so adding a field and
// forgetting the spec fails here. A hand-written list of expected field names
// would be a third copy of the contract, free to drift from the other two.

func specSchemaProperties(t *testing.T, name string) []string {
	t.Helper()

	data, err := os.ReadFile(filepath.Join(goServerRoot(t), "openapi.yaml"))
	if err != nil {
		t.Fatalf("reading openapi.yaml: %v", err)
	}
	var spec map[string]any
	if err := yaml.Unmarshal(data, &spec); err != nil {
		t.Fatalf("openapi.yaml does not parse: %v", err)
	}
	comps, ok := spec["components"].(map[string]any)
	if !ok {
		t.Fatal("openapi.yaml has no components section")
	}
	schemas, ok := comps["schemas"].(map[string]any)
	if !ok {
		t.Fatal("openapi.yaml has no components.schemas section")
	}
	schema, ok := schemas[name].(map[string]any)
	if !ok {
		t.Fatalf("components.schemas.%s is missing from openapi.yaml", name)
	}
	props, ok := schema["properties"].(map[string]any)
	if !ok {
		t.Fatalf("components.schemas.%s has no properties", name)
	}
	out := make([]string, 0, len(props))
	for k := range props {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func structJSONFields(t *testing.T, v any) []string {
	t.Helper()

	rt := reflect.TypeOf(v)
	out := make([]string, 0, rt.NumField())
	for i := 0; i < rt.NumField(); i++ {
		tag := rt.Field(i).Tag.Get("json")
		if tag == "" || tag == "-" {
			t.Fatalf("%s.%s has no json tag; the wire contract is not derivable", rt.Name(), rt.Field(i).Name)
		}
		out = append(out, strings.Split(tag, ",")[0])
	}
	sort.Strings(out)
	return out
}

// TestPublicVersionSchemaMatchesTheHandler.
//
// The shape this replaces was the clearest evidence that the spec was written
// from a plan: GET /version promised git_commit, go_version and spec_version,
// PublicVersionResponse returns min_desktop_version, min_mobile_version and
// commit_sha, and the two have never had a field in common beyond version and
// build_date.
func TestPublicVersionSchemaMatchesTheHandler(t *testing.T) {
	t.Parallel()

	got := specSchemaProperties(t, "PublicVersion")
	want := structJSONFields(t, PublicVersionResponse{})
	if !reflect.DeepEqual(got, want) {
		t.Errorf("components.schemas.PublicVersion does not describe PublicVersionResponse.\n  spec:    %v\n  handler: %v", got, want)
	}
}

// TestHealthSchemaMatchesTheHandler.
//
// P3-16. GET /health is the endpoint clients gate the most UI on, and its
// schema described a server that has never run: it promised uptime_seconds and
// a cache_stats object neither of which the handler sends, and it omitted
// fips_mode, fips_available and whisper, which it does.
//
// The omission was not cosmetic. rigrun-desktop reads whisper off this
// response to decide whether the microphone exists, and it read
// whisper.enabled -- a field WhisperHealth has never had. Voice input was
// therefore switched off on every install ever made, silently, for the whole
// life of the feature, because nothing in either build knew the two ends were
// meant to describe the same bytes. This test is that knowledge on the server
// side; the generated api-types.ts and
// features/chat/services/__tests__/whisper-health-contract.test.ts are its
// counterparts on the client side.
func TestHealthSchemaMatchesTheHandler(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		schema string
		value  any
	}{
		{"HealthResponse", HealthResponse{}},
		{"WhisperHealth", WhisperHealth{}},
	} {
		got := specSchemaProperties(t, tc.schema)
		want := structJSONFields(t, tc.value)
		if !reflect.DeepEqual(got, want) {
			t.Errorf("components.schemas.%s does not describe %T.\n  spec:    %v\n  handler: %v",
				tc.schema, tc.value, got, want)
		}
	}
}

// TestHealthNestedSchemasMatchTheHandler -- FINISH.md P3-285.
//
// The test above names its schemas BY HAND, and that list had exactly the same
// scope limit as the desktop sanitiser gate P3-285 is about: it stops at the
// top level. HealthResponse has carried three nested objects since P3-82 and
// P0-174, and the hand-written table named ONE of them. `RollingAliasHealth`
// and `ChatBackendHealth` were pinned to nothing at all, so a field added to
// either Go struct and forgotten in openapi.yaml was invisible here -- AND
// invisible to the desktop gate downstream, which derives its expectations
// from the spec this test is supposed to be keeping honest.
//
// So the list is derived instead of typed. Every field of HealthResponse whose
// type is a struct (or a pointer to one) MUST be declared in the spec as a
// `$ref`, and the schema it points at is then compared to that struct by the
// same reflection the test above uses.
//
// WHAT THIS DOES NOT CHECK, CORRECTED P0-1631: it used to stop at one level and
// say so. The first time a nested object gained a nested object of its own —
// SandboxHealth.code_execution, which reports whether code has actually run in
// a container rather than whether the container engine answered — the walk
// fired its own "Extend the walk" message, and the walk was extended. It is
// recursive now, with a cycle guard. It still checks NAMES, not types: a spec
// that calls `elapsed_ms` a string while Go sends an integer passes here.
func TestHealthNestedSchemasMatchTheHandler(t *testing.T) {
	t.Parallel()

	// HealthResponse has had at least three composite fields since P0-174
	// (whisper, rolling_alias, chat_backend), and since P0-1631 there is a
	// fourth one level down (sandbox.code_execution). Reading fewer means the
	// walk broke, not that the contract is clean.
	assertNestedSchemasMatch(t, "HealthResponse", HealthResponse{}, 4)
}

// assertNestedSchemasMatch compares every COMPOSITE field of `value` to the
// schema its openapi property points at, deriving the pairing instead of
// naming it.
//
// `atLeast` is RULE 0 as scripts/wiring-gate.mjs states it: a check that cannot
// perceive its own subject prints a confident pass, so a caller says how many
// composite fields it knows exist and a smaller number is FATAL.
//
// WALKS EVERY LEVEL, SINCE P0-1631. It used to stop at one and say so — it
// REPORTED a deeper struct as an error rather than skipping it, which is the
// honest version of a blind spot but is still a blind spot, and it fired the
// first time a nested object gained one (SandboxHealth.code_execution, the
// block that reports whether code has actually run in a container).
//
// "Extend the walk" was that message's own instruction, so it is extended
// rather than exempted: a gate that names its limit and is then given the case
// it named has been told what to do.
//
// CHECKS NAMES, NOT TYPES: a spec calling `elapsed_ms` a string while Go sends
// an integer passes here.
func assertNestedSchemasMatch(t *testing.T, schemaName string, value any, atLeast int) {
	t.Helper()

	checked := 0
	// Cycle guard. A self-referential shape would otherwise recurse forever,
	// and a test that hangs is worse than one that fails.
	seen := map[reflect.Type]bool{}
	var walk func(schemaName string, rt reflect.Type)
	walk = func(schemaName string, rt reflect.Type) {
		if seen[rt] {
			return
		}
		seen[rt] = true

		refs := specSchemaPropertyRefs(t, schemaName)
		for i := 0; i < rt.NumField(); i++ {
			f := rt.Field(i)
			ft := f.Type
			if ft.Kind() == reflect.Ptr {
				ft = ft.Elem()
			}
			if ft.Kind() != reflect.Struct {
				continue
			}
			// time.Time and friends marshal as scalars, not objects.
			if ft.PkgPath() != "" && ft.PkgPath() != rt.PkgPath() {
				continue
			}
			wire := strings.Split(f.Tag.Get("json"), ",")[0]

			schema, ok := refs[wire]
			if !ok {
				t.Errorf("%s.%s (%s) is a composite field and openapi.yaml does not declare `%s` "+
					"as a $ref. A nested object that is not a $ref is a shape no client generator "+
					"and no downstream gate can walk into.", rt.Name(), f.Name, ft.Name(), wire)
				continue
			}

			got := specSchemaProperties(t, schema)
			want := structJSONFields(t, reflect.New(ft).Elem().Interface())
			if !reflect.DeepEqual(got, want) {
				t.Errorf("components.schemas.%s does not describe %s (%s.%s).\n"+
					"  spec:    %v\n  handler: %v",
					schema, ft.Name(), rt.Name(), wire, got, want)
			}
			checked++

			walk(schema, ft)
		}
	}
	walk(schemaName, reflect.TypeOf(value))

	if checked < atLeast {
		t.Fatalf("walked %d composite fields of %s, want at least %d. "+
			"This check found nothing to check.", checked, reflect.TypeOf(value).Name(), atLeast)
	}
}

// specSchemaPropertyRefs maps each property of `name` that is declared as a
// `$ref` to the schema it points at.
func specSchemaPropertyRefs(t *testing.T, name string) map[string]string {
	t.Helper()

	data, err := os.ReadFile(filepath.Join(goServerRoot(t), "openapi.yaml"))
	if err != nil {
		t.Fatalf("reading openapi.yaml: %v", err)
	}
	var spec map[string]any
	if err := yaml.Unmarshal(data, &spec); err != nil {
		t.Fatalf("openapi.yaml does not parse: %v", err)
	}
	comps, _ := spec["components"].(map[string]any)
	schemas, _ := comps["schemas"].(map[string]any)
	schema, ok := schemas[name].(map[string]any)
	if !ok {
		t.Fatalf("components.schemas.%s is missing from openapi.yaml", name)
	}
	props, ok := schema["properties"].(map[string]any)
	if !ok {
		t.Fatalf("components.schemas.%s has no properties", name)
	}

	out := make(map[string]string)
	for k, v := range props {
		m, ok := v.(map[string]any)
		if !ok {
			continue
		}
		ref, ok := m["$ref"].(string)
		if !ok {
			continue
		}
		out[k] = ref[strings.LastIndex(ref, "/")+1:]
	}
	return out
}

// TestDesktopConfigSchemaMatchesTheHandler covers the nested structs too,
// since that is where a client actually reads values.
//
// FINISH.md P3-285. That sentence was true, and the reason it was true was that
// somebody had TYPED the two nested schema names into a table -- the identical
// shape TestHealthSchemaMatchesTheHandler carried until P3-285, where the
// hand-written table named two of the four health schemas and the two it missed
// were pinned to nothing at all. "Covers the nested structs" is a claim about a
// CLASS; a list of two is a claim about two. The pairing is derived now.
func TestDesktopConfigSchemaMatchesTheHandler(t *testing.T) {
	t.Parallel()

	got := specSchemaProperties(t, "DesktopConfig")
	want := structJSONFields(t, DesktopConfigResponse{})
	if !reflect.DeepEqual(got, want) {
		t.Errorf("components.schemas.DesktopConfig does not describe DesktopConfigResponse.\n"+
			"  spec:    %v\n  handler: %v", got, want)
	}

	// Features and Limits are the two composite fields today. Both are compared
	// by derivation, and a third is picked up the day it lands.
	assertNestedSchemasMatch(t, "DesktopConfig", DesktopConfigResponse{}, 2)
}

// THE ENUMERATION'S OWN BLIND SPOTS (P0-196)
//
// Everything above trusts routeScanner to see every registration. P0-178 found
// it dropping a whole shape on the floor; P0-196 found the fix had left a
// second drop inside itself, and a third exclusion keyed on a function name.
// One exclusion nobody noticed is evidence of a scanner nobody tests, so the
// scanner is tested here directly, on synthetic source, in both directions:
// what it must RECORD and what it must REFUSE. Without the positive half a
// scanner that recorded nothing at all would satisfy the negative half.

// scanSource runs routeScanner over one synthetic file and returns it.
func scanSource(t *testing.T, file, src string) *routeScanner {
	t.Helper()
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, file, src, 0)
	if err != nil {
		t.Fatalf("test source does not parse: %v", err)
	}
	sc := &routeScanner{routes: map[string]string{}, binds: map[string][]string{}, file: file}
	sc.walk(f)
	return sc
}

func TestRouteScannerRecordsTheShapesItMust(t *testing.T) {
	t.Parallel()

	sc := scanSource(t, "internal/server/x.go", "package server\n"+
		"import \"net/http\"\n"+
		"func f(mux *http.ServeMux, h http.HandlerFunc) {\n"+
		"\tmux.HandleFunc(\"GET /v1/thing\", h)\n"+
		"\tmux.HandleFunc(\"/favicon.ico\", h)\n"+
		"\tmux.Handle(\"/static/\", h)\n"+
		"}\n")

	if len(sc.errs) != 0 {
		t.Fatalf("well-formed registrations were reported as errors: %v", sc.errs)
	}
	for _, want := range []string{"GET /v1/thing", "ANY /favicon.ico", "ANY /static/"} {
		if _, ok := sc.routes[want]; !ok {
			t.Errorf("%q was not recorded; the inventory would miss it. recorded: %v", want, sc.routes)
		}
	}
	if len(sc.routes) != 3 {
		t.Errorf("recorded %d routes, want exactly 3: %v", len(sc.routes), sc.routes)
	}
}

// TestRouteScannerRefusesPatternsItCannotClassify is the P0-196 regression.
//
// Each of these was registered, invisible to both directions of the gate
// above, and passed a full run of it. They were measured that way in this tree
// before the fix, not imagined.
func TestRouteScannerRefusesPatternsItCannotClassify(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name    string
		pattern string
		why     string
	}{
		{"an HTTP method routeMethods does not list", "TRACE /v1/probe",
			"a reachable route that no openapi.yaml operation and no inventory line can describe"},
		{"a lowercased method", "get /v1/probe",
			"ServeMux compares the method verbatim, so this handler can never be reached"},
		{"a mistyped method", "PSOT /v1/probe",
			"same -- and the typo is exactly what an inventory is supposed to surface"},
		{"an empty pattern", "",
			"registers nothing and means nothing; silently ignoring it hides a real mistake"},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			sc := scanSource(t, "internal/server/x.go", "package server\n"+
				"import \"net/http\"\n"+
				"func f(mux *http.ServeMux, h http.HandlerFunc) {\n"+
				"\tmux.HandleFunc("+strconv.Quote(tc.pattern)+", h)\n"+
				"}\n")
			if len(sc.errs) == 0 {
				t.Fatalf("%q was accepted in silence: %s. recorded: %v", tc.pattern, tc.why, sc.routes)
			}
			if len(sc.routes) != 0 {
				t.Errorf("%q was recorded as %v; an unclassifiable pattern must be an error, not a guess",
					tc.pattern, sc.routes)
			}
		})
	}
}

// TestRouteScannerSkipRuleIsScopedToTheHelperFile.
//
// The scanner's single skip-rule -- "an unresolvable pattern inside route/
// routeHandler is the helper's own parameter" -- was keyed on the function
// name alone, so the licence to register invisibly belonged to any function
// under go-server called `route`. Both halves are asserted: the real helper
// file is still exempt (or every run fails), and the same code in any other
// file is not.
func TestRouteScannerSkipRuleIsScopedToTheHelperFile(t *testing.T) {
	t.Parallel()

	src := "package server\n" +
		"import \"net/http\"\n" +
		"func route(mux *http.ServeMux, pattern string, h http.HandlerFunc) {\n" +
		"\tmux.Handle(pattern, h)\n" +
		"}\n"

	if sc := scanSource(t, routeHelperFile, src); len(sc.errs) != 0 {
		t.Errorf("%s is no longer exempt, so every run of this file fails: %v", routeHelperFile, sc.errs)
	}
	if sc := scanSource(t, "internal/server/elsewhere.go", src); len(sc.errs) == 0 {
		t.Error("a function named `route` in another file registered a pattern the inventory " +
			"cannot resolve, and the scanner said nothing")
	}
}

// TestNoRouteIsRegisteredBehindABuildConstraint is the third exclusion, and
// the one that is a latent hole rather than a live one.
//
// registeredRoutes parses every .go file with go/parser, which ignores build
// constraints entirely. So the inventory is not "the routes the server
// registers" -- it is "the routes SOME build could register", and it cannot
// tell the two apart. internal/cloud/airgap.go is behind //go:build airgap and
// cmd/installer/disk_windows.go behind //go:build windows; both are read here
// as unconditional source.
//
// Today no constrained file registers a route, so the inventory happens to be
// exact. That is a fact about the code, not a property of the scanner, and it
// is the kind of fact that stops being true without anybody noticing -- which
// is what a gate is for. Making the scanner constraint-aware instead would
// make the answer depend on GOOS and on the tags of whoever ran it, so the
// inventory would differ between a developer's machine and CI: worse than the
// blindness. Pinning the assumption is the honest option.
func TestNoRouteIsRegisteredBehindABuildConstraint(t *testing.T) {
	t.Parallel()

	root := goServerRoot(t)
	seen := map[string]bool{}
	var offenders []string
	for op, rel := range registeredRoutes(t) {
		if seen[rel] {
			continue
		}
		seen[rel] = true
		if why, ok := buildConstraintOn(t, root, rel); ok {
			offenders = append(offenders, fmt.Sprintf("%s (%s) -- e.g. %q", rel, why, op))
		}
	}
	sort.Strings(offenders)

	if len(offenders) > 0 {
		t.Errorf("%d file(s) registering routes carry a build constraint:\n  %s\n\n"+
			"The route inventory in this file is a plain source parse: it ignores build tags and "+
			"filename suffixes, so these routes are counted whether or not the binary being shipped "+
			"contains them. Either the route belongs in an unconstrained file, or this test has to "+
			"become a decision about WHICH build openapi.yaml and %s describe.",
			len(offenders), strings.Join(offenders, "\n  "), undocumentedInventoryFile)
	}
}

// knownGOOS and knownGOARCH drive the implicit-constraint half. A file named
// foo_windows.go is constrained with no //go:build line in it at all.
var knownGOOS = map[string]bool{
	"aix": true, "android": true, "darwin": true, "dragonfly": true, "freebsd": true,
	"hurd": true, "illumos": true, "ios": true, "js": true, "linux": true, "nacl": true,
	"netbsd": true, "openbsd": true, "plan9": true, "solaris": true, "wasip1": true,
	"windows": true, "zos": true,
}

var knownGOARCH = map[string]bool{
	"386": true, "amd64": true, "amd64p32": true, "arm": true, "arm64": true, "arm64be": true,
	"armbe": true, "loong64": true, "mips": true, "mips64": true, "mips64le": true,
	"mips64p32": true, "mips64p32le": true, "mipsle": true, "ppc": true, "ppc64": true,
	"ppc64le": true, "riscv": true, "riscv64": true, "s390": true, "s390x": true,
	"sparc": true, "sparc64": true, "wasm": true,
}

// buildConstraintOn reports whether rel is excluded from some builds, and why.
//
// Both mechanisms, because either one alone would miss half of them: an
// explicit //go:build or // +build line, and the implicit constraint Go
// derives from a _GOOS/_GOARCH filename suffix.
func buildConstraintOn(t *testing.T, root, rel string) (string, bool) {
	t.Helper()

	base := strings.TrimSuffix(filepath.Base(rel), ".go")
	if i := strings.LastIndex(base, "_"); i >= 0 {
		suffix := base[i+1:]
		if knownGOOS[suffix] || knownGOARCH[suffix] {
			return "implicit " + suffix + " constraint from the filename", true
		}
	}

	data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		// A file the scanner just read and this cannot is a "could not check",
		// and a census that cannot enumerate does not report clean.
		t.Fatalf("reading %s to check its build constraints: %v", rel, err)
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		// Constraints must precede the package clause; stop there so a string
		// or comment further down cannot be mistaken for one.
		if strings.HasPrefix(line, "package ") {
			break
		}
		if strings.HasPrefix(line, "//go:build ") {
			return strings.TrimPrefix(line, "//go:build "), true
		}
		if strings.HasPrefix(line, "// +build ") {
			return strings.TrimPrefix(line, "// +build "), true
		}
	}
	return "", false
}
