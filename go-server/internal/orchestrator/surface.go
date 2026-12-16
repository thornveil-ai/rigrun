// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	gopath "path"
	"regexp"
	"sort"
	"strings"
)

// The surface gate: a builder must not widen a module's public API unasked.
//
// THE CASE THAT PRODUCED THIS. The loop was pointed at a real QA finding — a
// 20x20px tap target in ConversationItem.tsx — and fixed it end to end: plan,
// coder, tsc, blind spec test written and passed, verifier 4/4, breaker, UI
// advocate approve, project suite green. It was merge-quality work except for
// one line nobody asked for:
//
//	export default ConversationItem;
//
// Unrequested, unused, and redundant — both call sites import it by name. The
// coder said out loud why it was there: "added the required default export".
// Required by whom? By the BLIND SPEC AUTHOR, whose habit is to write
// `import Thing from './thing'`, whose import then does not resolve, and whose
// failure arrives at the coder as a fact to be fixed. So a test's import STYLE
// silently rewrote a module's public API, and the loop manufactured exactly the
// built-but-never-joined defect the rest of this ledger exists to remove. An
// orphan detector now fails CI on precisely this shape
// (rigrun-desktop/scripts/orphan-check.mjs), so the loop would be producing
// diffs that cannot merge.
//
// WHY A GATE AND NOT A PROMPT LINE. Both prompts were fixed too — the tester is
// told to import only what the surface shows, the coder is told never to add an
// export to make somebody else's import work. Neither is checkable. The whole
// value of this product is that a person can point it at a goal and trust the
// diff; a builder that quietly widens public API is a builder you have to read
// line by line, which is most of that value gone. So the property is measured.
//
// WHAT IT DELIBERATELY DOES NOT FLAG. Every export in a file the task CREATED,
// unless it is a second door to a room that already has one. A new module's
// exports are its deliverable, and a gate that argued with them would fail
// almost every greenfield task while catching nothing. The narrow claim this
// makes is:
//
//	a public name that is new in this diff, that no criterion asked for, and
//	that nothing outside its own file uses.
//
// A TEST IS NOT A CONSUMER. Copied deliberately from orphan-check.mjs, which
// says the same thing for the same reason: internal/auth had TOTP verification
// with a passing suite and no caller in the login path. Counting the blind spec
// file as a consumer here would be worse than useless — it is the exact file
// whose import created the export.

// Export is one publicly reachable name a source file declares.
type Export struct {
	// Path is the file that declares it.
	Path string `json:"path"`
	// Name is the identifier an importer writes. "default" is the ES module
	// default binding, which has no name of its own — and which is therefore
	// never something a criterion can be read as having asked for.
	Name string `json:"name"`
	// Decl is the declaration line verbatim, so an objection can quote the code
	// instead of describing it.
	Decl string `json:"decl"`
	// Aliases names the export this one duplicates, when it does.
	//
	// An `export default ConversationItem` next to an `export function
	// ConversationItem` is the sharpest case in the class: it adds no
	// capability at all, only a second spelling, and a second spelling is a
	// second thing to keep working.
	Aliases string `json:"aliases,omitempty"`
}

// String renders one finding the way it is quoted back to the coder.
func (e Export) String() string {
	s := e.Path + "  " + strings.TrimSpace(e.Decl)
	if e.Aliases != "" {
		s += "   (a second way in — " + e.Aliases + " is already exported by name)"
	}
	return s
}

var (
	// A declaration that exports the name it introduces.
	tsExportDeclNameRe = regexp.MustCompile(
		`^\s*export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)`)
	// An `export default …`, in any of its forms.
	tsExportDefaultRe = regexp.MustCompile(`^\s*export\s+default\s+(.*)$`)
	// An `export { a, b as c }` — the names after `as` are what importers write.
	tsExportListRe = regexp.MustCompile(`^\s*export\s*\{([^}]*)\}`)
	// An `export * from './x'` re-exports everything, which is maximal widening.
	tsExportStarRe = regexp.MustCompile(`^\s*export\s*\*`)
	// A default import: `import Thing from './x'`, with or without a brace list.
	tsDefaultImportRe = regexp.MustCompile(
		`(?m)^\s*import\s+(?:type\s+)?[A-Za-z_$][\w$]*\s*(?:,\s*(?:\{[^}]*\}|\*\s+as\s+[A-Za-z_$][\w$]*))?\s+from\s+['"]([^'"]+)['"]`)
	// Any module specifier, for deciding whether a file refers to this module.
	tsFromRe = regexp.MustCompile(`(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]`)
	// A brace list naming the default binding: `{ default }`, `{ default as X }`.
	tsDefaultBindingRe = regexp.MustCompile(`\{[^}]*\bdefault\b[^}]*\}`)
	// Reaching for `.default` off a dynamic import or a require.
	tsDefaultMemberRe = regexp.MustCompile(`\.default\b`)

	// A top-level Go function or method whose name is exported.
	goExportFuncRe = regexp.MustCompile(`^func\s+(?:\(\s*\w+\s+\*?(\w+)\s*\)\s*)?([A-Z]\w*)\s*[\(\[]`)
	// A top-level single type/const/var declaration.
	goExportDeclRe = regexp.MustCompile(`^(?:type|const|var)\s+([A-Z]\w*)\b`)
	// The opening line of a grouped declaration: `type (`, `const (`, `var (`.
	goGroupOpenRe = regexp.MustCompile(`^(?:type|const|var)\s*\($`)
	// A member of a grouped declaration.
	goGroupMemberRe = regexp.MustCompile(`^\s+([A-Z]\w*)\b`)
)

