// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import "testing"

func TestExtractFilesUsesThePathHeading(t *testing.T) {
	resp := "Here you go.\n\nratelimit/limiter.go\n```go\npackage ratelimit\n\nfunc New() {}\n```\n"
	files := ExtractFiles("T1", resp)
	if len(files) != 1 {
		t.Fatalf("files = %d, want 1", len(files))
	}
	// Directories are preserved: flattening to a basename moved an
	// architect-assigned internal path to the project root and broke every
	// downstream import.
	if files[0].Path != "ratelimit/limiter.go" {
		t.Errorf("path = %q, want ratelimit/limiter.go", files[0].Path)
	}
	if files[0].Language != "go" {
		t.Errorf("language = %q", files[0].Language)
	}
	if files[0].Lines != 3 {
		t.Errorf("lines = %d, want 3", files[0].Lines)
	}
}

func TestExtractFilesHandlesMultipleBlocks(t *testing.T) {
	resp := "limiter.go\n```go\npackage a\n```\n\nlimiter_test.go\n```go\npackage a\n```\n"
	files := ExtractFiles("T1", resp)
	if len(files) != 2 {
		t.Fatalf("files = %d, want 2", len(files))
	}
	if files[0].Path != "limiter.go" || files[1].Path != "limiter_test.go" {
		t.Errorf("paths = %q, %q", files[0].Path, files[1].Path)
	}
}

// Code without a filename must still be reachable. Dropping it because the
// model forgot a header would lose real work.
func TestExtractFilesNamesUnheadedBlocks(t *testing.T) {
	files := ExtractFiles("T2", "```go\npackage a\n```\n")
	if len(files) != 1 {
		t.Fatalf("files = %d, want 1", len(files))
	}
	if files[0].Path != "t2_1.go" {
		t.Errorf("path = %q, want a synthesised t2_1.go", files[0].Path)
	}
}

// A sentence that mentions a filename is prose, not a path heading.
func TestExtractFilesIgnoresLongProseHeadings(t *testing.T) {
	resp := "I have written the following implementation which you should place into " +
		"your project as main.go after reviewing it carefully for correctness:\n" +
		"```go\npackage a\n```\n"
	files := ExtractFiles("T3", resp)
	if len(files) != 1 {
		t.Fatalf("files = %d", len(files))
	}
	if files[0].Path == "main.go" {
		t.Error("took a path out of a prose sentence")
	}
}

func TestExtractFilesDisambiguatesDuplicateNames(t *testing.T) {
	resp := "a.go\n```go\npackage a\n```\n\na.go\n```go\npackage b\n```\n"
	files := ExtractFiles("T1", resp)
	if len(files) != 2 {
		t.Fatalf("files = %d, want 2", len(files))
	}
	if files[0].Path == files[1].Path {
		t.Errorf("duplicate names collided: both %q", files[0].Path)
	}
}

func TestExtractFilesReturnsNilWhenNoCode(t *testing.T) {
	if got := ExtractFiles("T1", "I could not complete this task."); got != nil {
		t.Errorf("expected nil, got %+v", got)
	}
}

// The architect assigns paths like internal/todo/store.go; those must survive
// extraction, or the package lands at the root and nothing can import it.
func TestExtractFilesKeepsDirectories(t *testing.T) {
	resp := "internal/todo/store.go\n```go\npackage todo\n```\n\n" +
		"cmd/api/main.go\n```go\npackage main\n```\n"
	files := ExtractFiles("T1", resp)
	if len(files) != 2 {
		t.Fatalf("files = %d, want 2", len(files))
	}
	if files[0].Path != "internal/todo/store.go" {
		t.Errorf("path[0] = %q", files[0].Path)
	}
	if files[1].Path != "cmd/api/main.go" {
		t.Errorf("path[1] = %q", files[1].Path)
	}
}

// Same basename in different packages must not collide.
func TestExtractFilesDistinguishesSameNameInDifferentDirs(t *testing.T) {
	resp := "internal/api/routes.go\n```go\npackage api\n```\n\n" +
		"internal/web/routes.go\n```go\npackage web\n```\n"
	files := ExtractFiles("T1", resp)
	if len(files) != 2 {
		t.Fatalf("files = %d, want 2", len(files))
	}
	if files[0].Path == files[1].Path {
		t.Errorf("same-named files in different packages collided: %q", files[0].Path)
	}
}
