// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"fmt"
	"io/fs"
	"os"
	gopath "path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"
)

// An existing repository as the starting workspace.
//
// Everything else in this package assumes the project begins empty, which is
// true exactly once per project and false for every hour of work after that. A
// build that can only produce a new package is a demo; a build that can change
// code someone already has is a tool.
//
// The baseline is the bottom layer of the workspace: the repository as it is on
// disk, overlaid by whatever the tasks write. That one arrangement gets most of
// the way there, because every gate in this package already operates on a
// workspace rather than on the filesystem — the compiler sees the real project,
// the tests run against the real project, and a task that changes one function
// is judged alongside the code that calls it.
//
// What it must not do is let a run write outside what it was asked to change.
// The repository is the user's, most of it has nothing to do with this goal, and
// a model that rewrites an unrelated file has destroyed work nobody was
// tracking. So repository files are protected exactly like earlier tasks' files,
// and a task may write only the paths the plan assigned it.

// BaselineLimits bounds what is read into memory.
//
// A repository is not a package. Reading one without limits turns a build into
// an out-of-memory crash on the first monorepo, and truncating one silently
// turns it into a build that reasons about half a project while believing it has
// all of it — so what is left out is recorded and reported, never dropped
// quietly.
type BaselineLimits struct {
	// MaxFileBytes skips any single file larger than this. Generated bundles,
	// checked-in binaries and lockfiles are all far past anything a model can
	// use, and one of them can outweigh the entire rest of the tree.
	MaxFileBytes int64
	// MaxTotalBytes stops the load once this much has been read.
	MaxTotalBytes int64
	// SkipDirs are directory names skipped wherever they appear.
	SkipDirs map[string]bool
}

// DefaultBaselineLimits are tuned for a source tree, not an artifact tree.
//
// P0-140: the skip list grew after a measurement on this repository. Loading
// C:\rigrun read 1534 files, exhausted the total budget inside
// go-server/internal/auth, and stopped — so every TypeScript file in the project
// was ABSENT from the baseline, and an architect asked to fix
// `isRetryableStatus` (which lives in four .ts files) invented a Go path in the
// only tree it had been shown. Of the ~5,800 files the old list let through,
// ~5,500 were build output: ten variants of `.next-*`, `out-qa`,
// `storybook-static`, `dist-electron`. None of it is source, all of it was
// competing with source for the same budget.
func DefaultBaselineLimits() BaselineLimits {
	return BaselineLimits{
		MaxFileBytes:  256 << 10,
		MaxTotalBytes: 24 << 20,
		SkipDirs: map[string]bool{
			".git": true, ".hg": true, ".svn": true,
			"node_modules": true, "vendor": true, "target": true,
			"dist": true, "build": true, "out": true, ".next": true,
			".venv": true, "venv": true, "__pycache__": true,
			".idea": true, ".vscode": true, ".gradle": true,
			// Build and tool output, by convention across ecosystems.
			"out-qa": true, "storybook-static": true, "dist-electron": true,
			"coverage": true, ".coverage": true, ".nyc_output": true,
			".turbo": true, ".cache": true, ".parcel-cache": true,
			".pytest_cache": true, ".mypy_cache": true, ".tox": true,
			".dart_tool": true, ".terraform": true, ".svelte-kit": true,
			".nuxt": true, ".angular": true, ".docusaurus": true,
			"DerivedData": true, "Pods": true,
		},
	}
}

// skippedDirPrefixes are directory-name PREFIXES that never hold source.
//
// One entry, and it is load-bearing: Next.js writes its output to `.next`, and a
// project that builds several configurations ends up with `.next-e2e`,
// `.next-s7`, `.next-reachability` and so on. This repository had ten of them,
// ~5,500 files, all generated. An exact-name skip list catches one.
var skippedDirPrefixes = []string{".next"}

