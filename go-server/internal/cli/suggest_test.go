// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"testing"
)

func TestSuggestCommand_ExactMatch(t *testing.T) {
	t.Parallel()

	// Exact match should return empty (no suggestion needed)
	result := SuggestCommand("ask")
	if result != "" {
		t.Errorf("exact match should return empty, got %q", result)
	}
}

func TestSuggestCommand_Typos(t *testing.T) {
	t.Parallel()

	tests := []struct {
		input string
		want  string
	}{
		{"aske", "ask"},
		{"statsus", "status"},
		{"confg", "config"},
		{"dcotor", "doctor"},
		{"sesion", "session"},
		{"audt", "audit"},
		{"hepl", "help"},
	}
	for _, tt := range tests {
		t.Run(tt.input, func(t *testing.T) {
			t.Parallel()

			got := SuggestCommand(tt.input)
			if got != tt.want {
				t.Errorf("SuggestCommand(%q) = %q, want %q", tt.input, got, tt.want)
			}
		})
	}
}

func TestSuggestCommand_NoMatch(t *testing.T) {
	t.Parallel()

	result := SuggestCommand("xyzabc123")
	if result != "" {
		t.Errorf("completely wrong input should return empty, got %q", result)
	}
}

func TestSuggestCommand_ShortInput(t *testing.T) {
	t.Parallel()

	result := SuggestCommand("x")
	if result != "" {
		t.Errorf("very short input should return empty, got %q", result)
	}
}

func TestLevenshteinDistance(t *testing.T) {
	t.Parallel()

	tests := []struct {
		s1, s2 string
		want   int
	}{
		{"", "", 0},
		{"abc", "", 3},
		{"", "abc", 3},
		{"abc", "abc", 0},
		{"abc", "abd", 1},
		{"kitten", "sitting", 3},
	}
	for _, tt := range tests {
		t.Run(tt.s1+"_"+tt.s2, func(t *testing.T) {
			t.Parallel()

			if got := levenshteinDistance(tt.s1, tt.s2); got != tt.want {
				t.Errorf("levenshteinDistance(%q, %q) = %d, want %d", tt.s1, tt.s2, got, tt.want)
			}
		})
	}
}

func TestMin3(t *testing.T) {
	t.Parallel()

	tests := []struct {
		a, b, c, want int
	}{
		{1, 2, 3, 1},
		{3, 1, 2, 1},
		{2, 3, 1, 1},
		{1, 1, 1, 1},
		{0, 5, 5, 0},
	}
	for _, tt := range tests {
		if got := min3(tt.a, tt.b, tt.c); got != tt.want {
			t.Errorf("min3(%d, %d, %d) = %d, want %d", tt.a, tt.b, tt.c, got, tt.want)
		}
	}
}
