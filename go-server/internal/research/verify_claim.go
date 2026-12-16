// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// ClaimCheck is the result of an on-demand re-verification of a single claim.
type ClaimCheck struct {
	Verdict     string   `json:"verdict"` // "supported" | "refuted" | "unclear"
	Explanation string   `json:"explanation"`
	Sources     []Source `json:"sources,omitempty"`
}

// ClaimChatFunc runs a single non-streaming chat completion for claim checking.
// (Matches the server's backend.ChatWithFormat shape via a thin adapter.)
type ClaimChatFunc func(ctx context.Context, model string, messages []llm.Message, opts *llm.Options, format string) (string, error)

// VerifyClaim re-checks one claim live: it runs a fresh web search for the
// claim, then asks the model to judge whether the gathered evidence supports it.
// This powers the Trust Layer's "re-verify" action — an interactive, on-demand
// second opinion on a flagged claim. Search keys come from the same env the
// pipeline uses (BRAVE_API_KEY / SEARXNG_URL); model is the served default.
func VerifyClaim(ctx context.Context, claim, topic, model string, chat ClaimChatFunc) (*ClaimCheck, error) {
	if strings.TrimSpace(claim) == "" {
		return nil, fmt.Errorf("empty claim")
	}
	if chat == nil {
		return nil, fmt.Errorf("no chat backend available")
	}

	query := claim
	if topic != "" {
		query = topic + " — " + claim
	}
	results := executeSearch(ctx, query, 6, os.Getenv("BRAVE_API_KEY"), os.Getenv("SEARXNG_URL"))

	var evidence strings.Builder
	var sources []Source
	for i, r := range results {
		if i >= 6 {
			break
		}
		evidence.WriteString(fmt.Sprintf("[%d] %s (%s)\n%s\n\n", i+1, r.Title, r.Domain, r.Snippet))
		sources = append(sources, Source{ID: i + 1, Title: r.Title, URL: r.URL, Domain: r.Domain})
	}
	if evidence.Len() == 0 {
		return &ClaimCheck{Verdict: "unclear", Explanation: "No fresh sources were found to check this claim."}, nil
	}

	prompt := fmt.Sprintf(`Re-verify a single claim against freshly retrieved evidence.

CLAIM: %s

EVIDENCE (fresh web search results):
%s
Return ONLY a JSON object: {"verdict": "supported" | "refuted" | "unclear", "explanation": "<1-2 sentences citing what the evidence shows>"}.
- "supported": the evidence clearly backs the claim.
- "refuted": the evidence contradicts the claim.
- "unclear": the evidence is insufficient or mixed.
Base the verdict ONLY on the evidence above.`, claim, evidence.String())

	resp, err := chat(ctx, model, []llm.Message{{Role: "user", Content: prompt}}, &llm.Options{Temperature: 0.2, NumPredict: 400}, "json")
	if err != nil {
		return nil, err
	}

	var parsed struct {
		Verdict     string `json:"verdict"`
		Explanation string `json:"explanation"`
	}
	if err := json.Unmarshal([]byte(stripJSONFences(strings.TrimSpace(resp))), &parsed); err != nil {
		return nil, fmt.Errorf("parse claim-check JSON: %w", err)
	}
	if parsed.Verdict == "" {
		parsed.Verdict = "unclear"
	}
	return &ClaimCheck{Verdict: parsed.Verdict, Explanation: parsed.Explanation, Sources: sources}, nil
}
