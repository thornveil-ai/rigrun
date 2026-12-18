// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package config

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/BurntSushi/toml"
)

// FINISH.md P0-451 / P0-341's neighbour. AN ADMINISTRATOR'S SETTING ARRIVES OR
// THE PROCESS SAYS WHY.
//
// THE ROW AS HANDED TO ME said: Config.Merge is truthy-only, so an
// administrator writing `paranoid_mode = false` over a `true` default is
// silently ignored. I was asked to confirm it before fixing. Confirmed, and the
// example is the one case where it does NOT bite: Default() sets ParanoidMode
// to FALSE, so merging false over false produces false, which is what the
// administrator asked for. Measured:
//
//	routing.paranoid_mode  true->false   before=true  other=false  after=true
//	security.audit_enabled true->false   before=true  other=false  after=true
//	cache.enabled          true->false   before=true  other=false  after=true
//	routing.auto_max_cost  5.0->0        before=5     other=0      after=5
//
// So the claim is true, the named instance is inert, and the defect is two
// sizes larger than "truthy-only":
//
//  1. NO zero value can be merged, not just `false`. `auto_max_cost = 0.0` --
//     "never spend money" -- is an administrator policy with no expression.
//  2. Merge names about twenty of Config's fields. Everything else is dropped
//     REGARDLESS of value. Probed key by key against the shipped CUI profile
//     (set one key to a value that DIFFERS from Default(), load, read it back)
//     the old code carried 13 probes and dropped 56.
//
// WHY THE SHIPPED PROFILE MOSTLY WORKED ANYWAY, which is the part that makes
// this a compliance finding rather than a bug: 11 of the 14 keys it LOCKS
// reached the running process only because they are listed there, and
// applyLockedFields re-applies a locked key by dot-path with none of Merge's
// blind spots. The lock list was not a control on top of the admin layer -- it
// WAS the admin layer. A key the administrator did not think to lock was a key
// the administrator did not set.
//
// TWO KEYS IN THE SHIPPED CUI PROFILE WERE IN EXACTLY THAT STATE:
//
//	security.integrity_check_on_startup   profile true   -> effective false  (SI-7)
//	security.spillage_action              profile block  -> effective warn   (IR-9)
//
// STILL OPEN, AND FILED SEPARATELY (P0-452): SetDefaults() runs in finalize
// AFTER both the system layer and applyLockedFields, so an administrator who
// sets -- or LOCKS -- a field to a zero value still has it refilled with the
// default. That is a different mechanism with a much wider blast radius (it
// touches every machine, not only those with a deployed profile), so it is not
// ridden in here. The tests below therefore assert the non-zero case, which is
// what a deployment profile actually contains.

// setSystemConfigDirForTest redirects SystemConfigPath() into a temporary
// directory on every OS (including Linux/macOS where production hardcodes
// /etc/rigrun/config.toml) and restores it when the test finishes.
func setSystemConfigDirForTest(t *testing.T, progData string) {
	t.Helper()
	t.Setenv("PROGRAMDATA", progData)
	prev := systemConfigPathOverride
	systemConfigPathOverride = filepath.Join(progData, "rigrun", "config.toml")
	t.Cleanup(func() { systemConfigPathOverride = prev })
}

// systemConfigFixture writes a system config containing exactly `body` and
// returns what config.Load makes of it. Home is redirected, so no user config
// exists and the ADMIN layer is measured alone.
func systemConfigFixture(t *testing.T, body string) (*Config, error) {
	t.Helper()
	progData := t.TempDir()
	home := t.TempDir()
	setSystemConfigDirForTest(t, progData)
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_DATA_DIR", filepath.Join(home, ".rigrun"))

	dir := filepath.Join(progData, "rigrun")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config.toml"), []byte(body), 0o600); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	// The fixture is worthless if it is not where the loader looks.
	if got := SystemConfigPath(); got != filepath.Join(dir, "config.toml") {
		t.Fatalf("COULD NOT CHECK: SystemConfigPath() = %s, fixture at %s", got, filepath.Join(dir, "config.toml"))
	}
	return Load()
}

