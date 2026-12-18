// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package envutil

import "testing"

// FINISH.md P0-201.
//
// Three toggles were raw string comparisons in request paths:
//
//	RIGRUN_DISABLE_SPECULATIVE == "1"     so =true disabled nothing
//	RIGRUN_DEV_MODE            == "true"  so =1 enabled nothing
//	RIGRUN_ALLOW_HEADER_AUTH   == "true"  same
//
// All three failed closed, so nothing broke — but an operator who set
// RIGRUN_DEV_MODE=1 and saw nothing happen had no way to tell a REFUSED value
// from an IGNORED one. These two helpers are the fix, and the reason there are
// two of them is the direction an UNPARSEABLE value has to fail in.
//
// Every case below is asserted on both helpers where the answer differs, so a
// future "simplification" that collapses them into one function cannot pass.

func TestOptInIsAPermissionAndWithholdsItOnAnythingUnreadable(t *testing.T) {
	cases := []struct {
		raw  string
		want bool
		why  string
	}{
		{"", false, "unset is the documented default"},
		{"   ", false, "whitespace is unset"},
		{"1", true, "THE P0-201 CASE: =1 did not enable it before this change"},
		{"true", true, "the only value the old == comparison accepted"},
		{"TRUE", true, "case-insensitive, like every other toggle in this package"},
		{"yes", true, ""},
		{"on", true, ""},
		{"enabled", true, ""},
		{"0", false, ""},
		{"false", false, ""},
		{"off", false, ""},
		{"disabled", false, ""},
		{"ture", false, "a typo must not grant a privilege"},
		{"banana", false, "nor must anything else"},
	}
	for _, c := range cases {
		t.Run(c.raw, func(t *testing.T) {
			t.Setenv("RIGRUN_TEST_OPTIN", c.raw)
			if got := OptIn("RIGRUN_TEST_OPTIN"); got != c.want {
				t.Errorf("OptIn(%q) = %t, want %t. %s", c.raw, got, c.want, c.why)
			}
		})
	}
}

func TestRestrictionAppliesItselfOnAnythingUnreadable(t *testing.T) {
	// The asymmetry, and the whole point of having two helpers.
	//
	// A sibling agent found five toggles where a truthy word INVERTED the
	// control: RIGRUN_OFFLINE=yes turned the air gap OFF, because the parser
	// returned false for unrecognised input on a field named `disable`. False
	// is fail-CLOSED for a permission and fail-OPEN for a restriction, so an
	// unreadable value here has to mean "applied", not "ignored".
	cases := []struct {
		raw  string
		want bool
		why  string
	}{
		{"", false, "unset means the restriction is not in force; that is the default"},
		{"1", true, "the only value the old == comparison accepted"},
		{"true", true, "THE P0-201 CASE: =true disabled nothing before this change"},
		{"yes", true, ""},
		{"on", true, ""},
		{"0", false, ""},
		{"false", false, ""},
		{"off", false, ""},
		{"ture", true, "an operator typing this was trying to switch something OFF"},
		{"banana", true, "unreadable must not silently leave the restriction off"},
	}
	for _, c := range cases {
		t.Run(c.raw, func(t *testing.T) {
			t.Setenv("RIGRUN_TEST_RESTRICTION", c.raw)
			if got := Restriction("RIGRUN_TEST_RESTRICTION"); got != c.want {
				t.Errorf("Restriction(%q) = %t, want %t. %s", c.raw, got, c.want, c.why)
			}
		})
	}
}

// The two helpers must DISAGREE on an unparseable value. If they ever agree,
// one of them has been rewritten in terms of the other and the fail direction
// has been lost -- which is exactly the defect, one level up.
func TestTheTwoHelpersFailInOppositeDirections(t *testing.T) {
	t.Setenv("RIGRUN_TEST_BOTH", "ture")
	perm := OptIn("RIGRUN_TEST_BOTH")
	restr := Restriction("RIGRUN_TEST_BOTH")
	if perm != false || restr != true {
		t.Fatalf("on an unparseable value: OptIn=%t (want false), Restriction=%t (want true). "+
			"A permission must be withheld and a restriction must be applied; collapsing "+
			"them into one function loses that.", perm, restr)
	}
}

// Bool is the shared primitive, and both helpers must be reading its ERROR
// rather than its value. A helper that only looked at the bool would return
// false for "ture" in both directions and this would pass vacuously, so the
// error is asserted directly.
func TestBoolStillReportsUnparseableAsAnError(t *testing.T) {
	t.Setenv("RIGRUN_TEST_BOOL", "ture")
	v, set, err := Bool("RIGRUN_TEST_BOOL")
	if err == nil {
		t.Fatal("Bool returned no error for \"ture\"; both helpers above are then vacuous")
	}
	if v || set {
		t.Fatalf("Bool(%q) = (%t, %t, %v); an unparseable value must not read as set", "ture", v, set, err)
	}
}
