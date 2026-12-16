// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// startedArtifact is what the parser handed to OnArtifactStart.
type startedArtifact struct {
	id      string
	artType chat.ArtifactType
	title   string
	lang    string
	path    string
}

func parseStarts(t *testing.T, nonce, stream string) []startedArtifact {
	t.Helper()
	var got []startedArtifact
	p := NewArtifactParser(ArtifactParserCallbacks{
		OnArtifactStart: func(id string, at chat.ArtifactType, title, lang, path string) {
			got = append(got, startedArtifact{id, at, title, lang, path})
		},
		OnArtifactDelta: func(_, _ string) {},
		OnArtifactStop:  func(_ string) {},
		OnTextDelta:     func(_ string) {},
	}, nonce)
	p.Feed(stream)
	p.Flush()
	return got
}

// A path on the open tag must reach the start callback intact. Without this,
// every artifact is an anonymous snippet and a generated project cannot be
// written back out as a real directory tree.
func TestOpenTagPathReachesCallback(t *testing.T) {
	t.Parallel()

	const nonce = "n1"
	stream := `<artifact v="1" id="art_aaa11111" nonce="` + nonce + `" type="code" language="go" path="cmd/server/main.go" title="HTTP entrypoint">` + "\n" +
		"package main\n" +
		`</artifact id="art_aaa11111">` + "\n"

	got := parseStarts(t, nonce, stream)
	if len(got) != 1 {
		t.Fatalf("expected 1 artifact start, got %d", len(got))
	}
	if got[0].path != "cmd/server/main.go" {
		t.Errorf("path lost in parse: got %q, want %q", got[0].path, "cmd/server/main.go")
	}
	// The title must stay a label — the path is what carries the filename.
	if got[0].title != "HTTP entrypoint" {
		t.Errorf("title = %q", got[0].title)
	}
	if got[0].lang != "go" {
		t.Errorf("language = %q", got[0].lang)
	}
}

// A missing path is legal (standalone snippet) and must surface as empty rather
// than as a guess. Callers fall back to a title-derived filename.
func TestOpenTagWithoutPathYieldsEmpty(t *testing.T) {
	t.Parallel()

	const nonce = "n1"
	stream := `<artifact v="1" id="art_bbb22222" nonce="` + nonce + `" type="code" language="python" title="Snippet">` + "\n" +
		"x = 1\n" +
		`</artifact id="art_bbb22222">` + "\n"

	got := parseStarts(t, nonce, stream)
	if len(got) != 1 {
		t.Fatalf("expected 1 artifact start, got %d", len(got))
	}
	if got[0].path != "" {
		t.Errorf("absent path should be empty, got %q", got[0].path)
	}
}

// A hostile path must be dropped while the artifact itself still streams. The
// content is not the attack; the filename is. Losing the code because the path
// was bad would be a worse outcome than falling back on the name.
func TestTraversalPathDroppedButArtifactSurvives(t *testing.T) {
	t.Parallel()

	const nonce = "n1"
	stream := `<artifact v="1" id="art_ccc33333" nonce="` + nonce + `" type="code" language="go" path="../../etc/passwd" title="Evil">` + "\n" +
		"package main\n" +
		`</artifact id="art_ccc33333">` + "\n"

	got := parseStarts(t, nonce, stream)
	if len(got) != 1 {
		t.Fatalf("artifact was dropped entirely; expected it to stream with no path")
	}
	if got[0].path != "" {
		t.Errorf("TRAVERSAL PATH ACCEPTED: %q", got[0].path)
	}
}

// Multi-file output is the whole point: several artifacts in one turn, each
// keeping its own distinct path.
func TestMultiFileProjectKeepsPerFilePaths(t *testing.T) {
	t.Parallel()

	const nonce = "n1"
	files := []struct{ id, lang, path, body string }{
		{"art_file00001", "go", "cmd/server/main.go", "package main\n"},
		{"art_file00002", "go", "internal/store/user.go", "package store\n"},
		{"art_file00003", "", "go.mod", "module example.com/app\n"},
	}

	var sb strings.Builder
	for _, f := range files {
		sb.WriteString(`<artifact v="1" id="` + f.id + `" nonce="` + nonce + `" type="code"`)
		if f.lang != "" {
			sb.WriteString(` language="` + f.lang + `"`)
		}
		sb.WriteString(` path="` + f.path + `" title="F">` + "\n")
		sb.WriteString(f.body)
		sb.WriteString(`</artifact id="` + f.id + `">` + "\n")
		sb.WriteString("Some prose between files.\n")
	}

	got := parseStarts(t, nonce, sb.String())
	if len(got) != len(files) {
		t.Fatalf("expected %d artifacts, got %d", len(files), len(got))
	}
	for i, f := range files {
		if got[i].path != f.path {
			t.Errorf("file %d: path = %q, want %q", i, got[i].path, f.path)
		}
	}
}

// The system prompt is the only thing that makes a model emit paths at all. If
// it stops asking, the entire path pipeline goes quietly dead — parsed, stored,
// and exported correctly, but always empty. Assert the instruction is present.
func TestArtifactSystemPromptRequestsPaths(t *testing.T) {
	t.Parallel()

	prompt := buildArtifactSystemPrompt("abc123")
	for _, want := range []string{"path=", "ONE ARTIFACT PER FILE"} {
		if !strings.Contains(prompt, want) {
			t.Errorf("artifact system prompt no longer mentions %q — the path pipeline is dead code without it", want)
		}
	}
}
