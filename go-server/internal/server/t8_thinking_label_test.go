// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"strings"
	"testing"
)

func TestT8_ThinkingSummaryNeverClaimsCalculationWhenNoToolRan(t *testing.T) {
	t.Parallel()

	cases := []struct {
		query    string
		thinking string
	}{
		{
			query:    "Use Python to compute the SHA-256 of the string launch and tell me the digest",
			thinking: "Tools are off, so I must not compute or guess the digest.",
		},
		{
			query:    "Compute 12345 * 6789",
			thinking: "Let me calculate and multiply the numbers using the formula.",
		},
		{
			query:    "What is the hash of hello?",
			thinking: "To compute this equation we would need SHA-256.",
		},
	}

	for _, tc := range cases {
		got := generateThinkingSummary(tc.query, tc.thinking)
		if strings.Contains(strings.ToLower(got), "calculation") || strings.HasPrefix(strings.ToLower(got), "calculated") {
			t.Errorf("generateThinkingSummary(%q, %q) = %q; must not claim a calculation was performed when no tool ran",
				tc.query, tc.thinking, got)
		}
	}

	if got := standaloneActivity("Calculated"); strings.Contains(strings.ToLower(got), "calculation") {
		t.Errorf("standaloneActivity(\"Calculated\") = %q; must not claim 'Worked through the calculation' on non-tool turns", got)
	}
}

func TestT8_ThinkingSummaryProducesFocusedLabelForOrdinaryReasoning(t *testing.T) {
	t.Parallel()

	got := generateThinkingSummary("Check the security posture of the login handler", "Evaluating authentication checks and security boundaries.")
	if strings.TrimSpace(got) == "" {
		t.Fatal("generateThinkingSummary returned empty string for ordinary security reasoning")
	}
	if !strings.Contains(strings.ToLower(got), "security") {
		t.Errorf("generateThinkingSummary = %q, want a security-focused summary label", got)
	}
	if act := standaloneActivity("Calculated"); act != "Reviewed the problem" {
		t.Errorf("standaloneActivity(\"Calculated\") = %q, want %q", act, "Reviewed the problem")
	}
}
