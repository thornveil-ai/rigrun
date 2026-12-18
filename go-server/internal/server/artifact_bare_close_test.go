// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// collectArtifact runs text through the parser and returns what landed in the
// artifact versus what stayed as prose.
func collectArtifact(t *testing.T, nonce string, chunks ...string) (artifact, text string, closed bool) {
	t.Helper()
	var art, txt strings.Builder
	p := NewArtifactParser(ArtifactParserCallbacks{
		OnArtifactStart: func(_ string, _ chat.ArtifactType, _ string, _ string, _ string) {},
		OnArtifactDelta: func(_ string, d string) { art.WriteString(d) },
		OnArtifactStop:  func(_ string) { closed = true },
		OnTextDelta:     func(d string) { txt.WriteString(d) },
	}, nonce)
	for _, c := range chunks {
		p.Feed(c)
	}
	p.Flush()
	return art.String(), txt.String(), closed
}

// TestBareCloseTagTerminatesArtifact is the regression for "it put all of its
// writing in the code area as well".
//
// The close tag used to have to be an exact id echo. A model that emitted a
// bare </artifact> never closed the artifact, so every following token — the
// whole prose explanation — was emitted as artifact content and rendered
// inside the code panel.
func TestBareCloseTagTerminatesArtifact(t *testing.T) {
	t.Parallel()

	const nonce = "testnonce"
	body := "print('hello')\n"
	prose := "That function prints a greeting. Here is why it works...\n"

	stream := `<artifact v="1" id="art_abc123" nonce="` + nonce + `" type="code" language="python" title="Greeter">` + "\n" +
		body +
		bareCloseTag + "\n" +
		prose

	art, txt, closed := collectArtifact(t, nonce, stream)

	if !closed {
		t.Fatal("bare </artifact> did not close the artifact")
	}
	if !strings.Contains(art, "print('hello')") {
		t.Errorf("artifact lost its code: %q", art)
	}
	if strings.Contains(art, "That function prints") {
		t.Errorf("PROSE LEAKED INTO THE ARTIFACT — the exact reported bug.\nartifact=%q", art)
	}
	if !strings.Contains(txt, "That function prints") {
		t.Errorf("prose should render as text, got text=%q", txt)
	}
}

// The id-matched close must keep working — it is still the preferred form.
func TestIdMatchedCloseStillWorks(t *testing.T) {
	t.Parallel()

	const nonce = "testnonce"
	stream := `<artifact v="1" id="art_abc123" nonce="` + nonce + `" type="code" language="python" title="Greeter">` + "\n" +
		"x = 1\n" +
		`</artifact id="art_abc123">` + "\n" +
		"Explanation follows.\n"

	art, txt, closed := collectArtifact(t, nonce, stream)

	if !closed {
		t.Fatal("id-matched close stopped working")
	}
	if !strings.Contains(art, "x = 1") || strings.Contains(art, "Explanation") {
		t.Errorf("artifact boundary wrong: artifact=%q text=%q", art, txt)
	}
}

// A close split across stream chunks must still be recognized, not emitted as
// content. This is what the holdback logic protects.
func TestBareCloseSplitAcrossChunks(t *testing.T) {
	t.Parallel()

	const nonce = "testnonce"
	open := `<artifact v="1" id="art_split" nonce="` + nonce + `" type="code" language="python" title="T">` + "\n"

	art, txt, closed := collectArtifact(t, nonce,
		open, "y = 2\n", "</arti", "fact>\n", "Prose after.\n")

	if !closed {
		t.Fatal("split bare close was not recognized")
	}
	if strings.Contains(art, "</arti") || strings.Contains(art, "fact>") {
		t.Errorf("close tag text leaked into artifact content: %q", art)
	}
	if strings.Contains(art, "Prose after") {
		t.Errorf("prose leaked into artifact: %q", art)
	}
	if !strings.Contains(txt, "Prose after") {
		t.Errorf("prose missing from text: %q", txt)
	}
}
