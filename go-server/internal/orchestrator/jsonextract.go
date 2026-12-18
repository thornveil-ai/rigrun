// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"fmt"
	"strings"
)

// extractJSONObject pulls the first complete top-level JSON object out of a
// model response.
//
// Models wrap JSON in prose ("Here's the plan:"), in ``` fences, or both, even
// when asked not to and even under response_format=json_object. Rather than
// re-prompting on every stray sentence, we find the object.
//
// What this deliberately does NOT do is repair. If there is no balanced object,
// it returns an error and the caller fails the step. A "helpful" fallback that
// invents an empty plan or a default verdict would turn a broken model response
// into a silent pass — and a verifier that passes by default is worse than no
// verifier, because it produces a trust signal that means nothing.
func extractJSONObject(s string) (string, error) {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return "", fmt.Errorf("empty response")
	}

	// Strip a leading ``` fence if the whole body is fenced. Handled before the
	// brace scan so a fence containing braces in prose cannot confuse it.
	if strings.HasPrefix(trimmed, "```") {
		if nl := strings.IndexByte(trimmed, '\n'); nl >= 0 {
			rest := trimmed[nl+1:]
			if end := strings.LastIndex(rest, "```"); end >= 0 {
				trimmed = strings.TrimSpace(rest[:end])
			} else {
				trimmed = strings.TrimSpace(rest)
			}
		}
	}

	start := strings.IndexByte(trimmed, '{')
	if start < 0 {
		snippet := trimmed
		if len(snippet) > 200 {
			snippet = snippet[:200] + "…"
		}
		return "", fmt.Errorf("no JSON object in response: %s", snippet)
	}

	// Brace-match, respecting strings and escapes so a `{` inside a code sample
	// in a "why" field does not end the scan early.
	depth := 0
	inString := false
	escaped := false
	for i := start; i < len(trimmed); i++ {
		ch := trimmed[i]
		switch {
		case escaped:
			escaped = false
		case ch == '\\' && inString:
			escaped = true
		case ch == '"':
			inString = !inString
		case inString:
			// Braces inside strings are data.
		case ch == '{':
			depth++
		case ch == '}':
			depth--
			if depth == 0 {
				return trimmed[start : i+1], nil
			}
		}
	}

	// States what was observed and nothing more.
	//
	// This used to assert "the model was likely cut off by max_tokens" from
	// here, where the finish reason is not in scope — so it said that even for
	// a 3,300-byte response that stopped on its own with an 12,000-token budget
	// still unspent, and sent the reader off to raise a limit that was never
	// the problem. The caller knows the finish reason; the cause belongs there.
	return "", fmt.Errorf("unterminated JSON object (depth %d at end of %d-byte response)", depth, len(trimmed))
}
