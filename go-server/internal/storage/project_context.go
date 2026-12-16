// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package storage

import (
	"fmt"
	"strings"
)

// AssembleProjectContext returns the exact text a project injects into a chat.
//
// FINISH.md P3-141 and P3-130(2). THERE WERE THREE ASSEMBLIES OF ONE THING.
//
// The injection lived inline in internal/server.injectProjectContext, the
// preview endpoint returned the PARTS and left the caller to join them, and
// the desktop's Context Preview tab built its own version client-side in a
// different format -- `### name` with code fences where the server emits
// `--- Document: name (type) ---` with none. The third one also applied no
// size cap, while the injection truncates at MaxInjectionSize, so the preview
// reported ~234,737 tokens for a project whose real injection was 66,864
// bytes: a 14x overstatement, under a footer asserting "this context is
// automatically prepended to the message history."
//
// This is the one assembly. The preview endpoint returns what it produces, and
// the chat path sends what it produces, so a difference between the two is now
// impossible rather than merely unlikely.
//
// WHAT IT DOES NOT DO, said rather than implied: the 64 KB truncation lives in
// ProjectDocumentStore.GetContentForInjection, which produces `docContent` and
// writes the `[... content truncated ...]` and `[N additional document(s)
// omitted due to size limits]` notices. This function joins; it does not cap.
// Both callers must obtain `docContent` from that method or they will assemble
// an honest-looking string over an uncapped input.
func AssembleProjectContext(systemPromptPrefix, customInstructions, docContent string) string {
	var parts []string

	if systemPromptPrefix != "" {
		parts = append(parts, systemPromptPrefix)
	}
	if customInstructions != "" {
		parts = append(parts, fmt.Sprintf("## Project Instructions\n%s", customInstructions))
	}
	if docContent != "" {
		parts = append(parts, fmt.Sprintf("## Project Context Documents\n%s", docContent))
	}

	return strings.Join(parts, "\n\n")
}
