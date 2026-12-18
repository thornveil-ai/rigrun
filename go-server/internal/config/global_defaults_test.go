// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package config

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
)

// Global() must never return nil.
//
// Found while verifying P0-33. Load returns (nil, err) on any validation
// failure, and Global stored that nil under a comment reading "Log but don't
// fail - use defaults". Callers then dereferenced it:
// security.NewIncidentManager reads cfg.Security.IncidentAutoResponse two lines
// after calling Global(), so one bad value in ~/.rigrun/config.toml crashed
// cmd/serve with a nil pointer dereference at startup — several hundred log
// lines after the warning that was supposed to make it survivable.
//
// The test drives a genuinely invalid file rather than calling Default(),
// because the defect was specifically in the error branch.
func TestGlobal_ReturnsDefaultsWhenTheConfigIsInvalid(t *testing.T) {
	// Not parallel: it resets process-wide global state.
	home := t.TempDir()
	dir := filepath.Join(home, ".rigrun")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	// routing.max_tier is checked by Validate, so this fails to load without
	// needing a deployment profile — the nil was never specific to P0-33.
	// (This used ui.theme until P3-6 removed the [ui] section; any field
	// Validate rejects will do, the point is the error branch.)
	body := "version = \"1.0\"\n\n[routing]\nmax_tier = \"chartreuse\"\n"
	if err := os.WriteFile(filepath.Join(dir, "config.toml"), []byte(body), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	// Confirm the premise: this file must actually fail to load, or the test
	// would be exercising the success path and proving nothing.
	if cfg, err := Load(); err == nil {
		t.Fatalf("the fixture config loaded cleanly (%+v); this test needs an invalid one", cfg)
	} else if cfg != nil {
		t.Fatalf("Load returned a non-nil config alongside its error (%v); "+
			"the defect under test was the nil, so re-read this test before trusting it", err)
	}

	// Reset the once so Global re-runs its initialiser against the fixture.
	restore := swapGlobalForTest(t)
	defer restore()

	got := Global()
	if got == nil {
		t.Fatal("Global() returned nil for an invalid config; every caller that reads a " +
			"field off it panics. The contract is defaults, not nil.")
	}
	// Defaults, specifically — not a zero-valued struct, which would be just as
	// broken in a quieter way.
	if got.DeploymentProfile != Default().DeploymentProfile {
		t.Errorf("DeploymentProfile = %q, want the default %q; Global() returned something "+
			"that is neither the file nor the defaults", got.DeploymentProfile, Default().DeploymentProfile)
	}
	// A field SetDefaults fills in with a non-zero value, so a zero-valued
	// struct is distinguishable from a defaulted one. (This read UI.Theme
	// until P3-6 removed the [ui] section; the assertion is the same one.)
	if got.Cache.SemanticThreshold == 0 {
		t.Error("Cache.SemanticThreshold is zero; SetDefaults was not applied to the fallback config")
	}
}

// swapGlobalForTest clears the memoised global config and returns a function
// that puts the previous state back.
//
// It must not save and restore globalConfigOnce BY VALUE, which is what it used
// to do:
//
//	prevOnce := globalConfigOnce   // copies the Once
//	globalConfigOnce = prevOnce    // copies it back
//
// go vet's copylocks analyser rejects both lines, and because `go test` runs vet
// before it runs anything, that alone made `go test ./internal/config/` fail to
// build — CI's go-test job was red on this package while `go build ./...` stayed
// green, which is why it survived (FINISH.md P4-17).
//
// The hazard is not stylistic. A sync.Once is a done flag plus a Mutex; copying
// it reads both non-atomically and yields a SECOND, independent done flag, so
// the thing that is supposed to happen once can happen twice.
//
// The near-identical line in ResetGlobalForTesting — `globalConfigOnce =
// sync.Once{}` — is NOT the same defect, and vet is right to allow it. Assigning
// a fresh zero-value composite literal copies nothing; it overwrites. Only
// reading an existing Once out into a variable is a copy. So there is no
// production instance of this bug: it existed here and only here.
//
// The armed/disarmed state is therefore RECONSTRUCTED rather than copied. A
// fresh Once goes in, and if the global had already been memoised the Once is
// consumed with a no-op Do so that the next Global() returns the value restored
// here instead of going back to ~/.rigrun/config.toml. .Do takes a pointer
// receiver, so it is a call, not a copy.
func swapGlobalForTest(t *testing.T) func() {
	t.Helper()

	globalConfigMu.Lock()
	prev := globalConfig
	globalConfig = nil
	globalConfigMu.Unlock()

	globalConfigOnce = sync.Once{}

	return func() {
		globalConfigMu.Lock()
		globalConfig = prev
		globalConfigMu.Unlock()

		globalConfigOnce = sync.Once{}
		if prev != nil {
			globalConfigOnce.Do(func() {})
		}
	}
}
