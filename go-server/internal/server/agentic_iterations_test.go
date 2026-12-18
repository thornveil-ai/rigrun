// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import "testing"

// The agentic loop budget used to be a compile-time const of 25. That is fine
// for answering a question with a few tool calls and far too small for building
// an application, where each file written costs an iteration — the loop hit its
// ceiling with the project half-finished and reported completion.
func TestResolveAgenticIterations(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		requested int
		want      int
	}{
		{"unspecified uses the default", 0, AgenticDefaultMaxIterations},
		{"negative is not treated as a budget of zero", -1, AgenticDefaultMaxIterations},
		{"an explicit request is honored", 40, 40},
		{"a request at the ceiling is honored", AgenticMaxIterationsCeiling, AgenticMaxIterationsCeiling},
		{"beyond the ceiling is clamped", AgenticMaxIterationsCeiling + 1, AgenticMaxIterationsCeiling},
	}
	for _, tc := range cases {
		if got := resolveAgenticIterations(tc.requested); got != tc.want {
			t.Errorf("%s: resolveAgenticIterations(%d) = %d, want %d",
				tc.name, tc.requested, got, tc.want)
		}
	}
}

// A zero budget must never mean "stop before starting" — that would turn an
// omitted field into a loop that does nothing and calls it done.
func TestZeroIterationsNeverProducesAnEmptyLoop(t *testing.T) {
	t.Parallel()
	if resolveAgenticIterations(0) < 1 {
		t.Fatal("an unspecified budget resolved to a loop that cannot run")
	}
}

// The default has to be large enough for the work it exists to support.
func TestDefaultIterationsSuitMultiFileWork(t *testing.T) {
	t.Parallel()
	if AgenticDefaultMaxIterations <= 25 {
		t.Errorf("AgenticDefaultMaxIterations = %d; the old 25 was the bug",
			AgenticDefaultMaxIterations)
	}
	if AgenticMaxIterationsCeiling < AgenticDefaultMaxIterations {
		t.Error("the ceiling is below the default, so the default is unreachable")
	}
}