// skipDir reports whether a directory name is output rather than source.
func skipDir(name string, limits BaselineLimits) bool {
	if limits.SkipDirs[name] {
		return true
	}
	for _, prefix := range skippedDirPrefixes {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}

// Baseline is a repository read into memory.
type Baseline struct {
	// Root is the absolute path the files were read from.
	Root string `json:"root"`
	// Files are the repository's contents, keyed by forward-slash relative path.
	Files []GeneratedFile `json:"files"`
	// Omitted records what was left out and why, one line each. Surfaced rather
	// than swallowed: a build that cannot see a file will reason as though it
	// does not exist, and the user is the only one who can tell whether that
	// matters.
	Omitted []string `json:"omitted,omitempty"`
	// Truncated is true when the total budget stopped the load. Everything past
	// that point is missing, and nothing downstream may treat the file list as
	// the whole repository.
	Truncated bool `json:"truncated,omitempty"`
	// Paths is EVERY file this walk saw, whether or not its contents were read.
	//
	// P0-140. Files is budgeted; existence is not. A path that never reached
	// Files — too large, not text, or past the total budget — used to be
	// invisible, and the architect was then told a listing was "incomplete" with
	// no way to find out what was missing. It filled the gap by guessing, named
	// a file that does not exist, and disclosed the guess in its notes.
	//
	// Recording existence separately costs about fifty bytes per file and is the
	// difference between "I could not read that file" and "that file does not
	// exist" — two answers a planner must never confuse. Sorted, forward slashes.
	Paths []string `json:"paths,omitempty"`

	byPath  map[string]string
	hasPath map[string]bool
}

// LoadBaseline reads a repository into memory under the given limits.
func LoadBaseline(root string, limits BaselineLimits) (*Baseline, error) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, fmt.Errorf("resolve %s: %w", root, err)
	}
	info, err := os.Stat(abs)
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", abs, err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("%s is not a directory", abs)
	}
	if limits.MaxFileBytes <= 0 {
		limits.MaxFileBytes = DefaultBaselineLimits().MaxFileBytes
	}
	if limits.MaxTotalBytes <= 0 {
		limits.MaxTotalBytes = DefaultBaselineLimits().MaxTotalBytes
	}
	if limits.SkipDirs == nil {
		limits.SkipDirs = DefaultBaselineLimits().SkipDirs
	}

	b := &Baseline{Root: abs, byPath: map[string]string{}, hasPath: map[string]bool{}}
	var total int64
	var pastBudget int

	err = filepath.WalkDir(abs, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			// One unreadable directory must not abort the load: a permissions
			// quirk somewhere in the tree is not a reason to refuse the repo.
			b.Omitted = append(b.Omitted, fmt.Sprintf("%s: %v", p, walkErr))
			if d != nil && d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			if p != abs && skipDir(d.Name(), limits) {
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			// Symlinks are skipped rather than followed. Following one can leave
			// the tree entirely, and writing back through it would put a change
			// somewhere the user never pointed us at.
			return nil
		}

		rel, rerr := filepath.Rel(abs, p)
		if rerr != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)

		// Existence is recorded FIRST and unconditionally. Everything below can
		// decline to read this file; none of it may make the file disappear.
		b.Paths = append(b.Paths, rel)
		b.hasPath[rel] = true

		fi, serr := d.Info()
		if serr != nil {
			return nil
		}
		if fi.Size() > limits.MaxFileBytes {
			b.Omitted = append(b.Omitted, fmt.Sprintf("%s: %d bytes, over the per-file limit", rel, fi.Size()))
			return nil
		}
		if total+fi.Size() > limits.MaxTotalBytes {
			// Reading stops; WALKING DOES NOT.
			//
			// This used to `return fs.SkipAll`, which ended the walk entirely —
			// so on this repository the load stopped inside
			// go-server/internal/auth and the whole desktop tree ceased to exist
			// as far as anything downstream could tell. The content budget is a
			// memory limit; it is not a reason to stop knowing what is there.
			b.Truncated = true
			pastBudget++
			return nil
		}

		data, rderr := os.ReadFile(p)
		if rderr != nil {
			b.Omitted = append(b.Omitted, fmt.Sprintf("%s: %v", rel, rderr))
			return nil
		}
		if !isTextFile(data) {
			b.Omitted = append(b.Omitted, rel+": not text")
			return nil
		}

		total += fi.Size()
		content := string(data)
		b.Files = append(b.Files, GeneratedFile{
			Path:    rel,
			Content: content,
			Lines:   strings.Count(content, "\n") + 1,
		})
		b.byPath[rel] = content
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("walk %s: %w", abs, err)
	}

	sort.Slice(b.Files, func(i, j int) bool { return b.Files[i].Path < b.Files[j].Path })
	sort.Strings(b.Paths)
	if pastBudget > 0 {
		// One line, not one per file. The point is the count and the fact that
		// the paths survived: "I know these exist and did not read them" is a
		// different sentence from "these do not exist", and only the second one
		// justifies inventing a path.
		b.Omitted = append(b.Omitted, fmt.Sprintf(
			"%d file(s) were listed but not read: the %d-byte total budget was exhausted",
			pastBudget, limits.MaxTotalBytes))
	}
	return b, nil
}

