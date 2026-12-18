// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package context provides the @ mention system and context management for messages.
//
// This package handles parsing and expanding @ mentions in user input,
// fetching referenced content, and managing conversation context including
// summarization for long conversations.
//
// # Key Types
//
//   - MentionType: Enumeration of supported mention types (@file, @clipboard, etc.)
//   - Mention: Parsed mention with type and value
//   - ExpandedContext: Fetched and processed context content
//   - (P1-17) The Truncator that used to live here is gone. It had no caller
//     anywhere in the tree; the live context-budget implementation is
//     budgetTranscript in internal/server/transcript_budget.go.
//   - Summarizer: Conversation summarization using LLM
//
// # Mention Types
//
//   - @file:path - Include file contents
//   - @clipboard - Include clipboard contents
//   - @git or @git:range - Include git diff
//   - @codebase - Include codebase context
//   - @error - Include last error
//   - @url:https://... - Fetch URL content
//
// # Usage
//
// Parse and expand mentions:
//
//	mentions := context.ParseMentions(input)
//	expanded, err := context.ExpandMentions(ctx, mentions)
package context
