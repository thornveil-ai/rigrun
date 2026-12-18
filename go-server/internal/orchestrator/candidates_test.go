// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"strings"
	"testing"
)

func cand(n int, compiles, passed bool, api string, agreement, lines int) Candidate {
	return Candidate{
		N: n, Compiles: compiles, TestsPassed: passed, APIHash: api, Agreement: agreement,
		Files: []GeneratedFile{{Path: "x/x.go", Lines: lines}},
	}
}

// Passing the specification beats every other signal, including popularity.
//
// This is the whole point: the tests were written without sight of any
// candidate, so passing them is evidence about the SPEC. Agreement is evidence
// about what the other samples happened to do, which is weaker — five
// candidates can be wrong the same way.
func TestSpecificationBeatsConsensus(t *testing.T) {
	cands := []Candidate{
		cand(1, true, false, "popular", 4, 100), // agreed with by everyone, fails the spec
		cand(2, true, true, "lonely", 1, 300),   // agreed with by nobody, passes the spec
	}
	winner, report := pickWinner(cands)
	if winner.N != 2 {
		t.Errorf("winner = candidate %d, want 2 — passing the spec must outrank agreement", winner.N)
	}
	if report.Passed != 1 {
		t.Errorf("Passed = %d, want 1", report.Passed)
	}
}

// Among candidates that all pass, the interface most of them agreed on wins:
// that is the one later tasks can build against.
func TestConsensusBreaksTiesAmongPassingCandidates(t *testing.T) {
	cands := []Candidate{
		cand(1, true, true, "shapeA", 1, 80),
		cand(2, true, true, "shapeB", 3, 200),
		cand(3, true, true, "shapeB", 3, 210),
	}
	winner, report := pickWinner(cands)
	if winner.APIHash != "shapeB" {
		t.Errorf("winner API = %q, want shapeB — the shape 3 candidates agreed on", winner.APIHash)
	}
	if report.Passed != 3 {
		t.Errorf("Passed = %d, want 3", report.Passed)
	}
	if !strings.Contains(report.Reason, "agreed on") {
		t.Errorf("reason should explain the tiebreak, got %q", report.Reason)
	}
}

// When nothing can be distinguished any other way, prefer the smaller one.
func TestSmallerWinsWhenOtherwiseIdentical(t *testing.T) {
	cands := []Candidate{
		cand(1, true, true, "same", 2, 400),
		cand(2, true, true, "same", 2, 120),
	}
	if winner, _ := pickWinner(cands); winner.N != 2 {
		t.Errorf("winner = %d, want the 120-line candidate", winner.N)
	}
}

// A candidate that does not compile must never be chosen over one that does,
// and the report has to say plainly that nothing passed.
func TestNonCompilingCandidatesLoseAndTheReportSaysSo(t *testing.T) {
	cands := []Candidate{
		cand(1, false, false, "", 0, 50),
		cand(2, true, false, "shape", 1, 500),
	}
	winner, report := pickWinner(cands)
	if winner.N != 2 {
		t.Errorf("winner = %d, want the one that compiles", winner.N)
	}
	if report.Compiled != 1 {
		t.Errorf("Compiled = %d, want 1", report.Compiled)
	}
	if !strings.Contains(report.Reason, "no candidate passed") {
		t.Errorf("reason should admit nothing passed the spec, got %q", report.Reason)
	}

	none, report := pickWinner([]Candidate{cand(1, false, false, "", 0, 10)})
	if none.N != 1 || report.Reason != "no candidate compiled" {
		t.Errorf("report = %q, want a plain statement that nothing compiled", report.Reason)
	}
}

// Two implementations of the same interface must hash the same, whatever they
// do inside or how they are laid out — otherwise "agreement" measures
// formatting.
func TestAPIHashIgnoresBodiesAndOrdering(t *testing.T) {
	a := []GeneratedFile{{Path: "p/p.go", Content: `package p

type Token struct {
	Type string
}

func New(s string) *Lexer {
	x := 1
	return nil
}

func (l *Lexer) Next() Token { return Token{} }
`}}
	// Same interface: different bodies, different order, different spacing.
	b := []GeneratedFile{{Path: "p/p.go", Content: `package p

func  (l *Lexer)  Next()  Token  {
	panic("later")
}

type Token struct {
	Type string
}

func New(s string) *Lexer {
	return &Lexer{src: s}
}
`}}
	// Genuinely different interface.
	c := []GeneratedFile{{Path: "p/p.go", Content: `package p

type Token struct {
	Type string
}

func New(s string, mode int) *Lexer { return nil }

func (l *Lexer) Next() Token { return Token{} }
`}}

	ha, hb, hc := apiHash(a), apiHash(b), apiHash(c)
	if ha == "" {
		t.Fatal("apiHash produced nothing for a normal file")
	}
	if ha != hb {
		t.Errorf("same interface hashed differently (%s vs %s); agreement would measure formatting", ha, hb)
	}
	if ha == hc {
		t.Error("a changed signature did not change the hash; interface drift would go unnoticed")
	}
}