// isTextFile reports whether data looks like source rather than a binary.
//
// A NUL byte anywhere in the head, or invalid UTF-8, is enough. Both are
// conservative in the direction that matters: including a binary wastes the
// budget and feeds a model noise, while excluding an odd text file costs it
// context that is recorded in Omitted.
func isTextFile(data []byte) bool {
	if len(data) == 0 {
		return true
	}
	head := data
	if len(head) > 8000 {
		head = head[:8000]
	}
	for _, c := range head {
		if c == 0 {
			return false
		}
	}
	return utf8.Valid(head)
}

// Has reports whether the repository CONTAINS this path.
//
// Existence, not readability. It answers from the complete path index rather
// than from the loaded contents, because a file skipped for size is still a file
// that exists, and telling a planner otherwise is how it decides to create one.
func (b *Baseline) Has(rel string) bool {
	if b == nil {
		return false
	}
	rel = SafeRelPath(rel)
	if b.hasPath != nil && b.hasPath[rel] {
		return true
	}
	_, ok := b.byPath[rel]
	return ok
}

// Changed returns the subset of files whose content differs from the repository.
//
// A task's output is whole files, and with a baseline most of a rewritten file
// is usually identical to what was already there. Reporting the unchanged ones
// as work would make every result look enormous and bury the actual edit.
func (b *Baseline) Changed(files []GeneratedFile) []GeneratedFile {
	if b == nil {
		return files
	}
	var out []GeneratedFile
	for _, f := range files {
		rel := SafeRelPath(f.Path)
		if was, ok := b.byPath[rel]; ok && was == f.Content {
			continue
		}
		out = append(out, f)
	}
	return out
}

// ProtectedRepoPaths returns repository files no task in this plan may write.
//
// Everything the plan did NOT assign. The repository is the user's and almost
// none of it has anything to do with the goal, so a coder that decides to fix an
// unrelated file has destroyed work that no task result is tracking and no
// review will look at.
//
// Assigned paths are deliberately absent: changing them is the entire point, and
// protecting them would leave an existing-repo build unable to edit anything.
func ProtectedRepoPaths(b *Baseline, plan Plan) map[string]string {
	out := map[string]string{}
	if b == nil {
		return out
	}
	assigned := map[string]bool{}
	for _, t := range plan.Tasks {
		for _, f := range t.Files {
			if rel := SafeRelPath(f); rel != "" {
				assigned[rel] = true
			}
		}
		// A task's implied test files are assigned to it just as surely as its
		// implementation files, even though the architect never lists them —
		// the coder prompt names them outright ("Tests for this task go in these
		// files and nowhere else"), and RunPlan already records them in
		// assignedTo so no OTHER task may take them.
		//
		// P2-2. Without this the repository's OWN test files were the one thing
		// a repository build could not touch. Measured on a three-file edit
		// against a real repo: the task was told to write
		// internal/mathx/add_test.go, wrote it, and the run answered
		//
		//	discarded 1 write(s) to another task's files
		//	internal/mathx/add_test.go belongs to task the repository
		//
		// then compiled the tree without it and reported the task VERIFIED. The
		// task's new test was gone and its badge was green — which is precisely
		// the shape of failure this package keeps finding. It only bites on an
		// EXISTING project, because a greenfield build has no test file there to
		// protect, so every greenfield run looked fine.
		for _, t2 := range ImpliedTestPaths(t.Files) {
			assigned[t2] = true
		}
	}
	for _, f := range b.Files {
		if !assigned[f.Path] {
			out[f.Path] = "the repository"
		}
	}
	return out
}

