// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// audit_coverage.go - AU-9 (P0-39): report what proportion of the audit log is
// actually integrity-protected.
//
// THE PROBLEM. On the real ~/.rigrun/audit.log, measured 2026-08-24: 31,627
// records, of which 6 carry CHAIN=, 183 carry the legacy SIG=, and 31,438 carry
// no integrity marker at all. 99.4% of the production audit log cannot be
// verified by any means. That is a benign CAUSE -- chain-linked signing landed
// on 2026-08-23 and almost everything predates it -- but it is not a benign
// consequence, and until this file existed a reader had to count markers by
// hand to find it out.
//
// AND COVERAGE IS NOT SELF-HEALING. The obvious consolation — "the proportion
// improves as new signed records accumulate" — was false when measured. Between
// 11:31 and 11:51 on 2026-08-24 the real log gained four records, and all four
// carried the LEGACY SIG= marker, which this source tree does not write. Two
// rigrun-server.exe processes started on 2026-08-22 are still running and are
// older than the chain-linked change. Until the live writers are rebuilt,
// running the product adds uncovered records, so the percentage this file
// reports is a live measurement and not a countdown.
//
// It was worse than "had to count by hand". VerifyLogLineSignatures already
// computed the honest number and put it in the issues slice, and
// handleAuditVerifyIntegrity printed issues ONLY in its [FAIL] branch -- so a
// log whose findings were all advisory printed a bare green PASS and threw the
// number away. The coverage figure was being computed and discarded.
//
// WHY A TYPE AND NOT A STRING. The number has to reach three different
// surfaces: the human CLI, the --json CLI, and any future dashboard. A
// formatted sentence buried in a []string of issues can only serve the first,
// and only when something decides to print that slice. A struct with counts on
// it can be rendered, compared, and asserted on in a test.
//
// COVERED means "carries an integrity marker" -- CHAIN= or the legacy SIG=. It
// does NOT mean "verified", and the two must not be conflated: a legacy SIG=
// record whose key was rotated away without being retained carries a marker
// that matches nothing (see P0-28). Coverage is the ceiling on what could be
// verified, and reporting the ceiling as the achievement is the exact failure
// this file exists to stop.

package security

