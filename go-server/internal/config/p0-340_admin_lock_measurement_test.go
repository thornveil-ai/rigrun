// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// p0-340_admin_lock_measurement_test.go -- FINISH.md P0-340.
//
// THE ROW, AND HOW THE CHOICE WAS MADE
// ====================================
// admin_lock_fields shipped in two deployment profiles and was documented in
// two places as a control that prevents user override, with zero callers. The
// row offers two honest ends -- wire LoadConfigCascade into config.Load ("blast
// radius: where every setting comes from"), or strike the claim -- and says
// doing neither is the only wrong answer.
//
// It was decided by measurement rather than by argument, and the measurement
// changed the answer twice.
//
// FIRST MEASUREMENT (TestP0340DoesTheLockActuallyLock, run before any change):
// deploy a system profile locking three fields, have a user config AND two
// environment variables all try to override them, then compare LoadConfigCascade
// with config.Load against the same three files on disk:
//
//	LoadConfigCascade -> classification=CUI, paranoid=true, audit_enabled=true  (all three locks HELD)
//	config.Load       -> classification=UNCLASSIFIED, paranoid=false, audit_enabled=false
//
// So the enforcement code is CORRECT and complete; only the wiring was absent.
// A user had switched audit logging off on a machine an administrator had
// marked CUI, and the product had no opinion about it. That is what decided
// this against striking the claim: striking would have deleted a working
// control to make a document true.
//
// SECOND MEASUREMENT (TestP0340MeasureWhatWiringWouldActuallyDo): the shipped
// config-cui.toml survives the cascade field for field, which refuted a worry
// that Merge's truthy-only booleans would mangle the profile.
//
// WHY NOT SWAP Load FOR LoadConfigCascade. Five things ride along with that
// swap, and each is a separate decision nobody has taken:
//
//  1. the cascade has NO JSON fallback; Load does, and it is the migration path
//  2. it does not call finalize, so ValidateSecurityProfile never runs -- a
//     silent regression of P0-33, which consolidated that check precisely
//     because it had been on some load paths and not others
//  3. it applies applyCascadeEnvOverrides: five environment variables this
//     binary does not currently honour. Three are security postures, and two of
//     those (RIGRUN_MFA_REQUIRED, RIGRUN_AUDIT_ENABLED) default ON, so their
//     only use is switching a control OFF. Neither is documented anywhere.
//     Opening that as a side effect of an admin-lock fix would be a new bypass
//     surface delivered by the change meant to close one
//  4. SetDefaults runs AFTER applyLockedFields, so a field locked to an empty
//     value is overwritten by a default
//  5. Merge is truthy-only: a boolean can be merged true, never false, from
//     either layer
//
// So config.Load takes the LAYER and the LOCKS and leaves all five alone. The
// blast radius of that is not "where every setting comes from": LoadSystemConfig
// returns (nil, nil) when no file exists at SystemConfigPath, which is every
// default install and every developer machine -- verified on this box, where
// C:\ProgramData\rigrun does not exist. It changes behaviour only for the
// population the documentation addresses, and
// TestP0340NoSystemConfigChangesNothing makes that claim falsifiable.
//
// LoadConfigCascade is deliberately left with no production caller;
// TestP0340TheCascadeSuperset records why.