// Scoring is lexicographic — a big win on a weak signal must not outweigh a
// loss on a strong one.
func TestScoreIsLexicographicNotAdditive(t *testing.T) {
	passingLoner := cand(1, true, true, "a", 1, 1000).Score()
	failingCrowd := cand(2, true, false, "b", 99, 1).Score()
	if scoreLess(passingLoner, failingCrowd) {
		t.Error("a popular failing candidate outscored a lonely passing one")
	}
}

// Unexported declarations must not count toward the interface.
//
// Measured: three candidates for a sixteen-line Slugify, all passing the same
// tests and exposing the identical function, reported agreement 1 — each had
// named its package-level regexp variable differently. Counting implementation
// details made every candidate unique and consensus permanently worthless.
func TestAPIHashIgnoresUnexportedDeclarations(t *testing.T) {
	a := []GeneratedFile{{Path: "s/s.go", Content: `package s

import "regexp"

var nonAlnum = regexp.MustCompile("[^a-z0-9]+")

func Slugify(x string) string { return "" }
`}}
	b := []GeneratedFile{{Path: "s/s.go", Content: `package s

import "regexp"

var sepPattern = regexp.MustCompile("[^a-z0-9]+")

func Slugify(x string) string { return "" }
`}}
	if apiHash(a) != apiHash(b) {
		t.Error("two identical interfaces hashed differently because of an unexported variable name")
	}

	// An exported addition IS an interface change.
	c := []GeneratedFile{{Path: "s/s.go", Content: `package s

func Slugify(x string) string { return "" }

func SlugifyN(x string, n int) string { return "" }
`}}
	if apiHash(a) == apiHash(c) {
		t.Error("an added exported function did not change the interface hash")
	}
}

func TestIsExportedDecl(t *testing.T) {
	for _, tc := range []struct {
		sig  string
		want bool
	}{
		{"func Slugify(s string) string", true},
		{"func (l *Lexer) NextToken() Token", true},
		{"func (l *Lexer) advance()", false},
		{"type Token struct", true},
		{"type lexState int", false},
		{"const EOF = \"EOF\"", true},
		{"var nonAlnum = regexp.MustCompile(\"x\")", false},
		{"var DefaultTimeout = 5", true},
	} {
		if got := isExportedDecl(tc.sig); got != tc.want {
			t.Errorf("isExportedDecl(%q) = %v, want %v", tc.sig, got, tc.want)
		}
	}
}

// The specification tests must be written against the contract, not against
// whichever candidate happened to be sampled first.
//
// Candidates frequently disagree on the interface — three samples, three
// shapes, every group of size one — and "most popular" then means "first".
// Tests written against an arbitrary shape fail the other candidates for
// having a different signature rather than different behaviour, which turns
// the specification result into evidence about the reference rather than about
// correctness.
func TestContractMatchPicksTheCandidateDownstreamExpects(t *testing.T) {
	provides := []string{
		"func NewMachine(def Definition) (*Machine, error)",
		"func (m *Machine) Fire(event string) error",
	}

	matching := []GeneratedFile{{Path: "w/w.go", Content: `package w

func NewMachine(def Definition) (*Machine, error) { return nil, nil }

func (m *Machine) Fire(event string) error { return nil }
`}}
	divergent := []GeneratedFile{{Path: "w/w.go", Content: `package w

func New(def Definition) (*Machine, error) { return nil, nil }

func (m *Machine) Trigger(event string) error { return nil }
`}}

	if got := contractMatch(matching, provides); got != 2 {
		t.Errorf("contractMatch = %d for the matching candidate, want 2", got)
	}
	if got := contractMatch(divergent, provides); got != 0 {
		t.Errorf("contractMatch = %d for the divergent candidate, want 0", got)
	}
	// No contract declared: every candidate scores the same, so popularity
	// decides and nothing regresses for plans without "provides".
	if got := contractMatch(matching, nil); got != 0 {
		t.Errorf("contractMatch = %d with no contract, want 0", got)
	}
}
