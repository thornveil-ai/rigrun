// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package config

import (
	"os"
	"strings"
	"testing"
)

// P0-195, one layer below the comment.
//
// The row that started this was a REGISTRATION COMMENT documenting a default
// backwards. Sweeping for others found the same lie written in code: five
// environment overrides in this package parsed as
//
//	if v := os.Getenv(name); v != "" {
//		field = v == "1" || strings.ToLower(v) == "true"
//	}
//
// which is not "set the field when the operator asks". It is "set the field to
// whether this string is the word true". Every one of the five overrides a
// setting whose default is meaningful, and two of them -- audit logging and
// required MFA -- default to ON. So:
//
//	RIGRUN_AUDIT_ENABLED=yes   turned audit logging OFF
//	RIGRUN_MFA_REQUIRED=on     turned required MFA OFF
//	RIGRUN_OFFLINE=yes         turned the air gap OFF, over a config that set it
//
// on an operator who was trying to turn each of them on, using words this same
// binary treats as true everywhere else: envutil.Flag accepts yes/on, and
// cmd/serve/main.go reads RIGRUN_OFFLINE through envutil.Flag. One process,
// one variable, two answers.
//
// These tests are the polarity, in both directions, for every word.

func TestTruthyWordsEnableRatherThanDisable(t *testing.T) {
	for _, word := range []string{"1", "true", "TRUE", "True", "t", "yes", "Y", "on", "ON", "enable", "enabled", " yes "} {
		word := word
		t.Run(strings.TrimSpace(word)+"_", func(t *testing.T) {
			t.Setenv("RIGRUN_AUDIT_ENABLED", word)
			t.Setenv("RIGRUN_MFA_REQUIRED", word)
			t.Setenv("RIGRUN_OFFLINE", word)
			t.Setenv("RIGRUN_PARANOID", word)

			cfg := Default()
			if !cfg.Security.AuditEnabled || !cfg.Security.MFARequired {
				t.Fatalf("Default() no longer has audit=%t mfa=%t on; this test measures an override "+
					"against the wrong baseline", cfg.Security.AuditEnabled, cfg.Security.MFARequired)
			}
			if err := applyCascadeEnvOverrides(cfg); err != nil {
				t.Fatalf("%q was refused as a boolean: %v", word, err)
			}
			cfg.ApplyEnvOverrides()

			if !cfg.Security.AuditEnabled {
				t.Errorf("RIGRUN_AUDIT_ENABLED=%q DISABLED audit logging", word)
			}
			if !cfg.Security.MFARequired {
				t.Errorf("RIGRUN_MFA_REQUIRED=%q turned off required MFA", word)
			}
			if !cfg.Security.MFAEnabled {
				t.Errorf("RIGRUN_MFA_REQUIRED=%q requires MFA without enabling the machinery for it", word)
			}
			if !cfg.Routing.OfflineMode {
				t.Errorf("RIGRUN_OFFLINE=%q left the process allowed to reach the network", word)
			}
			if !cfg.Routing.ParanoidMode {
				t.Errorf("RIGRUN_PARANOID=%q left paranoid mode off", word)
			}
		})
	}
}

func TestFalsyWordsDisable(t *testing.T) {
	for _, word := range []string{"0", "false", "FALSE", "f", "no", "N", "off", "OFF", "disable", "disabled"} {
		word := word
		t.Run(word, func(t *testing.T) {
			t.Setenv("RIGRUN_AUDIT_ENABLED", word)
			t.Setenv("RIGRUN_MFA_REQUIRED", word)

			cfg := Default()
			if err := applyCascadeEnvOverrides(cfg); err != nil {
				t.Fatalf("%q was refused as a boolean: %v", word, err)
			}
			if cfg.Security.AuditEnabled {
				t.Errorf("RIGRUN_AUDIT_ENABLED=%q did not disable audit logging", word)
			}
			if cfg.Security.MFARequired {
				t.Errorf("RIGRUN_MFA_REQUIRED=%q did not stop MFA being required", word)
			}
		})
	}
}