package config

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// TestP0340MeasureWhatWiringWouldActuallyDo drives LoadConfigCascade against
// the REAL shipped profile. It reports rather than asserts; the deliverable is
// `go test -run TestP0340MeasureWhatWiringWouldActuallyDo -v`.
func TestP0340MeasureWhatWiringWouldActuallyDo(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("SystemConfigPath is /etc/rigrun on this platform and not redirectable")
	}
	home := t.TempDir()
	progData := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("PROGRAMDATA", progData)
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))

	src, err := os.ReadFile(filepath.Join("..", "..", "deploy", "configs", "config-cui.toml"))
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	dir := filepath.Join(progData, "rigrun")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config.toml"), src, 0o600); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}

	sys, err := LoadSystemConfig()
	if err != nil {
		t.Fatalf("LoadSystemConfig: %v", err)
	}
	if sys == nil {
		t.Fatal("COULD NOT CHECK: LoadSystemConfig found no file at the path it names")
	}
	t.Logf("system profile decoded: %d locked fields, classification=%q fips=%v paranoid=%v certpin=%v encrypt_audit=%v",
		len(sys.AdminLockFields), sys.Config.Security.Classification, sys.Config.Security.FIPSMode,
		sys.Config.Routing.ParanoidMode, sys.Config.Security.CertificatePinning, sys.Config.Security.EncryptAudit)

	d := Default()
	t.Logf("DEFAULTS:   classification=%q fips=%v paranoid=%v certpin=%v encrypt_audit=%v mfa_required=%v audit=%v",
		d.Security.Classification, d.Security.FIPSMode, d.Routing.ParanoidMode,
		d.Security.CertificatePinning, d.Security.EncryptAudit, d.Security.MFARequired, d.Security.AuditEnabled)

	cfg, err := LoadConfigCascade()
	if err != nil {
		t.Logf("LoadConfigCascade REFUSED the shipped CUI profile: %v", err)
		return
	}
	t.Logf("CASCADE:    classification=%q fips=%v paranoid=%v certpin=%v encrypt_audit=%v mfa_required=%v audit=%v",
		cfg.Security.Classification, cfg.Security.FIPSMode, cfg.Routing.ParanoidMode,
		cfg.Security.CertificatePinning, cfg.Security.EncryptAudit, cfg.Security.MFARequired, cfg.Security.AuditEnabled)

	// Every field the administrator's profile states, against what came out.
	for _, c := range []struct {
		key         string
		wantFromSys interface{}
	}{
		{"security.classification", sys.Config.Security.Classification},
		{"security.fips_mode", sys.Config.Security.FIPSMode},
		{"security.mfa_required", sys.Config.Security.MFARequired},
		{"security.audit_enabled", sys.Config.Security.AuditEnabled},
		{"security.certificate_pinning", sys.Config.Security.CertificatePinning},
		{"security.encrypt_audit", sys.Config.Security.EncryptAudit},
		{"routing.paranoid_mode", sys.Config.Routing.ParanoidMode},
		{"routing.offline_mode", sys.Config.Routing.OfflineMode},
		{"routing.max_tier", sys.Config.Routing.MaxTier},
	} {
		got, gerr := cfg.Get(c.key)
		if gerr != nil {
			t.Logf("  %-32s GET FAILED: %v", c.key, gerr)
			continue
		}
		mark := "ok "
		if got != c.wantFromSys {
			mark = "DIVERGED"
		}
		t.Logf("  %-32s profile=%v delivered=%v  %s  locked=%v",
			c.key, c.wantFromSys, got, mark, isFieldLocked(c.key, sys.AdminLockFields))
	}
}

// TestP0340DoesTheLockActuallyLock is the falsifier. An admin profile is
// deployed; a USER config and two ENVIRONMENT VARIABLES all try to override a
// locked field. The docs say the user cannot win, and config.Load -- the
// function the product actually calls -- is what has to deliver that.
func TestP0340DoesTheLockActuallyLock(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("SystemConfigPath is /etc/rigrun on this platform and not redirectable")
	}
	home := t.TempDir()
	progData := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("PROGRAMDATA", progData)
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))

	sysDir := filepath.Join(progData, "rigrun")
	if err := os.MkdirAll(sysDir, 0o755); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	sysTOML := `
admin_lock_fields = ["security.classification", "routing.paranoid_mode", "security.audit_enabled"]

[config]
version = "1.0.0"

[config.routing]
paranoid_mode = true

[config.security]
classification = "CUI"
audit_enabled = true
`
	if err := os.WriteFile(filepath.Join(sysDir, "config.toml"), []byte(sysTOML), 0o600); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}

	// The user tries to undo all three.
	userPath, err := ConfigPathTOML()
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(userPath), 0o755); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	userTOML := `
version = "1.0.0"

[routing]
paranoid_mode = false

[security]
classification = "UNCLASSIFIED"
audit_enabled = false
`
	if err := os.WriteFile(userPath, []byte(userTOML), 0o600); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}

	// And the environment tries too.
	t.Setenv("RIGRUN_SECURITY_LEVEL", "UNCLASSIFIED")
	t.Setenv("RIGRUN_AUDIT_ENABLED", "0")

	locked := []struct {
		key      string
		admin    interface{}
		userSaid interface{}
	}{
		{"security.classification", "CUI", "UNCLASSIFIED"},
		{"routing.paranoid_mode", true, false},
		{"security.audit_enabled", true, false},
	}

	cascade, err := LoadConfigCascade()
	if err != nil {
		t.Fatalf("LoadConfigCascade: %v", err)
	}
	for _, c := range locked {
		got, gerr := cascade.Get(c.key)
		if gerr != nil {
			t.Errorf("%s: %v", c.key, gerr)
			continue
		}
		if got != c.admin {
			t.Errorf("LoadConfigCascade: %s = %v, the administrator locked it to %v (user/env asked for %v)",
				c.key, got, c.admin, c.userSaid)
		}
	}

	// THE ASSERTION THAT MATTERS. config.Load is what the product calls. Before
	// P0-340 this returned the USER's values for all three, so an administrator
	// who deployed a CUI profile had audit logging switched off by a user.
	live, lerr := Load()
	if lerr != nil {
		t.Fatalf("config.Load: %v", lerr)
	}
	// 66A: this message used to name a second document as well.
	//
	// ref-absent: docs/ARCHITECTURE.md -- removed from the failure text below on
	// purpose. It is this module's own copy, excluded by `.gitignore:94`
	// deliberately (FINISH.md P0-2370): it calls itself `0.3.0-wired`, describes a
	// terminal UI as the product, and asserts IL5 and FIPS 140-2 claims this
	// product has not earned. It is not in any clone, it must not become one, and
	// a failing developer told to read it would search for a file that will never
	// arrive. It carries ONE mention of admin_lock_fields; OFFLINE_INSTALL.md,
	// which ships, carries five, so nothing about the control is lost.
	for _, c := range locked {
		got, gerr := live.Get(c.key)
		if gerr != nil {
			t.Errorf("%s: %v", c.key, gerr)
			continue
		}
		if got != c.admin {
			t.Errorf("config.Load -- THE SHIPPED PATH -- delivered %s = %v.\n"+
				"The administrator's system config locks it to %v; the user config and the "+
				"environment both asked for %v and both won.\n"+
				"admin_lock_fields is documented in docs/OFFLINE_INSTALL.md "+
				"as a control that PREVENTS user override, and ships in deploy/configs/config-cui.toml "+
				"and config-unclassified.toml. A documented control has code behind it, or the claim "+
				"comes out of the docs.",
				c.key, got, c.admin, c.userSaid)
		}
	}
}

