// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"strings"
	"testing"
)

func TestDuckDuckGoSearchExecutor_EmptyQuery(t *testing.T) {
	t.Parallel()

	exec := &DuckDuckGoSearchExecutor{}
	result, _ := exec.Execute(nil, map[string]interface{}{"query": ""})
	if result.Success {
		t.Error("expected failure")
	}
}

func TestDuckDuckGoSearchExecutor_ParseHTML(t *testing.T) {
	t.Parallel()

	exec := &DuckDuckGoSearchExecutor{}
	html := "<a class=\"result__a\" href=\"//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com\">Example Title</a>"
	results := exec.parseHTML(html)
	if len(results) < 1 {
		t.Fatal("expected results")
	}
	if results[0].Title != "Example Title" {
		t.Errorf("got %q", results[0].Title)
	}
}

func TestExtractActualURL(t *testing.T) {
	t.Parallel()

	got := extractActualURL("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com")
	if got != "https://example.com" {
		t.Errorf("got %q", got)
	}
	got = extractActualURL("https://example.com/page")
	if got != "https://example.com/page" {
		t.Errorf("got %q", got)
	}
}

func TestCleanHTML(t *testing.T) {
	t.Parallel()

	result := cleanHTML("<b>Bold</b> &amp; <em>italic</em>")
	if strings.Contains(result, "<") {
		t.Error("should strip tags")
	}
	if !strings.Contains(result, "&") {
		t.Error("should decode entities")
	}
}

func TestFormatSearchResults(t *testing.T) {
	t.Parallel()

	exec := &DuckDuckGoSearchExecutor{}
	results := []SearchResult{{Title: "Test", URL: "https://example.com", Snippet: "A test"}}
	output := exec.formatResults("test", results)
	if !strings.Contains(output, "Test") {
		t.Error("should contain title")
	}
}

func TestFormatSearchResultsEmpty(t *testing.T) {
	t.Parallel()

	exec := &DuckDuckGoSearchExecutor{}
	output := exec.formatResults("test", nil)
	if !strings.Contains(output, "No results") {
		t.Error("should say no results")
	}
}

// A sponsored entry on the results page links to an ad-click redirect on
// DuckDuckGo's own host. It used to pass as a direct URL, so research cited
// "duckduckgo.com" as a source and fetching it registered an ad click.
func TestSponsoredDuckDuckGoLinksAreNotResults(t *testing.T) {
	t.Parallel()

	for _, link := range []string{
		"https://duckduckgo.com/y.js?ad_domain=example.com&ad_provider=bingv7aa&u3=https%3A%2F%2Fwww.bing.com%2Faclick",
		"//duckduckgo.com/y.js?ad_domain=example.com",
		"https://links.duckduckgo.com/d.js?q=heat+pumps",
		"//duckduckgo.com/l/?uddg=https%3A%2F%2Fduckduckgo.com%2Fy.js%3Fad_domain%3Dexample.com",
	} {
		if got := extractActualURL(link); got != "" {
			t.Errorf("extractActualURL(%q) = %q, want it dropped", link, got)
		}
	}

	// A site that merely mentions the name in its own host or path is kept.
	for _, link := range []string{
		"https://notduckduckgo.com/page",
		"https://example.com/duckduckgo.com/review",
	} {
		if got := extractActualURL(link); got != link {
			t.Errorf("extractActualURL(%q) = %q, want it kept", link, got)
		}
	}

	page := `
<a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad_domain=example.com&amp;ad_provider=x">Sponsored heat pumps</a>
<a class="result__snippet" href="#">Buy now.</a>
<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fenergy.example.org%2Fheat-pumps">Heat pump guide</a>
<a class="result__snippet" href="#">How heat pumps work.</a>`
	results := (&DuckDuckGoSearchExecutor{}).parseHTML(page)
	if len(results) != 1 {
		t.Fatalf("got %d results, want only the real one: %+v", len(results), results)
	}
	if results[0].URL != "https://energy.example.org/heat-pumps" || results[0].Snippet != "How heat pumps work." {
		t.Errorf("the real result lost its link or its own snippet: %+v", results[0])
	}
}
