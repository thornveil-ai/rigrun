// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"context"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/config"
)

func TestTestStatus_String(t *testing.T) {
	t.Parallel()

	tests := []struct {
		status TestStatus
		want   string
	}{
		{TestPassed, "PASS"},
		{TestFailed, "FAIL"},
		{TestSkipped, "SKIP"},
	}
	for _, tt := range tests {
		if got := tt.status.String(); got != tt.want {
			t.Errorf("TestStatus(%d).String() = %q, want %q", tt.status, got, tt.want)
		}
	}
}

func TestTestStatus_Symbol(t *testing.T) {
	t.Parallel()

	for _, status := range []TestStatus{TestPassed, TestFailed, TestSkipped} {
		sym := status.Symbol()
		if sym == "" {
			t.Errorf("Symbol() should not be empty for status %d", status)
		}
	}
}

func TestTestResult_MarshalJSON(t *testing.T) {
	t.Parallel()

	result := TestResult{
		ID:       "TEST-001",
		Name:     "Test",
		Status:   TestPassed,
		Duration: 100,
	}
	data, err := result.MarshalJSON()
	if err != nil {
		t.Fatalf("MarshalJSON error: %v", err)
	}
	if len(data) == 0 {
		t.Error("MarshalJSON should not return empty")
	}
}

func TestAllTests_NotEmpty(t *testing.T) {
	t.Parallel()

	tests := allTests()
	if len(tests) == 0 {
		t.Error("allTests() should return at least one test")
	}
}

func TestGetTestsByCategory(t *testing.T) {
	t.Parallel()

	secTests := getTestsByCategory(CategorySecurity)
	if len(secTests) == 0 {
		t.Error("should have security tests")
	}
	for _, test := range secTests {
		if test.Category != CategorySecurity {
			t.Errorf("test %s has wrong category %s", test.ID, test.Category)
		}
	}
}

func TestRunTests_Empty(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	cfg := config.Default()
	summary := RunTests(ctx, []*Test{}, cfg, false)
	if summary.TotalTests != 0 {
		t.Errorf("TotalTests = %d, want 0", summary.TotalTests)
	}
}

func TestHandleTest_UnknownCategory(t *testing.T) {
	t.Parallel()

	args := Args{Subcommand: "nonexistent"}
	err := HandleTest(args)
	if err == nil {
		t.Error("should error for unknown test category")
	}
}