// TestAnUnsetOverrideLeavesTheConfiguredValue: an override that nobody set
// must not be an override.
func TestAnUnsetOverrideLeavesTheConfiguredValue(t *testing.T) {
	t.Setenv("RIGRUN_AUDIT_ENABLED", "")
	t.Setenv("RIGRUN_MFA_REQUIRED", "")
	t.Setenv("RIGRUN_OFFLINE", "")

	cfg := Default()
	cfg.Routing.OfflineMode = true // as a config file would have left it
	if err := applyCascadeEnvOverrides(cfg); err != nil {
		t.Fatalf("unset variables were refused: %v", err)
	}
	cfg.ApplyEnvOverrides()

	if !cfg.Security.AuditEnabled || !cfg.Security.MFARequired {
		t.Error("an unset variable cleared a default-ON security setting")
	}
	if !cfg.Routing.OfflineMode {
		t.Error("an unset RIGRUN_OFFLINE cleared an air gap the configuration had set")
	}
}

// TestAnUnparseableSecurityBooleanRefuses.
//
// The alternative -- reading "ture" as false -- is how a hardening step
// becomes a silent relaxation. The repo already refuses rather than guesses in
// ResolveHostExecutionPolicy and ResolveUploadPolicy, for the same reason.
func TestAnUnparseableSecurityBooleanRefuses(t *testing.T) {
	for _, word := range []string{"ture", "yess", "2", "maybe", "-1"} {
		word := word
		t.Run(word, func(t *testing.T) {
			t.Setenv("RIGRUN_AUDIT_ENABLED", word)
			cfg := Default()
			err := applyCascadeEnvOverrides(cfg)
			if err == nil {
				t.Fatalf("RIGRUN_AUDIT_ENABLED=%q was accepted; audit logging is now %t and "+
					"nobody was told", word, cfg.Security.AuditEnabled)
			}
			if !strings.Contains(err.Error(), "RIGRUN_AUDIT_ENABLED") {
				t.Errorf("the refusal does not name the variable: %v", err)
			}
		})
	}
}

// TestAnUnparseableRoutingBooleanKeepsTheConfiguredValue.
//
// ApplyEnvOverrides has no error return and three callers, so it cannot
// refuse. What it must not do is read the typo as false: the two budget caps
// in the same function already ignore malformed values for exactly this
// reason, and an air gap is a stronger reason than a spend cap.
func TestAnUnparseableRoutingBooleanKeepsTheConfiguredValue(t *testing.T) {
	t.Setenv("RIGRUN_OFFLINE", "ture")

	cfg := Default()
	cfg.Routing.OfflineMode = true
	cfg.ApplyEnvOverrides()

	if !cfg.Routing.OfflineMode {
		t.Error("RIGRUN_OFFLINE=ture removed an air gap the configuration had set")
	}
}

// TestEnvutilFlagAndConfigAgreeOnOffline is the cross-layer half.
//
// cmd/serve/main.go decides whether to enforce the air gap with
// envutil.Flag("RIGRUN_OFFLINE"); this package decides what the configuration
// says with its own parse. When those two disagreed, one process held two
// answers about whether it was allowed to reach the network -- and the
// disagreement was silent, because neither side ever saw the other's result.
func TestEnvutilFlagAndConfigAgreeOnOffline(t *testing.T) {
	for _, word := range []string{"1", "true", "yes", "on", "0", "false", "no", "off"} {
		word := word
		t.Run(word, func(t *testing.T) {
			t.Setenv("RIGRUN_OFFLINE", word)

			cfg := Default()
			cfg.ApplyEnvOverrides()

			// envutil.Flag's rule, restated here rather than imported, so this
			// test keeps meaning if the helper is ever changed under it.
			flag := false
			switch strings.ToLower(strings.TrimSpace(os.Getenv("RIGRUN_OFFLINE"))) {
			case "1", "true", "yes", "on":
				flag = true
			}

			if cfg.Routing.OfflineMode != flag {
				t.Errorf("RIGRUN_OFFLINE=%q: cmd/serve sees offline=%t, the configuration sees %t",
					word, flag, cfg.Routing.OfflineMode)
			}
		})
	}
}
