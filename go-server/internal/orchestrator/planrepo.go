// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"fmt"
	"regexp"
	"sort"
	"strings"
)

// Plans that name files a repository does not have.
//
// P0-140, and it is a DOGFOOD RESULT: the real orchestrator, run against
// C:/rigrun with a local architect, was asked to fix `isRetryableStatus` and
// produced a genuine plan in eighty seconds — goal restatement, four acceptance
// criteria, and a `warnings` field that criticised its own plan. It also said:
//
//	notes: "The repository listing is incomplete; the target file is assumed to
//	        be go-server/internal/backend/retry.go"
//	files: ["go-server/internal/backend/retry.go"]
//
// That file does not exist. `isRetryableStatus` lives in four TypeScript files.
// It got the path and the language wrong, and a coder acting on that plan edits
// or creates a phantom while the real function sits untouched.
//
// The listing WAS incomplete — RepoMap showed 194 of 5,278 files, all Go — and
// baseline.go fixes that half. This file fixes the other half, because the two
// failures are different and only one of them is about context:
//
//	an incomplete listing is a reason to SAY SO. It is never a licence to guess,
//	and a guess that is disclosed in prose still reaches the coder as a path.
//
// Everything here is arithmetic against the repository's own index. Nothing asks
// a model, and nothing runs on a greenfield build, where every file is new by
// definition and none of these questions has an answer.

// ValidatePlanForRepo checks a plan against the repository it will change.
//
// nil baseline means greenfield: every path is new, so there is nothing to
// check and this returns nil.
//
// Refusals, in the order they are worth reading:
//
//  1. A path in files[] that the repository does not have and creates[] does
//     not claim. Either it exists and the path is wrong, or it is new and the
//     plan has to say so.
//  2. A path in creates[] that the repository already has. A modification
//     labelled as a creation, which tells the coder to write the file from
//     scratch and silently discards whatever was in it.
//  3. A task that creates every file it touches while the repository ALREADY
//     DECLARES a name the task is about. This is the measured failure exactly:
//     a new Go file proposed for a function that exists in four TypeScript
//     ones. Reported with the real locations, so the correction pass has
//     somewhere to go.
//
// Errors are phrased as instructions rather than complaints, because the
// architect's correction pass gets them verbatim.
func ValidatePlanForRepo(p Plan, b *Baseline) error {
	if b == nil {
		return nil
	}

	index := b.symbols()
	for _, t := range p.Tasks {
		id := strings.TrimSpace(t.ID)
		declaredNew := map[string]bool{}
		for _, f := range t.Creates {
			rel := SafeRelPath(f)
			if rel == "" {
				continue
			}
			declaredNew[rel] = true
			if b.Has(rel) {
				return fmt.Errorf(
					"task %q lists %s under \"creates\", but that file already exists in the repository — "+
						"remove it from \"creates\" if the task is changing it, because a task told to create "+
						"an existing file rewrites it from scratch and discards whatever was there",
					id, rel)
			}
		}

		var assigned, missing int
		for _, f := range t.Files {
			rel := SafeRelPath(f)
			if rel == "" {
				continue
			}
			assigned++
			if b.Has(rel) {
				continue
			}
			missing++
			if !declaredNew[rel] {
				return fmt.Errorf(
					"task %q assigns %s, which does not exist in this repository — "+
						"use a real path from the listing, or add it to that task's \"creates\" list "+
						"if the task is meant to add a new file",
					id, rel)
			}
		}

		// Every file new AND the repository already knows the name the task is
		// about. Checked last because it is the subtlest of the three: the plan
		// can be internally consistent, honestly declared, and still aimed at a
		// file that should never have been created.
		if assigned > 0 && missing == assigned {
			if sym, where := index.knownSymbolIn(taskText(t)); sym != "" {
				return fmt.Errorf(
					"task %q creates every file it touches, but %s already exists in this repository — "+
						"it is declared in %s. Assign the file that has it rather than adding another one",
					id, sym, strings.Join(where, ", "))
			}
		}
	}
	return nil
}

// taskText is everything a task says about itself, for symbol matching.
func taskText(t Task) string {
	var b strings.Builder
	b.WriteString(t.Title)
	b.WriteByte('\n')
	b.WriteString(t.Detail)
	for _, c := range t.Criteria {
		b.WriteByte('\n')
		b.WriteString(c.Text)
	}
	for _, prov := range t.Provides {
		b.WriteByte('\n')
		b.WriteString(prov)
	}
	return b.String()
}

// symbolIndex maps a declared name to the files that declare it.
type symbolIndex struct {
	byName map[string][]string
}

