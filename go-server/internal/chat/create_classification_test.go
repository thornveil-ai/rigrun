// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// FINISH.md P3-192.
//
// The row is a correction to an earlier assessment, and the sentence that
// matters is: "a security default applied deep in a service layer can silently
// defeat a gate reasoning about absence." These tests pin the three properties
// that make the remaining default safe to keep: it is single-sourced, it is
// distinguishable from a chosen marking, and it never accepts a value the rest
// of the server would not recognise.

func TestResolveCreateClassificationReportsWhetherItDefaulted(t *testing.T) {
	// An absent marking takes the default AND says that it did. The bool is the
	// whole point of the function: without it, "the user chose UNCLASSIFIED"
	// and "nobody said anything" are the same record.
	got, defaulted, err := ResolveCreateClassification("")
	if err != nil {
		t.Fatalf("ResolveCreateClassification(%q) returned error %v, want nil", "", err)
	}
	if got != DefaultCreateClassification {
		t.Errorf("ResolveCreateClassification(%q) = %q, want %q", "", got, DefaultCreateClassification)
	}
	if !defaulted {
		t.Errorf("ResolveCreateClassification(%q) reported defaulted=false, want true -- an absent marking that reports itself as chosen is the silent default P3-192 is about", "")
	}

	// A marking the caller CHOSE is reported as chosen, even when the value it
	// chose happens to equal the default. These two cases produce identical
	// records if the bool is dropped.
	got, defaulted, err = ResolveCreateClassification("unclassified")
	if err != nil {
		t.Fatalf("ResolveCreateClassification(%q) returned error %v, want nil", "unclassified", err)
	}
	if got != "unclassified" {
		t.Errorf("ResolveCreateClassification(%q) = %q, want %q", "unclassified", got, "unclassified")
	}
	if defaulted {
		t.Errorf("ResolveCreateClassification(%q) reported defaulted=true, want false -- an explicitly chosen UNCLASSIFIED is not the same fact as an absent one", "unclassified")
	}

	// A higher marking survives. This is the case P0-127 broke and P3-192
	// records: a caller asking for `secret` used to get a record marked
	// `unclassified`, which is the one value BOTH egress gates permit, so the
	// conversation was publicly shareable and exportable.
	got, defaulted, err = ResolveCreateClassification("secret")
	if err != nil {
		t.Fatalf("ResolveCreateClassification(%q) returned error %v, want nil", "secret", err)
	}
	if got != "secret" || defaulted {
		t.Errorf("ResolveCreateClassification(%q) = (%q, %v), want (%q, false)", "secret", got, defaulted, "secret")
	}
}

func TestResolveCreateClassificationRefusesUnrecognisedMarkings(t *testing.T) {
	// Whitespace is NOT absence. " " is a caller that sent something wrong, and
	// flattening it into the default would be the same conversion in disguise.
	// Case matters too: the client speaks uppercase and the store speaks
	// lowercase (P3-126), so "UNCLASSIFIED" arriving here means a boundary
	// failed to normalise and must be refused, not guessed at.
	for _, bad := range []string{" ", "\t", "UNCLASSIFIED", "Secret", "top secret", "banana", "unclassified "} {
		got, defaulted, err := ResolveCreateClassification(bad)
		if err == nil {
			t.Errorf("ResolveCreateClassification(%q) = (%q, %v, nil), want an error -- an unrecognised marking that is accepted here lands in the store and is refused by every gate forever", bad, got, defaulted)
		}
		if got != "" {
			t.Errorf("ResolveCreateClassification(%q) returned value %q alongside its error; a refused marking must not also produce one", bad, got)
		}
	}
}

// TestDefaultClassificationHasOneSource is the "one concept, written once" gate
// for this particular concept.
//
// The literal `= "unclassified"` was written in TWO places in this package --
// Service.CreateConversation and ValidateCreateConversation -- which is how a
// security default comes to have two policies: a fix to either one leaves the
// other in place, and nothing in the type system connects them. This scans the
// package's own non-test source and fails if the assignment reappears anywhere
// except the single named constant.
//
// Deliberately a source scan and not a behavioural check: the defect being
// prevented is DUPLICATION, which by construction is invisible to a test that
// calls the code, because both copies agree until the day one of them is
// edited.
func TestDefaultClassificationHasOneSource(t *testing.T) {
	// Matches `classification = "unclassified"`, `x := "unclassified"` and the
	// bare const declaration, in any casing of the identifier.
	assign := regexp.MustCompile(`(?i)[A-Za-z_][A-Za-z0-9_.]*\s*:?=\s*"unclassified"`)

	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("reading package directory: %v", err)
	}

	var offenders []string
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		src, err := os.ReadFile(filepath.Join(".", name))
		if err != nil {
			t.Fatalf("reading %s: %v", name, err)
		}
		for i, line := range strings.Split(string(src), "\n") {
			trimmed := strings.TrimSpace(line)
			// Comments explain the rule; they are not the rule.
			if strings.HasPrefix(trimmed, "//") {
				continue
			}
			if !assign.MatchString(line) {
				continue
			}
			// The one permitted source.
			if name == "types.go" && strings.Contains(line, "DefaultCreateClassification") {
				continue
			}
			offenders = append(offenders, name+":"+itoa(i+1)+": "+trimmed)
		}
	}

	if len(offenders) > 0 {
		t.Errorf("the create-time classification default is assigned outside its single source (chat.DefaultCreateClassification in types.go).\n"+
			"P3-192: a security default with more than one copy is one edit away from two policies, and this exact literal was previously written twice.\n"+
			"Use ResolveCreateClassification instead. Offending lines:\n  %s", strings.Join(offenders, "\n  "))
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}
