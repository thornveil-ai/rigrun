// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// audit_corpus_test.go - P0-42.
//
// The defect these tests exist to catch is not a wrong number, it is a number
// computed over the wrong SET. MeasureAuditCoverage was correct about the file
// it measured and silently omitted 98.1% of the audit records on disk, because
// nothing had ever asked it to look at the rotated archives sitting beside the
// log. A test that only checks arithmetic on one file cannot see that.
//
// So every test here is about the corpus BOUNDARY: which files are in, which
// are out, and whether the totals still add up when the set changes.

package security

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security/auditrecord"
)

// writeCorpus lays out an active log plus archives named the way rotateLocked
// names them, and returns the active log's path.
func writeCorpus(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0600); err != nil {
			t.Fatalf("writing %s: %v", name, err)
		}
	}
	return filepath.Join(dir, "audit.log")
}

// unmarked builds n records with no integrity marker.
func unmarked(n int, tag string) string {
	var b strings.Builder
	for i := 0; i < n; i++ {
		b.WriteString("2026-01-01 00:00:00|session|" + tag + "|event\n")
	}
	return b.String()
}

// TestMeasureAuditCorpusCountsRotatedArchives is the regression test for the
// whole item: if MeasureAuditCorpus ever measures only the active log again,
// Total collapses to 3 and this fails.
func TestMeasureAuditCorpusCountsRotatedArchives(t *testing.T) {
	logPath := writeCorpus(t, map[string]string{
		"audit.log":                 unmarked(3, "active"),
		"audit_20260204_022728.log": unmarked(5, "arch1"),
		"audit_20260816_231309.log": unmarked(7, "arch2"),
	})

	var p *AuditProtector
	corpus, err := p.MeasureAuditCorpus(logPath)
	if err != nil {
		t.Fatalf("MeasureAuditCorpus: %v", err)
	}

	if len(corpus.Archives) != 2 {
		t.Errorf("expected 2 rotated archives, got %d", len(corpus.Archives))
	}
	if corpus.Active.Total != 3 {
		t.Errorf("active log total = %d, want 3", corpus.Active.Total)
	}
	if corpus.Total != 15 {
		t.Errorf("corpus total = %d, want 15 (3 active + 5 + 7). A total equal to the active log's alone means the archives were not counted.", corpus.Total)
	}
	if corpus.Unsigned != 15 {
		t.Errorf("corpus unsigned = %d, want 15", corpus.Unsigned)
	}
	// The invariant that makes the percentages meaningful.
	if got := corpus.ChainLinked + corpus.LegacySigned + corpus.Unsigned; got != corpus.Total {
		t.Errorf("buckets sum to %d but Total is %d", got, corpus.Total)
	}
}

// TestCorpusCoverageIsWorseThanActiveLogCoverage pins the relationship the
// ledger row is about: reporting only the active log flatters the number.
//
// Asserted as a relationship rather than a literal percentage so it keeps
// meaning something as the fixture changes.
func TestCorpusCoverageIsWorseThanActiveLogCoverage(t *testing.T) {
	// Built from the real suffix constant rather than a hand-typed " SIG=".
	// The first draft of this test typed the marker by hand, got the separator
	// wrong, and measured 0% coverage on a line it believed was marked -- a
	// fixture that silently disagrees with the parser proves nothing.
	marked := "2026-01-01 00:00:00|session|active|event" + auditrecord.LegacySignatureSuffix + "deadbeef\n"
	logPath := writeCorpus(t, map[string]string{
		"audit.log":                 marked + unmarked(1, "active"),
		"audit_20260204_022728.log": unmarked(98, "arch1"),
	})

	var p *AuditProtector
	corpus, err := p.MeasureAuditCorpus(logPath)
	if err != nil {
		t.Fatalf("MeasureAuditCorpus: %v", err)
	}

	if corpus.Active.MarkedPercent() <= corpus.MarkedPercent() {
		t.Fatalf("active-log coverage (%.2f%%) should exceed corpus coverage (%.2f%%) when the archives are unmarked; if these are equal the archives are being ignored",
			corpus.Active.MarkedPercent(), corpus.MarkedPercent())
	}

	// And the Statement must SAY which surface it covers, or a reader cannot
	// tell the two numbers apart -- the entire point of keeping them separate.
	joined := strings.Join(corpus.Statement(), " ")
	for _, want := range []string{"rotated archive", "the corpus"} {
		if !strings.Contains(joined, want) {
			t.Errorf("corpus Statement() does not mention %q, so it does not name its own scope:\n%s", want, joined)
		}
	}
}