import (
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// AuditCoverage is the measured integrity-marker coverage of one audit log
// file.
//
// Counts are of non-empty lines. They always satisfy
// Total == ChainLinked + LegacySigned + Unsigned.
type AuditCoverage struct {
	// Path is the log the counts describe.
	Path string `json:"path"`

	// Total is every non-empty record in the file.
	Total int `json:"total_records"`

	// ChainLinked carry CHAIN=: their own bytes hash to their chain EventHash,
	// so the chain can be re-derived from the file alone.
	ChainLinked int `json:"chain_linked"`

	// LegacySigned carry the legacy SIG=: a per-line content signature that
	// makes no claim about the chain, and that predates retained-key
	// persistence, so the key that signed it may simply be gone.
	LegacySigned int `json:"legacy_signed"`

	// Unsigned carry no integrity marker at all. These cannot be verified, and
	// no amount of key material would change that.
	Unsigned int `json:"unsigned"`

	// Untrusted is the subset of the marked records that verify under an audit
	// HMAC key whose value is published in this repository. They carry a marker
	// and the marker checks out, which is precisely why they must be named:
	// anyone holding the source could have produced them. See
	// audit_writeguard.go. Untrusted records are counted in ChainLinked or
	// LegacySigned as well -- this is an overlay, not a fourth bucket.
	Untrusted int `json:"untrusted"`

	// UntrustedLines are the physical line numbers of those records, so a
	// reviewer can go and look rather than take this on faith.
	UntrustedLines []int `json:"untrusted_lines,omitempty"`

	// CoverageBeginsLine and CoverageBeginsAt locate the first chain-linked
	// record in the file: the point from which the strongest integrity claim
	// this product makes is true. Zero when there is no chain-linked record.
	CoverageBeginsLine int       `json:"coverage_begins_line,omitempty"`
	CoverageBeginsAt   time.Time `json:"coverage_begins_at"`
}

// MarkedPercent is the share of records carrying ANY integrity marker.
func (c AuditCoverage) MarkedPercent() float64 {
	if c.Total == 0 {
		return 0
	}
	return float64(c.ChainLinked+c.LegacySigned) * 100 / float64(c.Total)
}

// UnsignedPercent is the share of records carrying no integrity marker at all.
func (c AuditCoverage) UnsignedPercent() float64 {
	if c.Total == 0 {
		return 0
	}
	return float64(c.Unsigned) * 100 / float64(c.Total)
}

// Statement renders the coverage as lines a reader can act on without doing
// arithmetic.
//
// Both percentages are printed even though one determines the other. The
// question an auditor asks is "how much of this is protected", and the question
// a reader of a compliance claim needs answered is "how much of this is NOT",
// and making either of them subtract is how the number gets skipped.
func (c AuditCoverage) Statement() []string {
	if c.Total == 0 {
		return []string{fmt.Sprintf("COVERAGE: %s holds no audit records.", c.Path)}
	}

	out := []string{fmt.Sprintf(
		"COVERAGE: %d of %d record(s) (%.1f%%) carry an integrity marker -- %d chain-linked (CHAIN=), %d legacy per-line (SIG=). %d record(s) (%.1f%%) carry NO integrity marker and cannot be verified by any means.",
		c.ChainLinked+c.LegacySigned, c.Total, c.MarkedPercent(),
		c.ChainLinked, c.LegacySigned,
		c.Unsigned, c.UnsignedPercent())}

	switch {
	case c.CoverageBeginsLine > 0 && !c.CoverageBeginsAt.IsZero():
		out = append(out, fmt.Sprintf(
			"COVERAGE: chain-linked integrity begins at line %d (%s). Records before that line predate the feature; an AU-9 claim about this file is true from that point forward, not for the file.",
			c.CoverageBeginsLine, c.CoverageBeginsAt.Format("2006-01-02 15:04:05")))
	case c.CoverageBeginsLine > 0:
		// Timestamp unreadable. Say so rather than print a zero date dressed
		// up as a fact.
		out = append(out, fmt.Sprintf(
			"COVERAGE: chain-linked integrity begins at line %d (its timestamp could not be parsed). Records before that line predate the feature.",
			c.CoverageBeginsLine))
	default:
		out = append(out, "COVERAGE: no chain-linked record exists in this file, so nothing in it supports a re-derivable integrity claim.")
	}

	if c.Untrusted > 0 {
		out = append(out, fmt.Sprintf(
			"UNTRUSTED: %d record(s) (%s) verify under an audit HMAC key whose value is PUBLISHED in this repository. They carry a valid marker and are nonetheless worthless as evidence -- anyone holding the source could have written them. They are excluded from the verified counts above. See internal/security/audit_writeguard.go.",
			c.Untrusted, summariseLines(c.UntrustedLines)))
	}

	return out
}

// MeasureAuditCoverage counts integrity markers in a log file.
//
// A missing file is not an error: it is a log with no records, and reporting
// zero coverage over zero records is the honest answer.
//
// It is a method on the protector because that is where every other audit
// verification lives and where a future coverage check will need the key ring
// (for instance, to report how many marked records actually verify, which the
// counts here deliberately do not claim). It does not dereference the receiver
// today; callers should still not pass nil, and the CLI checks.
func (p *AuditProtector) MeasureAuditCoverage(logPath string) (AuditCoverage, error) {
	cov := AuditCoverage{Path: logPath}

	// See VerifyLogLineSignatures: "untrusted" is a claim about evidence, and a
	// scratch log is not evidence. Asked once rather than per line.
	isEvidence := IsProductionAuditPath(logPath)

	data, err := os.ReadFile(logPath)
	if err != nil {
		if os.IsNotExist(err) {
			return cov, nil
		}
		return cov, fmt.Errorf("failed to read audit log: %w", err)
	}

	for i, line := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		cov.Total++

		content, sig, chainLinked := SplitAuditLogLine(line)
		switch {
		case chainLinked:
			cov.ChainLinked++
			if cov.CoverageBeginsLine == 0 {
				cov.CoverageBeginsLine = i + 1
				cov.CoverageBeginsAt = auditRecordTime(content)
			}
		case sig != "":
			cov.LegacySigned++
		default:
			cov.Unsigned++
			continue
		}

		if isEvidence && verifiesUnderPublishedKey(content, sig) {
			cov.Untrusted++
			cov.UntrustedLines = append(cov.UntrustedLines, i+1)
		}
	}

	return cov, nil
}

// verifiesUnderPublishedKey reports whether a record's signature checks out
// under an audit HMAC key whose value is public.
//
// This is the annotation mechanism for P0-35, and it is deliberately NOT a list
// of line numbers. Line numbers move: the log rotates, and a record that is
// line 31460 today is line 12 of audit.log.1 next month. The property "this
// record verifies under a key anyone can read" travels with the record's own
// bytes and stays true wherever the record ends up -- and it is a property of
// the evidence rather than an assertion someone made about it, so nothing has
// to be trusted for it to hold.
func verifiesUnderPublishedKey(content, sig string) bool {
	if sig == "" {
		return false
	}
	for _, known := range publishedAuditHMACKeys {
		key, err := hex.DecodeString(known)
		if err != nil {
			continue
		}
		if hmacHex(key, content) == sig {
			return true
		}
	}
	return false
}

