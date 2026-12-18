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
	"sort"
	"strconv"
	"strings"
	"testing"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-982 — `,omitempty` ON A TYPE THAT HAS NO EMPTY VALUE
// ---------------------------------------------------------------------------
//
// encoding/json omits a field tagged `,omitempty` when the value is the zero
// value FOR ITS REFLECT KIND. The kinds that have one are: bool, the integer
// and float kinds, string, slice, map, array, pointer and interface. A STRUCT
// is not among them, and neither are chan, func or complex. On those kinds the
// tag is inert — and, worse, it reads to every future maintainer as a promise
// that the field disappears when unset.
//
//	type T struct{ ExpiresAt time.Time `json:"expires_at,omitempty"` }
//	json.Marshal(T{})  ->  {"expires_at":"0001-01-01T00:00:00Z"}
//
// That is not a missing field. It is a REAL, PARSEABLE TIMESTAMP IN THE PAST,
// and every client that asks "is this set?" by testing truthiness gets yes.
// Measured in this repo, all three from one tag spelling:
//
//   - internal/auth/apikeys.go:51 — `expires_at,omitempty` with the comment
//     "zero = never expires". APIKeyManager.tsx:105 calls a key expired when
//     `expires_at` parses to a date in the past, so EVERY NON-EXPIRING API KEY
//     RENDERED "EXPIRED". Its sibling LastUsedAt rendered "Jan 1, 1, 12:00 AM".
//   - internal/orchestrator/store.go — `ended_at,omitempty` on a RUNNING build.
//     build-message-card.tsx:35 reads `ended_at ? new Date(ended_at) : Date.now()`
//     and computed an elapsed time of about MINUS 2022 YEARS, so a live build
//     rendered "running · 0/5 verified · 0/0 tested · " — dangling separator,
//     no timer — for its whole duration.
//
// The measurement that made this a gate rather than three fixes: 37 non-pointer
// `time.Time` fields carried `,omitempty` against 16 correctly-spelled
// `*time.Time` ones. The majority spelling was the broken one.
//
// TWO REMEDIATIONS, BOTH LEGAL, AND THE CHOICE IS SEMANTIC
// -------------------------------------------------------
//
//	(a) The field CAN be absent → make it a pointer and DROP the tag:
//	    `ExpiresAt *time.Time \x60json:"expires_at"\x60`, built with
//	    httputil.NullableTime. The key is always present and absence is
//	    spelled `null`, which no client mistakes for a date.
//
//	(b) The field is always meaningful → just DROP the tag. This is
//	    BYTE-IDENTICAL on the wire, because the tag never did anything; see
//	    TestDroppingTheTagIsByteIdenticalOnTheWire below, which proves it
//	    rather than asserting it. 32 of the 37 were fixed this way.
//
// WHAT THIS GATE IS NOT
// ---------------------
// It is not a field-presence contract between Go and TypeScript. It is the
// narrow, decidable half: a single-language, single-file property that can be
// read off the AST with certainty. The broad version is argued in the lane
// report; twelve vacuous gates are already on record and this one refuses to
// be the thirteenth — which is why it carries a positive control, a resolver
// coverage floor, and an empty allow-list.
//
// THREE EXIT CODES. A Go test has pass and fail, so "could not check" is a
// fail whose message names the INSTRUMENT: the module root must exist, the
// file and tag counts must clear non-vacuity floors, the resolver must resolve
// most of what it sees, and the positive control must catch a planted
// offender. A scanner that quietly finds nothing must not report a clean tree.
// ---------------------------------------------------------------------------

// omitemptyModulePath is the module path of go-server, used to turn an import
// path back into a directory so that a named type from a sibling package can be
// resolved. Asserted against go.mod below — a rename must not silently reduce
// this gate to the single-package version of itself.
const omitemptyModulePath = "github.com/thornveil-ai/rigrun"

