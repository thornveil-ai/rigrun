// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// FINISH.md P3-195, grouped item. THE PROSE THAT HEADS THE INVENTORY WAS NOT
// COMPARED TO THE INVENTORY.
//
// openapi-undocumented.txt opens by telling the reader three numbers:
//
//	# The server registers 388 routes. openapi.yaml documents 54 of them. These
//	# are the other 334.
//
// The LIST underneath it has been checked in both directions since P1-41 --
// TestUndocumentedRoutesAreTheOnesDeclaredUndocumented fails on a route that is
// neither documented nor listed, and on a listed route the server no longer
// registers. The three numbers in the sentence above it were checked by nobody,
// and the file's own header says they had already drifted once ("Those three
// numbers were 378 / 49 / 329").
//
// The same drift was live in a second place when this test was written, and it
// is the file that OWNS the gate: openapi_contract_test.go's own header said
// "328 registered routes are still undocumented" and "the 48 documented
// operations" -- 334 and 54 in fact. Both corrected, and both now derived here.
//
// This is the P0-130 shape in miniature: a published figure with no re-runnable
// derivation drifts, and every reader downstream believes it. The rule the
// project settled on is that every published number carries a command that
// reproduces it. These are published numbers -- they are the first thing a
// reviewer of the HTTP surface reads -- so they get one.
//
// A missing pattern is a FAILURE and never a skip. That is the whole lesson of
// P0-88, P3-185, P0-128, P0-130 and P3-195: five instruments in this effort
// have printed a confident pass because they could not perceive the thing they
// existed to check. If somebody rewords a sentence below, this test goes red
// and they re-anchor it; it does not quietly stop checking.
func TestPublishedRouteCountsReproduceFromTheTree(t *testing.T) {
	t.Parallel()

	registered := len(registeredRoutes(t))
	documented := len(specOperations(t))

	inventoryPath := filepath.Join(goServerRoot(t), undocumentedInventoryFile)
	rawInventory, err := os.ReadFile(inventoryPath)
	if err != nil {
		t.Fatalf("reading %s: %v", undocumentedInventoryFile, err)
	}
	listed := 0
	for _, line := range strings.Split(string(rawInventory), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		listed++
	}

	// The arithmetic the prose asserts, checked before the prose is. If these
	// three do not add up, the sentence being "right" would only mean it
	// reproduced a wrong split faithfully.
	if documented+listed != registered {
		t.Fatalf("documented (%d) + listed (%d) = %d, and the server registers %d. "+
			"The inventory and the spec do not partition the surface, so no wording of the "+
			"header can be true.", documented, listed, documented+listed, registered)
	}

	// Comment prose is read with the comment markers still on it: these are the
	// lines as a person sees them, and the sentences wrap, so each file is
	// flattened to one whitespace-collapsed string before matching.
	//
	// Every pattern below is (?i). Sentence case is not a fact about the tree --
	// "Padding the spec" opens a sentence and "padding the spec" continues one --
	// and a case-sensitive pattern turned a reflow into a missing-claim failure on
	// the first run of this test. Matching case-insensitively keeps the failure
	// meaning "the claim is gone", which is the only thing it should mean.
	flatten := func(s string) string {
		return strings.Join(strings.Fields(strings.NewReplacer("#", " ", "//", " ").Replace(s)), " ")
	}

	contractTestPath := filepath.Join("openapi_contract_test.go")
	rawContract, err := os.ReadFile(contractTestPath)
	if err != nil {
		t.Fatalf("reading %s: %v", contractTestPath, err)
	}

	claims := []struct {
		file  string
		text  string
		what  string
		re    *regexp.Regexp
		want  int
		fixes string
	}{
		{
			file: undocumentedInventoryFile, text: flatten(string(rawInventory)),
			what: "routes the server registers",
			re:   regexp.MustCompile(`(?i)registers (\d+) routes`), want: registered,
			fixes: "go test ./internal/server/ -run TestPublishedRouteCountsReproduceFromTheTree -v",
		},
		{
			file: undocumentedInventoryFile, text: flatten(string(rawInventory)),
			what: "operations openapi.yaml documents",
			re:   regexp.MustCompile(`(?i)documents (\d+) of them`), want: documented,
		},
		{
			file: undocumentedInventoryFile, text: flatten(string(rawInventory)),
			what: "routes listed in this file",
			re:   regexp.MustCompile(`(?i)are the other (\d+)`), want: listed,
		},
		{
			file: contractTestPath, text: flatten(string(rawContract)),
			what: "registered routes still undocumented",
			re:   regexp.MustCompile(`(?i)A STATED BOUNDARY\. (\d+) registered routes are still undocumented`), want: listed,
		},
		{
			file: contractTestPath, text: flatten(string(rawContract)),
			what: "hasty stubs the spec is not padded with",
			re:   regexp.MustCompile(`(?i)padding the spec with (\d+) hasty stubs`), want: listed,
		},
		{
			file: contractTestPath, text: flatten(string(rawContract)),
			what: "documented operations whose schemas are not claimed correct",
			re:   regexp.MustCompile(`(?i)that the (\d+) documented operations have`), want: documented,
		},
	}

	for _, c := range claims {
		m := c.re.FindStringSubmatch(c.text)
		if m == nil {
			t.Errorf("%s: the sentence claiming %q no longer matches %v.\n"+
				"This is a FAILURE and not a skip on purpose. A count gate that stops finding its "+
				"sentence and exits 0 is the fifth instrument failure of this effort repeated; "+
				"re-anchor the pattern on the new wording, or delete the claim.",
				c.file, c.what, c.re)
			continue
		}
		got, convErr := strconv.Atoi(m[1])
		if convErr != nil {
			t.Errorf("%s: %q is not a number in %q", c.file, m[1], m[0])
			continue
		}
		if got != c.want {
			hint := c.fixes
			if hint == "" {
				hint = "re-run this test for the current figures"
			}
			t.Errorf("%s says %d %s; the tree has %d.\n  sentence: %q\n  fix: correct the prose (%s)",
				c.file, got, c.what, c.want, m[0], hint)
		}
	}

	// ------------------------------------------------------------------
	// FINISH.md P0-278 -- THE GATE NOW READS THE FILE THAT SHIPS.
	//
	// Everything above gates `openapi-undocumented.txt` and
	// `openapi_contract_test.go`. Neither is published. `openapi.yaml` IS -- it
	// is the artefact a stranger generates a client from -- and this gate had
	// never opened it, which is how its own description came to publish a
	// route-count triple wrong in all three figures while six claims about two
	// unpublished files stayed green.
	//
	// 48G deleted the drifted numbers rather than correcting them, on P3-215's
	// reasoning that the cure for a third copy of a gated number is to remove
	// the copy. This is the other half of that move, and it is the stricter and
	// cheaper of the two options P0-278 named: rather than adding three more
	// claims that would have to be maintained, assert the counts are ABSENT, so
	// the deletion is ENFORCED rather than trusted.
	//
	// SCOPED TO info.description ON PURPOSE. A bare integer is not a defect --
	// ports, examples, status codes and byte limits are all legitimately numbers
	// in a spec. The defect is a route COUNT written in the prose a reader takes
	// as a summary of the surface, and that prose is one field.
	//
	// AND IT CARRIES ITS OWN POSITIVE CONTROL. An absence check passes trivially
	// if the thing it reads is empty or gone -- the vacuous-gate family this
	// repository has now found twelve members of -- so the sentence that PROMISES
	// the absence is required to still be there. Delete the paragraph and this
	// fails rather than going quiet.
	rawSpec, err := os.ReadFile(filepath.Join(goServerRoot(t), "openapi.yaml"))
	if err != nil {
		t.Fatalf("reading openapi.yaml: %v", err)
	}
	var spec struct {
		Info struct {
			Description string `yaml:"description"`
		} `yaml:"info"`
	}
	if err := yaml.Unmarshal(rawSpec, &spec); err != nil {
		t.Fatalf("openapi.yaml does not parse: %v", err)
	}
	desc := spec.Info.Description
	if len(desc) < 500 {
		t.Fatalf("openapi.yaml info.description is %d characters; this check reads that "+
			"field and an empty one would make every assertion below pass without "+
			"examining anything", len(desc))
	}
	if !strings.Contains(desc, "The exact counts are deliberately NOT repeated here") {
		t.Error("openapi.yaml info.description no longer states that the counts are not " +
			"repeated there. That sentence is what the absence check below enforces; " +
			"without it the check is an assertion about nothing. Restore it, or delete " +
			"this claim deliberately.")
	}
	for _, n := range []struct {
		value int
		what  string
	}{
		{registered, "routes the server registers"},
		{documented, "operations openapi.yaml documents"},
		{listed, "routes listed as undocumented"},
	} {
		if regexp.MustCompile(`\b` + strconv.Itoa(n.value) + `\b`).MatchString(desc) {
			t.Errorf("openapi.yaml info.description contains %d, which is the current count of "+
				"%s. That number is gated in openapi-undocumented.txt and in "+
				"openapi_contract_test.go; a third copy in the PUBLISHED file is a figure "+
				"with no derivation, and the last one drifted in all three digits without "+
				"anything noticing. Say where the numbers live, not what they are.",
				n.value, n.what)
		}
	}

	t.Log(fmt.Sprintf("registered=%d documented=%d listed=%d", registered, documented, listed))
}
