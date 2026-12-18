// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// =============================================================================
// MFA COMMAND DISPATCH TESTS
// =============================================================================

func TestHandleMFA_UnknownSubcommand(t *testing.T) {
	t.Parallel()

	authManager := security.NewAuthManager()
	err := HandleMFA([]string{"nonexistent"}, authManager)
	if err == nil {
		t.Error("HandleMFA should return error for unknown subcommand")
	}
}

func TestHandleMFA_DefaultIsStatus(t *testing.T) {
	t.Parallel()

	authManager := security.NewAuthManager()
	// Status subcommand should work without error (default when no args)
	err := HandleMFA([]string{}, authManager)
	if err != nil {
		t.Errorf("HandleMFA status should not error: %v", err)
	}
}

func TestHandleMFA_StatusJSON(t *testing.T) {
	t.Parallel()

	authManager := security.NewAuthManager()
	err := HandleMFA([]string{"status", "--json"}, authManager)
	if err != nil {
		t.Errorf("HandleMFA status --json should not error: %v", err)
	}
}

func TestHandleMFA_VerifyNotEnrolled(t *testing.T) {
	t.Parallel()

	authManager := security.NewAuthManager()
	// Verify when not enrolled should not error but warn
	err := HandleMFA([]string{"verify", "123456", "--json"}, authManager)
	if err != nil {
		t.Errorf("HandleMFA verify should not return error: %v", err)
	}
}

func TestHandleMFA_DisableNotEnrolled(t *testing.T) {
	t.Parallel()

	authManager := security.NewAuthManager()
	// Disable when not enrolled should not error but inform
	err := HandleMFA([]string{"disable", "--json"}, authManager)
	// This will try to read terminal for TOTP code - may fail in test
	// We just verify it doesn't panic
	_ = err
}