// Non-vacuity floors, measured on the tree this gate was written against
// (2,000+ .go files, 900+ `,omitempty` tags). They exist so that a scanner
// pointed at the wrong directory, or broken by a parser change, FAILS instead
// of reporting a clean contract.
const (
	omitemptyMinFilesScanned = 500
	omitemptyMinTagsSeen     = 200
	// At most this fraction of the tags seen may be of a type the resolver
	// cannot decide. Unresolved means "from a package outside this module", and
	// if that ever becomes the common case the gate is measuring nothing.
	omitemptyMaxUnresolvedFraction = 0.35
)

// deliberateNeverEmptyOmitempty names fields that keep a `,omitempty` tag on a
// type that has no empty value, with the reason.
//
// IT IS EMPTY, AND THAT IS THE POINT. There is no good reason to keep the tag:
// remediation (b) is byte-identical, so "it would change the wire format" is
// never true. The map exists so that anyone who thinks they have found the
// exception has to type it out and say why.
//
// Keys are "<import path>.<Type>.<Field>".
var deliberateNeverEmptyOmitempty = map[string]string{}

type omitemptyOffender struct {
	Rel      string
	Line     int
	Owner    string // Type.Field
	TypeExpr string
	Key      string
}

func (o omitemptyOffender) String() string {
	return fmt.Sprintf("%s:%d  %s  (type %s) — `,omitempty` on a type with no empty value; it never omits", o.Rel, o.Line, o.Owner, o.TypeExpr)
}

// ---------------------------------------------------------------------------
// Emptiness verdicts
// ---------------------------------------------------------------------------

type emptiness int

const (
	canBeEmpty  emptiness = iota // the tag does something
	neverEmpty                   // the tag is inert: this is the defect
	undecidable                  // resolver could not reach a definition
)

// builtinEmptiness covers the predeclared types. `complex64`/`complex128` are
// the non-obvious entries: encoding/json's isEmptyValue has no complex case, so
// `,omitempty` is inert on them exactly as it is on a struct.
var builtinEmptiness = map[string]emptiness{
	"bool": canBeEmpty, "string": canBeEmpty, "error": canBeEmpty, "any": canBeEmpty,
	"int": canBeEmpty, "int8": canBeEmpty, "int16": canBeEmpty, "int32": canBeEmpty, "int64": canBeEmpty,
	"uint": canBeEmpty, "uint8": canBeEmpty, "uint16": canBeEmpty, "uint32": canBeEmpty, "uint64": canBeEmpty,
	"uintptr": canBeEmpty, "byte": canBeEmpty, "rune": canBeEmpty,
	"float32": canBeEmpty, "float64": canBeEmpty,
	"complex64": neverEmpty, "complex128": neverEmpty,
}

// pkgTypes maps a package directory to its top-level type declarations.
type pkgTypes map[string]map[string]ast.Expr

// resolver decides emptiness for a type expression written in a given file.
type resolver struct {
	root  string
	types pkgTypes
}

