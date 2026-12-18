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
	"sort"
	"strings"
	"testing"
)

// FINISH.md P0-420 -- A CONSTRUCTOR THAT HOLDS A LOCK AND CALLS A METHOD THAT
// TAKES IT NEVER RETURNS, AND EVERY INSTRUMENT IN THIS REPO SAID IT WAS FINE.
//
// Wave 52 shipped a build that could not start. NewServerWithConfig holds s.mu
// across its whole body and called SetWhisperConfig, which takes s.mu. Go's
// sync.Mutex is not reentrant, so the constructor blocked on itself: the server
// sat at BOOT_PHASE | building-routes forever and the desktop showed "Starting
// the API" permanently, for every user, on every run.
//
// It passed `go build`. It passed the entire Go suite. It passed 2,578 desktop
// tests. It passed all ten gates. It was found by a lane that built a packaged
// installer and watched it hang -- 181,145 ms still at building-routes against
// ~2,400 ms on a build cut before the regression. That is a four-minute e2e
// nobody runs while iterating; it is not an instrument, it is luck.
//
// And it is the SECOND of its shape. P0-219: BoundaryTransport.ValidateDestination
// held b.mu.RLock and called logConnection, which takes b.mu.Lock -- so
// installing the transport would have hung the first HTTP call the process ever
// made. P1-36 hit it twice more while adding a mutex to tools.Registry. Three
// instances, three packages, one class.
//
// SO THIS GATE IS NOT ABOUT NewServerWithConfig. It reads every non-test .go
// file under go-server with go/ast and fails when ANY function calls a method
// on a receiver whose mutex that function is currently holding.
//
// ---------------------------------------------------------------------------
// WHY go/ast AND NOT scripts/lib/go-source.mjs
// ---------------------------------------------------------------------------
// The repo already owns a Go scanner in Node (`go-source.mjs`, used by the
// long-call, SSE and i18n gates) and reimplementing a scanner is exactly the
// defect these gates exist to find. It is the wrong tool HERE for two reasons
// that are about placement, not about quality:
//
//  1. THE GATE MUST RUN IN THE LOOP THAT OWNS THE SUBJECT. A Node gate under
//     rigrun-desktop/scripts does not run during `go test ./internal/server/`.
//     A developer editing server.go would never see it go red -- which is the
//     entire failure this lane exists to end.
//  2. THE ANALYSIS IS SYNTACTIC IN A WAY A REGEX SCANNER CANNOT BE. It has to
//     tell `s.CloudConfigured()` (a call) from `s.CloudConfigured` (a method
//     VALUE passed as an argument, which server.go:756 really does), and it has
//     to know that an Unlock inside a `defer` keeps the lock held to the end of
//     the function rather than releasing it at the line it is written on --
//     which is the exact shape of the constructor that deadlocked. go/ast gives
//     both for free; a regex scanner has to be taught them, and a gate taught
//     them wrongly is worse than no gate.
//
// go/ast is also the established local idiom for Go-side gates in this package:
// openapi_contract_test.go, route_pathvalue_contract_test.go and
// sse_path_census_test.go all parse rather than match.
//
// ---------------------------------------------------------------------------
// THREE EXIT CODES
// ---------------------------------------------------------------------------
// A Go test has pass and fail, so "could not check" is a failure whose message
// says the INSTRUMENT is broken rather than the code. The scan root must exist;
// the parse must reach non-vacuity floors; and a lock-holding function whose
// receiver type cannot be resolved is counted as UNCHECKED and ratcheted, never
// folded into the clean total (P3-297: an unknown value is absent, not
// matching).

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

// lockOp is one acquisition or release of one mutex field on one variable.
type lockOp struct {
	varName string
	field   string
	acquire bool
	pos     token.Pos
}

// methodCallSite is one call of the form `x.M(...)`.
type methodCallSite struct {
	varName string
	method  string
	pos     token.Pos
}

// funcFacts is everything the scanner learned about one function declaration.
type funcFacts struct {
	name     string // "(*Server).SetWhisperConfig" or "NewServerWithConfig"
	recvType string // "" for plain functions
	recvName string
	scopes   []*scope
	// varTypes maps a local variable name to the named type it holds, for the
	// assignments this scanner can resolve (`x := NewServer(0)`, `x := &T{}`).
	varTypes map[string]string
	decl     *ast.FuncDecl
	file     string
}

// reentrantFinding is one function calling a method that takes a lock it holds.
type reentrantFinding struct {
	caller   string
	callee   string
	recvType string
	field    string
	pos      string
}

// uncheckedHolder is a lock-holding function whose lock variable could not be
// resolved to a named type, so its calls could not be judged.
type uncheckedHolder struct {
	caller  string
	varName string
	field   string
	pos     string
}

// ---------------------------------------------------------------------------
// The syntax each assertion matches (P0-284)
// ---------------------------------------------------------------------------

