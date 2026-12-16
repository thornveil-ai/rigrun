// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/router"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// FINISH.md P0-2681. THE CACHE NEVER LOOKED AT THE ATTACHMENT.
//
// The key is the last user message TEXT, read before injectAttachedFiles has
// prepended a document or handed images to the multimodal path, and the scope
// named classification, user, model, tier and web search and nothing else. So
// the same person asking the same question of the same model about a DIFFERENT
// picture was served the previous picture's answer.
//
// Measured live before the fix, against a real server on a throwaway profile
// and a real Ollama: two freshly minted PNGs reading 0470 and 6498 were
// uploaded and attached to a verbatim repeat of a question asked earlier about
// two different PNGs, and POST /v1/chat/completions answered 9559,3847 -- the
// EARLIER pair -- in 53 ms, with model "cache". The same shape with two text
// files returned the first file's number for the second file, so this was
// never an image quirk; it is every attachment this product accepts.

func scopeFor(t *testing.T, fileIDs []string) string {
	t.Helper()
	r := httptest.NewRequest("POST", "/v1/chat/completions", nil)
	return chatCacheScope(r, "gemma4:12b", router.TierLocal,
		security.ClassificationUnclassified, false, fileIDs)
}

func TestP02681ADifferentAttachmentIsADifferentScope(t *testing.T) {
	a := scopeFor(t, []string{"file_65652db505ba35cd", "file_cc9f0b324dbf44ba"})
	b := scopeFor(t, []string{"file_b391b2b2bcf49334", "file_ed5446b935be9ca5"})
	if a == b {
		t.Fatalf("two different attachment sets share a cache partition: %q", a)
	}
}

func TestP02681TheSameAttachmentsInEitherOrderAreOneScope(t *testing.T) {
	a := scopeFor(t, []string{"file_aaa", "file_bbb"})
	b := scopeFor(t, []string{"file_bbb", "file_aaa"})
	if a != b {
		t.Fatalf("attaching the same two files in the other order changed the partition:\n%q\n%q", a, b)
	}
}

// A text-only request must produce exactly the scope it produced before this
// existed, or every entry already in a user's cache stops matching on upgrade.
func TestP02681ATextOnlyRequestKeepsTheScopeItAlwaysHad(t *testing.T) {
	r := httptest.NewRequest("POST", "/v1/chat/completions", nil)
	// The baseline is the scope this function produced before the attachment
	// component existed: every field it already had, and nothing appended.
	// Spelled out rather than recomputed, so a change to the layout fails here
	// instead of agreeing with itself.
	want := "v1|unclassified|-unauthenticated-|gemma4:12b|" + router.TierLocal.String()
	for _, empty := range [][]string{nil, {}, {""}, {"   "}} {
		got := chatCacheScope(r, "gemma4:12b", router.TierLocal,
			security.ClassificationUnclassified, false, empty)
		if got != want {
			t.Errorf("fileIDs=%q gave scope %q, want %q", empty, got, want)
		}
	}
}

// Adding one file to a set changes the partition. Length framing is what makes
// this true for ids that share a prefix; a bare concatenation would let
// {"ab","c"} and {"a","bc"} digest identically.
func TestP02681AdjacentAttachmentSetsCannotCollide(t *testing.T) {
	seen := map[string]string{}
	for _, set := range [][]string{
		{"ab", "c"},
		{"a", "bc"},
		{"abc"},
		{"ab", "c", "d"},
	} {
		s := scopeFor(t, set)
		if prev, dup := seen[s]; dup {
			t.Fatalf("attachment sets %q and %q collide on scope %q", prev, set, s)
		}
		seen[s] = joinForMsg(set)
	}
}

func joinForMsg(s []string) string {
	out := ""
	for i, v := range s {
		if i > 0 {
			out += ","
		}
		out += v
	}
	return out
}