// decide resolves expr, which appears in a file in dir whose import aliases are
// imports. depth guards against a type cycle.
func (r *resolver) decide(expr ast.Expr, dir string, imports map[string]string, depth int) emptiness {
	if depth > 12 {
		return undecidable
	}
	switch t := expr.(type) {
	case *ast.StarExpr:
		return canBeEmpty // pointer: nil is empty
	case *ast.MapType:
		return canBeEmpty
	case *ast.InterfaceType:
		return canBeEmpty
	case *ast.Ellipsis:
		return canBeEmpty
	case *ast.ArrayType:
		if t.Len == nil {
			return canBeEmpty // slice
		}
		// [N]T is a kind json CAN call empty, but only when N is 0. Any other
		// length is inert exactly like a struct.
		if lit, ok := t.Len.(*ast.BasicLit); ok && lit.Kind == token.INT {
			if n, err := strconv.Atoi(lit.Value); err == nil {
				if n == 0 {
					return canBeEmpty
				}
				return neverEmpty
			}
		}
		return undecidable
	case *ast.StructType:
		return neverEmpty
	case *ast.ChanType:
		return neverEmpty
	case *ast.FuncType:
		return neverEmpty
	case *ast.ParenExpr:
		return r.decide(t.X, dir, imports, depth+1)
	case *ast.IndexExpr: // generic instantiation: decide on the generic name
		return r.decide(t.X, dir, imports, depth+1)
	case *ast.IndexListExpr:
		return r.decide(t.X, dir, imports, depth+1)
	case *ast.Ident:
		if v, ok := builtinEmptiness[t.Name]; ok {
			return v
		}
		if decl, ok := r.types[dir][t.Name]; ok {
			return r.decide(decl, dir, imports, depth+1)
		}
		return undecidable
	case *ast.SelectorExpr:
		pkgIdent, ok := t.X.(*ast.Ident)
		if !ok {
			return undecidable
		}
		importPath, ok := imports[pkgIdent.Name]
		if !ok {
			return undecidable
		}
		// time.Time is the measured class and is decided outright.
		if importPath == "time" {
			switch t.Sel.Name {
			case "Time":
				return neverEmpty
			case "Duration", "Month", "Weekday":
				return canBeEmpty
			}
			return undecidable
		}
		// A type from a sibling package inside this module is resolvable:
		// the import path maps straight onto a directory.
		if strings.HasPrefix(importPath, omitemptyModulePath+"/") {
			sub := strings.TrimPrefix(importPath, omitemptyModulePath+"/")
			otherDir := filepath.Join(r.root, filepath.FromSlash(sub))
			if decl, ok := r.types[otherDir][t.Sel.Name]; ok {
				return r.decide(decl, otherDir, map[string]string{}, depth+1)
			}
		}
		return undecidable
	}
	return undecidable
}

// ---------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------

type omitemptyScan struct {
	files      int
	tags       int
	unresolved int
	offenders  []omitemptyOffender
	unresolvedSamples []string
}

func moduleRootForOmitemptyTest(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("COULD NOT CHECK: resolving go-server root: %v", err)
	}
	gomod := filepath.Join(root, "go.mod")
	raw, err := os.ReadFile(gomod)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: reading %s: %v", gomod, err)
	}
	want := "module " + omitemptyModulePath
	if !strings.Contains(string(raw), want) {
		t.Fatalf("COULD NOT CHECK: %s does not declare %q — this gate resolves cross-package "+
			"types by mapping import paths onto directories, and a renamed module silently "+
			"reduces it to the single-package version of itself", gomod, want)
	}
	return root
}

func skipOmitemptyDir(name string) bool {
	switch name {
	case "vendor", "testdata", "node_modules", ".git", "dist", "build":
		return true
	}
	return false
}