// muLockOp matches `x.f.Lock()`, `x.f.RLock()`, `x.f.Unlock()`, `x.f.RUnlock()`
// and reports the variable, the mutex field, and whether it acquires.
//
// It deliberately does NOT match `x.Lock()` -- a type that embeds sync.Mutex
// promotes the method, and this scanner treats that as unresolved rather than
// guessing at a field name it cannot see.
func muLockOp(call *ast.CallExpr) (lockOp, bool) {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return lockOp{}, false
	}
	var acquire bool
	switch sel.Sel.Name {
	case "Lock", "RLock":
		acquire = true
	case "Unlock", "RUnlock":
		acquire = false
	default:
		return lockOp{}, false
	}
	inner, ok := sel.X.(*ast.SelectorExpr)
	if !ok {
		return lockOp{}, false
	}
	base, ok := inner.X.(*ast.Ident)
	if !ok {
		return lockOp{}, false
	}
	return lockOp{varName: base.Name, field: inner.Sel.Name, acquire: acquire, pos: call.Lparen}, true
}

// plainMethodCall matches `x.M(...)` where x is a bare identifier.
//
// THE ADVERSARIAL CASE THIS EXISTS FOR: server.go:756 passes `s.CloudConfigured`
// -- a method VALUE, with no parentheses -- as an argument to
// SetCloudAvailability while s.mu is held. CloudConfigured takes s.mu.RLock.
// It is not a deadlock, because nothing calls it yet; a text scanner cannot
// tell, would flag it, and the gate would be deleted as noisy within a week.
// Here it is simply not a CallExpr.Fun, so it is not a call.
func plainMethodCall(call *ast.CallExpr) (methodCallSite, bool) {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return methodCallSite{}, false
	}
	base, ok := sel.X.(*ast.Ident)
	if !ok {
		return methodCallSite{}, false
	}
	return methodCallSite{varName: base.Name, method: sel.Sel.Name, pos: call.Lparen}, true
}

// typeNameOf renders `*T`, `T`, `*pkg.T` and `pkg.T` as "T". Anything else is
// unresolved.
func typeNameOf(e ast.Expr) string {
	switch t := e.(type) {
	case *ast.StarExpr:
		return typeNameOf(t.X)
	case *ast.Ident:
		return t.Name
	case *ast.SelectorExpr:
		return t.Sel.Name
	}
	return ""
}

// ---------------------------------------------------------------------------
// Scanning one function
// ---------------------------------------------------------------------------

// scope is one lexical region with its own `defer` semantics: a function body,
// or a func literal inside one. Keeping them separate is not pedantry -- it is
// the difference between a gate and a noise generator. See scanBlock.
type scope struct {
	end   token.Pos
	ops   []lockOp
	calls []methodCallSite
	// inline is true when this scope is guaranteed to run as part of a call to
	// the enclosing function: the function body itself, or an immediately
	// invoked literal. A literal that is merely RETURNED, passed, deferred or
	// started with `go` runs later and on someone else's stack, so what it
	// locks is not what its builder locks.
	//
	// pki.go:239 is why this field exists. `GetTLSConfig` holds p.mu.RLock and
	// calls `p.createPinVerifier()`, and createPinVerifier's body contains
	// `return func(...) error { p.mu.RLock(); ... }`. Attributing that
	// acquisition to createPinVerifier made the scanner report a deadlock in
	// the TLS configuration path that cannot happen -- the closure runs during
	// a handshake, long after GetTLSConfig has returned and released.
	inline bool
}

// packageVarTypes resolves package-level `var x = &T{}`, `var x T` and
// `var x *T` declarations.
//
// Five of this module's mutexes live on package-level singletons -- the
// footprint store, the discovery history, the update cache -- and a function
// that locks one of those had no resolvable receiver at all, so it came back
// UNCHECKED. Unchecked is not clean.
func packageVarTypes(files map[string]*ast.File) map[string]string {
	out := map[string]string{}
	for _, f := range files {
		for _, d := range f.Decls {
			gd, ok := d.(*ast.GenDecl)
			if !ok || gd.Tok != token.VAR {
				continue
			}
			for _, spec := range gd.Specs {
				vs, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				tn := ""
				if vs.Type != nil {
					tn = typeNameOf(vs.Type)
				} else if len(vs.Values) == 1 {
					switch v := vs.Values[0].(type) {
					case *ast.UnaryExpr:
						if cl, ok := v.X.(*ast.CompositeLit); ok {
							tn = typeNameOf(cl.Type)
						}
					case *ast.CompositeLit:
						tn = typeNameOf(v.Type)
					}
				}
				if tn == "" {
					continue
				}
				for _, nm := range vs.Names {
					out[nm.Name] = tn
				}
			}
		}
	}
	return out
}

