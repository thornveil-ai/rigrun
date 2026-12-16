// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package config

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-320, second half — TWO ANSWERS FOR ONE FILE
// ---------------------------------------------------------------------------
//
// UserConfigPath() answered %APPDATA%\rigrun\config.toml on Windows.
// ConfigPathTOML() -- which Load and Save actually call -- answers
// ~/.rigrun/config.toml. Two functions, one file, different directories on the
// platform this product ships on.
//
// MEASURED ON THIS BRANCH while checking the row rather than implementing it:
// LoadConfigCascade, UserConfigPath, SystemConfigPath, LoadSystemConfig,
// SystemConfig and AdminLockFields have ZERO callers anywhere in the module,
// tests included. The row's stated consequence -- "anything reading the first
// is looking in a directory the product does not use" -- is therefore not live
// today, because nothing reads either. See the note at the bottom: the larger
// finding is that a documented admin-policy control enforces nothing.
//
// The path defect is still worth closing, because the day the cascade is wired
// up is the day it starts mattering, and at that point the symptom (an
// administrator's config.toml appearing to be ignored) looks like a merge bug.
// ---------------------------------------------------------------------------

func TestP0320OneAnswerForTheUserConfigPath(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	// Set on every platform: on Windows the old implementation preferred this
	// over the home directory, and setting it on Linux too means the test
	// measures the same thing everywhere rather than passing by irrelevance.
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))

	want, err := ConfigPathTOML()
	if err != nil {
		t.Fatalf("COULD NOT CHECK: ConfigPathTOML: %v", err)
	}
	got := UserConfigPath()

	if got != want {
		t.Fatalf("UserConfigPath() and ConfigPathTOML() name DIFFERENT files:\n"+
			"  UserConfigPath()  = %s\n"+
			"  ConfigPathTOML()  = %s   <- the one Load and Save use\n\n"+
			"One file, one answer. A config layer that reads the first would read a file the "+
			"product never writes, and the failure would present as an administrator's settings "+
			"being silently ignored.", got, want)
	}
	if !strings.Contains(got, ".rigrun") {
		t.Errorf("the agreed answer is not under the product's data directory: %s", got)
	}
}

// TestP0320TheUserConfigLayerReadsTheFileSaveWrites closes the loop through the
// real Save, rather than comparing two path functions to each other: write a
// config the product's way, then ask the cascade's user layer where to look.
func TestP0320TheUserConfigLayerReadsTheFileSaveWrites(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))

	cfg := Default()
	if err := Save(cfg); err != nil {
		t.Fatalf("COULD NOT CHECK: Save: %v", err)
	}

	layer := UserConfigPath()
	if layer == "" {
		t.Fatal("COULD NOT CHECK: UserConfigPath returned empty")
	}
	if _, err := os.Stat(layer); err != nil {
		written, _ := ConfigPathTOML()
		t.Fatalf("the cascade's user layer points at %s, which does not exist.\n"+
			"Save wrote %s. The layer is reading a directory the product does not use: %v",
			layer, written, err)
	}
}

// TestP0320TheConfigCascadeIsWired replaces
// TestP0320TheConfigCascadeIsStillUnwired, which asserted that cascade.go still
// SAID it had no callers.
//
// That test was correct when it was written and is wrong now: FINISH.md P0-340
// wired the system layer and the admin locks into config.Load, so LoadSystemConfig,
// SystemConfigPath and applyLockedFields all have production callers. Leaving
// the old assertion in place would have required keeping a false statement in
// cascade.go to satisfy a test -- an instrument certifying the thing it was
// built to prevent.
//
// What it asserts instead is the property that made the old one worth having:
// the enforcement is REACHED from the function the product calls. A text match
// on a comment cannot see that, so this drives config.Load.
func TestP0320TheConfigCascadeIsWired(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("SystemConfigPath is /etc/rigrun on this platform and not redirectable")
	}
	home := t.TempDir()
	progData := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("PROGRAMDATA", progData)

	sysDir := filepath.Join(progData, "rigrun")
	if err := os.MkdirAll(sysDir, 0o755); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	sysTOML := `
admin_lock_fields = ["security.classification"]

[config]
version = "1.0.0"

[config.security]
classification = "CUI"
`
	if err := os.WriteFile(filepath.Join(sysDir, "config.toml"), []byte(sysTOML), 0o600); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}

	cfg, err := Load()
	if err != nil {
		t.Fatalf("config.Load with a deployed system profile: %v", err)
	}
	if cfg.Security.Classification != "CUI" {
		t.Fatalf("config.Load did not read the administrator's system config: classification = %q, want CUI.\n"+
			"The cascade's system layer is unreachable from the function the product calls, which is "+
			"the state P0-340 closed: admin_lock_fields documented as a control and enforcing nothing.",
			cfg.Security.Classification)
	}
}
