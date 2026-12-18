// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"testing"
)

func TestRequireConfirmation_WithFlag(t *testing.T) {
	t.Parallel()

	confirmed, err := RequireConfirmation(true, "delete all", false)
	if err != nil {
		t.Errorf("unexpected error: %v", err)
	}
	if !confirmed {
		t.Error("should be confirmed when flag is set")
	}
}

func TestRequireConfirmation_JSONModeWithoutFlag(t *testing.T) {
	t.Parallel()

	_, err := RequireConfirmation(false, "delete all", true)
	if err == nil {
		t.Error("should require --confirm flag in JSON mode")
	}
}

func TestRequireConfirmationWithOpts_Confirmed(t *testing.T) {
	t.Parallel()

	confirmed, err := RequireConfirmationWithOpts("delete", ConfirmationOptions{
		ConfirmFlag: true,
	})
	if err != nil || !confirmed {
		t.Error("should be confirmed")
	}
}

func TestRequireConfirmationWithOpts_JSONWithoutConfirm(t *testing.T) {
	t.Parallel()

	_, err := RequireConfirmationWithOpts("delete", ConfirmationOptions{
		JSONMode: true,
	})
	if err == nil {
		t.Error("should error in JSON mode without confirm")
	}
}

func TestRequireConfirmationWithDetails_WithFlag(t *testing.T) {
	t.Parallel()

	details := map[string]string{"ID": "abc123"}
	confirmed, err := RequireConfirmationWithDetails(true, "delete", details, false)
	if err != nil || !confirmed {
		t.Error("should be confirmed when flag is set")
	}
}

func TestRequireConfirmationWithDetails_JSONWithoutFlag(t *testing.T) {
	t.Parallel()

	_, err := RequireConfirmationWithDetails(false, "delete", nil, true)
	if err == nil {
		t.Error("should require confirm in JSON mode")
	}
}

func TestConfirmDangerousAction_WithFlag(t *testing.T) {
	t.Parallel()

	confirmed, err := ConfirmDangerousAction(true, "delete all", "DELETE ALL", false)
	if err != nil || !confirmed {
		t.Error("should be confirmed when flag is set")
	}
}

func TestConfirmDangerousAction_JSONWithoutFlag(t *testing.T) {
	t.Parallel()

	_, err := ConfirmDangerousAction(false, "delete all", "DELETE ALL", true)
	if err == nil {
		t.Error("should require confirm in JSON mode")
	}
}

func TestConfirmDangerousActionWithOpts(t *testing.T) {
	t.Parallel()

	confirmed, err := ConfirmDangerousActionWithOpts("delete", "DELETE", ConfirmationOptions{
		ConfirmFlag: true,
	})
	if err != nil || !confirmed {
		t.Error("should be confirmed")
	}
}

func TestRequireConfirmationWithDetailsOpts(t *testing.T) {
	t.Parallel()

	confirmed, err := RequireConfirmationWithDetailsOpts("delete", map[string]string{"id": "1"}, ConfirmationOptions{
		ConfirmFlag: true,
	})
	if err != nil || !confirmed {
		t.Error("should be confirmed")
	}
}
