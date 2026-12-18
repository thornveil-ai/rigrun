// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"strings"
	"testing"
)

// The test author must be able to call the code without being able to read it.
func TestPublicAPIKeepsSignaturesAndDropsLogic(t *testing.T) {
	files := []GeneratedFile{{
		Path: "lexer/lexer.go",
		Content: `package lexer

import "fmt"

type Token struct {
	Type    string
	Literal string
	Line    int
}

const EOF = "EOF"

// New returns a lexer over src.
func New(src string) *Lexer {
	l := &Lexer{src: src, line: 1}
	l.readChar()
	return l
}

func (l *Lexer) NextToken() Token {
	if l.pos >= len(l.src) {
		return Token{Type: EOF}
	}
	return l.scan()
}

func oneLiner() int { return 42 }
`,
	}}

	api := PublicAPI(files)

	for _, want := range []string{
		"type Token struct", "Literal string", "const EOF",
		"func New(src string) *Lexer", "func (l *Lexer) NextToken() Token",
	} {
		if !strings.Contains(api, want) {
			t.Errorf("API is missing %q:\n%s", want, api)
		}
	}
	// The logic must be gone, or the author can encode the implementation's
	// assumptions and we are back to a model agreeing with itself.
	for _, leak := range []string{"l.readChar()", "l.pos >= len(l.src)", "return l.scan()", "return 42"} {
		if strings.Contains(api, leak) {
			t.Errorf("implementation leaked into the API surface: %q\n%s", leak, api)
		}
	}
}

// The author's own tests are never shown — that is the agreement being avoided.
func TestPublicAPIExcludesTestFiles(t *testing.T) {
	api := PublicAPI([]GeneratedFile{
		{Path: "x/x.go", Content: "package x\n\nfunc F() int {\n\treturn 1\n}\n"},
		{Path: "x/x_test.go", Content: "package x\n\nfunc TestF(t *testing.T) {\n\tif F() != 1 { t.Fatal(\"boom\") }\n}\n"},
	})
	if strings.Contains(api, "TestF") || strings.Contains(api, "boom") {
		t.Errorf("the coder's own tests were exposed to the test author:\n%s", api)
	}
	if !strings.Contains(api, "func F() int") {
		t.Errorf("the API itself was dropped:\n%s", api)
	}
}

// A brace inside a string literal must not be read as a block.
func TestBraceCountingIgnoresLiterals(t *testing.T) {
	if got := braceDelta(`fmt.Printf("{not a block %s", x)`); got != 0 {
		t.Errorf("braceDelta = %d for a brace in a string, want 0", got)
	}
	if got := braceDelta("if x { // trailing } in a comment"); got != 1 {
		t.Errorf("braceDelta = %d, want 1 (comment ignored)", got)
	}
	if got := braceDelta("func f() { return }"); got != 0 {
		t.Errorf("braceDelta = %d for a balanced line, want 0", got)
	}
}

func TestPackageOf(t *testing.T) {
	if got := PackageOf([]GeneratedFile{{Path: "a/b.go", Content: "package lexer\n"}}); got != "lexer" {
		t.Errorf("PackageOf = %q, want lexer", got)
	}
}
