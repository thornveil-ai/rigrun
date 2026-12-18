// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"strings"
	"testing"
)

func TestGetTerminalWidth(t *testing.T) {
	t.Parallel()

	width := GetTerminalWidth()
	if width < MinTerminalWidth {
		t.Errorf("GetTerminalWidth() = %d, should be at least %d", width, MinTerminalWidth)
	}
}

func TestGetTerminalSize(t *testing.T) {
	t.Parallel()

	width, height := GetTerminalSize()
	if width <= 0 || height <= 0 {
		t.Errorf("GetTerminalSize() = (%d, %d), should be positive", width, height)
	}
}

func TestWrapText_ShortLine(t *testing.T) {
	t.Parallel()

	text := "short"
	result := WrapText(text, 80)
	if result != text {
		t.Errorf("WrapText should not wrap short text, got %q", result)
	}
}

func TestWrapText_LongLine(t *testing.T) {
	t.Parallel()

	text := strings.Repeat("word ", 30)
	result := WrapText(text, 40)
	lines := strings.Split(result, "\n")
	if len(lines) < 2 {
		t.Error("WrapText should wrap long text into multiple lines")
	}
}

func TestWrapText_PreservesNewlines(t *testing.T) {
	t.Parallel()

	text := "line1\nline2\nline3"
	result := WrapText(text, 80)
	lines := strings.Split(result, "\n")
	if len(lines) != 3 {
		t.Errorf("WrapText should preserve newlines, got %d lines", len(lines))
	}
}

func TestWrapText_ZeroWidth(t *testing.T) {
	t.Parallel()

	text := "some text"
	result := WrapText(text, 0)
	if result == "" {
		t.Error("WrapText with zero width should still return text")
	}
}

func TestGetTerminalCapabilities(t *testing.T) {
	t.Parallel()

	caps := GetTerminalCapabilities()
	if caps.Width <= 0 {
		t.Error("Width should be positive")
	}
	if caps.Height <= 0 {
		t.Error("Height should be positive")
	}
}

func TestTTYRequiredError(t *testing.T) {
	t.Parallel()

	err := &TTYRequiredError{Operation: "login"}
	msg := err.Error()
	if !strings.Contains(msg, "login") {
		t.Errorf("error should mention operation, got %q", msg)
	}
}

func TestTTYRequiredError_NoOperation(t *testing.T) {
	t.Parallel()

	err := &TTYRequiredError{}
	msg := err.Error()
	if msg == "" {
		t.Error("error should not be empty")
	}
}

func TestRenderSeparatorAdaptive(t *testing.T) {
	t.Parallel()

	result := RenderSeparatorAdaptive()
	if result == "" {
		t.Error("RenderSeparatorAdaptive should not return empty")
	}
}
