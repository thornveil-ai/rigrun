// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package updater

import (
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

// P1-19: one configurable update-check implementation.
//
// Before this, three places queried GitHub for a release -- internal/updater,
// an inline copy in internal/server/admin_handlers.go, and
// cmd/installer/installer.go -- and all three named a different repository,
// none of which was the actual origin remote (github.com/thornveil-ai/rigrun).
// The reachable one, the server handler, therefore 404'd on every call and
// reported "up to date" anyway.

func TestDefaultUpdateURLMatchesTheOriginRemote(t *testing.T) {
	// The Go module path is github.com/thornveil-ai/rigrun, which is NOT the
	// repository. The default previously came from the module path.
	if strings.Contains(DefaultUpdateURL, "rigrun-tui") {
		t.Errorf("DefaultUpdateURL = %q; 'rigrun-tui' is the Go module path, not the repository",
			DefaultUpdateURL)
	}
	const want = "https://api.github.com/repos/thornveil-ai/rigrun/releases/latest"
	if DefaultUpdateURL != want {
		t.Errorf("DefaultUpdateURL = %q, want %q", DefaultUpdateURL, want)
	}
}

func TestConfigFromEnvDefaults(t *testing.T) {
	t.Setenv("RIGRUN_UPDATE_REPO", "")
	t.Setenv("RIGRUN_UPDATE_URL", "")
	t.Setenv("RIGRUN_UPDATE_ENABLED", "")

	cfg := ConfigFromEnv("1.2.3")
	if !cfg.Enabled {
		t.Error("Enabled = false by default; an explicit update check should be allowed")
	}
	if cfg.UpdateURL != DefaultUpdateURL {
		t.Errorf("UpdateURL = %q, want %q", cfg.UpdateURL, DefaultUpdateURL)
	}
	if cfg.CurrentVersion != "1.2.3" {
		t.Errorf("CurrentVersion = %q, want %q", cfg.CurrentVersion, "1.2.3")
	}
}

func TestConfigFromEnvRepoOverride(t *testing.T) {
	t.Setenv("RIGRUN_UPDATE_URL", "")
	t.Setenv("RIGRUN_UPDATE_REPO", "acme/widget")

	cfg := ConfigFromEnv("1.0.0")
	const want = "https://api.github.com/repos/acme/widget/releases/latest"
	if cfg.UpdateURL != want {
		t.Errorf("UpdateURL = %q, want %q", cfg.UpdateURL, want)
	}
}

func TestConfigFromEnvURLOverridesRepo(t *testing.T) {
	t.Setenv("RIGRUN_UPDATE_REPO", "acme/widget")
	t.Setenv("RIGRUN_UPDATE_URL", "http://127.0.0.1:9999/latest")

	cfg := ConfigFromEnv("1.0.0")
	if cfg.UpdateURL != "http://127.0.0.1:9999/latest" {
		t.Errorf("UpdateURL = %q; RIGRUN_UPDATE_URL must win over RIGRUN_UPDATE_REPO", cfg.UpdateURL)
	}
}

func TestConfigFromEnvDisable(t *testing.T) {
	for _, v := range []string{"0", "false", "no", "off", "FALSE"} {
		t.Setenv("RIGRUN_UPDATE_ENABLED", v)
		if ConfigFromEnv("1.0.0").Enabled {
			t.Errorf("RIGRUN_UPDATE_ENABLED=%q left Enabled true", v)
		}
	}
}

// TestConfigFromEnvInheritsOfflineMode: an air-gapped deployment must not have
// to configure the updater separately. internal/offline is the one switch.
func TestConfigFromEnvInheritsOfflineMode(t *testing.T) {
	offline.SetOfflineMode(true)
	t.Cleanup(func() { offline.SetOfflineMode(false) })

	cfg := ConfigFromEnv("1.0.0")
	if !cfg.OfflineMode {
		t.Error("OfflineMode = false while offline.IsOfflineMode() is true; " +
			"the update check would make a network call in an air-gapped install")
	}

	// And the updater must actually refuse, not just record the flag.
	if _, err := New(cfg).CheckForUpdate(); err == nil {
		t.Error("CheckForUpdate succeeded in offline mode")
	}
}