// scanFunc collects the scopes, the method calls and the resolvable local
// variable types of one function declaration.
func scanFunc(fd *ast.FuncDecl, file string, funcResults map[string]string, pkgVars map[string]string) funcFacts {
	ff := funcFacts{decl: fd, file: file, varTypes: map[string]string{}}
	for k, v := range pkgVars {
		ff.varTypes[k] = v
	}

	if fd.Recv != nil && len(fd.Recv.List) > 0 {
		ff.recvType = typeNameOf(fd.Recv.List[0].Type)
		if len(fd.Recv.List[0].Names) > 0 {
			ff.recvName = fd.Recv.List[0].Names[0].Name
			ff.varTypes[ff.recvName] = ff.recvType
		}
		ff.name = "(" + ff.recvType + ")." + fd.Name.Name
	} else {
		ff.name = fd.Name.Name
	}

	// Parameters are typed, so a function that holds a PARAMETER's mutex --
	// `func f(other *Box) { other.mu.Lock(); ... }` -- is judged rather than
	// counted as unchecked.
	if fd.Type != nil && fd.Type.Params != nil {
		for _, p := range fd.Type.Params.List {
			tn := typeNameOf(p.Type)
			if tn == "" {
				continue
			}
			for _, nm := range p.Names {
				ff.varTypes[nm.Name] = tn
			}
		}
	}

	if fd.Body == nil {
		return ff
	}
	ff.scopes = scanBlock(fd.Body, fd.Body.End(), &ff, funcResults, &ff.scopes, true)
	return ff
}

// scanBlock collects one scope and, recursively, the scopes of every func
// literal inside it.
//
// THREE RULES ABOUT SCOPE, EACH OF WHICH CHANGES THE ANSWER:
//
//   - A `defer` releases at the return of the scope it is written in, not at
//     the line it is written on. So an Unlock reached through a DeferStmt is
//     recorded as NO release at all, leaving that scope's lock held to its own
//     end. A scanner that took it at face value would believe
//     NewServerWithConfig released s.mu on its second line and would have
//     missed the bug that shipped.
//
//   - THE SCOPE A DEFER BELONGS TO IS THE FUNC LITERAL, NOT THE FUNCTION
//     AROUND IT. server.go:4996 reads
//     `if cm := func() *cache.CacheManager { s.mu.RLock(); defer s.mu.RUnlock();
//     return s.cache }(); ...`. Treating that RUnlock as the enclosing
//     function's made the scanner believe s.mu was held for the remaining two
//     hundred lines of handleStreamingCompletion, and it reported two confident
//     false positives on the hottest path in the product. This is the mistake
//     the fixture below exists to keep out.
//
//   - An IMMEDIATELY-INVOKED literal runs inline, so its calls are also made
//     under whatever lock the enclosing scope holds, and they are propagated
//     up. A literal that is merely passed somewhere, deferred, or started with
//     `go` runs on another stack or at another time, so it is not.
//
// STATED LIMIT: the body of a deferred or `go`-started literal is not analysed
// at all -- neither for the enclosing scope (it does not run there) nor as its
// own (its lock ops would then have to be reconciled with the release it
// performs on the enclosing scope). `defer func(){ x.mu.Lock(); x.M() }()` is
// therefore invisible. Nothing in this tree has that shape; if one appears, a
// separate rule is owed rather than a loosened one.
func scanBlock(body *ast.BlockStmt, end token.Pos, ff *funcFacts, funcResults map[string]string, out *[]*scope, inline bool) []*scope {
	cur := &scope{end: end, inline: inline}
	*out = append(*out, cur)

	var visit func(n ast.Node) bool
	visit = func(n ast.Node) bool {
		switch node := n.(type) {
		case *ast.DeferStmt, *ast.GoStmt:
			return false
		case *ast.FuncLit:
			scanBlock(node.Body, node.Body.End(), ff, funcResults, out, false)
			return false
		case *ast.AssignStmt:
			ff.recordAssign(node, funcResults)
			return true
		case *ast.CallExpr:
			if lit, ok := node.Fun.(*ast.FuncLit); ok {
				before := len(*out)
				scanBlock(lit.Body, lit.Body.End(), ff, funcResults, out, true)
				// The literal runs inline, so its calls happen under any lock
				// this scope is holding. Its lock OPS stay in its own scope,
				// where its own defers release them.
				for _, inner := range (*out)[before:] {
					cur.calls = append(cur.calls, inner.calls...)
				}
				for _, a := range node.Args {
					ast.Inspect(a, visit)
				}
				return false
			}
			if op, ok := muLockOp(node); ok {
				cur.ops = append(cur.ops, op)
				return true
			}
			if mc, ok := plainMethodCall(node); ok {
				cur.calls = append(cur.calls, mc)
			}
			return true
		}
		return true
	}
	ast.Inspect(body, visit)

	for _, sc := range *out {
		sort.Slice(sc.ops, func(i, j int) bool { return sc.ops[i].pos < sc.ops[j].pos })
	}
	return *out
}

