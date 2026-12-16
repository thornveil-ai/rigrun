// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-2841 -- A SERVER ENUM EXTENDED WITHOUT A CLIENT ARM RENDERS AS
// HEALTHY, NOT AS A BROKEN WARNING
// ---------------------------------------------------------------------------
//
// researchStore.ts's parseSynthesis narrows untrusted metadata and returns null
// for any `status` it does not recognise. A null synthesis renders NO BANNER AT
// ALL -- the correct treatment of "this report predates the field" and the
// exactly wrong treatment of "the server is warning you in a word I do not
// know". Adding SynthesisStatusFallback on the Go side without touching the
// client would have produced a report the server marked degraded and the panel
// showed as fine.
//
// That is a CLASS, not an instance, and the reason it has no gate is precise:
// .github/scripts/check-contract-enums.mjs reconciles enums that appear in
// openapi.yaml, and these pairs appear in NEITHER the spec nor any generated
// type. They are a Go const block and a TypeScript union that agree today
// because one person edited both.
//
// This is a SOURCE read on both sides, and that is the right instrument here
// because the subject genuinely IS a pair of vocabularies declared as literals.
// WHAT IT CANNOT SEE: whether the client's arm for a value does anything
// sensible with it. Set equality proves the word exists in both places, not
// that the banner renders -- p0-267-a-concatenation-is-not-a-report.test.tsx is
// what holds the rendering half for the synthesis pair, and the other two pairs
// have no such test.
// ---------------------------------------------------------------------------

type crossLanguageEnum struct {
	// name is what the pair is called in a failure message.
	name string
	// goFile is relative to go-server; goPrefix is the shared prefix of the
	// const identifiers; goType, when set, is the named type they carry.
	goFile, goPrefix, goType string
	// tsFile is relative to the repo root; tsUnion is the exported union.
	tsFile, tsUnion string
}

// p0v2841Pairs is the inventory, and ADDING A PAIR IS THE UNIT OF WORK.
//
// A Go const block of string values with a TypeScript union of the same values
// and no OpenAPI schema between them belongs here. Three are known; the gate
// does not claim to have found every one, which is why this comment says so
// rather than the test reporting a coverage it never measured.
var p0v2841Pairs = []crossLanguageEnum{
	{
		name:     "research synthesis status",
		goFile:   filepath.Join("internal", "research", "types.go"),
		goPrefix: "SynthesisStatus",
		tsFile:   filepath.Join("rigrun-desktop", "apps", "desktop", "src", "stores", "researchStore.ts"),
		tsUnion:  "SynthesisStatus",
	},
	{
		name:     "chat message role",
		goFile:   filepath.Join("internal", "chat", "types.go"),
		goPrefix: "Role",
		goType:   "MessageRole",
		tsFile:   filepath.Join("rigrun-desktop", "packages", "chat-engine", "src", "types.ts"),
		tsUnion:  "MessageRole",
	},
	{
		name:     "chat message status",
		goFile:   filepath.Join("internal", "chat", "types.go"),
		goPrefix: "Status",
		goType:   "MessageStatus",
		tsFile:   filepath.Join("rigrun-desktop", "packages", "chat-engine", "src", "types.ts"),
		tsUnion:  "MessageStatus",
	},
}

var (
	// `Ident Type = "value"` (typed const) and `Ident = "value"` (untyped).
	typedConstRe   = regexp.MustCompile(`^\s*([A-Za-z0-9_]+)\s+([A-Za-z0-9_]+)\s*=\s*"([^"]*)"`)
	untypedConstRe = regexp.MustCompile(`^\s*([A-Za-z0-9_]+)\s*=\s*"([^"]*)"`)
	tsMemberRe     = regexp.MustCompile(`'([^']*)'`)
)

func goEnumValues(t *testing.T, path string, e crossLanguageEnum) []string {
	t.Helper()
	blob, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: reading %s: %v", path, err)
	}
	var out []string
	for _, line := range strings.Split(string(blob), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		if m := typedConstRe.FindStringSubmatch(line); m != nil {
			if e.goType != "" && m[2] == e.goType && strings.HasPrefix(m[1], e.goPrefix) {
				out = append(out, m[3])
			}
			continue
		}
		if e.goType != "" {
			continue // a typed pair must not be satisfied by an untyped literal
		}
		if m := untypedConstRe.FindStringSubmatch(line); m != nil && strings.HasPrefix(m[1], e.goPrefix) {
			out = append(out, m[2])
		}
	}
	sort.Strings(out)
	return out
}

func tsUnionValues(t *testing.T, path, union string) []string {
	t.Helper()
	blob, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: reading %s: %v", path, err)
	}
	src := string(blob)
	marker := "type " + union + " ="
	i := strings.Index(src, marker)
	if i < 0 {
		t.Fatalf("COULD NOT CHECK: %s declares no `%s`", path, marker)
	}
	rest := src[i:]
	j := strings.Index(rest, ";")
	if j < 0 {
		t.Fatalf("COULD NOT CHECK: `%s` in %s is not terminated by a semicolon", marker, path)
	}
	var out []string
	for _, m := range tsMemberRe.FindAllStringSubmatch(rest[:j], -1) {
		out = append(out, m[1])
	}
	sort.Strings(out)
	return out
}

// TestP02841ServerAndClientVocabulariesAgree fails the moment either side gains
// a value the other does not have.
func TestP02841ServerAndClientVocabulariesAgree(t *testing.T) {
	goRoot := goServerRoot(t)
	repoRoot := filepath.Dir(goRoot)

	for _, pair := range p0v2841Pairs {
		pair := pair
		t.Run(pair.name, func(t *testing.T) {
			goVals := goEnumValues(t, filepath.Join(goRoot, pair.goFile), pair)
			tsVals := tsUnionValues(t, filepath.Join(repoRoot, pair.tsFile), pair.tsUnion)

			// A zero-length side would make set equality trivially true against
			// another empty side and near-trivially false otherwise; either way
			// it is the extractor failing, not the contract.
			if len(goVals) == 0 {
				t.Fatalf("COULD NOT CHECK: extracted no Go values for prefix %q (type %q) from %s",
					pair.goPrefix, pair.goType, pair.goFile)
			}
			if len(tsVals) == 0 {
				t.Fatalf("COULD NOT CHECK: extracted no TS members for union %q from %s", pair.tsUnion, pair.tsFile)
			}
			t.Logf("go %s -> %v", pair.goFile, goVals)
			t.Logf("ts %s -> %v", pair.tsFile, tsVals)

			serverOnly := missing(goVals, tsVals)
			clientOnly := missing(tsVals, goVals)

			// THE TWO DIRECTIONS ARE NOT THE SAME DEFECT, so they are reported
			// separately rather than as "the sets differ".
			if len(serverOnly) > 0 {
				t.Errorf("the server can emit %v and the client has no arm for it. "+
					"A client narrower that drops an unknown value renders the ABSENCE of the concept, "+
					"which is how a degraded state paints as healthy (P0-405, P0-2841). "+
					"Add the arm in the same change as the Go constant.", serverOnly)
			}
			if len(clientOnly) > 0 {
				t.Errorf("the client has an arm for %v that the server cannot emit. "+
					"That is dead rendering code, and it hides the fact that the value was removed.", clientOnly)
			}
		})
	}
}
