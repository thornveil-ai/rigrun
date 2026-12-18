// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"fmt"
	"testing"
	"time"
)

func TestNewJSONResponse(t *testing.T) {
	t.Parallel()

	resp := NewJSONResponse("test", map[string]string{"key": "value"})
	if !resp.Success {
		t.Error("Success should be true")
	}
	if resp.Error != nil {
		t.Error("Error should be nil")
	}
	if resp.Command != "test" {
		t.Errorf("Command = %q, want %q", resp.Command, "test")
	}
	if resp.Timestamp == "" {
		t.Error("Timestamp should not be empty")
	}
	_, err := time.Parse(time.RFC3339, resp.Timestamp)
	if err != nil {
		t.Errorf("Timestamp not valid RFC3339: %v", err)
	}
}

func TestNewJSONErrorResponse(t *testing.T) {
	t.Parallel()

	resp := NewJSONErrorResponse("test", fmt.Errorf("test error"))
	if resp.Success {
		t.Error("Success should be false")
	}
	if resp.Error == nil || *resp.Error != "test error" {
		t.Error("Error should be test error")
	}
}

func TestNewJSONErrorResponseStr(t *testing.T) {
	t.Parallel()

	resp := NewJSONErrorResponseStr("test", "error message")
	if resp.Success {
		t.Error("Success should be false")
	}
	if resp.Error == nil || *resp.Error != "error message" {
		t.Error("Error should be error message")
	}
}

func TestJSONResponse_String(t *testing.T) {
	t.Parallel()

	resp := NewJSONResponse("test", "data")
	str := resp.String()
	if str == "" {
		t.Error("String() should not return empty")
	}
}
