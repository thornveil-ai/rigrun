// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-322 — COUNT WITH AN INSTRUMENT THAT SEES THE WHOLE SUBJECT
// ---------------------------------------------------------------------------
//
// `about:blank` is RFC 7807's "this problem has no additional semantics": the
// status code is the whole machine-readable meaning. This product has named
// URNs (urn:rigrun:error:...) for errors a client can act on, so every
// about:blank is a place where the client is told only a number.
//
// 49B measured 103 BY HAND. The instrument the brief suggested --
// `grep -c '"about:blank"' internal/server/*.go` -- sees 36, because a flat
// glob cannot see a subpackage. So the figure everyone quoted came from an
// instrument blind to two thirds of its own subject, which is P0-284's class
// applied to a count.
//
// MEASURED HERE, 2026-09-14, and this is the gate's first output, so it is a
// claim about the GATE before it is a claim about the code:
//
//	flat glob   internal/server/*.go              36
//	recursive   internal/server/... (production) 103
//
//	internal/server              36
//	internal/server/sandboxapi   22
//	internal/server/authapi      15
//	internal/server/projects     10
//	internal/server/folders       8
//	internal/server/skillsapi     4
//	internal/server/connectors    4
//	internal/server/imagegenapi   3
//	internal/server/memoryprofile 1
//
// The recursive total reproduces 49B's hand count exactly, which is the
// strongest evidence available that the walker is measuring what the human
// measured and not something adjacent.
//
// THE GATE'S DIRECTION IS DOWN, and it is deliberately NOT red on progress.
// A gate that goes red when the number improves is a gate people learn to
// ignore -- that is P3-215, and this effort has two of them already. So:
// above the ceiling fails, below it logs and asks for the ceiling to be
// lowered, and an instrument that cannot see its subject exits "could not
// check" rather than clean.
// ---------------------------------------------------------------------------

// aboutBlankCeiling is the measured count, not a budget with slack in it.
//
// Raising this number is a decision, not a fix. A new endpoint that needs to
// tell a client something actionable gets a urn:rigrun:error:... type; one
// that genuinely has nothing to add beyond its status code does not need a
// type at all, and about:blank is what that looks like on the wire.
const aboutBlankCeiling = 103

// aboutBlankMinPackages guards the instrument rather than the code.
//
// The whole row is that a flat glob under-reported by 67. If a future edit
// narrows this walk back to one directory, the count collapses to 36, the gate
// goes green, and nobody learns anything. Below this, the result is "could not
// check".
const aboutBlankMinPackages = 5

// countAboutBlank counts occurrences in CODE, not in prose.
//
// P3-488's lesson, applied before it can bite: the data-dir regex it replaced
// scored "1 of 5 real offenders plus 1 match that is a COMMENT", and a census
// that counts the paragraph explaining a defect alongside the defect is the
// same instrument failure in a different shape. Measured today the two agree
// exactly -- 103 either way, zero occurrences in comments -- so this costs
// nothing now and stops the first comment that quotes the literal from being
// filed as a regression.
//
// It strips whole-line comments only, which is the syntax it NAMES. A trailing
// comment on a line that also contains the literal still counts, and that is
// the honest limit of this matcher rather than a hidden one.
func countAboutBlank(src string) int {
	n := 0
	for _, line := range strings.Split(src, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		n += strings.Count(line, `"about:blank"`)
	}
	return n
}

func TestP0322AboutBlankCensusIsGatedAndCountsTheWholeSubject(t *testing.T) {
	root := "." // internal/server
	perDir := map[string]int{}
	total := 0
	filesScanned := 0

	err := filepath.Walk(root, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if info.IsDir() {
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		src, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		filesScanned++
		n := countAboutBlank(string(src))
		if n > 0 {
			perDir[filepath.ToSlash(filepath.Dir(path))] += n
			total += n
		}
		return nil
	})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: walking %s: %v", root, err)
	}

	// Exit 2 territory: the instrument, not the code.
	if filesScanned == 0 {
		t.Fatalf("COULD NOT CHECK: the walk read 0 production .go files under %s. "+
			"Nothing was measured; do not read this as a clean census.", root)
	}
	if len(perDir) < aboutBlankMinPackages {
		dirs := make([]string, 0, len(perDir))
		for d := range perDir {
			dirs = append(dirs, d)
		}
		sort.Strings(dirs)
		t.Fatalf("COULD NOT CHECK: the census found about:blank in only %d director(ies) (%v) "+
			"across %d files. The whole of P0-322 is that a flat glob saw 36 of 103 by looking at "+
			"one directory; a walk that has narrowed the same way reports a low number for the same "+
			"wrong reason.", len(perDir), dirs, filesScanned)
	}

	dirs := make([]string, 0, len(perDir))
	for d := range perDir {
		dirs = append(dirs, d)
	}
	sort.Slice(dirs, func(i, j int) bool {
		if perDir[dirs[i]] != perDir[dirs[j]] {
			return perDir[dirs[i]] > perDir[dirs[j]]
		}
		return dirs[i] < dirs[j]
	})
	var breakdown strings.Builder
	for _, d := range dirs {
		breakdown.WriteString("\n  ")
		breakdown.WriteString(d)
		breakdown.WriteString("  ")
		breakdown.WriteString(strings.Repeat(" ", max(0, 30-len(d))))
		breakdown.WriteString(strconv.Itoa(perDir[d]))
	}

	switch {
	case total > aboutBlankCeiling:
		t.Errorf("about:blank census is %d, above the ceiling of %d (%d new).%s\n\n"+
			"An about:blank problem tells a client its status code and nothing else. If the new "+
			"error is something a client can act on -- retry, re-auth, pick a different model, free "+
			"space -- give it a urn:rigrun:error:... type so the renderer can key off it. If it "+
			"genuinely has nothing to add, raise this ceiling deliberately and say why.",
			total, aboutBlankCeiling, total-aboutBlankCeiling, breakdown.String())
	case total < aboutBlankCeiling:
		t.Logf("about:blank census is %d, BELOW the ceiling of %d. Lower aboutBlankCeiling to %d "+
			"so the ratchet holds.%s", total, aboutBlankCeiling, total, breakdown.String())
	default:
		t.Logf("about:blank census is %d across %d packages and %d production files.%s",
			total, len(perDir), filesScanned, breakdown.String())
	}
}

// TestP0322TheFlatGlobUnderReports is the row's finding, kept executable.
//
// It measures both instruments against the same tree and fails if they ever
// agree -- because agreement would mean either the subpackages have lost all
// their problems (worth knowing) or the walk has stopped seeing them (worth
// knowing more).
func TestP0322TheFlatGlobUnderReports(t *testing.T) {
	flat := 0
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		src, readErr := os.ReadFile(e.Name())
		if readErr != nil {
			t.Fatalf("COULD NOT CHECK: %v", readErr)
		}
		flat += countAboutBlank(string(src))
	}

	recursive := 0
	walkErr := filepath.Walk(".", func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		src, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		recursive += countAboutBlank(string(src))
		return nil
	})
	if walkErr != nil {
		t.Fatalf("COULD NOT CHECK: %v", walkErr)
	}

	if recursive <= flat {
		t.Errorf("the recursive census (%d) is not larger than the flat one (%d).\n"+
			"Either every subpackage problem has become typed -- in which case delete this test and "+
			"say so -- or the walk has stopped descending, in which case the census above is "+
			"measuring one directory and reporting it as the whole subject.", recursive, flat)
	}
	t.Logf("MEASURED: flat glob %d, recursive %d, blind spot %d.", flat, recursive, recursive-flat)
}