// recordAssign resolves `x := F(...)` and `x := &T{}` to a named type. Nothing
// else is guessed at; an unresolved variable becomes an UNCHECKED count.
func (ff *funcFacts) recordAssign(as *ast.AssignStmt, funcResults map[string]string) {
	if len(as.Rhs) != 1 {
		return
	}
	// `x, err := F()` -- the first result is the one that carries the mutex.
	if len(as.Lhs) > 1 {
		if call, ok := as.Rhs[0].(*ast.CallExpr); ok {
			if id, ok := call.Fun.(*ast.Ident); ok {
				if rt := funcResults[id.Name]; rt != "" {
					if lhs, ok := as.Lhs[0].(*ast.Ident); ok {
						ff.varTypes[lhs.Name] = rt
					}
				}
			}
		}
		return
	}
	if len(as.Lhs) != 1 {
		return
	}
	lhs, ok := as.Lhs[0].(*ast.Ident)
	if !ok {
		return
	}
	switch rhs := as.Rhs[0].(type) {
	case *ast.CallExpr:
		if id, ok := rhs.Fun.(*ast.Ident); ok {
			if rt := funcResults[id.Name]; rt != "" {
				ff.varTypes[lhs.Name] = rt
			}
		}
	case *ast.UnaryExpr:
		if cl, ok := rhs.X.(*ast.CompositeLit); ok {
			if tn := typeNameOf(cl.Type); tn != "" {
				ff.varTypes[lhs.Name] = tn
			}
		}
	case *ast.CompositeLit:
		if tn := typeNameOf(rhs.Type); tn != "" {
			ff.varTypes[lhs.Name] = tn
		}
	}
}

// heldSpan is a region of one scope during which one mutex is held.
type heldSpan struct {
	varName string
	field   string
	from    token.Pos
	to      token.Pos
}

// heldIntervals reduces one scope's ordered lock operations to the spans during
// which each (variable, mutex field) is held. A lock with no matching inline
// release is held to that scope's closing brace -- which is the `defer` case,
// and therefore the common one.
func (sc *scope) heldIntervals() []heldSpan {
	type key struct{ v, f string }
	open := map[key]token.Pos{}
	var spans []heldSpan
	for _, op := range sc.ops {
		k := key{op.varName, op.field}
		if op.acquire {
			if _, already := open[k]; !already {
				open[k] = op.pos
			}
			continue
		}
		if from, ok := open[k]; ok {
			spans = append(spans, heldSpan{op.varName, op.field, from, op.pos})
			delete(open, k)
		}
	}
	for k, from := range open {
		spans = append(spans, heldSpan{k.v, k.f, from, sc.end})
	}
	return spans
}

// ---------------------------------------------------------------------------
// The whole-tree analysis
// ---------------------------------------------------------------------------

type reentrancyReport struct {
	files     int
	funcs     int
	methods   int
	holders   int // functions that hold a mutex across at least one call
	takers    int // (type, method) pairs that acquire a mutex
	findings  []reentrantFinding
	unchecked []uncheckedHolder
}

// analyzeReentrancy is the whole gate, factored so the adversarial fixture test
// below drives exactly the same code the tree scan does.
func analyzeReentrancy(fset *token.FileSet, files map[string]*ast.File) reentrancyReport {
	rep := reentrancyReport{files: len(files)}

	// Package-level function result types, so `s := NewServer(0)` resolves.
	funcResults := map[string]string{}
	for _, f := range files {
		for _, d := range f.Decls {
			fd, ok := d.(*ast.FuncDecl)
			// The FIRST result, for any arity: `x, err := F()` is how most of
			// this module's mutex-bearing values are obtained.
			if !ok || fd.Recv != nil || fd.Type.Results == nil || len(fd.Type.Results.List) == 0 {
				continue
			}
			if tn := typeNameOf(fd.Type.Results.List[0].Type); tn != "" {
				funcResults[fd.Name.Name] = tn
			}
		}
	}

	pkgVars := packageVarTypes(files)

	var all []funcFacts
	for name, f := range files {
		for _, d := range f.Decls {
			fd, ok := d.(*ast.FuncDecl)
			if !ok {
				continue
			}
			ff := scanFunc(fd, name, funcResults, pkgVars)
			all = append(all, ff)
			rep.funcs++
			if ff.recvType != "" {
				rep.methods++
			}
		}
	}

	// Which (receiver type, method) acquires which mutex fields -- directly,
	// then transitively through calls on its own receiver. Transitivity is what
	// catches the shape one hop away: a setter that looks harmless because the
	// acquisition is in the helper it delegates to.
	type tmKey struct{ recvType, method string }
	takes := map[tmKey]map[string]bool{}
	selfCalls := map[tmKey][]string{}
	for _, ff := range all {
		if ff.recvType == "" || ff.recvName == "" {
			continue
		}
		k := tmKey{ff.recvType, ff.decl.Name.Name}
		for _, sc := range ff.scopes {
			if !sc.inline {
				continue
			}
			for _, op := range sc.ops {
				if op.varName != ff.recvName || !op.acquire {
					continue
				}
				if takes[k] == nil {
					takes[k] = map[string]bool{}
				}
				takes[k][op.field] = true
			}
			for _, c := range sc.calls {
				if c.varName == ff.recvName {
					selfCalls[k] = append(selfCalls[k], c.method)
				}
			}
		}
	}
	for changed := true; changed; {
		changed = false
		for k, callees := range selfCalls {
			for _, callee := range callees {
				for field := range takes[tmKey{k.recvType, callee}] {
					if takes[k] == nil {
						takes[k] = map[string]bool{}
					}
					if !takes[k][field] {
						takes[k][field] = true
						changed = true
					}
				}
			}
		}
	}
	rep.takers = len(takes)

	// The violation search.
	for _, ff := range all {
		heldHere := false
		for _, sc := range ff.scopes {
			for _, span := range sc.heldIntervals() {
				recvType := ff.varTypes[span.varName]
				if recvType == "" {
					rep.unchecked = append(rep.unchecked, uncheckedHolder{
						caller:  ff.name,
						varName: span.varName,
						field:   span.field,
						pos:     posString(fset, span.from),
					})
					continue
				}
				for _, c := range sc.calls {
					if c.varName != span.varName || c.pos < span.from || c.pos > span.to {
						continue
					}
					heldHere = true
					if takes[tmKey{recvType, c.method}][span.field] {
						rep.findings = append(rep.findings, reentrantFinding{
							caller:   ff.name,
							callee:   c.method,
							recvType: recvType,
							field:    span.field,
							pos:      posString(fset, c.pos),
						})
					}
				}
			}
		}
		if heldHere {
			rep.holders++
		}
	}
	sort.Slice(rep.findings, func(i, j int) bool { return rep.findings[i].pos < rep.findings[j].pos })
	return rep
}