// exportsOf lists the public names one file declares.
//
// Text scanning rather than a parser, for the reason every other analysis in
// this package gives: this runs on model output that may not compile, where
// go/parser or the TypeScript compiler API returns nothing at all and the gate
// silently has no opinion — which is the failure mode, not a safe default.
func exportsOf(path, content string) []Export {
	switch {
	case isGoPath(path):
		return goExports(path, content)
	case isTypeScriptPath(path):
		return tsExports(path, content)
	}
	return nil
}

func tsExports(path, content string) []Export {
	var out []Export
	named := map[string]bool{}

	for _, line := range strings.Split(content, "\n") {
		if m := tsExportDeclNameRe.FindStringSubmatch(line); m != nil {
			named[m[1]] = true
			out = append(out, Export{Path: path, Name: m[1], Decl: line})
			continue
		}
		if m := tsExportListRe.FindStringSubmatch(line); m != nil {
			for _, part := range strings.Split(m[1], ",") {
				name := strings.TrimSpace(part)
				if i := strings.Index(strings.ToLower(name), " as "); i >= 0 {
					name = name[i+4:]
				}
				name = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(name), "type "))
				if name == "" {
					continue
				}
				named[name] = true
				out = append(out, Export{Path: path, Name: name, Decl: line})
			}
			continue
		}
		if tsExportStarRe.MatchString(line) {
			out = append(out, Export{Path: path, Name: "*", Decl: line})
			continue
		}
		if m := tsExportDefaultRe.FindStringSubmatch(line); m != nil {
			out = append(out, Export{Path: path, Name: "default", Decl: line,
				Aliases: defaultAliasOf(m[1])})
		}
	}

	// Resolved in a second pass: an `export default Foo` may appear above the
	// `export function Foo` it duplicates, and a one-pass version would call the
	// commonest arrangement in React files not-a-duplicate.
	for i := range out {
		if out[i].Name == "default" && out[i].Aliases != "" && !named[out[i].Aliases] {
			out[i].Aliases = ""
		}
	}
	return out
}

// defaultAliasOf returns the name an `export default` merely re-spells.
//
// Only the bare-identifier and named-declaration forms. An `export default {…}`
// or `export default () => …` introduces something genuinely new, whatever else
// may be wrong with it, and calling those duplicates would be a lie.
func defaultAliasOf(rest string) string {
	rest = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(rest), ";"))
	for _, kw := range []string{"async function ", "function ", "class "} {
		if !strings.HasPrefix(rest, kw) {
			continue
		}
		rest = strings.TrimSpace(strings.TrimPrefix(rest, kw))
		rest = strings.TrimSpace(strings.TrimPrefix(rest, "*"))
		if i := strings.IndexAny(rest, "(<{ "); i >= 0 {
			rest = rest[:i]
		}
		return identOrEmpty(rest)
	}
	return identOrEmpty(rest)
}

var bareIdentRe = regexp.MustCompile(`^[A-Za-z_$][\w$]*$`)

func identOrEmpty(s string) string {
	if bareIdentRe.MatchString(s) {
		return s
	}
	return ""
}

func goExports(path, content string) []Export {
	var out []Export
	inGroup := false
	for _, line := range strings.Split(content, "\n") {
		if inGroup {
			if strings.HasPrefix(line, ")") {
				inGroup = false
				continue
			}
			if m := goGroupMemberRe.FindStringSubmatch(line); m != nil {
				out = append(out, Export{Path: path, Name: m[1], Decl: strings.TrimSpace(line)})
			}
			continue
		}
		if goGroupOpenRe.MatchString(strings.TrimRight(line, " \t")) {
			inGroup = true
			continue
		}
		if m := goExportFuncRe.FindStringSubmatch(line); m != nil {
			name := m[2]
			if m[1] != "" {
				// A method is reachable only through its receiver, so it is
				// named that way — "Store.Add", not a free-floating "Add".
				name = m[1] + "." + name
			}
			out = append(out, Export{Path: path, Name: name, Decl: line})
			continue
		}
		if m := goExportDeclRe.FindStringSubmatch(line); m != nil {
			out = append(out, Export{Path: path, Name: m[1], Decl: line})
		}
	}
	return out
}

