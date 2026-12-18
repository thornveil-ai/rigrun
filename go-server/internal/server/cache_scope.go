// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"sort"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/router"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// CACHE SCOPING AND PLACEMENT
//
// Two defects, one fix.
//
// PLACEMENT. The cache lookup used to be the first thing handleNonStreamingCompletion
// did — about a hundred lines before s.routeRequest. A hit therefore returned
// an answer without ever running classification detection (AC-4), the daily
// budget gate (P1-3) or the circuit breaker (P1-2). With only exact matching
// that needed a byte-identical repeat, so it was rare enough to go unnoticed;
// giving the server a working semantic cache (P1-20) turned it into a
// reliable bypass, and TestExceedingDailyBudgetRefusesTheNextCloudRequest
// caught it: "budget under limit" and "budget over limit" matched as similar,
// so an over-budget request was answered from the under-budget one.
//
// The lookup now happens AFTER routing. The argument for that placement: the
// gates decide things about the REQUEST — may this content leave the machine,
// may this account spend more today, is this backend healthy — and none of
// those questions are answered by having seen the question before. The cache
// exists to avoid INFERENCE, which is the part that costs hundreds of
// milliseconds; routing is a few microseconds of in-process scoring. So
// running the gates first costs the cache essentially none of its value.
//
// The reverse argument, that a cache hit spends nothing and so should not be
// refused by a budget gate, is the one I rejected. From outside, a user who is
// over budget asked a cloud model a question and received an answer; a control
// that can be satisfied by rephrasing yesterday's question is not a control.
//
// SCOPE. The key was the raw text of the last user message and nothing else,
// so a response was interchangeable across users, classifications and models.
// Under exact matching that already meant a CUI-derived answer could be served
// to an unclassified request that happened to repeat the question verbatim;
// under semantic matching a paraphrase is enough. Prefixing the key does not
// fix the semantic half — two strings differing only by a prefix embed almost
// identically — so the scope is a separate partition on the entry. See
// internal/cache/scope.go.

// chatCacheScope is the partition a chat response belongs to.
//
// Every component here changes either what a correct answer is, or who is
// entitled to see it:
//
//   - classification: the sharp one. A CUI answer must never be served to a
//     request marked unclassified, nor the reverse.
//   - user: one account's answer is not another account's answer.
//   - requested model and answering tier: a reply from a 4B local model must
//     not be served as though it came from the frontier model the caller
//     asked for.
//   - web search: a search-augmented answer is time-sensitive and is not
//     interchangeable with a plain one.
//   - attachments: FINISH.md P0-2681. The key is the last user message TEXT,
//     captured BEFORE injectAttachedFiles prepends a document body or hands
//     images to the multimodal path, so nothing about what the user attached
//     reached either the key or the scope. Same account, same model, same
//     question, a different picture: served the previous picture's answer.
//     Measured, not reasoned -- two freshly minted PNGs reading 0470 and 6498
//     were uploaded and attached to a repeat of a question asked earlier about
//     two different PNGs, and POST /v1/chat/completions returned the earlier
//     pair, 9559,3847, in 53 ms with model "cache". The same run against two
//     text files returned the first file's number for the second file. This is
//     the renderer's own words for the failure it warns about -- "answered
//     about pictures nobody looked at" -- produced by the server instead.
//
//     The attachment set partitions the SCOPE rather than joining the key,
//     because the key is also the routing query and the cost-tracker's record
//     of what was asked (P0-87: the document the user dragged in is never a
//     search query). A partition keeps all of that untouched and still makes a
//     different attachment set a different cache.
func chatCacheScope(r *http.Request, model string, tier router.Tier, classification security.ClassificationLevel, webSearch bool, fileIDs []string) string {
	var sb strings.Builder
	sb.WriteString("v1|")
	sb.WriteString(strings.ToLower(classification.String()))
	sb.WriteString("|")
	sb.WriteString(getUserID(r))
	sb.WriteString("|")
	sb.WriteString(strings.ToLower(strings.TrimSpace(model)))
	sb.WriteString("|")
	sb.WriteString(tier.String())
	if webSearch {
		sb.WriteString("|websearch")
	}
	if d := attachmentPartition(fileIDs); d != "" {
		sb.WriteString("|files=")
		sb.WriteString(d)
	}
	return sb.String()
}

// attachmentPartition is the scope component that makes an answer about one
// set of attachments uninterchangeable with an answer about another.
//
// It returns "" for a request with no attachments, so a text-only request
// produces the scope it always did and entries written before this existed
// stay matchable.
//
// It digests the file IDs rather than the file BYTES, and that is the
// conservative direction: a file ID is minted per upload, so re-uploading
// identical bytes simply misses the cache and runs the model. The opposite
// error -- two different pictures sharing a partition -- is the one that
// answers a user about something nobody looked at, and no input can produce
// it. IDs are sorted so that attaching the same two files in either order is
// one partition.
func attachmentPartition(fileIDs []string) string {
	if len(fileIDs) == 0 {
		return ""
	}
	ids := make([]string, 0, len(fileIDs))
	for _, id := range fileIDs {
		if t := strings.TrimSpace(id); t != "" {
			ids = append(ids, t)
		}
	}
	if len(ids) == 0 {
		return ""
	}
	sort.Strings(ids)
	h := sha256.New()
	for _, id := range ids {
		// Length-framed, so no separator byte has to be chosen and no two
		// different id lists can serialise the same way.
		fmt.Fprintf(h, "%d:%s", len(id), id)
	}
	return hex.EncodeToString(h.Sum(nil)[:8])
}