// repoMapPathBudget bounds the COMPLETE path index.
//
// Deliberately much larger than the declaration budget, and deliberately spent
// first. Paths are what stop a planner inventing one, and they are cheap: this
// repository's 1,500-odd source paths cost about 78 KB, where its contents are
// tens of megabytes. A monorepo past this cap still gets told the exact count it
// is missing and which directories they were in, so "incomplete" stays bounded
// and navigable instead of being a shrug.
const repoMapPathBudget = 240000

// RepoMap renders the repository for the architect: EVERY path, and then as many
// declarations as the budget allows.
//
// P0-140 — WHY THE ORDER CHANGED.
//
// This used to walk the loaded files once, emitting a path and its declarations
// together until a 60,000-character budget ran out. Measured on this repository:
// it emitted 194 files out of 1,534 loaded — and 1,534 was itself all the loader
// had managed before ITS budget stopped it, part-way through
// go-server/internal/auth. The architect therefore saw about three percent of
// the project, all of it Go, and none of the desktop app. Asked to fix
// `isRetryableStatus` — a TypeScript function in four files it had never been
// shown — it wrote:
//
//	notes: "The repository listing is incomplete; the target file is assumed to
//	        be go-server/internal/backend/retry.go"
//
// That file does not exist. It disclosed the guess, which is the only reason the
// failure was recoverable, but a plan naming a nonexistent file passes review by
// looking specific.
//
// So paths come first and completely, from Baseline.Paths, which records every
// file the walk saw whether or not its contents were read. Declarations are the
// budgeted half, because they are the expensive half, and an absent declaration
// costs the architect detail while an absent path costs it the truth.
func RepoMap(b *Baseline, budget int) string {
	return RepoMapForGoal(b, budget, "")
}