// TestP0451ABooleanCanBeTurnedOffByAnAdministrator is the row's claim, on the
// field where it actually bites rather than the one the row named.
//
// BEFORE: Merge copied a bool only when the incoming value was true, so every
// one of these stayed at its default of true no matter what the administrator
// wrote.
func TestP0451ABooleanCanBeTurnedOffByAnAdministrator(t *testing.T) {
	for _, tc := range []struct {
		key  string
		body string
		read func(*Config) bool
	}{
		{"security.encryption_enabled", "[config.security]\nencryption_enabled = false\n",
			func(c *Config) bool { return c.Security.EncryptionEnabled }},
		{"security.mfa_required", "[config.security]\nmfa_required = false\n",
			func(c *Config) bool { return c.Security.MFARequired }},
		{"cache.semantic_enabled", "[config.cache]\nsemantic_enabled = false\n",
			func(c *Config) bool { return c.Cache.SemanticEnabled }},
		{"security.session_lock_enabled", "[config.security]\nsession_lock_enabled = false\n",
			func(c *Config) bool { return c.Security.SessionLockEnabled }},
	} {
		t.Run(tc.key, func(t *testing.T) {
			if !tc.read(Default()) {
				t.Fatalf("COULD NOT CHECK: %s no longer defaults to true, so this fixture proves nothing", tc.key)
			}
			cfg, err := systemConfigFixture(t, tc.body)
			if err != nil {
				t.Fatalf("Load refused the administrator's config: %v", err)
			}
			if tc.read(cfg) {
				t.Errorf("%s is still true after an administrator set it false. A security toggle "+
					"that cannot be turned off from the layer documented as enforcing policy is a "+
					"control that only appears to exist.", tc.key)
			}
		})
	}
}

// TestP0451AFieldMergeNeverNamedArrives is the larger half of the finding.
// None of these keys appears anywhere in Config.Merge's body, so under the old
// code an administrator's value was dropped whatever it was.
func TestP0451AFieldMergeNeverNamedArrives(t *testing.T) {
	cfg, err := systemConfigFixture(t, strings.Join([]string{
		"[config.security]",
		"max_login_attempts = 9",
		"lockout_duration_minutes = 42",
		"spillage_action = \"block\"",
		"integrity_check_on_startup = true",
		"halt_on_audit_failure = true",
		"fips_mode = false",
		"tls_min_version = \"TLS1.3\"",
		"",
	}, "\n"))
	if err != nil {
		t.Fatalf("Load refused the administrator's config: %v", err)
	}

	for _, tc := range []struct {
		key       string
		got, want any
	}{
		{"security.max_login_attempts", cfg.Security.MaxLoginAttempts, 9},
		{"security.lockout_duration_minutes", cfg.Security.LockoutDurationMinutes, 42},
		{"security.spillage_action", cfg.Security.SpillageAction, "block"},
		{"security.integrity_check_on_startup", cfg.Security.IntegrityCheckOnStartup, true},
		{"security.halt_on_audit_failure", cfg.Security.HaltOnAuditFailure, true},
		{"security.tls_min_version", cfg.Security.TLSMinVersion, "TLS1.3"},
	} {
		if !reflect.DeepEqual(tc.got, tc.want) {
			t.Errorf("%s = %v, want %v -- the administrator wrote it and it did not arrive", tc.key, tc.got, tc.want)
		}
	}
}

// TestP0451TheShippedCUIProfileArrives is the compliance case, end to end, on
// the file this repository actually ships and documents.
//
// Every key the profile sets to a NON-ZERO value must be in force after Load,
// WITHOUT relying on admin_lock_fields -- which is why the fixture strips the
// lock list. Before this change the lock list was the only reason 11 of the
// profile's locked security keys arrived; a profile author who forgot an entry
// silently got the default.
func TestP0451TheShippedCUIProfileArrives(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "deploy", "configs", "config-cui.toml"))
	if err != nil {
		t.Fatalf("COULD NOT CHECK: the profile under test is not readable: %v", err)
	}

	var declared SystemConfig
	md, err := toml.Decode(string(raw), &declared)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: the shipped profile does not parse: %v", err)
	}
	if len(declared.AdminLockFields) == 0 {
		t.Fatalf("COULD NOT CHECK: the profile has no admin_lock_fields, so stripping them proves nothing")
	}

	// Strip admin_lock_fields: this test is about the LAYER, not the lock.
	var kept []string
	for _, line := range strings.Split(string(raw), "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "admin_lock_fields") {
			continue
		}
		kept = append(kept, line)
	}
	stripped := strings.Join(kept, "\n")
	// The list is multi-line; drop its body too, up to the closing bracket.
	if i := strings.Index(stripped, "\n]"); i >= 0 && strings.Contains(stripped[:i], "\"security.") {
		var out []string
		inList := false
		for _, line := range strings.Split(stripped, "\n") {
			t := strings.TrimSpace(line)
			if !inList && strings.HasPrefix(t, "\"security.classification\"") {
				inList = true
			}
			if inList {
				if t == "]" {
					inList = false
				}
				continue
			}
			out = append(out, line)
		}
		stripped = strings.Join(out, "\n")
	}
	var check SystemConfig
	if _, err := toml.Decode(stripped, &check); err != nil {
		t.Fatalf("COULD NOT CHECK: the stripped profile does not parse: %v", err)
	}
	if len(check.AdminLockFields) != 0 {
		t.Fatalf("COULD NOT CHECK: admin_lock_fields survived the strip (%v), so a pass would prove nothing", check.AdminLockFields)
	}

	cfg, err := systemConfigFixture(t, stripped)
	if err != nil {
		t.Fatalf("Load refused the shipped CUI profile: %v", err)
	}

	var missing []string
	for _, k := range md.Keys() {
		key, ok := strings.CutPrefix(k.String(), "config.")
		if !ok {
			continue
		}
		want, err := declared.Config.Get(key)
		if err != nil || reflect.ValueOf(want).Kind() == reflect.Struct {
			continue
		}
		// P0-452: a zero value is still refilled by SetDefaults, which runs
		// after this layer. Out of scope here and filed separately.
		if reflect.ValueOf(want).IsZero() {
			continue
		}
		got, err := cfg.Get(key)
		if err != nil {
			t.Errorf("COULD NOT CHECK %s: %v", key, err)
			continue
		}
		if !reflect.DeepEqual(got, want) {
			missing = append(missing, key+": profile="+toStr(want)+" effective="+toStr(got))
		}
	}
	sort.Strings(missing)
	if len(missing) > 0 {
		t.Errorf("the shipped CUI profile states %d setting(s) that do not reach the running process "+
			"without admin_lock_fields:\n  %s\nThis product publishes a self-assessed security posture; a "+
			"control the profile states and the process does not hold is a claim with no code behind it.",
			len(missing), strings.Join(missing, "\n  "))
	}
}