// SurfaceWidening reports public names a task's diff added that nothing asked
// for and nothing uses.
//
// before is the world as it stood when the task started; world is the world
// now; owned names the paths this task wrote. Returning nothing is the ordinary
// answer and the one almost every task gives.
func SurfaceWidening(task Task, before, world []GeneratedFile, owned map[string]bool) []Export {
	prev := make(map[string]string, len(before))
	for _, f := range before {
		prev[SafeRelPath(f.Path)] = f.Content
	}

	var added []Export
	for _, f := range world {
		rel := SafeRelPath(f.Path)
		if rel == "" || !owned[rel] || isTestFilePath(rel) {
			continue
		}
		now := exportsOf(rel, f.Content)
		was, existed := prev[rel]
		if !existed {
			// A file this task created. Its exports ARE the deliverable and
			// arguing with them would fail nearly every greenfield task — with
			// the one exception that is not a capability at all: a second
			// spelling of something the same file already exports.
			for _, e := range now {
				if e.Aliases != "" {
					added = append(added, e)
				}
			}
			continue
		}
		had := map[string]bool{}
		for _, e := range exportsOf(rel, was) {
			had[e.Name] = true
		}
		for _, e := range now {
			if !had[e.Name] {
				added = append(added, e)
			}
		}
	}
	if len(added) == 0 {
		return nil
	}

	asked := askedForText(task)
	var out []Export
	for _, e := range added {
		if surfaceWasAskedFor(asked, e) || surfaceIsConsumed(e, world) {
			continue
		}
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Path != out[j].Path {
			return out[i].Path < out[j].Path
		}
		return out[i].Name < out[j].Name
	})
	return out
}

// askedForText is everything the task said about itself, lowercased.
func askedForText(task Task) string {
	var b strings.Builder
	b.WriteString(task.Title)
	b.WriteString("\n")
	b.WriteString(task.Detail)
	b.WriteString("\n")
	for _, c := range task.Criteria {
		b.WriteString(c.Text)
		b.WriteString("\n")
	}
	b.WriteString(strings.Join(task.Provides, "\n"))
	b.WriteString("\n")
	b.WriteString(strings.Join(task.Files, "\n"))
	return strings.ToLower(b.String())
}

// surfaceWasAskedFor reports whether the task named this export.
//
// A default export has no name to look for, so the only thing that can ask for
// one is the words "default export" — which is exactly right. Nobody writes an
// acceptance criterion about a default export by accident, and the diff this
// gate was written for had no criterion about one at all.
func surfaceWasAskedFor(asked string, e Export) bool {
	if e.Name == "default" {
		return strings.Contains(asked, "default export")
	}
	name := strings.ToLower(e.Name)
	if i := strings.LastIndex(name, "."); i >= 0 {
		// A method: the task naming either the receiver or the method is enough.
		return containsWord(asked, name[:i]) || containsWord(asked, name[i+1:])
	}
	return containsWord(asked, name)
}

// containsWord reports whether s contains word with no identifier character on
// either side, so "add" does not match "address".
func containsWord(s, word string) bool {
	if word == "" {
		return false
	}
	for i := 0; i <= len(s)-len(word); {
		j := strings.Index(s[i:], word)
		if j < 0 {
			return false
		}
		j += i
		before := byte(' ')
		if j > 0 {
			before = s[j-1]
		}
		after := byte(' ')
		if j+len(word) < len(s) {
			after = s[j+len(word)]
		}
		if !isIdentByte(before) && !isIdentByte(after) {
			return true
		}
		i = j + 1
	}
	return false
}