// RepoMapForGoal is RepoMap with the declarations the goal is ABOUT hoisted to
// the front of the budgeted half.
//
// P0-140(a), SECOND MEASUREMENT. Listing every path fixed the truth of the map
// and did not, on its own, fix the guess. Measured on this repository after the
// path index landed: 5,298 paths, listing complete, truncated=false — and
// `isRetryableStatus` still absent from the whole 164KB map, because
// declarations are emitted in walk order and 60,000 characters of Go run out
// long before rigrun-desktop/packages/network/src/retry.ts. The architect could
// no longer INVENT go-server/internal/backend/retry.go, because
// ValidatePlanForRepo refuses a path the repository does not have; it also
// could not FIND either file that declares the function. A wrong-but-EXISTING
// path passes validation by looking real, which is the same defect one step
// further along.
//
// So the goal chooses what the budget is spent on. Names written as code in the
// goal -- compound identifiers, the same filter candidateNames applies for the
// validator -- are looked up in the repository's own declaration index, and the
// files declaring them are emitted first. Everything else follows in walk order
// exactly as before. This reorders a budget; it does not shrink one, and it
// hides nothing that was not already being dropped.
//
// goal may be empty, which is the greenfield and test case, and renders exactly
// what RepoMap always did.
func RepoMapForGoal(b *Baseline, budget int, goal string) string {
	if b == nil {
		return ""
	}
	paths := b.Paths
	if len(paths) == 0 {
		// A baseline built before the path index existed, or one assembled by
		// hand in a test. Fall back to what was loaded rather than rendering an
		// empty repository.
		for _, f := range b.Files {
			paths = append(paths, f.Path)
		}
	}
	if len(paths) == 0 {
		return ""
	}
	if budget <= 0 {
		budget = 60000
	}

	var out strings.Builder
	fmt.Fprintf(&out, "THE REPOSITORY AS IT IS NOW — %d files.\n\n", len(paths))
	out.WriteString("EVERY PATH IN THIS REPOSITORY. A path that is not in this list DOES NOT\n" +
		"EXIST; do not assign one. A path that is here but has no declarations below\n" +
		"exists all the same — the declarations are budgeted, the listing is not.\n\n")

	var pathBytes int
	var omittedPaths []string
	assets := map[string]int{}
	for _, p := range paths {
		if ext, isAsset := assetExtension(p); isAsset {
			// Summarised rather than listed. This repository carries 3,150 PNG
			// screenshots — three fifths of every path in it — and no plan will
			// ever assign one to a coder. They are counted so the listing stays
			// honest about the total, and their names are not spent.
			assets[ext]++
			continue
		}
		line := "  " + p + "\n"
		if pathBytes+len(line) > repoMapPathBudget {
			omittedPaths = append(omittedPaths, p)
			continue
		}
		pathBytes += len(line)
		out.WriteString(line)
	}
	if len(assets) > 0 {
		fmt.Fprintf(&out, "\nPlus %s — binary assets, listed by count because no task edits one.\n",
			describeAssets(assets))
	}
	if len(omittedPaths) > 0 {
		fmt.Fprintf(&out, "\n%d further paths did not fit, under these directories: %s.\n"+
			"THIS LISTING IS INCOMPLETE. Say so in notes rather than assuming a path.\n",
			len(omittedPaths), strings.Join(topDirs(omittedPaths, 12), ", "))
	}

	out.WriteString("\nDECLARATIONS, for as many files as fit:\n\n")
	declStart := out.Len()
	var skipped int
	for _, f := range declarationOrder(b, goal) {
		decls := fileDeclarations(f)
		if decls == "" {
			continue
		}
		entry := "  " + f.Path + "\n" + decls
		if out.Len()-declStart+len(entry) > budget {
			skipped++
			continue
		}
		out.WriteString(entry)
	}
	if skipped > 0 {
		fmt.Fprintf(&out, "\nDeclarations for %d further files were omitted for size. Those files exist;\n"+
			"they are in the listing above.\n", skipped)
	}
	if b.Truncated {
		out.WriteString("\nSome files were listed but not read, so they have no declarations here.\n" +
			"They still exist and may still be assigned.\n")
	}
	return out.String()
}

// topDirs names the leading directories of a set of paths, most common first.
//
// "4,000 paths did not fit" is a shrug; "4,000 paths, under rigrun-desktop/ and
// packages/" tells the architect exactly which half of the project it is blind
// to and lets it say so.
func topDirs(paths []string, max int) []string {
	counts := map[string]int{}
	for _, p := range paths {
		dir := p
		if i := strings.Index(p, "/"); i > 0 {
			dir = p[:i] + "/"
		}
		counts[dir]++
	}
	dirs := make([]string, 0, len(counts))
	for d := range counts {
		dirs = append(dirs, d)
	}
	sort.Slice(dirs, func(i, j int) bool {
		if counts[dirs[i]] != counts[dirs[j]] {
			return counts[dirs[i]] > counts[dirs[j]]
		}
		return dirs[i] < dirs[j]
	})
	if len(dirs) > max {
		dirs = dirs[:max]
	}
	return dirs
}

// fileDeclarations renders a source file's declarations, indented, or "" when
// the file holds nothing this can read.
//
// Go goes through PublicAPI, which strips function bodies properly. Everything
// else goes through declarationLines, a line-oriented reader added for P0-140:
// the repository whose architect invented a Go path has four TypeScript files
// declaring the function it was asked to change, and a map that can only render
// Go declarations shows a TypeScript project as a list of bare filenames.
func fileDeclarations(f GeneratedFile) string {
	if !strings.HasSuffix(f.Path, ".go") {
		return declarationLines(f)
	}
	api := PublicAPI([]GeneratedFile{f})
	if api == "" {
		return ""
	}
	// PublicAPI prefixes the path as a comment; the map has already stated it.
	//
	// Import blocks are dropped whole. Skipping only the "import (" line leaves
	// the quoted paths and the closing paren behind as loose fragments, which
	// read as declarations, are not, and spend a budget that has to cover a
	// whole repository.
	var kept []string
	inImports := false
	for _, line := range strings.Split(api, "\n") {
		t := strings.TrimSpace(line)
		switch {
		case inImports:
			if t == ")" {
				inImports = false
			}
			continue
		case strings.HasPrefix(t, "import ("):
			inImports = true
			continue
		case t == "" || strings.HasPrefix(t, "// "+f.Path) || strings.HasPrefix(t, "import "):
			continue
		}
		kept = append(kept, "    "+t)
	}
	if len(kept) == 0 {
		return ""
	}
	return strings.Join(kept, "\n") + "\n"
}