// TestP0340NoSystemConfigChangesNothing is the other direction, and it makes
// the blast-radius claim falsifiable: on a machine with no deployed profile --
// every default install -- Load must behave exactly as it did before the layer
// existed. Without this, wiring the layer could have changed every machine and
// the suite would not have noticed.
func TestP0340NoSystemConfigChangesNothing(t *testing.T) {
	home := t.TempDir()
	progData := t.TempDir() // deliberately EMPTY: no rigrun directory inside
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("PROGRAMDATA", progData)

	if _, err := os.Stat(SystemConfigPath()); !os.IsNotExist(err) {
		t.Skipf("COULD NOT CHECK: this test needs SystemConfigPath (%s) to be absent", SystemConfigPath())
	}

	userPath, err := ConfigPathTOML()
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(userPath), 0o755); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	userTOML := `
version = "1.0.0"

[security]
classification = "CUI"
audit_enabled = false
`
	if err := os.WriteFile(userPath, []byte(userTOML), 0o600); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.Security.Classification != "CUI" {
		t.Errorf("classification = %q, want CUI: with no administrator profile the USER's file "+
			"is the authority and nothing may override it", cfg.Security.Classification)
	}
	if cfg.Security.AuditEnabled {
		t.Error("audit_enabled is true: the user's explicit false was overridden on a machine " +
			"with no system config at all")
	}
}

// TestP0340AnUnreadableSystemConfigRefusesToStart pins the fail-closed choice.
// Reading past a corrupt administrator policy would put the machine in exactly
// the state this row is about: a policy present on disk and not in force.
func TestP0340AnUnreadableSystemConfigRefusesToStart(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("SystemConfigPath is /etc/rigrun on this platform and not redirectable")
	}
	home := t.TempDir()
	progData := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("PROGRAMDATA", progData)

	dir := filepath.Join(progData, "rigrun")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config.toml"),
		[]byte("admin_lock_fields = [ this is not toml"), 0o600); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}

	cfg, err := Load()
	if err == nil {
		t.Fatalf("Load accepted a corrupt system config and returned a usable configuration "+
			"(classification=%q). An administrator's policy that cannot be read must stop the "+
			"process, not be skipped -- skipping it is the defect P0-340 is about, arriving "+
			"through a parse error instead of through missing code.", cfg.Security.Classification)
	}
	if !strings.Contains(err.Error(), "system configuration") {
		t.Errorf("the refusal does not say what it refused on: %v", err)
	}
}

// TestP0340TheCascadeSuperset registers the remaining zero-caller functions
// deliberately, per the wave checklist, so the next reader does not re-derive
// why they are still there.
//
// LoadConfigCascade and applyCascadeEnvOverrides have no production caller ON
// PURPOSE. The cascade is now config.Load plus applyCascadeEnvOverrides, and
// that addition is five undocumented environment variables -- two of which
// (RIGRUN_MFA_REQUIRED, RIGRUN_AUDIT_ENABLED) default ON, so their only effect
// is to switch a security control OFF. Activating them is a separate decision
// with its own blast radius and belongs in its own row, not as a side effect of
// making admin_lock_fields real.
func TestP0340TheCascadeSuperset(t *testing.T) {
	src, err := os.ReadFile("cascade.go")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	if !strings.Contains(string(src), "P0-340") {
		t.Error("cascade.go no longer records its post-P0-340 state. If the cascade has been " +
			"fully wired, delete this test and check the five riding changes listed in this " +
			"file's header were each decided rather than inherited.")
	}
}