// toStr renders a config value for the failure message.
//
// The first draft used reflect.Value.String(), which answers "<bool Value>"
// for anything that is not a string -- so the falsification run printed five
// findings and named none of their values. A failure message that cannot state
// what went wrong is the same defect as the code it is testing.
func toStr(v any) string { return fmt.Sprintf("%v", v) }

// TestP0451NoSystemConfigChangesNothing is the blast-radius guard. Every
// machine without a deployed profile -- every developer box and every default
// install -- must load exactly as before.
func TestP0451NoSystemConfigChangesNothing(t *testing.T) {
	progData := t.TempDir() // deliberately empty: no rigrun\config.toml
	home := t.TempDir()
	setSystemConfigDirForTest(t, progData)
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_DATA_DIR", filepath.Join(home, ".rigrun"))

	if _, err := os.Stat(SystemConfigPath()); !os.IsNotExist(err) {
		t.Fatalf("COULD NOT CHECK: a system config exists at %s", SystemConfigPath())
	}

	sys, err := LoadSystemConfig()
	if err != nil || sys != nil {
		t.Fatalf("LoadSystemConfig with no file = %v, %v; want nil, nil", sys, err)
	}
	// applySystemLayer is inert on a nil SystemConfig, which is the whole
	// reason this change is safe for the default install.
	cfg := Default()
	// Field-by-field, not `before := *cfg`: Config carries a sync.RWMutex and
	// copying it is a vet error. Clone() exists for this, but reading the three
	// fields directly is what the assertion is actually about.
	beforeEncryption := cfg.Security.EncryptionEnabled
	beforeParanoid := cfg.Routing.ParanoidMode
	beforeAttempts := cfg.Security.MaxLoginAttempts
	if err := applySystemLayer(cfg, nil); err != nil {
		t.Fatalf("applySystemLayer(cfg, nil) = %v; want nil", err)
	}
	if cfg.Security.EncryptionEnabled != beforeEncryption ||
		cfg.Routing.ParanoidMode != beforeParanoid ||
		cfg.Security.MaxLoginAttempts != beforeAttempts {
		t.Errorf("applySystemLayer changed the config with no system config present")
	}

	if _, err := Load(); err != nil {
		t.Errorf("Load failed on a machine with no system config: %v", err)
	}
}

// TestP0451AKeyThisBuildDoesNotHaveIsNamedAndNotFatal. A profile authored for
// another version of RigRun must not stop this one from starting -- but the
// setting that did nothing has to be SAID, which is the whole doctrine of the
// neighbouring environment-variable row.
func TestP0451AKeyThisBuildDoesNotHaveIsNamedAndNotFatal(t *testing.T) {
	cfg, err := systemConfigFixture(t, "[config.security]\nmax_login_attempts = 4\ninvented_control = true\n")
	if err != nil {
		t.Fatalf("an unknown key made Load refuse; a profile from another version must not brick this one: %v", err)
	}
	if cfg.Security.MaxLoginAttempts != 4 {
		t.Errorf("the known key beside the unknown one was dropped: max_login_attempts = %d, want 4", cfg.Security.MaxLoginAttempts)
	}
	// The SYSTEM_CONFIG_UNKNOWN_KEY line is emitted by LoadSystemConfig; this
	// test asserts the non-fatal half, and TestP0451UnknownKeysAreEnumerated
	// below asserts the naming half without depending on log capture.
}