// declarationLines reads top-level declarations out of a non-Go source file.
//
// P0-140. Deliberately line-oriented and deliberately crude: this is a naming
// index, not a parser. It answers exactly one question — "which file declares
// this name?" — which is the question the architect was unable to answer when it
// invented `go-server/internal/backend/retry.go` for a function declared in
// `packages/network/src/retry.ts`.
//
// Only declarations at low indentation are kept (module level and one nesting
// level, which covers class members), because a name declared inside a function
// body is not something a planner can target.
//
// Wrong in the safe direction. A missed declaration costs the architect one line
// of context; a hallucinated one would put a name in front of it that the file
// does not have, which is the failure this exists to stop — so every line here
// is a VERBATIM slice of the file, never a reconstruction.
func declarationLines(f GeneratedFile) string {
	pattern, ok := declPatternFor(f.Path)
	if !ok {
		return ""
	}
	var kept []string
	for _, raw := range strings.Split(f.Content, "\n") {
		line := strings.TrimRight(raw, " \t\r")
		indent := len(line) - len(strings.TrimLeft(line, " \t"))
		if indent > 4 {
			continue
		}
		t := strings.TrimSpace(line)
		if t == "" || !pattern.MatchString(t) {
			continue
		}
		// Signatures can be long; the name and its parameters are what matter.
		if len(t) > 160 {
			t = t[:160] + "…"
		}
		kept = append(kept, "    "+t)
		if len(kept) >= 80 {
			// A file with more than eighty top-level declarations is a generated
			// bundle or a barrel export; the first eighty name it well enough.
			kept = append(kept, "    …")
			break
		}
	}
	if len(kept) == 0 {
		return ""
	}
	return strings.Join(kept, "\n") + "\n"
}

// Declaration patterns, one per language family. Anchored at the start of a
// trimmed line so a mention inside an expression is not mistaken for one.
var (
	declTSJS = regexp.MustCompile(`^(export\s+)?(default\s+)?(declare\s+)?(abstract\s+)?(async\s+)?` +
		`(function\*?|class|interface|type|enum|const|let|var)\s+[A-Za-z_$][\w$]*`)
	declPython = regexp.MustCompile(`^(async\s+)?(def|class)\s+[A-Za-z_]\w*`)
	declRust   = regexp.MustCompile(`^(pub(\([^)]*\))?\s+)?(unsafe\s+)?(async\s+)?` +
		`(fn|struct|enum|trait|impl|type|const|static|mod)\s+[A-Za-z_]\w*`)
	declDart = regexp.MustCompile(`^(abstract\s+)?(class|mixin|enum|extension|typedef)\s+[A-Za-z_]\w*`)
	declJava = regexp.MustCompile(`^(public|private|protected|internal|open|final|abstract|static|\s)*` +
		`(class|interface|enum|record|fun|void|[A-Za-z_][\w<>\[\].]*)\s+[A-Za-z_]\w*\s*[({]`)
	declShell = regexp.MustCompile(`^(function\s+)?[A-Za-z_][\w-]*\s*\(\)\s*\{`)
)

// declPatternFor picks a declaration pattern from a file extension.
//
// Extensions this does not know return ok=false and contribute nothing but their
// path — which is the correct outcome: a markdown file has no declarations, and
// guessing at a language's syntax from a name would put invented structure in
// front of the architect.
func declPatternFor(path string) (*regexp.Regexp, bool) {
	ext := strings.ToLower(gopath.Ext(path))
	switch ext {
	case ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs":
		return declTSJS, true
	case ".py":
		return declPython, true
	case ".rs":
		return declRust, true
	case ".dart":
		return declDart, true
	case ".java", ".kt", ".cs", ".swift":
		return declJava, true
	case ".sh", ".bash":
		return declShell, true
	}
	return nil, false
}