func posString(fset *token.FileSet, p token.Pos) string {
	if fset == nil {
		return fmt.Sprintf("pos:%d", p)
	}
	pos := fset.Position(p)
	return fmt.Sprintf("%s:%d", filepath.Base(pos.Filename), pos.Line)
}

// ---------------------------------------------------------------------------
// The adversarial fixture -- run FIRST, because a gate's first output is a
// claim about the gate (WAVES.md, Wave 37)
// ---------------------------------------------------------------------------

// reentrancyFixture is a single Go file containing, by construction, one true
// positive and five shapes that MUST NOT be flagged. Every one of the five is
// a mistake a simpler scanner makes, and four of them appear verbatim in
// internal/server.
const reentrancyFixture = `package fixture

import "sync"

type Box struct {
	mu  sync.RWMutex
	val int
	dep *Dep
}

type Dep struct{}

func (d *Dep) Install(probe func() int) {}

// Takes the lock. Anything calling this under the lock deadlocks.
func (b *Box) Value() int {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.val
}

// Takes the lock one hop away -- the transitive case.
func (b *Box) Describe() int { return b.Value() }

// Does NOT take the lock: the "Locked" convention.
func (b *Box) setLocked(v int) { b.val = v }

// TRUE POSITIVE. The lock is released by a deferred func literal, so it is held
// for the whole body, and Describe reaches Value one hop down.
func NewBox(d *Dep) *Box {
	b := &Box{dep: d}
	b.mu.Lock()
	defer func() {
		b.mu.Unlock()
	}()
	b.setLocked(1)
	_ = b.Describe()
	return b
}

// NOT a violation: a method VALUE, not a call. This is server.go:756.
func NewBoxWithProbe(d *Dep) *Box {
	b := &Box{dep: d}
	b.mu.Lock()
	defer b.mu.Unlock()
	d.Install(b.Value)
	return b
}

// NOT a violation: the lock is released before the call.
func NewBoxReleasedFirst() *Box {
	b := &Box{}
	b.mu.Lock()
	b.setLocked(2)
	b.mu.Unlock()
	_ = b.Value()
	return b
}

// NOT a violation: the text is inside a string literal and a comment.
// b.mu.Lock() then b.Value() would deadlock -- said in prose, not in code.
func NewBoxTalkingAboutIt() *Box {
	b := &Box{}
	_ = "b.mu.Lock(); b.Value()"
	return b
}

// NOT a violation: the call runs on another goroutine.
func NewBoxAsync() *Box {
	b := &Box{}
	b.mu.Lock()
	defer b.mu.Unlock()
	go func() { _ = b.Value() }()
	return b
}

// NOT a violation: buildProbe RETURNS a closure that takes the lock; it does
// not take the lock itself. This is pki.go:239.
func (b *Box) buildProbe() func() int {
	return func() int {
		b.mu.RLock()
		defer b.mu.RUnlock()
		return b.val
	}
}

func NewBoxDeferredProbe() *Box {
	b := &Box{}
	b.mu.Lock()
	defer b.mu.Unlock()
	_ = b.buildProbe()
	return b
}

// NOT a violation: the IIFE takes and RELEASES the lock within itself, so the
// enclosing function is not holding it afterwards. This is server.go:4996, and
// getting it wrong produced two false positives on the hottest path in the
// product.
func NewBoxIIFE() *Box {
	b := &Box{}
	v := func() int {
		b.mu.RLock()
		defer b.mu.RUnlock()
		return b.val
	}()
	_ = v
	_ = b.Value()
	return b
}

// NOT a violation: a different variable's mutex is the one held.
func NewBoxOther(other *Box) *Box {
	b := &Box{}
	other.mu.Lock()
	defer other.mu.Unlock()
	_ = b.Value()
	return b
}
`

