// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package context_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	ctxmention "github.com/thornveil-ai/rigrun/internal/context"
	"github.com/thornveil-ai/rigrun/internal/index"
)

// P1-4 regression tests for the @codebase live path.
//
// These deliberately go through Expander.Expand, which is how both entry
// points in the product build context: internal/cli/ask.go:271 and
// the retired TUI chat model (internal/ui/chat, removed in P3-6) each called
// ctxmention.NewExpander(nil) and then
// Expand(message). Nothing here constructs an index or a fetcher by hand,
// because a helper-level test would have passed against the broken code: the
// index package was fully working and fully tested, and the defect was that
// no product code path ever reached it.
//
// Configuration is exercised the same way a user configures it: by setting
// RIGRUN_CODEBASE_ROOT and RIGRUN_CODEBASE_DB.

// fixtureRepo writes a tiny two-file Go repository and returns its path.
func fixtureRepo(t *testing.T) string {
	t.Helper()
	root := t.TempDir()

	widget := `package shop

// Widget is a thing that is sold.
type Widget struct {
	Name string
}

// NewWidget builds a Widget.
func NewWidget(name string) *Widget {
	return &Widget{Name: name}
}
`
	invoice := `package shop

// InvoiceTotal sums a bill.
func InvoiceTotal(cents int) int {
	return cents
}
`
	if err := os.WriteFile(filepath.Join(root, "widget.go"), []byte(widget), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "invoice.go"), []byte(invoice), 0o600); err != nil {
		t.Fatal(err)
	}
	return root
}

// useCodebase points the process at root for the duration of the test, the
// way a user would, and guarantees the sqlite handle is released before the
// temporary directory is torn down.
func useCodebase(t *testing.T, root string) {
	t.Helper()
	t.Setenv(index.EnvRoot, root)
	t.Setenv(index.EnvDatabase, filepath.Join(t.TempDir(), "codebase.db"))
	t.Cleanup(index.CloseShared)
	index.CloseShared()
}

// expandCodebase runs a message through the real expander and returns the
// content and error of its single @codebase mention.
func expandCodebase(t *testing.T, message string) (string, error) {
	t.Helper()
	result := ctxmention.NewExpander(nil).Expand(message)
	for _, m := range result.Mentions {
		if m.Type == ctxmention.MentionCodebase {
			return m.Content, m.Error
		}
	}
	t.Fatalf("Expand(%q) produced no codebase mention (mentions=%d)", message, len(result.Mentions))
	return "", nil
}

// TestCodebaseMention_IsIndexBacked asserts that a bare @codebase is answered
// from a real index.
//
// Before the fix this returned a directory tree built by walking the working
// directory, captioned "Codebase Structure", with no counts and no provenance
// - and it returned it whether or not any index existed. That is what "silently
// degrades" meant: the caller could not distinguish it from a real answer.
func TestCodebaseMention_IsIndexBacked(t *testing.T) {
	root := fixtureRepo(t)
	useCodebase(t, root)

	content, err := expandCodebase(t, "explain @codebase please")
	if err != nil {
		t.Fatalf("@codebase returned error: %v", err)
	}

	// Provenance: which repository, how much of it. A directory listing cannot
	// produce these because it never counted a symbol.
	if !strings.Contains(content, "Indexed: 2 files, 5 symbols") {
		t.Errorf("@codebase did not report index counts.\ngot:\n%s", content)
	}
	if !strings.Contains(content, "Go: 2 files") {
		t.Errorf("@codebase did not report per-language counts from the index.\ngot:\n%s", content)
	}
	if !strings.Contains(content, "Root: ") {
		t.Errorf("@codebase did not report the indexed root.\ngot:\n%s", content)
	}
}