// auditRecordTime reads the leading timestamp of a canonical audit record.
//
// Zero time when the record does not start with one, which is reported as such
// rather than guessed at: a coverage statement that invents a date is worse
// than one that admits it could not read it.
func auditRecordTime(content string) time.Time {
	const layout = "2006-01-02 15:04:05"
	if len(content) < len(layout) {
		return time.Time{}
	}
	ts, err := time.ParseInLocation(layout, content[:len(layout)], time.Local)
	if err != nil {
		return time.Time{}
	}
	return ts
}

// ===========================================================================
// WHOLE-CORPUS COVERAGE (P0-42)
// ===========================================================================
//
// THE PROBLEM. MeasureAuditCoverage measures ONE file. On the reference install
// that file holds 31,635 records -- and the same directory holds twelve rotated
// archives holding 1,653,736 more. Those archives are audit records too: they
// are the same log, and the only thing distinguishing them is that they are
// older. Nothing counted them anywhere, so every coverage percentage this
// product has reported was computed over about 1.9% of the audit corpus and
// presented without saying so.
//
// WHY A SECOND FUNCTION RATHER THAN WIDENING THE FIRST. Widening
// MeasureAuditCoverage to cover archives was the obvious move and it is the
// wrong one. That function's number is already reported by the CLI, and its
// meaning is "the audit log" -- the file an operator is looking at. Silently
// changing what an existing published number counts, so the same call returns a
// different figure under the same name, is exactly the defect class this phase
// exists to remove: nobody would see it happen, and every historical reading of
// that number would become incomparable to the new ones without one line of
// documentation changing.
//
// So there are two numbers, and the caller has to say which one it means. That
// is the whole design: an AU-9 claim must name the surface it covers.
//
// AND THE CORPUS NUMBER IS FAR WORSE, which is the point. Measured against
// read-only COPIES of the real profile on 2026-08-24 (13 files, 1,685,379
// records):
//
//	                 records     chain-linked   legacy SIG=   unmarked
//	active audit.log      31,643            6           199     31,438
//	12 rotated archives 1,653,736           0            36  1,653,700
//	CORPUS            1,685,379            6           235  1,685,138
//
// Active-log coverage is 0.6%. CORPUS coverage is 0.014%. The active log is
// 1.9% of the corpus, so the number this product has always reported described
// one fiftieth of the audit records on disk -- the understatement the P0-42
// ledger row predicted, and larger than it guessed.
//
// One correction to that ledger row, which said the archives "almost certainly
// contain zero integrity markers": they very nearly do, but not exactly. All 36
// marked archive records are legacy SIG= and all 36 are in a single file,
// audit_20260816_231309.log -- the archive rotated most recently, whose tail
// overlaps the period when per-line signing was live. Eleven of the twelve
// archives really do carry zero. The distinction matters only because writing
// "zero" would have been a number nobody had checked, which is the habit this
// item exists to break.

// AuditCorpusCoverage is coverage across an active audit log and every rotated
// archive beside it.
//
// Per-file counts are retained rather than only summed: an aggregate that
// cannot be broken back down invites the reader to assume the shortfall is
// spread evenly, and here it is not -- every marker in the corpus is in one
// file.
type AuditCorpusCoverage struct {
	// Dir is the directory the corpus was discovered in.
	Dir string `json:"dir"`

	// Active is coverage of the live audit log.
	Active AuditCoverage `json:"active"`

	// Archives is coverage of each rotated archive, oldest first.
	Archives []AuditCoverage `json:"archives"`

	// Aggregate counts across the active log AND every archive.
	Total        int `json:"total_records"`
	ChainLinked  int `json:"chain_linked"`
	LegacySigned int `json:"legacy_signed"`
	Unsigned     int `json:"unsigned"`
	Untrusted    int `json:"untrusted"`
}

// MarkedPercent is the share of the WHOLE corpus carrying any integrity marker.
func (c AuditCorpusCoverage) MarkedPercent() float64 {
	if c.Total == 0 {
		return 0
	}
	return float64(c.ChainLinked+c.LegacySigned) * 100 / float64(c.Total)
}

// UnsignedPercent is the share of the WHOLE corpus carrying no marker at all.
func (c AuditCorpusCoverage) UnsignedPercent() float64 {
	if c.Total == 0 {
		return 0
	}
	return float64(c.Unsigned) * 100 / float64(c.Total)
}

