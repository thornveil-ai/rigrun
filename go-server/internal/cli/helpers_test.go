// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"testing"
	"time"
)

func TestFormatDuration(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		d    time.Duration
		want string
	}{
		{"seconds", 30 * time.Second, "30s"},
		{"minutes", 5 * time.Minute, "5m"},
		{"hours", 3 * time.Hour, "3h"},
		{"days", 48 * time.Hour, "2d"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			if got := formatDuration(tt.d); got != tt.want {
				t.Errorf("formatDuration(%v) = %q, want %q", tt.d, got, tt.want)
			}
		})
	}
}

func TestFormatBytes_Helpers(t *testing.T) {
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

			if got := formatBytes(tt.bytes); got != tt.want {
				t.Errorf("formatBytes(%d) = %q, want %q", tt.bytes, got, tt.want)
			}
		})
	}
}

func TestGetCurrentUserID(t *testing.T) {
	t.Parallel()

	uid := getCurrentUserID()
	if uid == "" {
		t.Error("getCurrentUserID should not return empty string")
	}
}

func TestValidateOutputPath_Traversal(t *testing.T) {
	t.Parallel()

	_, err := ValidateOutputPath("../../etc/passwd")
	if err == nil {
		t.Error("path traversal should be rejected")
	}
}

func TestIsPathWithinDirCLI(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		path   string
		dir    string
		expect bool
	}{
		{"exact match", "/home/user", "/home/user", true},
		{"subdirectory", "/home/user/sub", "/home/user", true},
		{"not within", "/home/other", "/home/user", false},
		{"prefix attack", "/home/userEVIL", "/home/user", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			if got := isPathWithinDirCLI(tt.path, tt.dir); got != tt.expect {
				t.Errorf("isPathWithinDirCLI(%q, %q) = %v, want %v", tt.path, tt.dir, got, tt.expect)
			}
		})
	}
}

func TestMaskIfSecret(t *testing.T) {
	t.Parallel()

	tests := []struct {
		key   string
		value string
		mask  bool
	}{
		{"openrouter_key", "sk-or-1234567890123456789012345678901234", true},
		{"api_secret", "mysecretvalue12345678901234567890", true},
		{"default_model", "gemma4:26b", false},
	}
	for _, tt := range tests {
		t.Run(tt.key, func(t *testing.T) {
			t.Parallel()

			result := maskIfSecret(tt.key, tt.value)
			if tt.mask && result == tt.value {
				t.Error("secret value should be masked")
			}
			if !tt.mask && result != tt.value {
				t.Errorf("non-secret should not be masked: got %q", result)
			}
		})
	}
}

func TestParseBool(t *testing.T) {
	t.Parallel()

	trueVals := []string{"true", "1", "yes", "on", "TRUE", "YES"}
	falseVals := []string{"false", "0", "no", "off", "FALSE", "NO", ""}
	for _, v := range trueVals {
		if !parseBool(v) {
			t.Errorf("parseBool(%q) should be true", v)
		}
	}
	for _, v := range falseVals {
		if parseBool(v) {
			t.Errorf("parseBool(%q) should be false", v)
		}
	}
}