func TestReentrancyScannerSurvivesItsAdversarialFixture(t *testing.T) {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, "fixture.go", reentrancyFixture, parser.ParseComments)
	if err != nil {
		t.Fatalf("INSTRUMENT BROKEN: the adversarial fixture does not parse: %v", err)
	}
	rep := analyzeReentrancy(fset, map[string]*ast.File{"fixture.go": f})

	// It must find the one true positive...
	var got []string
	for _, fd := range rep.findings {
		got = append(got, fd.caller+" -> "+fd.callee)
	}
	sort.Strings(got)
	want := []string{"NewBox -> Describe"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("the scanner does not agree with the fixture.\n  want: %v\n  got:  %v\n\n"+
			"Each 'got' entry that is not in 'want' is a FALSE POSITIVE the fixture was "+
			"written to reject -- a method value, a released lock, a string literal, a "+
			"goroutine, or another variable's mutex. A false positive here is how a gate "+
			"gets deleted; a missing true positive is how a product ships as a brick.", want, got)
	}

	// ...and it must have understood the deferred-literal unlock, or it found
	// the true positive for the wrong reason.
	if rep.holders == 0 {
		t.Fatalf("INSTRUMENT BROKEN: no function in the fixture was seen holding a lock across a call")
	}
	if len(rep.unchecked) != 0 {
		t.Fatalf("INSTRUMENT BROKEN: the fixture is fully resolvable but %d holders came back UNCHECKED: %+v",
			len(rep.unchecked), rep.unchecked)
	}
}

// TestReentrancyScannerFailsOnTheWave52Regression replays the exact shipped
// defect. If the scanner cannot see this, it cannot see anything.
func TestReentrancyScannerFailsOnTheWave52Regression(t *testing.T) {
	const wave52 = `package fixture

import "sync"

type Server struct {
	mu      sync.RWMutex
	whisper int
}

func NewServer() *Server { return &Server{} }

// The public setter, exactly as it was.
func (s *Server) SetWhisperConfig(v int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.whisper = v
}

func NewServerWithConfig(v int) *Server {
	s := NewServer()
	s.mu.Lock()
	defer func() { s.mu.Unlock() }()
	s.SetWhisperConfig(v)
	return s
}
`
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, "wave52.go", wave52, 0)
	if err != nil {
		t.Fatalf("INSTRUMENT BROKEN: %v", err)
	}
	rep := analyzeReentrancy(fset, map[string]*ast.File{"wave52.go": f})
	if len(rep.findings) != 1 || rep.findings[0].callee != "SetWhisperConfig" {
		t.Fatalf("the scanner did not detect the defect that shipped: %+v", rep.findings)
	}
}

// ---------------------------------------------------------------------------
// The tree scan
// ---------------------------------------------------------------------------

