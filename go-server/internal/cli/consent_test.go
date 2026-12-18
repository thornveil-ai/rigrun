// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/config"
)

// =============================================================================
// CONSENT STATUS TESTS
// =============================================================================

func TestBuildConsentStatus_NotRequired(t *testing.T) {
	t.Parallel()

	cfg := config.Default()
	cfg.Consent.Required = false
	cfg.Consent.Accepted = false

	status := buildConsentStatus(cfg)

	if !status.Valid {
		t.Error("consent should be valid when not required")
	}
	if status.Required {
		t.Error("Required should be false")
	}
	if status.Message != "Consent not required (non-DoD mode)" {
		t.Errorf("unexpected message: %s", status.Message)
	}
}

func TestBuildConsentStatus_RequiredNotAccepted(t *testing.T) {
	t.Parallel()

	cfg := config.Default()
	cfg.Consent.Required = true
	cfg.Consent.Accepted = false

	status := buildConsentStatus(cfg)

	if status.Valid {
		t.Error("consent should NOT be valid when required but not accepted")
	}
	if !status.Required {
		t.Error("Required should be true")
	}
	if status.Message != "Consent not yet accepted" {
		t.Errorf("unexpected message: %s", status.Message)
	}
}

func TestBuildConsentStatus_RequiredAndAccepted(t *testing.T) {
	t.Parallel()

	cfg := config.Default()
	cfg.Consent.Required = true
	cfg.Consent.Accepted = true
	cfg.Consent.BannerVersion = ConsentBannerVersion
	cfg.Consent.AcceptedBy = "testuser"
	cfg.Consent.AcceptedAt = time.Now()
	signConsent(&cfg.Consent)

	status := buildConsentStatus(cfg)

	if !status.Valid {
		t.Error("consent should be valid when required and accepted with correct version")
	}
	if !status.Accepted {
		t.Error("Accepted should be true")
	}
	if status.AcceptedBy != "testuser" {
		t.Errorf("AcceptedBy = %q, want %q", status.AcceptedBy, "testuser")
	}
	if status.CurrentVersion != ConsentBannerVersion {
		t.Errorf("CurrentVersion = %q, want %q", status.CurrentVersion, ConsentBannerVersion)
	}
}

func TestBuildConsentStatus_VersionMismatch(t *testing.T) {
	t.Parallel()

	cfg := config.Default()
	cfg.Consent.Required = true
	cfg.Consent.Accepted = true
	cfg.Consent.BannerVersion = "0.0.1" // old version
	signConsent(&cfg.Consent)

	status := buildConsentStatus(cfg)

	if status.Valid {
		t.Error("consent should NOT be valid when version mismatches")
	}
	if status.BannerVersion != "0.0.1" {
		t.Errorf("BannerVersion = %q, want %q", status.BannerVersion, "0.0.1")
	}
}

// =============================================================================
// CONSENT BANNER TESTS
// =============================================================================

func TestDoDConsentBanner_NotEmpty(t *testing.T) {
	t.Parallel()

	if len(DoDConsentBanner) == 0 {
		t.Error("DoDConsentBanner should not be empty")
	}
}

func TestConsentBannerVersion_NotEmpty(t *testing.T) {
	t.Parallel()

	if ConsentBannerVersion == "" {
		t.Error("ConsentBannerVersion should not be empty")
	}
}

// =============================================================================
// CHECK CONSENT REQUIRED TESTS
// =============================================================================

func TestCheckConsentRequired_NotRequired(t *testing.T) {
	t.Parallel()

	// CheckConsentRequired loads config from file - testing indirectly
	// The function returns true when consent is not required
	ok, msg := CheckConsentRequired()
	// When running in test env, config may or may not have consent required
	// We just check it returns without panic
	_ = ok
	_ = msg
}

// =============================================================================
// CONSENT STATUS TYPE TESTS
// =============================================================================

func TestConsentStatus_Structure(t *testing.T) {
	t.Parallel()

	status := ConsentStatus{
		Accepted:       true,
		AcceptedAt:     time.Now(),
		AcceptedBy:     "testuser",
		BannerVersion:  "1.0.0",
		CurrentVersion: "1.0.0",
		Required:       true,
		Valid:          true,
		Message:        "Consent is valid and current",
	}

	if !status.Accepted {
		t.Error("Accepted should be true")
	}
	if !status.Required {
		t.Error("Required should be true")
	}
	if !status.Valid {
		t.Error("Valid should be true")
	}
}

// =============================================================================
// HANDLE CONSENT DISPATCH TESTS
// =============================================================================

func TestHandleConsent_UnknownSubcommand(t *testing.T) {
	t.Parallel()

	args := Args{
		Subcommand: "nonexistent",
	}
	err := HandleConsent(args)
	if err == nil {
		t.Error("HandleConsent should return error for unknown subcommand")
	}
}
