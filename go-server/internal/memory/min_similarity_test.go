// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package memory

import "testing"

func TestDefaultMinSimilarity(t *testing.T) {
	cases := []struct {
		name string
		env  string
		set  bool
		want float64
	}{
		{"unset -> 0.65 default", "", false, 0.65},
		{"empty -> default", "", true, 0.65},
		{"valid override", "0.72", true, 0.72},
		{"zero is valid", "0", true, 0},
		{"one is valid", "1", true, 1},
		{"out of range high -> default", "1.5", true, 0.65},
		{"negative -> default", "-0.1", true, 0.65},
		{"garbage -> default", "bogus", true, 0.65},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if c.set {
				t.Setenv("RIGRUN_MEMORY_MIN_SIMILARITY", c.env)
			} else {
				t.Setenv("RIGRUN_MEMORY_MIN_SIMILARITY", "")
			}
			if got := DefaultSearchOptions().MinSimilarity; got != c.want {
				t.Errorf("MinSimilarity = %v, want %v", got, c.want)
			}
		})
	}
}
