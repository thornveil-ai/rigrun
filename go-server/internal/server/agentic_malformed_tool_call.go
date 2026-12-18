// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"regexp"
	"strings"
)

// maxMalformedToolCallRetries bounds how often one turn asks the model to
// write the same tool call again after the model server could not parse it.
const maxMalformedToolCallRetries = 1

// maxFencedCodeFallbacks bounds how often one turn asks for the code as plain
// fenced text once the model has shown it cannot write the call as JSON.
const maxFencedCodeFallbacks = 2

// fencedCodeRequest is sent to the model, never shown to the user.
const fencedCodeRequest = "Your tool call could not be read, so nothing ran. " +
	"Reply with only the Python code you want to run, inside one fenced block that starts with ```python. " +
	"No other text."

var fencedCodePattern = regexp.MustCompile("(?s)```[a-zA-Z0-9_+-]*[ \t]*\r?\n(.*?)```")

// extractFencedCode returns the body of the first fenced code block in text,
// or "" when there is none.
func extractFencedCode(text string) string {
	m := fencedCodePattern.FindStringSubmatch(text)
	if m == nil {
		return ""
	}
	return strings.TrimSpace(m[1])
}

// malformedToolCallCorrection is sent to the model, never shown to the user.
const malformedToolCallCorrection = "Your last tool call could not be read: its arguments were not valid JSON, " +
	"so nothing ran. Call the tool again with arguments that are one valid JSON object. " +
	`Inside a JSON string, write a double quote as \" and a line break as \n.`

// isMalformedToolCallError reports whether the model server refused a reply
// because the model wrote a tool call whose arguments it could not parse.
// The reply is sampled, so asking again usually succeeds.
func isMalformedToolCallError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "invalid arguments in call to tool") ||
		strings.Contains(msg, "error parsing tool call") ||
		strings.Contains(msg, "failed to produce valid json arguments")
}
