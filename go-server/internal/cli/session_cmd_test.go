// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"testing"
)

// =============================================================================
// SESSION ARGS PARSING TESTS
// =============================================================================

func TestParseSessionCmdArgs_DefaultSubcommand(t *testing.T) {
	t.Parallel()

	args := Args{
		Subcommand: "",
		Raw:        []string{},
	}
	sessionArgs := parseSessionCmdArgs(args)
	if sessionArgs.Subcommand != "" {
		t.Errorf("default subcommand should be empty, got %q", sessionArgs.Subcommand)
	}
	if sessionArgs.Format != "txt" {
		t.Errorf("default format should be txt, got %q", sessionArgs.Format)
	}
}

func TestParseSessionCmdArgs_Subcommands(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		subcmd  string
		wantSub string
	}{
		{"list", "list", "list"},
		{"show", "show", "show"},
		{"export", "export", "export"},
		{"delete", "delete", "delete"},
		{"delete-all", "delete-all", "delete-all"},
		{"stats", "stats", "stats"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			args := Args{Subcommand: tt.subcmd, Raw: []string{}}
			sessionArgs := parseSessionCmdArgs(args)
			if sessionArgs.Subcommand != tt.wantSub {
				t.Errorf("Subcommand = %q, want %q", sessionArgs.Subcommand, tt.wantSub)
			}
		})
	}
}

func TestParseSessionCmdArgs_FormatFlag(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		raw    []string
		format string
	}{
		{"default txt", []string{}, "txt"},
		{"json format", []string{"--format", "json"}, "json"},
		{"md format", []string{"--format", "md"}, "md"},
		{"equals format", []string{"--format=json"}, "json"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			args := Args{Subcommand: "export", Raw: tt.raw}
			sessionArgs := parseSessionCmdArgs(args)
			if sessionArgs.Format != tt.format {
				t.Errorf("Format = %q, want %q", sessionArgs.Format, tt.format)
			}
		})
	}
}

func TestParseSessionCmdArgs_ConfirmFlag(t *testing.T) {
	t.Parallel()

	args := Args{Subcommand: "delete", Raw: []string{"--confirm", "1"}}
	sessionArgs := parseSessionCmdArgs(args)
	if !sessionArgs.Confirm {
		t.Error("Confirm should be true when --confirm is present")
	}
}

func TestParseSessionCmdArgs_JSONFlag(t *testing.T) {
	t.Parallel()

	// Test from parent args
	args := Args{Subcommand: "list", JSON: true, Raw: []string{}}
	sessionArgs := parseSessionCmdArgs(args)
	if !sessionArgs.JSON {
		t.Error("JSON should be inherited from parent args")
	}

	// Test from raw args
	args2 := Args{Subcommand: "list", Raw: []string{"--json"}}
	sessionArgs2 := parseSessionCmdArgs(args2)
	if !sessionArgs2.JSON {
		t.Error("JSON should be set from --json in raw args")
	}
}

func TestParseSessionCmdArgs_SessionID(t *testing.T) {
	t.Parallel()

	args := Args{Subcommand: "show", Raw: []string{"abc123"}}
	sessionArgs := parseSessionCmdArgs(args)
	if sessionArgs.SessionID != "abc123" {
		t.Errorf("SessionID = %q, want %q", sessionArgs.SessionID, "abc123")
	}
}

// =============================================================================
// SESSION OUTPUT TYPES TESTS
// =============================================================================

func TestSessionListOutput_Structure(t *testing.T) {
	t.Parallel()

	output := SessionListOutput{
		Sessions: []SessionInfo{
			{
				ID:           "test-1",
				Summary:      "Test session",
				Model:        "gemma4:26b",
				MessageCount: 10,
			},
		},
		Count: 1,
	}

	if output.Count != 1 {
		t.Errorf("Count = %d, want 1", output.Count)
	}
	if len(output.Sessions) != 1 {
		t.Errorf("Sessions length = %d, want 1", len(output.Sessions))
	}
	if output.Sessions[0].ID != "test-1" {
		t.Errorf("Sessions[0].ID = %q, want %q", output.Sessions[0].ID, "test-1")
	}
}

func TestSessionStatsOutput_Structure(t *testing.T) {
	t.Parallel()

	output := SessionStatsOutput{
		TotalSessions:   5,
		TotalMessages:   100,
		AverageLength:   20.0,
		TotalTokens:     50000,
		ModelsUsed:      map[string]int{"gemma4:26b": 3, "llama3:8b": 2},
		StorageBytes:    1024 * 1024,
		StorageLocation: "/tmp/test",
	}

	if output.TotalSessions != 5 {
		t.Errorf("TotalSessions = %d, want 5", output.TotalSessions)
	}
	if output.AverageLength != 20.0 {
		t.Errorf("AverageLength = %f, want 20.0", output.AverageLength)
	}
}

// =============================================================================
// HANDLE SESSION DISPATCH TESTS
// =============================================================================

func TestHandleSession_UnknownSubcommand(t *testing.T) {
	t.Parallel()

	args := Args{
		Subcommand: "nonexistent",
		Raw:        []string{},
	}
	err := HandleSession(args)
	if err == nil {
		t.Error("HandleSession should return error for unknown subcommand")
	}
}

func TestHandleSession_DeleteWithoutConfirm(t *testing.T) {
	t.Parallel()

	args := Args{
		Subcommand: "delete",
		Raw:        []string{"1"},
	}
	err := HandleSession(args)
	if err == nil {
		t.Error("HandleSession delete should return error without --confirm")
	}
}

func TestHandleSession_DeleteAllWithoutConfirm(t *testing.T) {
	t.Parallel()

	args := Args{
		Subcommand: "delete-all",
		Raw:        []string{},
	}
	err := HandleSession(args)
	if err == nil {
		t.Error("HandleSession delete-all should return error without --confirm")
	}
}

// =============================================================================
// HELPER FUNCTION TESTS
// =============================================================================

func TestFormatRole(t *testing.T) {
	t.Parallel()

	tests := []struct {
		role string
		want string
	}{
		{"user", "User"},
		{"assistant", "Assistant"},
		{"system", "System"},
		{"tool", "Tool"},
	}

	for _, tt := range tests {
		t.Run(tt.role, func(t *testing.T) {
			t.Parallel()

			got := formatRole(tt.role)
			if got != tt.want {
				t.Errorf("formatRole(%q) = %q, want %q", tt.role, got, tt.want)
			}
		})
	}
}

func TestStatusText(t *testing.T) {
	t.Parallel()

	if statusText(true) != "Success" {
		t.Error("statusText(true) should be 'Success'")
	}
	if statusText(false) != "Failed" {
		t.Error("statusText(false) should be 'Failed'")
	}
}

func TestFormatBytes(t *testing.T) {
	t.Parallel()

	tests := []struct {
		bytes int64
		want  string
	}{
		{0, "0 bytes"},
		{512, "512 bytes"},
		{1024, "1.00 KB"},
		{1048576, "1.00 MB"},
		{1073741824, "1.00 GB"},
	}

	for _, tt := range tests {
		t.Run(tt.want, func(t *testing.T) {
			t.Parallel()

			got := formatBytes(tt.bytes)
			if got != tt.want {
				t.Errorf("formatBytes(%d) = %q, want %q", tt.bytes, got, tt.want)
			}
		})
	}
}
