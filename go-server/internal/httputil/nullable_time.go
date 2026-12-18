// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package httputil

import "time"

// NullableTime renders "this timestamp was never set" as JSON `null`.
//
// ---------------------------------------------------------------------------
// FINISH.md P0-982 -- `,omitempty` ON A NON-POINTER time.Time NEVER OMITS
// ---------------------------------------------------------------------------
//
// encoding/json omits a field tagged `,omitempty` when its value is the zero
// value FOR ITS KIND, and a struct has no empty kind. time.Time is a struct.
// So this, which reads as "absent when unset":
//
//	type T struct {
//	    ExpiresAt time.Time `json:"expires_at,omitempty"`
//	}
//	json.Marshal(T{})  ->  {"expires_at":"0001-01-01T00:00:00Z"}
//
// ships a real, parseable, year-1 timestamp to every client, which then reads
// it as a date in the past. Measured consequences in this repo:
//
//   - every non-expiring API key rendered "expired" (APIKeyManager.tsx treats a
//     truthy past `expires_at` as expiry),
//   - a key that had never been used rendered "Jan 1, 1, 12:00 AM",
//   - a RUNNING build computed its elapsed time from `ended_at`, landing at
//     about MINUS 2022 YEARS and rendering a card with no timer at all.
//
// A timestamp that may legitimately be unset therefore has to be a *time.Time,
// tagged WITHOUT `,omitempty` so the key is always present and the absence is
// spelled `null` rather than inferred from a missing key. This helper is the
// one conversion, so no handler re-derives it.
//
// The gate that keeps the class dead is TestOmitemptyNeverLiesAboutAType, in
// p0_982_omitempty_never_omits_a_struct_test.go beside this file. It permits
// exactly two remediations: this pointer, or dropping a tag that was never
// doing anything.
func NullableTime(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}