func isIdentByte(c byte) bool {
	return c == '_' || c == '$' ||
		(c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
}

// surfaceIsConsumed reports whether anything in the project actually uses this
// export.
//
// Deliberately generous — a mention of the identifier anywhere outside the
// declaring file counts. The bias is toward "somebody uses it", because a false
// positive here withholds a verdict from work that is fine, while the class this
// is aimed at (a name with no user at all) is unaffected by the generosity.
//
// Test files are NOT consumers. That is the whole point: the export in the case
// this was written for existed because a spec file imported it.
func surfaceIsConsumed(e Export, world []GeneratedFile) bool {
	declaring := SafeRelPath(e.Path)
	stem := moduleStem(declaring)

	for _, f := range world {
		rel := SafeRelPath(f.Path)
		if rel == declaring || rel == "" || isTestFilePath(rel) {
			continue
		}
		if e.Name == "default" {
			if importsDefaultFrom(f.Content, stem) {
				return true
			}
			continue
		}
		if e.Name == "*" {
			return true
		}
		name := e.Name
		if i := strings.LastIndex(name, "."); i >= 0 {
			name = name[i+1:]
		}
		if containsWord(f.Content, name) {
			return true
		}
	}
	return false
}

// moduleStem is the basename an import specifier would end with.
func moduleStem(rel string) string {
	base := gopath.Base(rel)
	return strings.TrimSuffix(base, gopath.Ext(base))
}

// importsDefaultFrom reports whether src takes the default binding of a module
// whose specifier ends in stem.
//
// Three forms count, and all three appear in real code: a default import, a
// re-export naming `default`, and a dynamic import reaching for `.default`.
// Recognising fewer than all three would report a consumed export as an orphan.
func importsDefaultFrom(src, stem string) bool {
	if stem == "" {
		return false
	}
	refersToModule := false
	for _, m := range tsFromRe.FindAllStringSubmatch(src, -1) {
		if moduleStem(m[1]) == stem {
			refersToModule = true
			break
		}
	}
	if !refersToModule {
		return false
	}
	for _, m := range tsDefaultImportRe.FindAllStringSubmatch(src, -1) {
		if moduleStem(m[1]) == stem {
			return true
		}
	}
	// An `export { default as X } from './stem'`, an `export { default } from …`,
	// or an `(await import('./stem')).default`.
	//
	// Matched as bindings rather than as the word "default", which was the first
	// version and was useless: half the files in a real front end contain
	// `defaultValue` or `defaultChecked`, so every default export in the
	// repository read as consumed and the gate found nothing.
	return tsDefaultBindingRe.MatchString(src) || tsDefaultMemberRe.MatchString(src)
}

// SurfaceObjection is what the coder is handed when its diff widens the API.
//
// Written as an instruction with the tension resolved, not as a complaint. The
// coder that produced the case this exists for was not being careless: it was
// obeying a failing import, and telling it only "remove the export" leaves it
// choosing between two failures. So the objection says which side gives way.
func SurfaceObjection(exports []Export) string {
	var b strings.Builder
	b.WriteString("YOUR DIFF ADDS PUBLIC API THIS TASK DID NOT ASK FOR.\n\n")
	b.WriteString("These names are new in your change, no acceptance criterion mentions them,\n")
	b.WriteString("and nothing in the project uses them:\n\n")
	for _, e := range exports {
		b.WriteString("  " + e.String() + "\n")
	}
	b.WriteString("\nRemove them and re-emit the file(s) complete. Everything else in your change stays.\n")
	b.WriteString("\nIF A TEST IS WHAT NEEDS THE EXTRA EXPORT, THE TEST IS WRONG. A test that cannot\n")
	b.WriteString("import a module the way that module is written is a broken test, not a missing\n")
	b.WriteString("export — do not change the module to fit somebody else's import. Say so in one\n")
	b.WriteString("line after the code and leave the surface alone.\n")
	return b.String()
}

// describeSurface renders the surface delta for the interface adjudicator.
//
// Two lists, not one. "Added and asked for" is the ordinary case and the
// reviewer needs to see it to judge the change at all; "added and unasked" is
// the finding. Collapsing them would make every new component look suspicious
// and the distinction would stop carrying information.
func describeSurface(task Task, before, world []GeneratedFile, owned map[string]bool) string {
	prev := make(map[string]string, len(before))
	for _, f := range before {
		prev[SafeRelPath(f.Path)] = f.Content
	}
	asked := askedForText(task)

	var wanted, unasked []string
	for _, f := range world {
		rel := SafeRelPath(f.Path)
		if rel == "" || !owned[rel] || isTestFilePath(rel) {
			continue
		}
		had := map[string]bool{}
		for _, e := range exportsOf(rel, prev[rel]) {
			had[e.Name] = true
		}
		for _, e := range exportsOf(rel, f.Content) {
			if had[e.Name] {
				continue
			}
			line := "  " + e.String()
			if surfaceWasAskedFor(asked, e) || surfaceIsConsumed(e, world) {
				wanted = append(wanted, line)
				continue
			}
			unasked = append(unasked, line)
		}
	}
	if len(wanted) == 0 && len(unasked) == 0 {
		return "This change adds no new public API — every name it touches was already reachable."
	}

	var b strings.Builder
	if len(wanted) > 0 {
		sort.Strings(wanted)
		b.WriteString("Public API this change adds, which the task asked for or something already uses:\n")
		b.WriteString(strings.Join(wanted, "\n"))
		b.WriteString("\n")
	}
	if len(unasked) > 0 {
		sort.Strings(unasked)
		if b.Len() > 0 {
			b.WriteString("\n")
		}
		b.WriteString("Public API this change adds that NO CRITERION ASKED FOR and NOTHING USES:\n")
		b.WriteString(strings.Join(unasked, "\n"))
		b.WriteString("\n")
	}
	return strings.TrimRight(b.String(), "\n")
}