// assetBinaryExtensions are file types a task never edits.
//
// The list is short and errs toward LISTING. An unknown extension stays in the
// path index, because the cost of naming a file nobody wanted is one line, and
// the cost of hiding a file somebody needed is a plan that assumes it does not
// exist — which is the entire subject of P0-140. SVG is deliberately absent: it
// is text and people do edit it.
var assetBinaryExtensions = map[string]bool{
	".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".webp": true,
	".bmp": true, ".ico": true, ".icns": true, ".tiff": true, ".avif": true,
	".woff": true, ".woff2": true, ".ttf": true, ".otf": true, ".eot": true,
	".mp3": true, ".mp4": true, ".wav": true, ".ogg": true, ".webm": true, ".mov": true,
	".pdf": true, ".zip": true, ".gz": true, ".tar": true, ".7z": true, ".rar": true,
	".exe": true, ".dll": true, ".so": true, ".dylib": true, ".a": true, ".o": true,
	".bin": true, ".wasm": true, ".node": true, ".class": true, ".jar": true,
	".pyc": true, ".pak": true, ".db": true, ".sqlite": true, ".sqlite3": true,
	".pptx": true, ".docx": true, ".xlsx": true,
}

// assetExtension reports the lower-cased extension when a path is a binary asset.
func assetExtension(path string) (string, bool) {
	ext := strings.ToLower(gopath.Ext(path))
	return ext, assetBinaryExtensions[ext]
}

// describeAssets renders "3150 .png, 58 .pak, 20 .exe" for the summary line.
func describeAssets(counts map[string]int) string {
	exts := make([]string, 0, len(counts))
	for ext := range counts {
		exts = append(exts, ext)
	}
	sort.Slice(exts, func(i, j int) bool {
		if counts[exts[i]] != counts[exts[j]] {
			return counts[exts[i]] > counts[exts[j]]
		}
		return exts[i] < exts[j]
	})
	if len(exts) > 8 {
		exts = exts[:8]
	}
	parts := make([]string, 0, len(exts))
	for _, ext := range exts {
		parts = append(parts, fmt.Sprintf("%d %s", counts[ext], ext))
	}
	return strings.Join(parts, ", ")
}

// declarationOrder puts the files the goal is about first, then the rest in
// walk order.
//
// P0-140(a). The declaration budget is spent from the front, and walk order
// puts go-server/ at the front of this repository, so a goal about a TypeScript
// function in rigrun-desktop/ got a map with 60,000 characters of Go
// declarations and none of the function it named.
//
// The lookup is the validator's own index -- symbols() and candidateNames(),
// in planrepo.go -- deliberately, so the map shows the architect the files the
// validator will later hold it to. Two implementations of "where does this name
// live" would let the map recommend a file the validator then argues with.
//
// An empty goal, or a goal naming nothing the repository declares, returns the
// files unchanged. This is a reordering and never a filter: every file that fit
// before still fits, and the map's own "declarations for N further files were
// omitted" line still tells the truth about what did not.
func declarationOrder(b *Baseline, goal string) []GeneratedFile {
	if b == nil {
		return nil
	}
	if strings.TrimSpace(goal) == "" || len(b.Files) < 2 {
		return b.Files
	}

	index := b.symbols()
	wanted := map[string]bool{}
	for _, name := range candidateNames(goal) {
		for _, path := range index.byName[name] {
			wanted[path] = true
		}
	}
	if len(wanted) == 0 {
		return b.Files
	}

	ordered := make([]GeneratedFile, 0, len(b.Files))
	for _, f := range b.Files {
		if wanted[f.Path] {
			ordered = append(ordered, f)
		}
	}
	for _, f := range b.Files {
		if !wanted[f.Path] {
			ordered = append(ordered, f)
		}
	}
	return ordered
}
