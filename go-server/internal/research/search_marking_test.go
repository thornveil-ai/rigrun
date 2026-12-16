// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// search_marking_test.go - P3-197, the internal/research half.
//
// Every step of this package's search chain is external egress: SearxNG, Brave
// (API and HTML), DuckDuckGo. The AC-4 decision that permits it is in
// internal/server's research handler, in a different package from the sockets,
// and nothing carried it across: executeSearch built its executors by hand and
// handed them whatever context it was given. The executors read their marking
// off that context and treat an absent one as UNCLASSIFIED.
//
// So `research.SearchAll(context.Background(), plan, DefaultSearchConfig(), nil)`
// -- a CLI research command, a scheduled job, a test that becomes production
// code -- reached Brave with content nobody had ever classified, under the one
// marking the ceiling permits.
package research

import (
	"context"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// marked returns a context carrying the given marking, stated the way a
// hand-built egress site is now required to state it.
func marked(marking string) (context.Context, error) {
	return tools.StateEgressMarking(context.Background(), marking)
}

// onePlan is the smallest research plan that produces a search.
func onePlan() *ResearchPlan {
	return &ResearchPlan{
		SubTopics: []SubTopic{{Queries: []string{"rigrun classification marking"}}},
	}
}

// A search with no stated marking does not happen.
//
// Revert SearchAll's StateEgressMarking call and this fails by returning nil
// error — and, worse, by actually performing the searches: the assertion is
// that no network call is even attempted, which is why the test can run offline
// and in -short.
func TestSearchAllRefusesWithoutAStatedMarking(t *testing.T) {
	cfg := DefaultSearchConfig()
	if cfg.Classification != "" {
		t.Fatalf("DefaultSearchConfig sets Classification=%q — a default here is the "+
			"silent permission the field exists to remove", cfg.Classification)
	}

	res, err := SearchAll(context.Background(), onePlan(), cfg, nil)
	if err == nil {
		t.Fatal("SearchAll with no stated classification returned nil error; " +
			"every provider it is about to reach is external egress and nobody has " +
			"said what marking this content carries (P3-197)")
	}
	if res != nil {
		t.Fatalf("SearchAll refused and still returned results: %+v", res)
	}
	if !strings.Contains(err.Error(), "classification") {
		t.Errorf("the refusal does not name what was missing: %q", err.Error())
	}
}

// A marking above the AC-4 ceiling reaches the providers and stops them.
//
// The handler refuses CUI before the pipeline starts, and that check stays.
// This asserts the second, independent half: if a caller ever gets past it, the
// sockets themselves refuse, because the marking now travels with the work. No
// network call is made — every provider's gate fires first — so this is safe to
// run offline.
func TestSearchAllCarriesTheMarkingToTheProviders(t *testing.T) {
	cfg := DefaultSearchConfig()
	cfg.Classification = security.BannerCUI
	cfg.MaxQueries = 1

	res, err := SearchAll(context.Background(), onePlan(), cfg, nil)
	if err != nil {
		// SearchAll itself does not refuse CUI: the marking is legitimate, and
		// the refusal belongs to each provider as it tries to open a socket.
		t.Fatalf("SearchAll refused a well-formed marking outright: %v", err)
	}
	if res == nil {
		t.Fatal("SearchAll returned neither a result nor an error")
	}
	if res.TotalSources != 0 {
		t.Fatalf("CUI content produced %d external search results; the marking did "+
			"not reach the providers", res.TotalSources)
	}
}

// The Brave API provider consults the gate before it opens its own socket.
//
// Found while closing P3-197: this provider does not go through a tools
// executor at all. It builds its own http.Client and posts the query to
// api.search.brave.com, so the refusal P3-189 put inside every egressing
// executor did not cover it — and it is the FIRST provider executeSearch tries
// whenever BRAVE_API_KEY is set.
//
// The key is a throwaway string: if the gate is removed this test starts making
// a real request to Brave and fails on the marking assertion rather than on a
// network error, which is the outcome that would need explaining.
func TestBraveAPIProviderRefusesMarkedContent(t *testing.T) {
	ctx, err := marked(security.BannerCUI)
	if err != nil {
		t.Fatal(err)
	}
	p := &BraveSearchProvider{APIKey: "not-a-real-key", MaxResults: 1}
	results, err := p.Search(ctx, "rigrun classification marking")
	if err == nil {
		t.Fatal("the Brave API provider accepted CUI content; it builds its own " +
			"http.Client, so the executor gate never covered it (P3-197)")
	}
	if len(results) != 0 {
		t.Fatalf("a refused search returned %d results", len(results))
	}
	if !strings.Contains(err.Error(), "AC-4") {
		t.Errorf("the refusal is not the AC-4 one, so it may be an unrelated "+
			"failure standing in for the gate: %q", err.Error())
	}
}
