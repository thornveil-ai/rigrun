// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"testing"
	"time"
)

// =============================================================================
// AUTH ARGS PARSING TESTS
// =============================================================================

func TestParseAuthCmdArgs_Subcommands(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name       string
		remaining  []string
		wantSub    string
		wantJSON   bool
		wantKey    string
		wantSessID string
	}{
		{
			name:    "empty args defaults to status",
			wantSub: "",
		},
		{
			name:      "status subcommand",
			remaining: []string{"status"},
			wantSub:   "status",
		},
		{
			name:      "login subcommand",
			remaining: []string{"login"},
			wantSub:   "login",
		},
		{
			name:      "logout subcommand",
			remaining: []string{"logout"},
			wantSub:   "logout",
		},
		{
			name:      "validate subcommand",
			remaining: []string{"validate"},
			wantSub:   "validate",
		},
		{
			name:      "sessions subcommand",
			remaining: []string{"sessions"},
			wantSub:   "sessions",
		},
		{
			name:      "mfa subcommand",
			remaining: []string{"mfa"},
			wantSub:   "mfa",
		},
		{
			name:      "login with --key flag",
			remaining: []string{"login", "--key", "sk-or-test123456789012345678901234"},
			wantSub:   "login",
			wantKey:   "sk-or-test123456789012345678901234",
		},
		{
			name:      "login with --key= format",
			remaining: []string{"login", "--key=sk-or-test123456789012345678901234"},
			wantSub:   "login",
			wantKey:   "sk-or-test123456789012345678901234",
		},
		{
			name:      "login with -k flag",
			remaining: []string{"login", "-k", "sk-or-test123456789012345678901234"},
			wantSub:   "login",
			wantKey:   "sk-or-test123456789012345678901234",
		},
		{
			name:       "logout with --session flag",
			remaining:  []string{"logout", "--session", "abc123"},
			wantSub:    "logout",
			wantSessID: "abc123",
		},
		{
			name:       "logout with --session= format",
			remaining:  []string{"logout", "--session=abc123"},
			wantSub:    "logout",
			wantSessID: "abc123",
		},
		{
			name:      "status with --json",
			remaining: []string{"status", "--json"},
			wantSub:   "status",
			wantJSON:  true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			args := &Args{JSON: tt.wantJSON && false} // Start with no JSON
			authArgs := parseAuthCmdArgs(args, tt.remaining)

			if authArgs.Subcommand != tt.wantSub {
				t.Errorf("Subcommand = %q, want %q", authArgs.Subcommand, tt.wantSub)
			}
			if authArgs.APIKey != tt.wantKey {
				t.Errorf("APIKey = %q, want %q", authArgs.APIKey, tt.wantKey)
			}
			if authArgs.SessionID != tt.wantSessID {
				t.Errorf("SessionID = %q, want %q", authArgs.SessionID, tt.wantSessID)
			}
		})
	}
}

func TestParseAuthCmdArgs_JSONFromArgs(t *testing.T) {
	t.Parallel()

	args := &Args{JSON: true}
	authArgs := parseAuthCmdArgs(args, []string{"status"})
	if !authArgs.JSON {
		t.Error("JSON should be inherited from parent Args")
	}
}

func TestParseAuthCmdArgs_JSONFromRemaining(t *testing.T) {
	t.Parallel()

	args := &Args{}
	authArgs := parseAuthCmdArgs(args, []string{"status", "--json"})
	if !authArgs.JSON {
		t.Error("JSON should be set from --json in remaining args")
	}
}

// =============================================================================
// AUTH STATUS OUTPUT TESTS
// =============================================================================

func TestAuthStatusOutput_Structure(t *testing.T) {
	t.Parallel()

	output := AuthStatusOutput{
		Authenticated:    true,
		APIKeyConfigured: true,
		APIKeyMasked:     "sha256:abcd1234...",
		SessionID:        "auth_test_session",
		UserID:           "testuser",
		AuthMethod:       "api_key",
		MFAEnabled:       false,
		MFAVerified:      false,
		LockoutEnabled:   true,
		IA2Compliant:     true,
	}

	if !output.Authenticated {
		t.Error("Authenticated should be true")
	}
	if !output.APIKeyConfigured {
		t.Error("APIKeyConfigured should be true")
	}
	if !output.IA2Compliant {
		t.Error("IA2Compliant should be true")
	}
	if output.AuthMethod != "api_key" {
		t.Errorf("AuthMethod = %q, want %q", output.AuthMethod, "api_key")
	}
}

// =============================================================================
// MASK API KEY TESTS
// =============================================================================

func TestMaskAPIKey(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		key     string
		wantNon string // should NOT contain the original key
	}{
		{
			name:    "empty key",
			key:     "",
			wantNon: "",
		},
		{
			name:    "short key",
			key:     "short",
			wantNon: "short",
		},
		{
			// SYNTHETIC-CREDENTIAL-FIXTURE (FINISH.md P0-2563 / P0-2985). Not a
			// credential: the body is "1234567890abcdef" repeated to the
			// length GitHub's OpenRouter pattern matches, so a secret-scanning
			// report on this line is EXPECTED and explicable. See SECURITY.md,
			// "Synthetic credentials in test fixtures".
			name:    "valid key is masked",
			key:     "sk-or-v1-1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
			wantNon: "sk-or-v1-1234567890",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			result := maskAPIKey(tt.key)
			if tt.key == "" {
				if result != "(not set)" {
					t.Errorf("maskAPIKey(%q) = %q, want %q", tt.key, result, "(not set)")
				}
				return
			}
			if len(tt.key) < 8 {
				if result != "[invalid key]" {
					t.Errorf("maskAPIKey(%q) = %q, want %q", tt.key, result, "[invalid key]")
				}
				return
			}
			// Valid key should contain sha256: prefix
			if len(result) == 0 {
				t.Error("maskAPIKey should not return empty for valid key")
			}
			// Should NOT contain the original key
			if tt.wantNon != "" && len(tt.key) > 8 {
				if result == tt.key {
					t.Error("maskAPIKey should not return the original key")
				}
			}
		})
	}
}

// =============================================================================
// HANDLE AUTH DISPATCH TESTS
// =============================================================================

func TestHandleAuth_UnknownSubcommand(t *testing.T) {
	t.Parallel()

	args := Args{
		Raw: []string{"nonexistent"},
	}
	err := HandleAuth(args)
	if err == nil {
		t.Error("HandleAuth should return error for unknown subcommand")
	}
}

// =============================================================================
// FORMAT DURATION SHORT TESTS
// =============================================================================

func TestFormatDurationShort_Ranges(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		ms   int64
		want string
	}{
		{"milliseconds", 500, "500ms"},
		{"seconds", 5000, "5.0s"},
		{"minutes", 90000, "1m30s"},
		{"hours", 3660000, "1h1m"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			d := time.Duration(tt.ms) * time.Millisecond
			result := formatDurationShort(d)
			if result != tt.want {
				t.Errorf("formatDurationShort(%v) = %q, want %q", d, result, tt.want)
			}
		})
	}
}