// knownReentrantCalls is the inventory of self-deadlocks this gate found on the
// day it was written, every one of them audited by hand before being recorded.
//
// IT IS NOT AN EXCEPTION LIST. Nothing here is acceptable; each entry is a real
// defect with a real verdict, left in place only because it lives in
// internal/security -- a subtree every package in this module imports, where a
// mid-flight edit breaks the build of every concurrent lane (WAVES.md).
// Naming them is this lane's deliverable; fixing them is a dispatch.
//
// THE RATCHET RUNS IN BOTH DIRECTIONS, which is the part that matters. A
// finding that is not in this map fails the test as a NEW defect. An entry in
// this map that the scanner NO LONGER FINDS also fails the test -- because
// either it was fixed (delete the row; the count goes down and can never come
// back) or the scanner stopped seeing it, and a gate that has quietly lost its
// subject reports a clean it never measured.
//
// ON WHY SEVEN LATENT DEADLOCKS HAD PASSING UNIT TESTS: six of the seven were
// recursive RLock, and Go's sync.RWMutex GRANTS a recursive read lock whenever
// no writer is waiting. A single-threaded test therefore passes every time. It
// deadlocks only when a writer queues between the two acquisitions, which is
// load-dependent, production-only, and exactly the finding FINISH.md P1-36
// already recorded once. The seventh was not conditional at all.
//
// ---------------------------------------------------------------------------
// THE MAP IS EMPTY. 7 -> 0 ON 2026-09-15 (wave 54B), AND IT CANNOT COME BACK.
// ---------------------------------------------------------------------------
// All seven were fixed in internal/security while no other lane was in that
// subtree, and their rows deleted here -- which is what a fix is required to
// prove. From this point every finding the scanner reports is NEW and fails.
//
//	P0-500 (AuditHMACKeyManager).resignChainEntries -> saveChain
//	        UNCONDITIONAL write-lock self-deadlock. AU-9 audit key rotation
//	        with re-signing, reached from the exported AuditProtector.RotateKey
//	        (true), never returned -- measured at 8 s, now ~20 ms.
//	        Fixed with saveChainLocked PLUS a second, larger re-entry that a
//	        standalone protector hides and THIS GATE CANNOT SEE: the per-entry
//	        AuditLogEvent inside the same held lock re-enters the protector
//	        through the global logger. See the note under maxUncheckedHolders.
//	P0-501 (BackupManager).GetBackupStatus -> ListBackups
//	        recursive RLock; now calls listBackupsUnlocked, the core that was
//	        already documented as "caller must hold at least a read lock".
//	P0-502 (TrainingManager).IsTrainingCurrent -> GetRequiredTraining
//	       (TrainingManager).GetTrainingStatus -> GetRequiredTraining
//	       (TrainingManager).GenerateTrainingReport -> GetTrainingStatus
//	       (TrainingManager).GenerateTrainingReport -> GetExpiringTraining
//	        four recursive RLocks with ONE cause: this package composed its
//	        aggregate readers out of its own EXPORTED readers, and nothing at a
//	        call site distinguishes a method that takes the lock from one that
//	        does not. Three `...Locked` cores now supply that distinction.
//	P0-503 (VulnScanner).ExportReport -> exportJSON
//	        recursive RLock one hop down, through GetScanSummary -- invisible to
//	        a reader of either function alone, found only by this gate's
//	        transitive closure. Now scanSummaryLocked.
var knownReentrantCalls = map[string]string{
	// Deliberately empty. Every finding is now NEW, and fails. Do not add a row
	// here to make a red gate green: a row is a RECORD OF A LIVE DEADLOCK that
	// somebody has measured, audited by hand, and is dispatching a fix for.
}

// maxUncheckedHolders ratchets the lock-holding functions whose receiver
// variable this scanner cannot resolve to a named type. They are NOT passes
// (P3-297: an unknown value is absent, not matching). The number goes down,
// never up; raising it needs a reason in the commit.
//
// MEASURED AT 27 on 2026-09-14, down from 33 once package-level vars and
// `x, err := F()` were resolved. Every one of the remaining 27 obtains its
// value by indexing or ranging a map -- `session := m.sessions[id]`,
// `entry := r.streams[id]` -- or from an anonymous struct literal. Resolving
// those needs go/types, i.e. type-checking all 540 files, which is both slow
// and fragile in a tree five lanes are editing. THE LIMIT IS THEREFORE REAL
// AND IS STATED: a mutex reached through a map element is not judged by this
// gate.
const maxUncheckedHolders = 27

// ---------------------------------------------------------------------------
// THE SECOND STATED LIMIT, AND IT HID HALF OF P0-500 (wave 54B)
// ---------------------------------------------------------------------------
// THIS GATE ONLY SEES `x.M()` WHERE x IS THE VARIABLE WHOSE LOCK IS HELD. A
// re-entry that goes out through a PACKAGE FUNCTION and comes back in through a
// global is invisible to it, and internal/security has exactly that shape:
//
//	resignChainEntries   holds protector.mu.Lock()
//	  -> AuditLogEvent(...)                 <-- a package function. Not a call
//	  -> GlobalAuditLogger().LogEvent(...)      on the receiver, so not matched.
//	  -> protector.AppendChainSignature(...)
//	  -> protector.SignLine -> currentKey() -> protector.mu.RLock()   DEADLOCK
//	  -> protector.SignLogLine(...)         -> protector.mu.Lock()    DEADLOCK
//
// It is the same lock, the same object and the same hang -- the call graph just
// leaves the receiver for two hops. The gate named the saveChain half of P0-500
// and was silent about this half, and a lane that had fixed only what the gate
// named would have shipped a rotation that still never returns in the ONLY
// configuration the product ships (the protector attached to the global logger).
// It was found by driving RotateKey with that wiring in place, not by reading.
//
// Closing it needs call-graph analysis through package-level functions and the
// globals they reach, which is go/types over all 540 files -- the same cost that
// maxUncheckedHolders declines above, for the same reason. SO THE LIMIT IS
// STATED RATHER THAN QUIETLY HELD: a lock re-entered via a package function or a
// global singleton is NOT judged by this gate, and a clean run is not a claim
// about that shape. Drive the exported entry point under a timeout instead --
// see TestP0500AuditRotateKeyWithResignDoesNotDeadlock in internal/security.

