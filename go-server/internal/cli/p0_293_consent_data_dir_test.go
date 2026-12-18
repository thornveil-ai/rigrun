// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/config"
)

// TestP0293WhereConsentActuallyLands measures the row's premise rather than
// assuming it.
//
// P0-293 says consent.go resolving its HMAC key from os.UserHomeDir() means "a
// verify launch with RIGRUN_DATA_DIR redirected signs consent against the REAL
// profile's key ... and a record signed with the wrong key fails verification
// later". The second half is the claim worth checking, because the RECORD is
// not in the data dir either -- it is cfg.Consent inside config.toml, which
// config.ConfigPathTOML resolves from the same home directory. If key and
// record move together, nothing verifies wrongly and the stated harm does not
// occur; if they move apart, it does.
//
// This test states which, with paths.
func TestP0293WhereConsentActuallyLands(t *testing.T) {
	home := t.TempDir()
	scratch := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_DATA_DIR", scratch)

	if err := os.MkdirAll(filepath.Join(home, ".rigrun"), 0o700); err != nil {
		t.Fatalf("seeding the fake home: %v", err)
	}

	if _, err := RecordConsentAcceptanceBy("jesse"); err != nil {
		t.Fatalf("RecordConsentAcceptanceBy: %v", err)
	}

	keyPath := filepath.Join(home, ".rigrun", "auth", "consent.key")
	cfgPath := filepath.Join(home, ".rigrun", "config.toml")

	if _, err := os.Stat(keyPath); err != nil {
		t.Errorf("HMAC key not at %s: %v", keyPath, err)
	}
	if _, err := os.Stat(cfgPath); err != nil {
		t.Errorf("consent record not at %s: %v", cfgPath, err)
	}

	// Did ANYTHING land in the redirected data dir?
	var inScratch []string
	_ = filepath.Walk(scratch, func(p string, info os.FileInfo, err error) error {
		if err == nil && info != nil && !info.IsDir() {
			inScratch = append(inScratch, p)
		}
		return nil
	})
	t.Logf("RIGRUN_DATA_DIR=%s holds %d file(s): %v", scratch, len(inScratch), inScratch)

	// The load-bearing question: does the record VERIFY against the key that
	// was used to sign it?
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("config.Load: %v", err)
	}
	if !cfg.Consent.Accepted {
		t.Fatalf("the acceptance was not persisted")
	}
	if !verifyConsentHMAC(&cfg.Consent) {
		t.Errorf("PREMISE CONFIRMED: the persisted consent record does NOT verify")
	} else {
		t.Logf("PREMISE REFUTED: key at %s and record at %s are co-located, and the record verifies.", keyPath, cfgPath)
	}
}

// TestP0293TheKeyMustFollowTheRecord gates the compromise against the thing it
// assumes.
//
// P0-293 wanted consent.go's two os.UserHomeDir() sites moved onto
// envutil.DataDir. The measurement above says that would be WRONG: the
// acceptance record is cfg.Consent inside config.toml, which the config
// cascade resolves from the home directory and deliberately does NOT move with
// RIGRUN_DATA_DIR because config is input rather than data. Key and record are
// therefore co-located today, and moving only the key would produce exactly
// the unverifiable record the row warns about.
//
// That reasoning has an expiry date, and this is it. If config.toml ever
// starts following RIGRUN_DATA_DIR, the key must follow it in the same change
// — and this test fails and says so, rather than leaving the compromise
// standing on a premise nobody rechecks.
func TestP0293TheKeyMustFollowTheRecord(t *testing.T) {
	home := t.TempDir()
	scratch := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_DATA_DIR", scratch)

	cfgPath, err := config.ConfigPathTOML()
	if err != nil {
		t.Fatalf("COULD NOT CHECK: config.ConfigPathTOML: %v", err)
	}
	keyDir := filepath.Join(home, ".rigrun", "auth")

	recordRoot := filepath.Dir(filepath.Dir(cfgPath))
	keyRoot := filepath.Dir(filepath.Dir(keyDir))
	if recordRoot != keyRoot {
		t.Fatalf("the consent RECORD now lives under %s while its HMAC key lives under %s.\n\n"+
			"P0-293's allowlist entry for internal/cli/consent.go assumes these are the same root. "+
			"They are not any more, so the key must be moved onto envutil.DataDir in the same change "+
			"that moved the record — a record signed with a key from a different profile fails "+
			"verification later for a reason nobody will reconstruct.",
			recordRoot, keyRoot)
	}
	if strings.HasPrefix(cfgPath, scratch) {
		t.Fatalf("config.toml followed RIGRUN_DATA_DIR to %s; loadOrCreateConsentHMACKey still resolves from %s. Move the key too.", cfgPath, home)
	}
}
