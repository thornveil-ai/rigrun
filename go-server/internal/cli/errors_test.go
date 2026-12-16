// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestCommandError_Error(t *testing.T) {
	t.Parallel()

	err := &CommandError{Command: "audit", Action: "show", Reason: "file not found", Err: fmt.Errorf("open failed")}
	msg := err.Error()
	if !strings.Contains(msg, "audit") || !strings.Contains(msg, "open failed") {
		t.Errorf("unexpected error message: %s", msg)
	}
}

func TestCommandError_NoUnderlying(t *testing.T) {
	t.Parallel()

	err := &CommandError{Command: "config", Action: "set", Reason: "invalid key"}
	if !strings.Contains(err.Error(), "invalid key") {
		t.Errorf("unexpected: %s", err.Error())
	}
}

func TestCommandError_Unwrap(t *testing.T) {
	t.Parallel()

	inner := fmt.Errorf("inner")
	err := &CommandError{Err: inner}
	if errors.Unwrap(err) != inner {
		t.Error("Unwrap should return inner")
	}
}

func TestValidationError_Error(t *testing.T) {
	t.Parallel()

	err := &ValidationError{Field: "format", Value: "csv", Reason: "unsupported", Example: "json"}
	msg := err.Error()
	if !strings.Contains(msg, "format") || !strings.Contains(msg, "csv") {
		t.Errorf("unexpected: %s", msg)
	}
}

func TestPermissionError_Error(t *testing.T) {
	t.Parallel()

	err := &PermissionError{Action: "delete", UserID: "user1", Permission: "admin"}
	if !strings.Contains(err.Error(), "permission denied") {
		t.Errorf("unexpected: %s", err.Error())
	}
}

func TestNotFoundError_Error(t *testing.T) {
	t.Parallel()

	err := &NotFoundError{Resource: "session", ID: "abc"}
	if !strings.Contains(err.Error(), "session") || !strings.Contains(err.Error(), "abc") {
		t.Errorf("unexpected: %s", err.Error())
	}
}

func TestNewCommandError(t *testing.T) {
	t.Parallel()

	err := NewCommandError("cmd", "act", "reason", nil)
	var ce *CommandError
	if !errors.As(err, &ce) {
		t.Error("should be CommandError")
	}
}

func TestNewValidationError(t *testing.T) {
	t.Parallel()

	err := NewValidationError("f", "v", "r")
	var ve *ValidationError
	if !errors.As(err, &ve) {
		t.Error("should be ValidationError")
	}
}

func TestNewPermissionError(t *testing.T) {
	t.Parallel()

	err := NewPermissionError("a", "u", "p")
	var pe *PermissionError
	if !errors.As(err, &pe) {
		t.Error("should be PermissionError")
	}
}

func TestNewNotFoundError(t *testing.T) {
	t.Parallel()

	err := NewNotFoundError("r", "i")
	var nfe *NotFoundError
	if !errors.As(err, &nfe) {
		t.Error("should be NotFoundError")
	}
}

func TestGetExitCode(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		err  error
		want int
	}{
		{"nil", nil, ExitSuccess},
		{"validation", &ValidationError{Field: "f"}, ExitUsageError},
		{"permission", &PermissionError{Action: "a"}, ExitAuthError},
		{"notfound", &NotFoundError{Resource: "r"}, ExitNotFoundError},
		{"general", fmt.Errorf("something"), ExitGeneralError},
		{"config", fmt.Errorf("configuration invalid"), ExitConfigError},
		{"auth", fmt.Errorf("unauthorized access"), ExitAuthError},
		{"network", fmt.Errorf("connection refused"), ExitNetworkError},
		{"security", fmt.Errorf("security violation"), ExitSecurityError},
		{"timeout", fmt.Errorf("operation timed out"), ExitTimeoutError},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			if got := GetExitCode(tt.err); got != tt.want {
				t.Errorf("GetExitCode() = %d, want %d", got, tt.want)
			}
		})
	}
}

func TestIsPermissionError(t *testing.T) {
	t.Parallel()

	if IsPermissionError(fmt.Errorf("x")) {
		t.Error("false positive")
	}
	if !IsPermissionError(&PermissionError{}) {
		t.Error("false negative")
	}
}

func TestIsValidationError(t *testing.T) {
	t.Parallel()

	if !IsValidationError(&ValidationError{}) {
		t.Error("false negative")
	}
}

func TestIsNotFoundError(t *testing.T) {
	t.Parallel()

	if !IsNotFoundError(&NotFoundError{}) {
		t.Error("false negative")
	}
}

func TestIsCommandError(t *testing.T) {
	t.Parallel()

	if !IsCommandError(&CommandError{}) {
		t.Error("false negative")
	}
}

func TestErrMissingArgument(t *testing.T) {
	t.Parallel()

	err := ErrMissingArgument("id", "rigrun show <id>")
	if err == nil {
		t.Error("should not be nil")
	}
}

func TestErrUnsupportedFormat(t *testing.T) {
	t.Parallel()

	err := ErrUnsupportedFormat("csv", []string{"json", "md"})
	if err == nil {
		t.Error("should not be nil")
	}
}

func TestWrapError(t *testing.T) {
	t.Parallel()

	inner := fmt.Errorf("inner")
	wrapped := WrapError(inner, "context")
	if !strings.Contains(wrapped.Error(), "context") || !errors.Is(wrapped, inner) {
		t.Error("wrap failed")
	}
}

func TestWrapError_Nil(t *testing.T) {
	t.Parallel()

	if WrapError(nil, "x") != nil {
		t.Error("should be nil")
	}
}

func TestHandleError_Nil(t *testing.T) {
	t.Parallel()

	if HandleError(nil, false) != nil {
		t.Error("should be nil")
	}
}
