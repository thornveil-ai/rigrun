// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/memory"
)

// The verbatim string the 2026-09-15 dumb-user audit photographed on
// Settings -> Capabilities -> "Extracted Facts", nonce included. It reached
// that screen because GET /v1/memory returned every record in the store and
// the conversation indexer's transcript slices are records in that store.
const auditArtifactChunk = `<artifact v="1" id="art_darkmode_toggle_001" nonce="13361cdc020a51c6cc424c38b1bce5f2" type="html" path="settings.html" title="Dark Mode Toggle Example">`

// P0-1041 -- the extractor must not mint a "fact" out of markup.
//
// factExtractionPatterns matches on proper-noun phrases and on "two or more
// digits". Both fire on the string above, so before this fix the nonce was
// eligible to be STORED as something RigRun knows about the user, not merely
// displayed from a chunk.
func TestP0_1041_ExtractorRejectsMarkupAndCredentials(t *testing.T) {
	rejected := []string{
		auditArtifactChunk,
		`<!DOCTYPE html> <html lang="en"> <head> <meta charset="UTF-8">`,
		`const toggleBtn = document.getElementById("toggle"); toggleBtn.addEventListener("click", function () {`,
		`api_key: sk-abcdefghijklmnopqrstuvwx1234`,
		`Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345`,
		`body { background: #141a1d; color: #e1ece8; --c-accent: #4dacb0; }`,
	}
	for _, s := range rejected {
		if got := extractFactSentences(s); len(got) != 0 {
			t.Errorf("extractFactSentences kept machine text as a fact.\n input: %q\n  kept: %q", s, got)
		}
	}

	// The fix must not cost the feature. These are what the heuristic is for.
	kept := []string{
		"I prefer Visual Studio Code for TypeScript work.",
		"We use Postgres 16 in production and never SQLite.",
		"My callsign is Hawkeye and I always deploy on Fridays.",
	}
	for _, s := range kept {
		if got := extractFactSentences(s); len(got) == 0 {
			t.Errorf("extractFactSentences dropped a real fact: %q", s)
		}
	}
}

// The nonce must not survive extraction by ANY route, not just the tag route.
func TestP0_1041_NonceNeverBecomesAFact(t *testing.T) {
	facts := extractFactSentences(auditArtifactChunk)
	for _, f := range facts {
		if strings.Contains(f, "13361cdc020a51c6cc424c38b1bce5f2") {
			t.Fatalf("a security nonce was stored as an extracted fact: %q", f)
		}
	}
	if len(facts) != 0 {
		t.Fatalf("expected zero facts from artifact markup, got %d: %q", len(facts), facts)
	}
}

// P0-1040 -- the list endpoint must be able to return facts only.
//
// This is the defect's other half: even with a perfect extractor, the panel
// listed the conversation indexer's raw transcript slices because the store
// query had no source-type restriction.
func TestP0_1040_ListFilteredSeparatesFactsFromSearchChunks(t *testing.T) {
	vs, err := memory.NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewVectorStore: %v", err)
	}

	insert := func(st memory.SourceType, text string) {
		t.Helper()
		if err := vs.Insert(&memory.VectorRecord{
			SourceType: st,
			SourceID:   "conv-1",
			Text:       text,
			Embedding:  []float64{0.1, 0.2},
		}); err != nil {
			t.Fatalf("Insert(%s): %v", st, err)
		}
	}

	insert(memory.SourceTypeConversation, auditArtifactChunk)
	insert(memory.SourceTypeConversation, "user: add a dark mode toggle\nassistant: sure")
	insert(memory.SourceTypeResearch, "indexed research report body")
	insert(memory.SourceTypeMemoryFact, "I prefer Visual Studio Code.")

	// Unfiltered: unchanged behaviour, all four.
	if _, total := vs.List(0, 100, ""); total != 4 {
		t.Fatalf("List unfiltered total = %d, want 4 (the default must not change)", total)
	}

	recs, total := vs.ListFiltered(0, 100, "", []memory.SourceType{memory.SourceTypeMemoryFact})
	if total != 1 {
		t.Fatalf("ListFiltered(memory_fact) total = %d, want 1", total)
	}
	if recs[0].Text != "I prefer Visual Studio Code." {
		t.Fatalf("ListFiltered returned the wrong record: %q", recs[0].Text)
	}
	for _, r := range recs {
		if strings.Contains(r.Text, "nonce=") {
			t.Fatalf("a nonce survived the facts-only filter: %q", r.Text)
		}
	}
}

// The query parameter the desktop panel sends must parse to that filter, and
// an absent parameter must keep meaning "everything".
func TestP0_1040_ParseMemorySourceTypes(t *testing.T) {
	if got := parseMemorySourceTypes(""); got != nil {
		t.Errorf("empty param = %v, want nil (no filtering)", got)
	}
	if got := parseMemorySourceTypes("   "); got != nil {
		t.Errorf("blank param = %v, want nil (no filtering)", got)
	}
	if got := parseMemorySourceTypes("not_a_type"); got != nil {
		t.Errorf("all-unknown param = %v, want nil", got)
	}
	got := parseMemorySourceTypes("memory_fact")
	if len(got) != 1 || got[0] != memory.SourceTypeMemoryFact {
		t.Errorf("memory_fact = %v, want [memory_fact]", got)
	}
	got = parseMemorySourceTypes(" Memory_Fact , research , memory_fact , bogus ")
	if len(got) != 2 || got[0] != memory.SourceTypeMemoryFact || got[1] != memory.SourceTypeResearch {
		t.Errorf("mixed param = %v, want [memory_fact research] deduped", got)
	}
}

func TestQuestionsAreNotFacts(t *testing.T) {
	if got := extractFactSentences("How tall is Mount Fuji in metres?"); len(got) != 0 {
		t.Fatalf("extractFactSentences kept a question as a fact: %q", got)
	}
}
