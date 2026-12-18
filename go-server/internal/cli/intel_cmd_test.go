// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"math"
	"strings"
	"testing"
	"time"
)

// =============================================================================
// getModulesForDepth TESTS
// =============================================================================

func TestGetModulesForDepth_Quick(t *testing.T) {
	t.Parallel()

	modules := getModulesForDepth(IntelDepthQuick)
	if len(modules) != 3 {
		t.Errorf("Quick depth: got %d modules, want 3", len(modules))
	}
	// Quick should include overview, funding, products
	for _, want := range []string{"overview", "funding", "products"} {
		if !contains(modules, want) {
			t.Errorf("Quick depth: missing module %q", want)
		}
	}
}

func TestGetModulesForDepth_Standard(t *testing.T) {
	t.Parallel()

	modules := getModulesForDepth(IntelDepthStandard)
	if len(modules) != 9 {
		t.Errorf("Standard depth: got %d modules, want 9", len(modules))
	}
}

func TestGetModulesForDepth_Deep(t *testing.T) {
	t.Parallel()

	modules := getModulesForDepth(IntelDepthDeep)
	if len(modules) != 9 {
		t.Errorf("Deep depth: got %d modules, want 9", len(modules))
	}
}

func TestGetModulesForDepth_DifferentCounts(t *testing.T) {
	t.Parallel()

	quick := getModulesForDepth(IntelDepthQuick)
	standard := getModulesForDepth(IntelDepthStandard)
	if len(quick) >= len(standard) {
		t.Errorf("Quick (%d modules) should have fewer modules than Standard (%d modules)",
			len(quick), len(standard))
	}
}

func TestGetModulesForDepth_UnknownDefaultsToStandard(t *testing.T) {
	t.Parallel()

	modules := getModulesForDepth(IntelDepth("unknown"))
	standard := getModulesForDepth(IntelDepthStandard)
	if len(modules) != len(standard) {
		t.Errorf("Unknown depth: got %d modules, want %d (same as standard)",
			len(modules), len(standard))
	}
}

// =============================================================================
// buildModuleQuery TESTS
// =============================================================================

func TestBuildModuleQuery_KnownModules(t *testing.T) {
	t.Parallel()

	tests := []struct {
		module      string
		wantContain string
	}{
		{"overview", "company overview"},
		{"funding", "funding rounds"},
		{"leadership", "CEO leadership"},
		{"products", "products services"},
		{"technology", "technology stack"},
		{"news", "news 2025"},
		{"market", "market position"},
		{"competitive", "competitors comparison"},
		{"recommendations", "strategic analysis"},
	}

	for _, tc := range tests {
		t.Run(tc.module, func(t *testing.T) {
			t.Parallel()

			query := buildModuleQuery("TestCo", tc.module)
			if !strings.Contains(query, "TestCo") {
				t.Errorf("buildModuleQuery(%q, %q) = %q; missing company name", "TestCo", tc.module, query)
			}
			if !strings.Contains(query, tc.wantContain) {
				t.Errorf("buildModuleQuery(%q, %q) = %q; missing %q", "TestCo", tc.module, query, tc.wantContain)
			}
		})
	}
}

func TestBuildModuleQuery_UnknownModule(t *testing.T) {
	t.Parallel()

	query := buildModuleQuery("Acme", "unknownmod")
	if query != "Acme unknownmod" {
		t.Errorf("buildModuleQuery for unknown module = %q, want %q", query, "Acme unknownmod")
	}
}

// =============================================================================
// getURLsForModule TESTS
// =============================================================================

func TestGetURLsForModule_Products(t *testing.T) {
	t.Parallel()

	urls := getURLsForModule("OpenAI", "products")
	if len(urls) == 0 {
		t.Fatal("getURLsForModule(OpenAI, products) returned no URLs")
	}
	// Should contain /products paths
	hasProducts := false
	for _, u := range urls {
		if strings.Contains(u, "/products") {
			hasProducts = true
			break
		}
	}
	if !hasProducts {
		t.Error("products module URLs should contain /products path")
	}
}

func TestGetURLsForModule_Technology(t *testing.T) {
	t.Parallel()

	urls := getURLsForModule("Anthropic", "technology")
	if len(urls) == 0 {
		t.Fatal("getURLsForModule(Anthropic, technology) returned no URLs")
	}
	hasBlogOrTech := false
	for _, u := range urls {
		if strings.Contains(u, "/blog") || strings.Contains(u, "/technology") {
			hasBlogOrTech = true
			break
		}
	}
	if !hasBlogOrTech {
		t.Error("technology module URLs should contain /blog or /technology path")
	}
}

func TestGetURLsForModule_LimitedToFour(t *testing.T) {
	t.Parallel()

	urls := getURLsForModule("Some Long Company Name", "products")
	if len(urls) > 4 {
		t.Errorf("getURLsForModule should return at most 4 URLs, got %d", len(urls))
	}
}

// =============================================================================
// calculateMetrics TESTS
// =============================================================================

