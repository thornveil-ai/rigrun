// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package storage

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// FINISH.md P3-141 -- THERE IS ONE ASSEMBLY, AND THE TRUNCATION IS INSIDE IT.
//
// The preview tab, the preview endpoint and the chat injection each built the
// project system message their own way. The desktop's version applied no size
// cap at all, so it reported ~234,737 tokens for a project whose real
// injection was 66,864 bytes.
//
// These cases pin the two properties a caller depends on:
//
//  1. The ORDER and the HEADINGS, because the preview now renders this string
//     verbatim and a change here changes what a user is told is being sent.
//  2. That the cap lives in GetContentForInjection and its notices survive
//     into the assembled text -- which is the half the old preview dropped.

func TestAssembleProjectContextOrderAndHeadings(t *testing.T) {
	got := AssembleProjectContext("PREFIX", "INSTRUCTIONS", "DOCS")

	want := "PREFIX\n\n## Project Instructions\nINSTRUCTIONS\n\n## Project Context Documents\nDOCS"
	if got != want {
		t.Fatalf("assembled context changed shape.\n got: %q\nwant: %q", got, want)
	}
}

func TestAssembleProjectContextOmitsEmptyParts(t *testing.T) {
	if got := AssembleProjectContext("", "", ""); got != "" {
		t.Errorf("a project with nothing to inject assembled %q; the caller injects when this is non-empty", got)
	}
	if got := AssembleProjectContext("", "BE TERSE", ""); got != "## Project Instructions\nBE TERSE" {
		t.Errorf("instructions alone assembled %q", got)
	}
	if strings.Contains(AssembleProjectContext("P", "", ""), "## Project") {
		t.Error("an absent part left its heading behind, which the preview would render as an empty section")
	}
}

// TestTruncationNoticesReachTheAssembledText is the half a preview must not
// hide: a project over the injection budget says so IN the string the user is
// shown, because that string is the one that gets sent.
func TestTruncationNoticesReachTheAssembledText(t *testing.T) {
	dir := t.TempDir()
	store, err := NewProjectDocumentStore(dir)
	if err != nil {
		t.Fatalf("NewProjectDocumentStore: %v", err)
	}

	// Two documents, the first alone larger than the whole budget.
	big := strings.Repeat("x", MaxInjectionSize+1024)
	for _, d := range []struct{ name, content string }{
		{"first.txt", big},
		{"second.txt", "short"},
	} {
		doc := &ProjectDocument{
			ProjectID:   "proj-1",
			Name:        d.name,
			Content:     d.content,
			ContentType: "text",
			SizeBytes:   int64(len(d.content)),
		}
		if err := store.Create(doc); err != nil {
			t.Fatalf("seed %s: %v", d.name, err)
		}
	}

	docContent, err := store.GetContentForInjection("proj-1")
	if err != nil {
		t.Fatalf("GetContentForInjection: %v", err)
	}

	assembled := AssembleProjectContext("", "", docContent)

	if !strings.Contains(assembled, "[... content truncated ...]") {
		t.Error("the assembled context does not say the document was cut short")
	}
	if !strings.Contains(assembled, "additional document(s) omitted due to size limits") {
		t.Error("the assembled context does not say a document was dropped entirely")
	}
	if len(assembled) > MaxInjectionSize+len("## Project Context Documents\n")+256 {
		t.Errorf("assembled %d bytes against a %d-byte injection budget", len(assembled), MaxInjectionSize)
	}

	// Guard against a fixture that silently wrote nothing.
	if entries, _ := os.ReadDir(filepath.Join(dir, "proj-1", "documents")); len(entries) != 2 {
		t.Fatalf("fixture wrote %d documents, want 2 — this test measured nothing", len(entries))
	}
}
