// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package httputil

import (
	"encoding/json"
	"testing"
	"time"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-982 — the remediation that costs nothing, PROVED rather than
// asserted.
// ---------------------------------------------------------------------------
//
// 32 of the 37 offending fields were fixed by deleting `,omitempty` and
// nothing else. That is only safe if the deletion cannot change a single byte
// on the wire, and the claim "the tag was inert" is exactly the sort of thing
// that reads as obvious and turns out to have an exception. So it is measured.
//
// It also measures the DEFECT itself in the same breath: `withTag` is the tag
// spelling that shipped, and its marshalled form contains a year-1 timestamp.
// If a future Go release ever did teach encoding/json to treat a zero struct as
// empty, TestTheTagNeverOmitted below fails and tells whoever is reading that
// the 32 tag-drops are no longer no-ops.
// ---------------------------------------------------------------------------

type omitemptyWithTag struct {
	Name      string    `json:"name"`
	ExpiresAt time.Time `json:"expires_at,omitempty"`
	EndedAt   time.Time `json:"ended_at,omitempty"`
}

type omitemptyWithoutTag struct {
	Name      string    `json:"name"`
	ExpiresAt time.Time `json:"expires_at"`
	EndedAt   time.Time `json:"ended_at"`
}

// TestTheTagNeverOmitted is the defect, as an executable statement.
func TestTheTagNeverOmitted(t *testing.T) {
	t.Parallel()

	raw, err := json.Marshal(omitemptyWithTag{Name: "k"})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: marshalling the tagged struct: %v", err)
	}
	got := string(raw)
	const want = `{"name":"k","expires_at":"0001-01-01T00:00:00Z","ended_at":"0001-01-01T00:00:00Z"}`
	if got != want {
		t.Fatalf("`,omitempty` on a non-pointer time.Time behaved differently from the measured "+
			"behaviour this wave is built on.\n got: %s\nwant: %s\n\n"+
			"If encoding/json now OMITS these, the 32 tag-drops in this wave are no longer "+
			"byte-identical and every one of them needs re-reading.", got, want)
	}

	// And the shape the client was reading: a real, parseable date in the past.
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("COULD NOT CHECK: re-decoding: %v", err)
	}
	v, ok := decoded["expires_at"].(string)
	if !ok {
		t.Fatalf("expires_at decoded as %T, not the string a client parses", decoded["expires_at"])
	}
	parsed, err := time.Parse(time.RFC3339, v)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: the emitted value does not parse as RFC 3339: %v", err)
	}
	if !parsed.Before(time.Now()) {
		t.Fatalf("the emitted zero timestamp %s is not in the past; the expiry misreading "+
			"this wave fixes depended on it being so", parsed)
	}
}

// TestDroppingTheTagIsByteIdenticalOnTheWire is the licence for remediation (b).
func TestDroppingTheTagIsByteIdenticalOnTheWire(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name    string
		expires time.Time
		ended   time.Time
	}{
		{"both zero", time.Time{}, time.Time{}},
		{"one set", time.Date(2026, 9, 18, 12, 0, 0, 0, time.UTC), time.Time{}},
		{"both set", time.Date(2026, 9, 18, 12, 0, 0, 0, time.UTC), time.Date(2027, 1, 2, 3, 4, 5, 0, time.UTC)},
		{"sub-second", time.Date(2026, 9, 18, 12, 0, 0, 123456789, time.UTC), time.Time{}},
		{"non-UTC zone", time.Date(2026, 9, 18, 12, 0, 0, 0, time.FixedZone("x", -5*3600)), time.Time{}},
	}

	for _, tc := range cases {
		withTag, err := json.Marshal(omitemptyWithTag{Name: "k", ExpiresAt: tc.expires, EndedAt: tc.ended})
		if err != nil {
			t.Fatalf("COULD NOT CHECK: %s: marshalling tagged: %v", tc.name, err)
		}
		withoutTag, err := json.Marshal(omitemptyWithoutTag{Name: "k", ExpiresAt: tc.expires, EndedAt: tc.ended})
		if err != nil {
			t.Fatalf("COULD NOT CHECK: %s: marshalling untagged: %v", tc.name, err)
		}
		if string(withTag) != string(withoutTag) {
			t.Errorf("%s: dropping `,omitempty` changed the bytes.\n with: %s\nwithout: %s",
				tc.name, withTag, withoutTag)
		}
	}
}

// TestNullableTimeSpellsAbsenceAsNull covers the other remediation.
func TestNullableTimeSpellsAbsenceAsNull(t *testing.T) {
	t.Parallel()

	type view struct {
		ExpiresAt *time.Time `json:"expires_at"`
	}

	raw, err := json.Marshal(view{ExpiresAt: NullableTime(time.Time{})})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: marshalling: %v", err)
	}
	if string(raw) != `{"expires_at":null}` {
		t.Errorf("a never-expiring key must be null, got %s", raw)
	}

	set := time.Date(2026, 9, 18, 12, 0, 0, 0, time.UTC)
	raw, err = json.Marshal(view{ExpiresAt: NullableTime(set)})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: marshalling: %v", err)
	}
	if string(raw) != `{"expires_at":"2026-09-18T12:00:00Z"}` {
		t.Errorf("a real expiry must survive intact, got %s", raw)
	}

	// The key is ALWAYS present. `,omitempty` on the pointer would drop it, and
	// a missing key is a third state the client would have to handle.
	var decoded map[string]json.RawMessage
	if err := json.Unmarshal([]byte(`{"expires_at":null}`), &decoded); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	if _, ok := decoded["expires_at"]; !ok {
		t.Error("expires_at must be present-and-null, not absent")
	}
}