// collectTypes is pass one: every top-level type declaration, per directory.
func collectTypes(t *testing.T, root string) (pkgTypes, []string) {
	t.Helper()
	types := make(pkgTypes)
	var files []string
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if skipOmitemptyDir(d.Name()) {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		fset := token.NewFileSet()
		f, perr := parser.ParseFile(fset, path, nil, parser.SkipObjectResolution)
		if perr != nil {
			// A file this gate cannot parse is a file it did not check.
			return fmt.Errorf("parsing %s: %w", path, perr)
		}
		files = append(files, path)
		dir := filepath.Dir(path)
		if types[dir] == nil {
			types[dir] = make(map[string]ast.Expr)
		}
		for _, decl := range f.Decls {
			gd, ok := decl.(*ast.GenDecl)
			if !ok || gd.Tok != token.TYPE {
				continue
			}
			for _, spec := range gd.Specs {
				ts, ok := spec.(*ast.TypeSpec)
				if !ok {
					continue
				}
				types[dir][ts.Name.Name] = ts.Type
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: walking %s: %v", root, err)
	}
	return types, files
}

// jsonTagHasOmitempty reports whether the struct tag carries `,omitempty` in
// its json option list. It parses rather than substring-matches, so a FIELD
// NAMED "omitempty" or another key's option cannot trip it.
func jsonTagHasOmitempty(tag string) (bool, bool) {
	unq, err := strconv.Unquote(tag)
	if err != nil {
		return false, false
	}
	// Minimal StructTag.Get("json"), which needs no reflect import here.
	st := reflectStructTag(unq)
	v, ok := st.lookup("json")
	if !ok {
		return false, true
	}
	parts := strings.Split(v, ",")
	for _, p := range parts[1:] {
		if p == "omitempty" {
			return true, true
		}
	}
	return false, true
}

type reflectStructTag string

// lookup is reflect.StructTag.Lookup, reimplemented so the gate does not depend
// on reflect and so its parsing is visible in the file that relies on it.
func (tag reflectStructTag) lookup(key string) (string, bool) {
	for tag != "" {
		i := 0
		for i < len(tag) && tag[i] == ' ' {
			i++
		}
		tag = tag[i:]
		if tag == "" {
			break
		}
		i = 0
		for i < len(tag) && tag[i] > ' ' && tag[i] != ':' && tag[i] != '"' && tag[i] != 0x7f {
			i++
		}
		if i == 0 || i+1 >= len(tag) || tag[i] != ':' || tag[i+1] != '"' {
			break
		}
		name := string(tag[:i])
		tag = tag[i+1:]
		i = 1
		for i < len(tag) && tag[i] != '"' {
			if tag[i] == '\\' {
				i++
			}
			i++
		}
		if i >= len(tag) {
			break
		}
		qvalue := string(tag[:i+1])
		tag = tag[i+1:]
		if key == name {
			value, err := strconv.Unquote(qvalue)
			if err != nil {
				return "", false
			}
			return value, true
		}
	}
	return "", false
}

func scanForOmitemptyLies(t *testing.T, root string, types pkgTypes, files []string) omitemptyScan {
	t.Helper()
	r := &resolver{root: root, types: types}
	scan := omitemptyScan{files: len(files)}

	for _, path := range files {
		fset := token.NewFileSet()
		f, err := parser.ParseFile(fset, path, nil, parser.SkipObjectResolution)
		if err != nil {
			t.Fatalf("COULD NOT CHECK: re-parsing %s: %v", path, err)
		}
		dir := filepath.Dir(path)
		imports := map[string]string{}
		for _, imp := range f.Imports {
			p, uerr := strconv.Unquote(imp.Path.Value)
			if uerr != nil {
				t.Fatalf("COULD NOT CHECK: import path in %s is not a quoted string: %s", path, imp.Path.Value)
			}
			name := p
			if idx := strings.LastIndex(p, "/"); idx >= 0 {
				name = p[idx+1:]
			}
			if imp.Name != nil {
				name = imp.Name.Name
			}
			imports[name] = p
		}
		rel, rerr := filepath.Rel(root, path)
		if rerr != nil {
			rel = path
		}
		rel = filepath.ToSlash(rel)

		// Walk every struct type, named or anonymous, so a response type
		// declared inside a handler body is covered too — handleListBuilds
		// declares its summary that way, and that is where P0-982 bit.
		ast.Inspect(f, func(n ast.Node) bool {
			st, ok := n.(*ast.StructType)
			if !ok || st.Fields == nil {
				return true
			}
			owner := ownerNameFor(f, n)
			for _, field := range st.Fields.List {
				if field.Tag == nil {
					continue
				}
				has, parsed := jsonTagHasOmitempty(field.Tag.Value)
				if !parsed {
					t.Fatalf("COULD NOT CHECK: unparseable struct tag at %s:%d: %s",
						rel, fset.Position(field.Tag.Pos()).Line, field.Tag.Value)
				}
				if !has {
					continue
				}
				scan.tags++
				verdict := r.decide(field.Type, dir, imports, 0)
				names := "<embedded>"
				if len(field.Names) > 0 {
					var ns []string
					for _, nm := range field.Names {
						ns = append(ns, nm.Name)
					}
					names = strings.Join(ns, ",")
				}
				switch verdict {
				case undecidable:
					scan.unresolved++
					if len(scan.unresolvedSamples) < 12 {
						scan.unresolvedSamples = append(scan.unresolvedSamples,
							fmt.Sprintf("%s:%d %s.%s", rel, fset.Position(field.Pos()).Line, owner, names))
					}
				case neverEmpty:
					scan.offenders = append(scan.offenders, omitemptyOffender{
						Rel:      rel,
						Line:     fset.Position(field.Pos()).Line,
						Owner:    owner + "." + names,
						TypeExpr: exprString(field.Type),
						Key:      importPathFor(root, dir) + "." + owner + "." + names,
					})
				}
			}
			return true
		})
	}
	sort.Slice(scan.offenders, func(i, j int) bool {
		if scan.offenders[i].Rel != scan.offenders[j].Rel {
			return scan.offenders[i].Rel < scan.offenders[j].Rel
		}
		return scan.offenders[i].Line < scan.offenders[j].Line
	})
	return scan
}

func importPathFor(root, dir string) string {
	rel, err := filepath.Rel(root, dir)
	if err != nil {
		return dir
	}
	return omitemptyModulePath + "/" + filepath.ToSlash(rel)
}

// ownerNameFor finds the nearest enclosing named type or function for a node,
// so an offender in an anonymous struct still has an address a reader can find.
func ownerNameFor(file *ast.File, target ast.Node) string {
	name := "<anonymous struct>"
	var stack []ast.Node
	ast.Inspect(file, func(n ast.Node) bool {
		if n == nil {
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
			return true
		}
		if n == target {
			for i := len(stack) - 1; i >= 0; i-- {
				switch v := stack[i].(type) {
				case *ast.TypeSpec:
					name = v.Name.Name
					return false
				case *ast.FuncDecl:
					name = v.Name.Name + "()"
					return false
				}
			}
			return false
		}
		stack = append(stack, n)
		return true
	})
	return name
}

func exprString(e ast.Expr) string {
	switch t := e.(type) {
	case *ast.Ident:
		return t.Name
	case *ast.SelectorExpr:
		return exprString(t.X) + "." + t.Sel.Name
	case *ast.StarExpr:
		return "*" + exprString(t.X)
	case *ast.ArrayType:
		if t.Len == nil {
			return "[]" + exprString(t.Elt)
		}
		return "[" + exprString(t.Len) + "]" + exprString(t.Elt)
	case *ast.MapType:
		return "map[" + exprString(t.Key) + "]" + exprString(t.Value)
	case *ast.StructType:
		return "struct{...}"
	case *ast.InterfaceType:
		return "interface{...}"
	case *ast.ChanType:
		return "chan"
	case *ast.FuncType:
		return "func"
	case *ast.BasicLit:
		return t.Value
	}
	return "?"
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

func TestOmitemptyNeverLiesAboutAType(t *testing.T) {
	t.Parallel()

	root := moduleRootForOmitemptyTest(t)
	types, files := collectTypes(t, root)
	scan := scanForOmitemptyLies(t, root, types, files)

	// --- instrument health: three exit codes, and this is the third ---
	if scan.files < omitemptyMinFilesScanned {
		t.Fatalf("COULD NOT CHECK: scanned only %d .go files under %s (floor %d). "+
			"A scanner that finds almost nothing reports a clean tree.",
			scan.files, root, omitemptyMinFilesScanned)
	}
	if scan.tags < omitemptyMinTagsSeen {
		t.Fatalf("COULD NOT CHECK: found only %d `,omitempty` json tags (floor %d). "+
			"The tag parser is the thing to look at.",
			scan.tags, omitemptyMinTagsSeen)
	}
	if frac := float64(scan.unresolved) / float64(scan.tags); frac > omitemptyMaxUnresolvedFraction {
		t.Fatalf("COULD NOT CHECK: the resolver could not decide %d of %d tagged fields (%.0f%%, ceiling %.0f%%). "+
			"Unresolved means the type came from outside this module. Samples:\n  %s",
			scan.unresolved, scan.tags, frac*100, omitemptyMaxUnresolvedFraction*100,
			strings.Join(scan.unresolvedSamples, "\n  "))
	}

	// --- the finding ---
	var reported []string
	for _, o := range scan.offenders {
		if reason, ok := deliberateNeverEmptyOmitempty[o.Key]; ok {
			t.Logf("allowed: %s — %s", o.Key, reason)
			continue
		}
		reported = append(reported, o.String())
	}
	if len(reported) > 0 {
		t.Errorf("%d field(s) carry `,omitempty` on a type that encoding/json can never call empty, "+
			"so the tag does nothing and the zero value ships to every client:\n\n  %s\n\n"+
			"Fix one of two ways:\n"+
			"  (a) the field can legitimately be ABSENT -> make it a pointer and drop the tag,\n"+
			"      building it with httputil.NullableTime for timestamps. Absence becomes `null`.\n"+
			"  (b) the field is always meaningful -> just drop the tag. This is BYTE-IDENTICAL\n"+
			"      on the wire (TestDroppingTheTagIsByteIdenticalOnTheWire proves it), because\n"+
			"      the tag was never doing anything.\n\n"+
			"See httputil.NullableTime and FINISH.md P0-982.",
			len(reported), strings.Join(reported, "\n  "))
	}

	t.Logf("scanned %d files, %d `,omitempty` tags, %d undecidable, %d offenders",
		scan.files, scan.tags, scan.unresolved, len(scan.offenders))
}

// TestOmitemptyGateCatchesAPlantedOffender is the positive control.
//
// Without it, a resolver that answered `undecidable` for everything would make
// the gate above pass on any tree — which is exactly the failure mode of the
// twelve vacuous gates this repo already carries. The planted source is written
// to a temp directory, so it is not part of the module and cannot be "fixed"
// by somebody cleaning up the real tree.
func TestOmitemptyGateCatchesAPlantedOffender(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	src := "package planted\n\nimport \"time\"\n\n" +
		"type Good struct {\n" +
		"\tA *time.Time `json:\"a,omitempty\"`\n" +
		"\tB string     `json:\"b,omitempty\"`\n" +
		"\tC []int      `json:\"c,omitempty\"`\n" +
		"\tD time.Time  `json:\"d\"`\n" +
		"}\n\n" +
		"type Bad struct {\n" +
		"\tE time.Time  `json:\"e,omitempty\"`\n" +
		"\tF Inner      `json:\"f,omitempty\"`\n" +
		"\tG [4]byte    `json:\"g,omitempty\"`\n" +
		"}\n\n" +
		"type Inner struct{ X int }\n"
	if err := os.WriteFile(filepath.Join(dir, "planted.go"), []byte(src), 0o600); err != nil {
		t.Fatalf("COULD NOT CHECK: writing planted source: %v", err)
	}

	types, files := collectTypes(t, dir)
	if len(files) != 1 {
		t.Fatalf("COULD NOT CHECK: planted tree yielded %d files, want 1", len(files))
	}
	r := &resolver{root: dir, types: types}

	// Re-run the field walk directly so the floors in the real gate do not
	// apply to a three-type fixture.
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, files[0], nil, parser.SkipObjectResolution)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: parsing planted source: %v", err)
	}
	imports := map[string]string{"time": "time"}
	got := map[string]emptiness{}
	ast.Inspect(f, func(n ast.Node) bool {
		st, ok := n.(*ast.StructType)
		if !ok || st.Fields == nil {
			return true
		}
		for _, field := range st.Fields.List {
			if field.Tag == nil || len(field.Names) == 0 {
				continue
			}
			has, _ := jsonTagHasOmitempty(field.Tag.Value)
			if !has {
				continue
			}
			got[field.Names[0].Name] = r.decide(field.Type, dir, imports, 0)
		}
		return true
	})

	want := map[string]emptiness{
		"A": canBeEmpty, // *time.Time — the correct spelling
		"B": canBeEmpty, // string
		"C": canBeEmpty, // slice
		"E": neverEmpty, // time.Time — the measured defect
		"F": neverEmpty, // a named struct in the same package
		"G": neverEmpty, // [4]byte: an array kind, but never len 0
	}
	if len(got) != len(want) {
		t.Fatalf("COULD NOT CHECK: scanner saw %d tagged fields, want %d (%v)", len(got), len(want), got)
	}
	for name, w := range want {
		if got[name] != w {
			t.Errorf("planted field %s: verdict %d, want %d — the gate above is only as good as this",
				name, got[name], w)
		}
	}
	if _, ok := got["D"]; ok {
		t.Errorf("field D has no `,omitempty` and must not be counted; the tag parser is substring-matching")
	}
}
