// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"testing"
)

func TestRenderSeparator(t *testing.T) {
	t.Parallel()

	sep := RenderSeparator(50)
	if len(sep) == 0 {
		t.Error("RenderSeparator should not return empty")
	}
}

func TestRenderSeparator_Default(t *testing.T) {
	t.Parallel()

	sep := RenderSeparator()
	if len(sep) == 0 {
		t.Error("RenderSeparator() with no args should not return empty")
	}
}

func TestRenderStatus(t *testing.T) {
	t.Parallel()

	tests := []struct {
		status string
	}{
		{"ok"},
		{"success"},
		{"pass"},
		{"compliant"},
		{"error"},
		{"fail"},
		{"failed"},
		{"non-compliant"},
		{"warning"},
		{"warn"},
		{"pending"},
		{"unknown"},
	}
	for _, tt := range tests {
		t.Run(tt.status, func(t *testing.T) {
			t.Parallel()

			result := RenderStatus(tt.status)
			if result == "" {
				t.Errorf("RenderStatus(%q) should not be empty", tt.status)
			}
		})
	}
}

func TestRenderLabel(t *testing.T) {
	t.Parallel()

	result := RenderLabel("Test Label:")
	if result == "" {
		t.Error("RenderLabel should not return empty")
	}
}

func TestRenderLabel_CustomWidth(t *testing.T) {
	t.Parallel()

	result := RenderLabel("Test:", 30)
	if result == "" {
		t.Error("RenderLabel with custom width should not return empty")
	}
}

func TestPlainStyle(t *testing.T) {
	t.Parallel()

	style := PlainStyle()
	rendered := style.Render("test")
	if rendered != "test" {
		t.Errorf("PlainStyle should not modify text, got %q", rendered)
	}
}
