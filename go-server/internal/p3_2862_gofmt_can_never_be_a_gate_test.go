// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package internal

// FINISH.md P3-2862 -- `gofmt -l` CAN NEVER BE A GATE IN THIS REPOSITORY,
// AND THIS IS WHERE SOMEBODY ABOUT TO WIRE ONE FINDS OUT.
//
// Measured: `gofmt -l ./internal/` returns 917 paths, and `gofmt -d` on any
// one of them shows EVERY LINE REPLACED WITH NO CONTENT CHANGE. The files
// are CRLF and gofmt's output is LF, permanently. Nothing is wrong with the
// source.
//
// WHY THIS IS A TEST AND NOT A COMMENT IN A GATE THAT DOES NOT EXIST. The
// row's point is about the FUTURE: a lane adding a `gofmt -l` check finds it
// red on day one over its whole subject, and the two ways that usually ends
// are both bad -- a baseline file absorbing 900 entries, which
// `check-ledger-citations.mjs`'s own header argues at length is how a gate
// learns to lie, or the check being deleted as noise along with whatever
// real finding it would have caught. Writing it down costs nothing and makes
// that a decision instead of a discovery.
//
// NOT PROPOSING THE MASS CONVERSION. 897 files of pure line-ending churn
// across six concurrent lanes is a merge hazard far larger than the problem.

import (
	"bytes"
	"go/format"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestGoSourceLineEndingsAreMixed records the state of the tree after P0-690.
//
// P3-2862 was written before P0-690 added `.gitattributes` (`* text=auto eol=lf`).
// On a pre-P0-690 Windows working tree (~68% CRLF), `gofmt -l` flags ~70% of
// the tree on line endings alone; on a fresh clone or `git archive` export
// honouring `.gitattributes`, the Go tree checks out uniformly LF (0% CRLF).
// What must never happen in either checkout shape is a single `.go` file with
// mixed CRLF and bare LF terminators, or a half-converted checkout (10%..39%).
func TestGoSourceLineEndingsAreMixed(t *testing.T) {
	t.Parallel()

	var total, crlf, mixed int
	var mixedFiles []string
	err := filepath.Walk(".", func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			if info.Name() == "testdata" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") {
			return nil
		}
		b, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		total++
		hasCRLF := bytes.Contains(b, []byte("\r\n"))
		if hasCRLF {
			crlf++
			stripped := bytes.ReplaceAll(b, []byte("\r\n"), nil)
			if bytes.Contains(stripped, []byte("\n")) {
				mixed++
				if len(mixedFiles) < 5 {
					mixedFiles = append(mixedFiles, path)
				}
			}
		}
		return nil
	})
	if err != nil {
		// COULD NOT CHECK. A walk that failed measured nothing, and reporting
		// that as a clean tree is the vacuous pass this file is about.
		t.Fatalf("COULD NOT CHECK: walking internal/: %v", err)
	}
	if total < 500 {
		t.Fatalf("COULD NOT CHECK: only %d .go files found under internal/ --"+
			" the walk did not reach the tree this test is about", total)
	}

	pct := 100 * crlf / total
	t.Logf("internal/: %d .go files, %d carry CRLF (%d%%), %d mixed-EOL", total, crlf, pct, mixed)

	if mixed > 0 {
		t.Fatalf("%d .go file(s) mix CRLF and LF terminators (e.g. %v)", mixed, mixedFiles)
	}
	// Uniform LF (<= 1% CRLF from P0-690 .gitattributes) and the legacy
	// pre-P0-690 Windows checkout (40%..90% CRLF) are both expected; fail on
	// an unexpected half-converted middle band or 100% CRLF.
	if crlf == total {
		t.Fatalf("The tree is uniformly CRLF (%d files); .gitattributes eol=lf is not taking effect.", total)
	}
	if pct > 1 && (pct < 40 || pct > 90) {
		t.Fatalf("CRLF share moved to %d%% (%d of %d) — a half-converted checkout.", pct, crlf, total)
	}
}

// TestGofmtDisagreementIsLineEndingsOnly verifies that any CRLF `.go` files
// checked out on disk differ from `gofmt` by line endings only (and on a
// uniformly LF checkout / `git archive` export under P0-690 `.gitattributes`,
// verifies that `formatGo` still parses the sample cleanly).
func TestGofmtDisagreementIsLineEndingsOnly(t *testing.T) {
	t.Parallel()

	const sample = 40
	var checkedCRLF, checkedLF int
	err := filepath.Walk(".", func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			if info.Name() == "testdata" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") {
			return nil
		}
		b, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		if !bytes.Contains(b, []byte("\r\n")) {
			if checkedLF < sample {
				checkedLF++
				if _, fmtErr := formatGo(b); fmtErr != nil {
					t.Fatalf("COULD NOT CHECK: %s does not parse: %v", path, fmtErr)
				}
			}
			return nil
		}
		if checkedCRLF >= sample {
			return nil
		}
		checkedCRLF++
		lf := bytes.ReplaceAll(b, []byte("\r\n"), []byte("\n"))
		formatted, fmtErr := formatGo(lf)
		if fmtErr != nil {
			t.Fatalf("COULD NOT CHECK: %s does not parse: %v", path, fmtErr)
		}
		if !bytes.Equal(formatted, lf) {
			t.Errorf("%s differs from gofmt by MORE than its line endings.\n"+
				"That is a real formatting defect hiding inside the CRLF diff\n"+
				"P3-2862 describes.", path)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: walking internal/: %v", err)
	}
	if checkedCRLF == 0 && checkedLF == 0 {
		t.Fatal("COULD NOT CHECK: no .go file was examined, so this test measured nothing")
	}
	if checkedCRLF == 0 {
		t.Logf("uniform LF checkout (P0-690 .gitattributes): %d LF file(s) parsed cleanly with go/format", checkedLF)
		return
	}
	t.Logf("%d CRLF file(s) checked; gofmt disagrees with all of them about"+
		" line endings and about nothing else", checkedCRLF)
}

// formatGo is `gofmt` as a library call, so this test needs no binary on
// PATH and no subprocess. `go/format.Source` is what the gofmt command
// itself calls.
func formatGo(src []byte) ([]byte, error) {
	return format.Source(src)
}
