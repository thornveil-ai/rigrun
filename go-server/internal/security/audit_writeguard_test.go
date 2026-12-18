// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// productionLikeDir returns a directory that IsProductionAuditPath classifies
// as production, and removes it afterwards.
//
// It cannot be t.TempDir(): the guard's whole definition of "scratch" is
// "under os.TempDir()", so a test that used t.TempDir() would be testing the
// case the guard deliberately allows and would pass with the guard deleted.
// The package's own directory is outside the temp tree and inside the source
// checkout, which makes it a faithful stand-in for ~/.rigrun -- and it is safe,
// because if the guard is ever removed the worst that happens is a scratch
// directory appears next to this file for the length of one test and is then
// removed. Jesse's real ~/.rigrun is never a candidate.
func productionLikeDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp(".", "audit-writeguard-test-")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	abs, err := filepath.Abs(dir)
	if err != nil {
		t.Fatalf("Abs: %v", err)
	}
	if !IsProductionAuditPath(abs) {
		t.Fatalf("test setup is wrong: %s is classified as scratch, so nothing below would be guarded", abs)
	}
	return abs
}

// TestDevelopmentRunCannotWriteProductionAuditLog is P0-35's prevention rule.
//
// This is the contamination reproduced: a binary running out of the source
// checkout opening the production audit log for append. Here the test binary is
// the development build (its working directory is inside the checkout, which is
// one of the three signals DevelopmentCheckout looks for) and the target is a
// production-classified path.
//
// It also asserts the guard runs BEFORE any filesystem effect. A refusal that
// has already created ~/.rigrun and touched audit.log's mtime has still altered
// the evidence, which is most of what was wrong with the original event.
func TestDevelopmentRunCannotWriteProductionAuditLog(t *testing.T) {
	base := productionLikeDir(t)
	home := filepath.Join(base, ".rigrun")
	logPath := filepath.Join(home, "audit.log")

	if _, isDev := DevelopmentCheckout(); !isDev {
		t.Fatalf("test setup is wrong: this test binary is not detected as a development build, so the guard under test cannot fire")
	}

	logger, err := NewAuditLogger(logPath)
	if err == nil {
		_ = logger.Close()
		t.Fatalf("NewAuditLogger accepted a production audit path from a development build; P0-35 is unguarded")
	}
	for _, want := range []string{
		"refusing to append to the production audit log",
		AllowDevAuditWriteEnvVar,
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("refusal does not mention %q, so an operator cannot act on it:\n%v", want, err)
		}
	}

	if _, statErr := os.Stat(home); !os.IsNotExist(statErr) {
		t.Errorf("the guard created %s before refusing; a refusal must leave no trace (stat err: %v)", home, statErr)
	}
	if _, statErr := os.Stat(logPath); !os.IsNotExist(statErr) {
		t.Errorf("the guard created %s before refusing", logPath)
	}
}

// TestScratchAuditPathIsNotGuarded is the regression that keeps the rest of the
// suite alive. Every existing test writes its audit log under os.TempDir(), and
// a guard that fired there would have to be switched off to get a green run --
// which is the same as not having one.
func TestScratchAuditPathIsNotGuarded(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "audit.log")
	if IsProductionAuditPath(logPath) {
		t.Fatalf("%s under os.TempDir() must be scratch", logPath)
	}
	logger, err := NewAuditLogger(logPath)
	if err != nil {
		t.Fatalf("NewAuditLogger refused a scratch path: %v", err)
	}
	_ = logger.Close()
}