// TestDiscoverRotatedAuditLogsIgnoresUnrelatedFiles keeps the corpus boundary
// honest in the other direction. Counting a backup, a key file or another
// product's log as audit evidence would inflate Total with records that are not
// audit records at all.
func TestDiscoverRotatedAuditLogsIgnoresUnrelatedFiles(t *testing.T) {
	logPath := writeCorpus(t, map[string]string{
		"audit.log":                 unmarked(1, "active"),
		"audit_20260204_022728.log": unmarked(1, "real archive"),
		"audit_chain.json":          "{}",
		"audit_witness.txt":         "witness",
		"audit.log.bak":             unmarked(1, "backup"),
		"audit_notatimestamp.log":   unmarked(1, "not an archive"),
		"other.log":                 unmarked(1, "unrelated"),
	})

	found, err := DiscoverRotatedAuditLogs(logPath)
	if err != nil {
		t.Fatalf("DiscoverRotatedAuditLogs: %v", err)
	}
	if len(found) != 1 {
		t.Fatalf("expected exactly 1 archive, got %d: %v", len(found), found)
	}
	if filepath.Base(found[0]) != "audit_20260204_022728.log" {
		t.Errorf("discovered the wrong file: %s", found[0])
	}
}

// TestDiscoverRotatedAuditLogsReturnsOldestFirst matters because the per-file
// slice is how a reviewer locates WHEN coverage began across the corpus, and an
// arbitrary order makes that unreadable.
func TestDiscoverRotatedAuditLogsReturnsOldestFirst(t *testing.T) {
	logPath := writeCorpus(t, map[string]string{
		"audit.log":                 unmarked(1, "active"),
		"audit_20260816_231309.log": unmarked(1, "newest"),
		"audit_20260204_022728.log": unmarked(1, "oldest"),
		"audit_20260307_155332.log": unmarked(1, "middle"),
	})

	found, err := DiscoverRotatedAuditLogs(logPath)
	if err != nil {
		t.Fatalf("DiscoverRotatedAuditLogs: %v", err)
	}
	want := []string{"audit_20260204_022728.log", "audit_20260307_155332.log", "audit_20260816_231309.log"}
	if len(found) != len(want) {
		t.Fatalf("got %d archives, want %d: %v", len(found), len(want), found)
	}
	for i := range want {
		if filepath.Base(found[i]) != want[i] {
			t.Errorf("position %d: got %s, want %s", i, filepath.Base(found[i]), want[i])
		}
	}
}

// TestMeasureAuditCorpusOnALogWithNoArchives is the ordinary case for a fresh
// install, and must not report an error or a zero corpus.
func TestMeasureAuditCorpusOnALogWithNoArchives(t *testing.T) {
	logPath := writeCorpus(t, map[string]string{"audit.log": unmarked(4, "active")})

	var p *AuditProtector
	corpus, err := p.MeasureAuditCorpus(logPath)
	if err != nil {
		t.Fatalf("MeasureAuditCorpus: %v", err)
	}
	if len(corpus.Archives) != 0 {
		t.Errorf("expected no archives, got %d", len(corpus.Archives))
	}
	if corpus.Total != 4 {
		t.Errorf("corpus total = %d, want 4", corpus.Total)
	}
}