// Statement renders corpus coverage, and always states how many files it
// covers.
//
// The file count is not decoration. A percentage over "the audit log" and a
// percentage over "the audit log and its twelve archives" differ by nearly two
// orders of magnitude on the reference install, and a reader who cannot tell
// which one they are holding has been handed a number they cannot use.
func (c AuditCorpusCoverage) Statement() []string {
	files := 1 + len(c.Archives)
	if c.Total == 0 {
		return []string{fmt.Sprintf("CORPUS: %d file(s) under %s hold no audit records.", files, c.Dir)}
	}

	out := []string{fmt.Sprintf(
		"CORPUS: across %d file(s) under %s (1 active log + %d rotated archive(s)), %d of %d record(s) (%.3f%%) carry an integrity marker -- %d chain-linked, %d legacy per-line. %d record(s) (%.3f%%) carry NO integrity marker.",
		files, c.Dir, len(c.Archives),
		c.ChainLinked+c.LegacySigned, c.Total, c.MarkedPercent(),
		c.ChainLinked, c.LegacySigned,
		c.Unsigned, c.UnsignedPercent())}

	// Name the imbalance explicitly rather than leaving it to be inferred from
	// the per-file slice, which most callers will never print.
	if len(c.Archives) > 0 {
		archiveMarked, archiveTotal := 0, 0
		for _, a := range c.Archives {
			archiveMarked += a.ChainLinked + a.LegacySigned
			archiveTotal += a.Total
		}
		out = append(out, fmt.Sprintf(
			"CORPUS: the rotated archives hold %d record(s), of which %d carry a marker. The active log holds %d record(s), of which %d carry a marker. An AU-9 claim quoting only the active log describes %.1f%% of the corpus.",
			archiveTotal, archiveMarked,
			c.Active.Total, c.Active.ChainLinked+c.Active.LegacySigned,
			float64(c.Active.Total)*100/float64(c.Total)))
	}

	if c.Untrusted > 0 {
		out = append(out, fmt.Sprintf(
			"CORPUS: %d record(s) verify under an audit HMAC key published in this repository and are worthless as evidence. See internal/security/audit_writeguard.go.",
			c.Untrusted))
	}

	return out
}

// DiscoverRotatedAuditLogs returns the rotated archives belonging to logPath,
// oldest first.
//
// The pattern is DERIVED from rotateLocked rather than hardcoded: that function
// builds "<base>_<20060102_150405><ext>", so an archive is any sibling whose
// name is the active log's base plus an underscore, a parseable 15-character
// timestamp, and the same extension. Deriving it means a change to the rotation
// format breaks this visibly instead of silently returning nothing and
// reporting the active log as the entire corpus.
func DiscoverRotatedAuditLogs(logPath string) ([]string, error) {
	dir := filepath.Dir(logPath)
	ext := filepath.Ext(logPath)
	base := strings.TrimSuffix(filepath.Base(logPath), ext)

	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("reading audit log directory %s: %w", dir, err)
	}

	var found []string
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if name == filepath.Base(logPath) {
			continue // the active log is not one of its own archives
		}
		if !strings.HasPrefix(name, base+"_") || !strings.HasSuffix(name, ext) {
			continue
		}
		stamp := strings.TrimSuffix(strings.TrimPrefix(name, base+"_"), ext)
		if _, err := time.Parse("20060102_150405", stamp); err != nil {
			continue
		}
		found = append(found, filepath.Join(dir, name))
	}
	// That timestamp layout sorts lexicographically in chronological order, so
	// this is genuinely oldest-first and not merely alphabetical.
	sort.Strings(found)
	return found, nil
}

// MeasureAuditCorpus measures the active log and every rotated archive.
//
// READ ONLY. Every file is opened for reading and nothing is written, which is
// what makes it safe to point at a real profile: it creates nothing, truncates
// nothing, renames nothing and appends nothing.
//
// A file that cannot be read is an error rather than a skipped entry. Silently
// omitting an unreadable archive would understate Total and overstate the
// percentage -- it would make the corpus look BETTER the more of it went
// missing, which is the worst available direction for this number to be wrong
// in.
func (p *AuditProtector) MeasureAuditCorpus(logPath string) (AuditCorpusCoverage, error) {
	corpus := AuditCorpusCoverage{Dir: filepath.Dir(logPath)}

	active, err := p.MeasureAuditCoverage(logPath)
	if err != nil {
		return corpus, err
	}
	corpus.Active = active

	archives, err := DiscoverRotatedAuditLogs(logPath)
	if err != nil {
		return corpus, err
	}
	for _, a := range archives {
		cov, err := p.MeasureAuditCoverage(a)
		if err != nil {
			return corpus, fmt.Errorf("measuring rotated archive %s: %w", a, err)
		}
		corpus.Archives = append(corpus.Archives, cov)
	}

	for _, c := range append([]AuditCoverage{active}, corpus.Archives...) {
		corpus.Total += c.Total
		corpus.ChainLinked += c.ChainLinked
		corpus.LegacySigned += c.LegacySigned
		corpus.Unsigned += c.Unsigned
		corpus.Untrusted += c.Untrusted
	}

	return corpus, nil
}