// maxDeclaringFiles bounds how widely a name may be declared and still count as
// identifying a place.
//
// A name declared in twenty files is a convention — `Config`, `New`, `Options` —
// and pointing a task at "the file that has it" would be meaningless. A name
// declared in one to four files is a specific thing that lives somewhere
// specific, which is what `isRetryableStatus` was.
const maxDeclaringFiles = 4

// symbols builds the name index, once per baseline.
//
// Regex-based and shallow on purpose. It answers one question — which files
// declare this name — and is never used to describe a file's contents, so a
// missed declaration costs a check and a spurious one costs a refusal the
// correction pass can argue with. Both are cheaper than a phantom file.
func (b *Baseline) symbols() symbolIndex {
	idx := symbolIndex{byName: map[string][]string{}}
	if b == nil {
		return idx
	}
	for _, f := range b.Files {
		re, ok := symbolPatternFor(f.Path)
		if !ok {
			continue
		}
		seen := map[string]bool{}
		for _, m := range re.FindAllStringSubmatch(f.Content, -1) {
			name := m[len(m)-1]
			if !isIdentifyingName(name) || seen[name] {
				continue
			}
			seen[name] = true
			idx.byName[name] = append(idx.byName[name], f.Path)
		}
	}
	return idx
}

// knownSymbolIn returns the first name in text that the repository declares in
// a small enough number of places to point at, and where those places are.
func (i symbolIndex) knownSymbolIn(text string) (string, []string) {
	var best string
	var bestWhere []string
	for _, name := range candidateNames(text) {
		where := i.byName[name]
		if len(where) == 0 || len(where) > maxDeclaringFiles {
			continue
		}
		// Prefer the most specifically located name: one file beats four.
		if best == "" || len(where) < len(bestWhere) {
			best, bestWhere = name, where
		}
	}
	if best == "" {
		return "", nil
	}
	out := append([]string(nil), bestWhere...)
	sort.Strings(out)
	return best, out
}

// identifierRe finds bare identifiers in prose.
var identifierRe = regexp.MustCompile(`[A-Za-z_][A-Za-z0-9_]{4,}`)

// candidateNames pulls the identifiers out of a task's own words.
//
// Only compound names survive: camelCase, PascalCase or snake_case, six
// characters or more. That filter is the whole reason this check is usable —
// `isRetryableStatus` passes and every ordinary English word in a task
// description ("retryable", "returns", "status") does not, so the index is only
// ever consulted about names a person deliberately wrote as code.
func candidateNames(text string) []string {
	seen := map[string]bool{}
	var out []string
	for _, name := range identifierRe.FindAllString(text, -1) {
		if !isIdentifyingName(name) || seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, name)
	}
	return out
}

// isIdentifyingName reports whether a name is compound enough to mean one thing.
func isIdentifyingName(name string) bool {
	if len(name) < 6 {
		return false
	}
	if strings.Contains(name, "_") {
		return true
	}
	var lower, upper bool
	for i, r := range name {
		switch {
		case r >= 'a' && r <= 'z':
			lower = true
		case r >= 'A' && r <= 'Z':
			// A leading capital alone is a sentence, not a name.
			if i > 0 {
				upper = true
			}
		}
	}
	return lower && upper
}

// Declaration patterns for the symbol index. Each captures the declared name in
// its LAST group, and each is anchored to the start of a line so a call is not
// mistaken for a declaration.
var (
	symGo = regexp.MustCompile(`(?m)^\s*(?:func\s+(?:\([^)]*\)\s*)?|type\s+|const\s+|var\s+)([A-Za-z_]\w*)`)
	symTS = regexp.MustCompile(`(?m)^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?` +
		`(?:function\*?|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)`)
	symPython = regexp.MustCompile(`(?m)^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)`)
	symRust   = regexp.MustCompile(`(?m)^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(?:async\s+)?` +
		`(?:fn|struct|enum|trait|type|const|static)\s+([A-Za-z_]\w*)`)
	symDart = regexp.MustCompile(`(?m)^\s*(?:abstract\s+)?(?:class|mixin|enum|extension|typedef)\s+([A-Za-z_]\w*)`)
)

func symbolPatternFor(path string) (*regexp.Regexp, bool) {
	switch {
	case strings.HasSuffix(path, ".go"):
		return symGo, true
	case hasAnySuffix(path, ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"):
		return symTS, true
	case strings.HasSuffix(path, ".py"):
		return symPython, true
	case strings.HasSuffix(path, ".rs"):
		return symRust, true
	case strings.HasSuffix(path, ".dart"):
		return symDart, true
	}
	return nil, false
}

func hasAnySuffix(s string, suffixes ...string) bool {
	for _, suffix := range suffixes {
		if strings.HasSuffix(s, suffix) {
			return true
		}
	}
	return false
}