func TestNoFunctionCallsAMethodThatTakesALockItHolds(t *testing.T) {
	root := goServerRoot(t)
	if st, err := os.Stat(root); err != nil || !st.IsDir() {
		t.Fatalf("INSTRUMENT BROKEN: scan root %q does not resolve to a directory: %v", root, err)
	}

	fset := token.NewFileSet()
	files := map[string]*ast.File{}
	walkErr := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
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
			return nil // the build owns syntax, not this gate
		}
		files[path] = f
		return nil
	})
	if walkErr != nil {
		t.Fatalf("INSTRUMENT BROKEN: walking %q: %v", root, walkErr)
	}

	rep := analyzeReentrancy(fset, files)

	// Non-vacuity. An extractor that quietly finds nothing certifies a clean
	// tree it never read.
	if rep.files < 200 {
		t.Fatalf("INSTRUMENT BROKEN: parsed only %d non-test .go files under %q; expected the whole module", rep.files, root)
	}
	if rep.funcs < 3000 {
		t.Fatalf("INSTRUMENT BROKEN: indexed only %d functions", rep.funcs)
	}
	if rep.takers < 100 {
		t.Fatalf("INSTRUMENT BROKEN: found only %d (type, method) pairs that acquire a mutex; "+
			"this module is full of them, so the acquisition matcher has stopped matching", rep.takers)
	}
	if rep.holders < 20 {
		t.Fatalf("INSTRUMENT BROKEN: found only %d functions holding a mutex across a call on the same "+
			"receiver; the held-interval analysis has stopped working and every finding below is vacuous", rep.holders)
	}

	// The subject this gate was built for must still be in the scan, by name.
	// A gate that has lost its subject says so rather than reporting clean.
	if _, ok := files[filepath.Join(root, "internal", "server", "server.go")]; !ok {
		t.Fatalf("INSTRUMENT BROKEN: internal/server/server.go was not in the scan set")
	}

	if len(rep.unchecked) > maxUncheckedHolders {
		var lines []string
		for _, u := range rep.unchecked {
			lines = append(lines, fmt.Sprintf("  %s holds %s.%s at %s (type unresolved)", u.caller, u.varName, u.field, u.pos))
		}
		sort.Strings(lines)
		t.Fatalf("UNCHECKED, NOT CLEAN: %d lock-holding functions have a receiver this scanner cannot "+
			"resolve to a named type (ratchet %d). Their calls were not judged.\n%s",
			len(rep.unchecked), maxUncheckedHolders, strings.Join(lines, "\n"))
	}

	var bad []string
	seen := map[string]bool{}
	for _, fd := range rep.findings {
		key := fd.caller + " -> " + fd.callee
		seen[key] = true
		if _, known := knownReentrantCalls[key]; known {
			continue
		}
		bad = append(bad, fmt.Sprintf("  %s\n    %s holds %s.%s and calls %s, which takes it.",
			fd.pos, fd.caller, fd.recvType, fd.field, fd.callee))
	}
	if len(bad) > 0 {
		t.Fatalf("SELF-DEADLOCK: %d NEW call(s) acquire a lock the caller already holds. "+
			"Go's sync.Mutex and sync.RWMutex are NOT reentrant. A recursive Lock blocks forever, "+
			"always; a recursive RLock blocks as soon as a writer queues between the two "+
			"acquisitions, which a single-threaded test will never reproduce.\n\n%s\n\n"+
			"The fix is an unlocked core: split the callee into `M()` which takes the lock and "+
			"calls `mLocked()`, and have the holder call `mLocked()` directly. "+
			"See setWhisperConfigLocked in internal/server/whisper_engine.go for the shape.",
			len(bad), strings.Join(bad, "\n"))
	}

	// The other direction of the ratchet. An entry nobody can find any more is
	// either a defect that was fixed -- in which case delete the row, and the
	// count can never come back -- or a scanner that stopped seeing it.
	var stale []string
	for key, verdict := range knownReentrantCalls {
		if !seen[key] {
			stale = append(stale, fmt.Sprintf("  %s\n    recorded as: %s", key, verdict))
		}
	}
	if len(stale) > 0 {
		sort.Strings(stale)
		t.Fatalf("THE GATE HAS LOST %d OF ITS SUBJECTS.\n\n%s\n\n"+
			"Each of these was a real self-deadlock when this gate was written and the scanner no "+
			"longer reports it. If it was FIXED, delete the entry -- that is the ratchet working, "+
			"and the number can never go back up. If it was NOT fixed, the scanner has stopped "+
			"matching something and every clean result it gives is now worthless.",
			len(stale), strings.Join(stale, "\n"))
	}

	t.Logf("reentrancy scan CLEAN: %d files, %d functions (%d methods), %d lock-acquiring methods, "+
		"%d functions holding a lock across a call on the same receiver, %d unchecked (ratchet %d), "+
		"%d known pre-existing self-deadlocks still open",
		rep.files, rep.funcs, rep.methods, rep.takers, rep.holders, len(rep.unchecked), maxUncheckedHolders,
		len(knownReentrantCalls))
}