// TestDevelopmentRunOptInIsExactlyOne pins the override's strictness.
//
// A guard disabled by "true", by "0", or by an empty-but-present variable is
// one that a stale shell export or an inherited CI environment can turn off
// without anyone deciding to.
func TestDevelopmentRunOptInIsExactlyOne(t *testing.T) {
	base := productionLikeDir(t)
	logPath := filepath.Join(base, "audit.log")

	for _, value := range []string{"", "0", "true", "yes", "TRUE", "1 "} {
		t.Setenv(AllowDevAuditWriteEnvVar, value)
		if err := GuardDevelopmentRun(logPath); err == nil {
			t.Errorf("%s=%q disabled the guard; only the exact value \"1\" may", AllowDevAuditWriteEnvVar, value)
		}
	}

	t.Setenv(AllowDevAuditWriteEnvVar, "1")
	if err := GuardDevelopmentRun(logPath); err != nil {
		t.Errorf("%s=1 must permit the write, or dogfooding the desktop app is impossible: %v", AllowDevAuditWriteEnvVar, err)
	}
}

// TestPublishedKeyCannotSignProductionLog is P0-35's acceptance criterion
// turned into a check: no record in a production log may verify under a key
// that ships in this repository, and the way that is achieved is by refusing to
// start rather than by cleaning up afterwards.
func TestPublishedKeyCannotSignProductionLog(t *testing.T) {
	base := productionLikeDir(t)
	logPath := filepath.Join(base, "audit.log")

	// The literal from internal/security/audit_linesig_test.go:20 -- the key the
	// three contaminated production records are signed with.
	t.Setenv(AuditHMACKeyEnvVar, "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	t.Setenv(AllowDevAuditWriteEnvVar, "1") // isolate the key guard from the dev guard

	if _, err := NewAuditProtector(logPath); err == nil {
		t.Fatalf("NewAuditProtector signed a production log with the key published in this repository")
	} else if !strings.Contains(err.Error(), "published in this repository") {
		t.Fatalf("refusal does not say why:\n%v", err)
	}

	// The same key on a scratch path must still work, because that is what the
	// existing per-line signature tests do.
	scratch := filepath.Join(t.TempDir(), "audit.log")
	if _, err := NewAuditProtector(scratch); err != nil {
		t.Fatalf("the published key must remain usable for scratch logs; the suite depends on it: %v", err)
	}
}

// TestPublishedKeyGuardHasNoOverride records the asymmetry as a test rather
// than only as a comment: if someone later adds an escape hatch to the key
// guard, this fails.
func TestPublishedKeyGuardHasNoOverride(t *testing.T) {
	base := productionLikeDir(t)
	logPath := filepath.Join(base, "audit.log")
	key, err := hexKey("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}

	for _, envVar := range []string{AllowDevAuditWriteEnvVar, "RIGRUN_TEST_HOME"} {
		t.Run(envVar, func(t *testing.T) {
			t.Setenv(envVar, "1")
			if err := GuardPublishedKey(logPath, key); err == nil {
				t.Fatalf("%s=1 disabled the published-key guard, which has no override by design", envVar)
			}
		})
	}
}

// TestPathIsUnderRejectsPrefixSiblings pins the one bug a string-prefix
// implementation of this always has.
func TestPathIsUnderRejectsPrefixSiblings(t *testing.T) {
	root := t.TempDir()
	cases := []struct {
		path string
		want bool
	}{
		{filepath.Join(root, "a", "b"), true},
		{root, true},
		{root + "-sibling", false},
		{filepath.Dir(root), false},
	}
	for _, tc := range cases {
		if got := envutil.PathIsUnder(tc.path, root); got != tc.want {
			t.Errorf("envutil.PathIsUnder(%q, %q) = %v, want %v", tc.path, root, got, tc.want)
		}
	}
}

func hexKey(s string) ([]byte, error) {
	out := make([]byte, 0, len(s)/2)
	for i := 0; i+1 < len(s); i += 2 {
		var b byte
		for _, c := range []byte{s[i], s[i+1]} {
			b <<= 4
			switch {
			case c >= '0' && c <= '9':
				b |= c - '0'
			case c >= 'a' && c <= 'f':
				b |= c - 'a' + 10
			default:
				return nil, os.ErrInvalid
			}
		}
		out = append(out, b)
	}
	return out, nil
}
