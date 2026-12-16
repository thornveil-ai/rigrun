// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// P3-153: CONVERSATIONAL DETECTION MATCHES WORDS, NOT SUBSTRINGS.
//
// isConversationalQuery gates web search. It used strings.Contains against the
// raw query, so "hey" matched inside "they" and any question containing that
// word silently skipped search -- fails CLOSED, so nothing leaked and nothing
// alarmed; the capability just did nothing at random.
//
// The first test drives the REAL entry point (POST /v1/chat/completions with
// web_search:true, on the server's own router) and observes the egress
// boundary, so it proves the search actually fires rather than that a helper
// returns false.

package server

import (
	"strings"
	"testing"
)

// TestWebSearch_QueryContainingTheyIsNotTreatedAsConversational is the exact
// query 30A lost a debugging cycle to.
func TestWebSearch_QueryContainingTheyIsNotTreatedAsConversational(t *testing.T) {
	h, rec, _, _ := egressTestServer(t)

	const typed = "Compare the Bradley and the Stryker, and explain how do they compare on protection"
	status, body := postEgressChat(t, h, map[string]interface{}{
		"model":      "local",
		"stream":     true,
		"web_search": true,
		"messages": []map[string]string{
			{"role": "user", "content": typed},
		},
	}, nil)
	if status != 200 {
		t.Fatalf("chat returned %d: %s", status, body)
	}

	queries := rec.snapshot()
	if len(queries) == 0 {
		t.Fatalf("web search never fired for %q -- the query was classified conversational "+
			"because it contains the word \"they\", which contains \"hey\"", typed)
	}
	if queries[0] != typed {
		t.Errorf("search query = %q, want the user's typed query %q", queries[0], typed)
	}
}

// TestWebSearch_GreetingStillSkipsSearch is the other direction: fixing the
// substring bug must not disable the feature it was guarding.
func TestWebSearch_GreetingStillSkipsSearch(t *testing.T) {
	h, rec, _, _ := egressTestServer(t)

	status, body := postEgressChat(t, h, map[string]interface{}{
		"model":      "local",
		"stream":     true,
		"web_search": true,
		"messages": []map[string]string{
			{"role": "user", "content": "Hey, tell me about yourself and what you can do for me"},
		},
	}, nil)
	if status != 200 {
		t.Fatalf("chat returned %d: %s", status, body)
	}
	if got := rec.snapshot(); len(got) != 0 {
		t.Errorf("greeting reached web search: %q", got)
	}
}

func TestIsConversationalQuery_WordBoundaries(t *testing.T) {
	// Every "want false" entry here contains a conversational phrase as a raw
	// SUBSTRING and returned true before the fix.
	cases := []struct {
		query string
		want  bool
	}{
		// The regression set: substrings that are not words.
		{"how do they compare on cost", false},
		{"what did the auditors say about them", false},
		{"is whey protein better than casein", false},
		{"which of this and that is faster", false},
		{"explain while loops in Go", false},
		{"what are your thoughts on the 2026 budget", false},
		{"nothing about this is obvious", false},
		{"how are your competitors priced", false},

		// The behaviour being preserved: real greetings and identity questions.
		{"hey", true},
		{"hey there", true},
		{"Hey! what's up", true},
		{"hello", true},
		{"who are you", true},
		{"what are you", true},
		{"tell me about yourself", true},
		{"thanks", true},
		{"thank you", true},
		{"what's your name", true},
		{"good morning", true},
		{"are you claude or gpt", true},

		// Punctuation and casing must not defeat a real match.
		{"HEY!!!", true},
		{"...hello...", true},

		{"", false},
	}

	for _, tc := range cases {
		if got := isConversationalQuery(tc.query); got != tc.want {
			t.Errorf("isConversationalQuery(%q) = %v, want %v", tc.query, got, tc.want)
		}
	}
}

func TestConversationalWordStream(t *testing.T) {
	cases := map[string]string{
		"How do THEY compare?": " how do they compare ",
		"what's up":            " what's up ",
		"":                     " ",
		"   ":                  " ",
		"a-b_c":                " a b c ",
	}
	for in, want := range cases {
		if got := conversationalWordStream(in); got != want {
			t.Errorf("conversationalWordStream(%q) = %q, want %q", in, got, want)
		}
	}
	// The invariant the fix rests on: a reduced phrase carries its own word
	// boundaries, so it cannot match inside a longer word.
	if strings.Contains(conversationalWordStream("how do they compare"), conversationalWordStream("hey")) {
		t.Error("\"hey\" still matches inside \"they\"")
	}
}