// TestCodebaseMention_SearchesSymbols is the verification the ledger item asks
// for: index a repo, search a symbol through the live path, assert real
// results. The result must carry the file and line the symbol is actually
// declared at, which only an index can supply.
func TestCodebaseMention_SearchesSymbols(t *testing.T) {
	root := fixtureRepo(t)
	useCodebase(t, root)

	content, err := expandCodebase(t, "where is @codebase:NewWidget defined?")
	if err != nil {
		t.Fatalf("@codebase:NewWidget returned error: %v", err)
	}

	if !strings.Contains(content, "NewWidget") {
		t.Fatalf("search did not return the symbol.\ngot:\n%s", content)
	}
	if !strings.Contains(content, "widget.go:9") {
		t.Errorf("search did not return the declaring file and line (want widget.go:9).\ngot:\n%s", content)
	}
	if !strings.Contains(content, "func NewWidget(...) *Widget") {
		t.Errorf("search did not return the signature.\ngot:\n%s", content)
	}
	// A search must not return the whole repository.
	if strings.Contains(content, "InvoiceTotal") {
		t.Errorf("search for NewWidget also returned unrelated symbols.\ngot:\n%s", content)
	}
}

// TestCodebaseMention_ZeroMatchesStatesIndexSize covers the one case that is
// legitimately empty. It is content, not an error - but it has to say what was
// searched, or "no matches" reads exactly like "no index".
func TestCodebaseMention_ZeroMatchesStatesIndexSize(t *testing.T) {
	root := fixtureRepo(t)
	useCodebase(t, root)

	content, err := expandCodebase(t, "@codebase:Zzzznotasymbol")
	if err != nil {
		t.Fatalf("zero-match search returned error: %v", err)
	}
	if !strings.Contains(content, "No symbol matches") {
		t.Errorf("zero-match search did not say so.\ngot:\n%s", content)
	}
	if !strings.Contains(content, "Indexed: 2 files, 5 symbols") {
		t.Errorf("zero-match search did not state the size of the index it searched.\ngot:\n%s", content)
	}
}

// TestCodebaseMention_FailsLoudlyWhenNothingToIndex is the no-fallback rule.
// A root with no source in it must produce an error and no content, not a
// confident-looking summary of an empty directory.
func TestCodebaseMention_FailsLoudlyWhenNothingToIndex(t *testing.T) {
	empty := t.TempDir()
	if err := os.WriteFile(filepath.Join(empty, "README.md"), []byte("# nothing here\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	useCodebase(t, empty)

	content, err := expandCodebase(t, "@codebase")
	if err == nil {
		t.Fatalf("@codebase over a source-free root succeeded; want an error.\ngot:\n%s", content)
	}
	if content != "" {
		t.Errorf("@codebase returned content alongside its error; want none.\ngot:\n%s", content)
	}
	if !strings.Contains(err.Error(), empty) {
		t.Errorf("error does not name the root that was indexed (%s): %v", empty, err)
	}
}

// TestCodebaseMention_ReflectsEdits guards the refresh path: an index built for
// one revision must not keep answering for it after the source changes.
func TestCodebaseMention_ReflectsEdits(t *testing.T) {
	root := fixtureRepo(t)
	useCodebase(t, root)
	// Zero refresh window: every read re-indexes.
	t.Setenv(index.EnvRefresh, "1ns")

	if _, err := expandCodebase(t, "@codebase"); err != nil {
		t.Fatalf("initial @codebase failed: %v", err)
	}

	added := "package shop\n\n// LateArrival showed up after the first index.\nfunc LateArrival() {}\n"
	if err := os.WriteFile(filepath.Join(root, "late.go"), []byte(added), 0o600); err != nil {
		t.Fatal(err)
	}

	content, err := expandCodebase(t, "@codebase:LateArrival")
	if err != nil {
		t.Fatalf("@codebase:LateArrival failed: %v", err)
	}
	if !strings.Contains(content, "late.go:4") {
		t.Errorf("index did not pick up a file added after the first index.\ngot:\n%s", content)
	}
}
