// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"testing"
)

func TestHandleConfig_UnknownSubcommand(t *testing.T) {
	t.Parallel()

	args := Args{Subcommand: "nonexistent"}
	err := HandleConfig(args)
	if err == nil {
		t.Error("HandleConfig should error for unknown subcommand")
	}
}

func TestHandleConfig_SetEmptyKey(t *testing.T) {
	t.Parallel()

	args := Args{Subcommand: "set", ConfigKey: "", ConfigVal: "value"}
	err := HandleConfig(args)
	if err == nil {
		t.Error("should error for empty config key")
	}
}

func TestHandleConfig_SetEmptyValue(t *testing.T) {
	t.Parallel()

	args := Args{Subcommand: "set", ConfigKey: "default_model", ConfigVal: ""}
	err := HandleConfig(args)
	if err == nil {
		t.Error("should error for empty config value")
	}
}

func TestHandleConfig_SetInvalidMode(t *testing.T) {
	t.Parallel()

	args := Args{Subcommand: "set", ConfigKey: "default_mode", ConfigVal: "invalid"}
	err := HandleConfig(args)
	if err == nil {
		t.Error("should error for invalid routing mode")
	}
}

func TestHandleConfig_SetUnknownKey(t *testing.T) {
	t.Parallel()

	args := Args{Subcommand: "set", ConfigKey: "nonexistent_key_xyz", ConfigVal: "value"}
	err := HandleConfig(args)
	if err == nil {
		t.Error("should error for unknown config key")
	}
}

func TestMaskAPIKey_Config(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		key  string
		want string
	}{
		{"empty", "", "(not set)"},
		{"short", "abc", "[invalid key]"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			got := maskAPIKey(tt.key)
			if got != tt.want {
				t.Errorf("maskAPIKey(%q) = %q, want %q", tt.key, got, tt.want)
			}
		})
	}
}

func TestConfigPath_NotEmpty(t *testing.T) {
	t.Parallel()

	path := ConfigPath()
	if path == "" {
		t.Error("ConfigPath should not return empty")
	}
}

func TestDefaultConfig_NotNil(t *testing.T) {
	t.Parallel()

	cfg := DefaultConfig()
	if cfg == nil {
		t.Error("DefaultConfig should not return nil")
	}
}