func TestCalculateMetrics_Empty(t *testing.T) {
	t.Parallel()

	report := &IntelReport{
		Modules: make(map[string]ModuleResult),
	}
	metrics := calculateMetrics(report, 5*time.Second)
	if metrics.TotalDuration != 5*time.Second {
		t.Errorf("TotalDuration = %v, want 5s", metrics.TotalDuration)
	}
	if metrics.LocalPercent != 0 {
		t.Errorf("LocalPercent for empty report = %v, want 0", metrics.LocalPercent)
	}
	if metrics.TotalTokens != 0 {
		t.Errorf("TotalTokens for empty report = %d, want 0", metrics.TotalTokens)
	}
}

func TestCalculateMetrics_WithModules(t *testing.T) {
	t.Parallel()

	report := &IntelReport{
		Modules: map[string]ModuleResult{
			"overview": {Tier: "local", TokensUsed: 100, Cost: 0.01},
			"funding":  {Tier: "local", TokensUsed: 200, Cost: 0.02},
			"products": {Tier: "local->cloud", TokensUsed: 300, Cost: 0.05},
			"analysis": {Tier: "cloud", TokensUsed: 400, Cost: 0.10},
		},
	}
	metrics := calculateMetrics(report, 10*time.Second)

	if metrics.TotalTokens != 1000 {
		t.Errorf("TotalTokens = %d, want 1000", metrics.TotalTokens)
	}
	if math.Abs(metrics.TotalCost-0.18) > 1e-9 {
		t.Errorf("TotalCost = %f, want 0.18", metrics.TotalCost)
	}
	// Only purely "local" modules count (2 out of 4 = 50%)
	if metrics.LocalPercent != 50.0 {
		t.Errorf("LocalPercent = %f, want 50.0", metrics.LocalPercent)
	}
}

// =============================================================================
// HandleIntel TESTS
// =============================================================================

func TestHandleIntel_NoCompany(t *testing.T) {
	t.Parallel()

	args := Args{
		Subcommand: "",
		Raw:        []string{},
		Options:    map[string]string{},
	}
	err := HandleIntel(args)
	if err == nil {
		t.Error("HandleIntel with no company should return an error")
	}
	if err != nil && !strings.Contains(err.Error(), "company name required") {
		t.Errorf("Expected 'company name required' error, got: %v", err)
	}
}

func TestHandleIntel_StatsSubcommand(t *testing.T) {
	t.Parallel()

	args := Args{
		Subcommand: "stats",
		Raw:        []string{},
		Options:    map[string]string{},
	}
	// Stats should work even without prior research (prints "no reports")
	err := HandleIntel(args)
	if err != nil {
		t.Errorf("HandleIntel stats should not error: %v", err)
	}
}

func TestHandleIntel_ListSubcommand(t *testing.T) {
	t.Parallel()

	args := Args{
		Subcommand: "list",
		Raw:        []string{},
		Options:    map[string]string{},
	}
	err := HandleIntel(args)
	if err != nil {
		t.Errorf("HandleIntel list should not error: %v", err)
	}
}

// =============================================================================
// parseIntelOptions TESTS
// =============================================================================

func TestParseIntelOptions_InvalidDepth(t *testing.T) {
	t.Parallel()

	args := Args{
		Subcommand: "SomeCo",
		Options:    map[string]string{"depth": "mega"},
	}
	_, err := parseIntelOptions(args)
	if err == nil {
		t.Error("parseIntelOptions with invalid depth should return error")
	}
}

func TestParseIntelOptions_InvalidFormat(t *testing.T) {
	t.Parallel()

	args := Args{
		Subcommand: "SomeCo",
		Options:    map[string]string{"format": "xml"},
	}
	_, err := parseIntelOptions(args)
	if err == nil {
		t.Error("parseIntelOptions with invalid format should return error")
	}
}

// =============================================================================
// HELPER FUNCTION TESTS
// =============================================================================

func TestContains(t *testing.T) {
	t.Parallel()

	slice := []string{"a", "b", "c"}
	if !contains(slice, "b") {
		t.Error("contains should find 'b'")
	}
	if contains(slice, "z") {
		t.Error("contains should not find 'z'")
	}
}

func TestSanitizeFilename(t *testing.T) {
	t.Parallel()

	got := sanitizeFilename("Open AI / Corp")
	if strings.Contains(got, " ") || strings.Contains(got, "/") {
		t.Errorf("sanitizeFilename should remove spaces and slashes, got %q", got)
	}
	if got != "open_ai___corp" {
		t.Errorf("sanitizeFilename = %q, want %q", got, "open_ai___corp")
	}
}

func TestTruncateText(t *testing.T) {
	t.Parallel()

	short := "hello"
	if truncateText(short, 10) != short {
		t.Error("truncateText should not truncate short text")
	}
	long := "this is a very long string that should be truncated"
	result := truncateText(long, 20)
	if len(result) != 20 {
		t.Errorf("truncateText length = %d, want 20", len(result))
	}
	if !strings.HasSuffix(result, "...") {
		t.Error("truncated text should end with ...")
	}
}

func TestFormatModuleName(t *testing.T) {
	t.Parallel()

	if formatModuleName("overview") != "Company Overview" {
		t.Errorf("formatModuleName(overview) = %q, want 'Company Overview'", formatModuleName("overview"))
	}
	if formatModuleName("funding") != "Funding History" {
		t.Errorf("formatModuleName(funding) = %q, want 'Funding History'", formatModuleName("funding"))
	}
}