// TestP0451UnknownKeysAreEnumerated checks the decoder metadata this relies on
// is real, rather than trusting that Undecoded() reports what we think.
func TestP0451UnknownKeysAreEnumerated(t *testing.T) {
	var sysCfg SystemConfig
	md, err := toml.Decode("[config.security]\nmax_login_attempts = 4\ninvented_control = true\n", &sysCfg)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	var names []string
	for _, k := range md.Undecoded() {
		names = append(names, k.String())
	}
	if len(names) != 1 || names[0] != "config.security.invented_control" {
		t.Errorf("Undecoded() = %v; want exactly [config.security.invented_control]. "+
			"The startup line that names an ignored setting is derived from this, so if the "+
			"metadata stops reporting it the line goes quiet without failing anything.", names)
	}
}

// TestP0451DefinedKeysAreLeavesOnly. definedKeys drives the whole layer, so a
// section header leaking into it would make applySystemLayer try to Set a
// struct.
func TestP0451DefinedKeysAreLeavesOnly(t *testing.T) {
	progData := t.TempDir()
	setSystemConfigDirForTest(t, progData)
	if err := os.MkdirAll(filepath.Join(progData, "rigrun"), 0o755); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	body := "[config.security]\nmax_login_attempts = 4\n\n[config.cache]\nttl_hours = 9\n"
	if err := os.WriteFile(filepath.Join(progData, "rigrun", "config.toml"), []byte(body), 0o600); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	sys, err := LoadSystemConfig()
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	got := sys.DefinedKeys()
	sort.Strings(got)
	want := []string{"cache.ttl_hours", "security.max_login_attempts"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("DefinedKeys() = %v, want %v -- a section header or an unknown key leaked into the "+
			"set that drives the whole layer", got, want)
	}
}

// TestP0451TheLockListWasTheAdminLayer DERIVES the figure the comments above
// state, rather than leaving it as a number somebody once measured.
//
// The claim: of the 14 keys the shipped CUI profile locks, Config.Merge could
// only ever carry THREE, so for the other eleven the lock list was not a
// control layered on top of the admin layer -- it WAS the admin layer, and a
// profile author who forgot an entry silently got the default.
//
// Derived by asking Merge itself, one key at a time, with a value that differs
// from Default(). No hardcoded list of the eleven: if a future Merge grows a
// field, this number moves and the comment above is the thing that needs
// editing -- which is the point.
func TestP0451TheLockListWasTheAdminLayer(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "deploy", "configs", "config-cui.toml"))
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	var declared SystemConfig
	if _, err := toml.Decode(string(raw), &declared); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	if len(declared.AdminLockFields) != 14 {
		t.Fatalf("the CUI profile now locks %d keys, not 14. The figures in this file's header and in "+
			"cascade.go were derived from 14; re-derive them.", len(declared.AdminLockFields))
	}

	var carried, notCarried []string
	for _, key := range declared.AdminLockFields {
		def := Default()
		cur, err := def.Get(key)
		if err != nil {
			t.Errorf("COULD NOT CHECK %s: %v", key, err)
			continue
		}
		// A value Merge would have to carry to make the lock redundant.
		var probe any
		switch v := cur.(type) {
		case bool:
			probe = !v
		case string:
			probe = v + "-probe"
		case int:
			probe = v + 7
		default:
			t.Errorf("COULD NOT CHECK %s: unhandled kind %T", key, cur)
			continue
		}
		other := &Config{}
		if err := other.Set(key, probe); err != nil {
			t.Errorf("COULD NOT CHECK %s: %v", key, err)
			continue
		}
		base := Default()
		base.Merge(other)
		got, err := base.Get(key)
		if err != nil {
			t.Errorf("COULD NOT CHECK %s: %v", key, err)
			continue
		}
		if reflect.DeepEqual(got, probe) {
			carried = append(carried, key)
		} else {
			notCarried = append(notCarried, key)
		}
	}
	sort.Strings(carried)
	sort.Strings(notCarried)

	if len(carried) != 3 || len(notCarried) != 11 {
		t.Errorf("Merge carries %d of the 14 locked keys and drops %d; the comments in this file and "+
			"in cascade.go say 3 and 11. Update them.\ncarried: %v\ndropped: %v",
			len(carried), len(notCarried), carried, notCarried)
	}
	want := []string{"routing.paranoid_mode", "security.banner_enabled", "security.classification"}
	if !reflect.DeepEqual(carried, want) {
		t.Errorf("the three Merge carries are %v, not %v -- cascade.go names them", carried, want)
	}
}
