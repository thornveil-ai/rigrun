// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// content_types_declared_test.go - P4-29: the declared content types are the
// ones the struct can carry.
//
// The defect this pins is a DOCUMENTATION defect with a data-loss consequence.
// MessageContent.Type promised "image", "file" and "error"; the struct has no
// field able to hold any of them. Nothing constructed one, so nothing was lost
// -- but the next person to add image support reads that list, believes the
// schema accommodates it, and loses the payload at the first marshal.
//
// A test asserting "Type is a string" or "the struct marshals" would pass over
// that forever, which is why this one reads the SOURCE instead. Both halves of
// the claim are extracted from types.go: the names in the Type field's comment,
// and the `// For type="X":` markers that introduce the fields carrying each
// one. If they disagree, the declaration is lying again.
//
// COST OF THIS SHAPE, stated because it is the argument for using it elsewhere:
// it is source-text parsing, so it is coupled to the comment format in
// types.go, and a legitimate reformatting there breaks it. That is the price of
// gating a claim that lives only in a comment. It is worth paying here because
// the claim is a schema contract; it would not be worth paying for prose.

package chat

import (
	"os"
	"regexp"
	"sort"
	"strings"
	"testing"
)

var (
	// The `Type string ...` line's trailing comment: the DECLARED set.
	declaredTypesRe = regexp.MustCompile(`(?m)^\s*Type string \x60json:"type"\x60 // (.+)$`)
	// The `// For type="X":` markers: the CARRIED set.
	carriedTypeRe = regexp.MustCompile(`(?m)^\s*// For type="([^"]+)":`)
)

// TestDeclaredContentTypesHaveFields is the gate.
func TestDeclaredContentTypesHaveFields(t *testing.T) {
	src, err := os.ReadFile("types.go")
	if err != nil {
		t.Fatalf("reading types.go: %v", err)
	}
	text := string(src)

	declMatch := declaredTypesRe.FindStringSubmatch(text)
	if declMatch == nil {
		t.Fatalf("could not find the MessageContent.Type declaration line in types.go. " +
			"If the field was reformatted, this gate needs updating -- do NOT delete it: " +
			"it is the only thing stopping the type list from promising fields that do not exist.")
	}

	var declared []string
	for _, part := range strings.Split(declMatch[1], ",") {
		if p := strings.TrimSpace(part); p != "" {
			declared = append(declared, p)
		}
	}

	carried := map[string]bool{}
	for _, m := range carriedTypeRe.FindAllStringSubmatch(text, -1) {
		carried[m[1]] = true
	}

	// SANITY FLOOR. Without this, a regex that silently stops matching yields
	// two empty sets that agree perfectly, and the gate reports success having
	// checked nothing -- which is the exact instrument failure it exists to
	// prevent, reproduced inside itself.
	if len(declared) < 2 || len(carried) < 2 {
		t.Fatalf("extraction produced declared=%v carried=%v; at least two of each are expected. "+
			"The gate is not reading types.go, so it is not checking anything.",
			declared, sortedKeys(carried))
	}

	for _, typ := range declared {
		if !carried[typ] {
			t.Errorf("MessageContent.Type declares %q, but no field in the struct is marked "+
				"`// For type=%q:` -- so a message of that type serialises to {\"type\":%q} and "+
				"its payload is dropped. Either add the field, or remove the name from the "+
				"comment and record where that content actually lives (see the image/file/error "+
				"note above the struct).", typ, typ, typ)
		}
	}

	// THE OTHER DIRECTION. A field group with no name in the list is the same
	// contract broken from the opposite side: the struct can carry something
	// the declaration does not admit to, so nobody knows to send it.
	for typ := range carried {
		found := false
		for _, d := range declared {
			if d == typ {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("MessageContent has fields marked `// For type=%q:` but %q is not in the "+
				"Type field's declared list; the struct can carry content the declaration "+
				"does not admit to", typ, typ)
		}
	}
}

// TestRemovedContentTypesStayRemoved names the three specifically.
//
// The gate above is structural and would be satisfied by re-adding "image"
// together with an `// For type="image":` marker over a field that does not
// actually work. This one states the decision: attachments are Metadata and a
// failed turn is Status, and reversing either is a store migration rather than
// a comment edit.
func TestRemovedContentTypesStayRemoved(t *testing.T) {
	src, err := os.ReadFile("types.go")
	if err != nil {
		t.Fatalf("reading types.go: %v", err)
	}
	declMatch := declaredTypesRe.FindStringSubmatch(string(src))
	if declMatch == nil {
		t.Fatal("could not find the MessageContent.Type declaration line in types.go")
	}
	declared := declMatch[1]

	for _, gone := range []string{"image", "file", "error"} {
		for _, part := range strings.Split(declared, ",") {
			if strings.TrimSpace(part) == gone {
				t.Errorf("%q is back in MessageContent.Type's declared list. P4-29 removed it "+
					"because the struct cannot carry it: attachments live in Message.Metadata "+
					"under \"attachments\" and a failed turn is Message.Status/Message.Error. "+
					"Putting the name back without a migration recreates the silent drop.", gone)
			}
		}
	}
}

func sortedKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
