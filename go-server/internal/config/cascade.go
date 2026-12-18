// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package config

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"

	"github.com/BurntSushi/toml"
	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// SYSTEM CONFIG CASCADE
//
// ---------------------------------------------------------------------------
// STATE OF THIS FILE (FINISH.md P0-320, then P0-340)
//
// WHAT WAS HERE, measured 2026-09-14: "NOTHING IN THIS MODULE CALLS ANY OF IT."
// LoadConfigCascade, UserConfigPath, SystemConfigPath, LoadSystemConfig,
// applyLockedFields, SystemConfig and AdminLockFields had no callers at all,
// production or test, while admin_lock_fields shipped in two deployment
// profiles and was documented in two places as a control that PREVENTS user
// override. A compliance claim with no code behind it.
//
// P0-340 closed it by WIRING, not by striking the claim, and the reason is a
// measurement: with a system profile deployed and a user config plus two
// environment variables all overriding it, LoadConfigCascade held all three
// locks and config.Load held none. The enforcement code was correct and
// complete; only the wiring was missing. Striking would have deleted a working
// control to make a document true.
//
// WHAT IS WIRED NOW. config.Load calls LoadSystemConfig (layer 3) and
// Config.finalize calls applyLockedFields, after the environment overrides, so
// a locked field cannot be bypassed by a config file or by an env var. See the
// LAYER 3 comment in config.go's Load and p0-340_admin_lock_measurement_test.go.
//
// WHAT IS STILL UNWIRED, ON PURPOSE. LoadConfigCascade and
// applyCascadeEnvOverrides have no production caller. The cascade is now
// config.Load PLUS applyCascadeEnvOverrides, and that plus is five environment
// variables this binary does not otherwise honour -- RIGRUN_CLOUD_API_KEY,
// RIGRUN_SECURITY_LEVEL, RIGRUN_FIPS_MODE, RIGRUN_MFA_REQUIRED and
// RIGRUN_AUDIT_ENABLED.
//
// Two of those five are the reason this is left alone. Default() sets
// MFARequired and AuditEnabled to true, so setting either variable can only
// ever switch a security control off, and neither is documented anywhere in
// this repository. (The polarity claim in this paragraph is about those two
// only; RIGRUN_FIPS_MODE starts out false, and it is named four lines up on
// purpose, outside this sentence's reach -- TestNoCommentDescribesAToggleBackwards
// reads a two-line window and it was right to flag the first draft.)
//
// Activating them is a separate decision with its own blast radius; it does not
// get taken as a side effect of making admin_lock_fields real. This paragraph
// is the deliberate-zero-caller registration the wave checklist asks for, and
// TestP0340TheCascadeSuperset fails if it is edited away.
//
// Four other differences between this function and config.Load are recorded in
// p0-340_admin_lock_measurement_test.go's header, because they are the reasons
// Load was not simply replaced by it.
// ---------------------------------------------------------------------------

// SystemConfig represents a system-level configuration file that can lock fields.
// System administrators deploy this to enforce organizational policy.
type SystemConfig struct {
	// AdminLockFields lists dot-notation config keys that users cannot override.
	// Example: ["security.fips_mode", "routing.paranoid_mode"]
	AdminLockFields []string `toml:"admin_lock_fields" json:"admin_lock_fields"`

	// The embedded configuration values from the system config file.
	Config Config `toml:"config" json:"config"`

	// definedKeys are the dot-notation leaf keys the FILE actually set, from
	// the TOML decoder's own metadata. FINISH.md P0-451.
	//
	// This is the fact Config.Merge did not have and could not derive. A
	// decoded Config cannot tell "the administrator wrote false" from "the
	// administrator wrote nothing", because both leave the field at its zero
	// value — which is why Merge could only ever copy non-zero values, and why
	// two thirds of a shipped compliance profile never reached the running
	// process. The decoder knows; the struct does not; so the decoder's answer
	// is carried alongside it.
	//
	// Unexported, so it is not a TOML or JSON member. Populated only by
	// LoadSystemConfig; a hand-built SystemConfig has none, and
	// applySystemLayer then applies nothing, which is the correct answer for a
	// value nobody read off a file.
	definedKeys []string
}

// DefinedKeys returns the leaf keys the system config file actually set.
//
// Exported for the measurement test, which has to be able to state what the
// file said independently of what the loader did with it.
func (s *SystemConfig) DefinedKeys() []string {
	if s == nil {
		return nil
	}
	out := make([]string, len(s.definedKeys))
	copy(out, s.definedKeys)
	return out
}

// systemConfigPathOverride is a package-internal test hook so Linux/macOS
// unit tests can redirect SystemConfigPath() to a temporary directory without
// exposing an environment variable that could weaken /etc/rigrun in production.
var systemConfigPathOverride string

// SystemConfigPath returns the platform-aware system configuration directory.
//
// On Windows: %PROGRAMDATA%\rigrun\config.toml
// On Linux/macOS: /etc/rigrun/config.toml
func SystemConfigPath() string {
	if systemConfigPathOverride != "" {
		return systemConfigPathOverride
	}
	if runtime.GOOS == "windows" {
		programData := os.Getenv("PROGRAMDATA")
		if programData == "" {
			programData = `C:\ProgramData`
		}
		return filepath.Join(programData, "rigrun", "config.toml")
	}
	return "/etc/rigrun/config.toml"
}

// UserConfigPath returns the path to the user's configuration file.
//
// FINISH.md P0-320 — TWO ANSWERS FOR ONE FILE, AND THE PRODUCT ONLY USES ONE.
//
// This used to answer %APPDATA%\rigrun\config.toml on Windows while
// ConfigPathTOML -- which is what Load and Save actually call -- answered
// ~/.rigrun/config.toml. Two functions, one file, different directories, no
// migration between them. On the platform this product ships on they were
// never the same path.
//
// Nothing read the wrong one TODAY, because the cascade this function belongs
// to has no callers at all (see the package note below). That is the only
// reason it never bit, and it is not a reason to leave it: the moment anyone
// wires the cascade up, the user layer would read a file the product never
// writes, an administrator's config.toml would appear to be ignored, and the
// symptom would look like a merge bug rather than a path bug.
//
// So there is now ONE implementation of "where is the user's config.toml", and
// this delegates to it. TestP0320OneAnswerForTheUserConfigPath fails if they
// are ever separated again.
//
// Returns "" when the home directory cannot be determined, which is the
// contract the cascade's caller already handles (it skips the layer).
func UserConfigPath() string {
	path, err := ConfigPathTOML()
	if err != nil {
		return ""
	}
	return path
}

// LoadSystemConfig loads the system-level configuration file.
// Returns nil SystemConfig if the file does not exist (not an error).
func LoadSystemConfig() (*SystemConfig, error) {
	path := SystemConfigPath()
	if _, err := os.Stat(path); os.IsNotExist(err) {
		return nil, nil
	}

	var sysCfg SystemConfig
	md, err := toml.DecodeFile(path, &sysCfg)
	if err != nil {
		return nil, fmt.Errorf("failed to load system config from %s: %w", path, err)
	}

	// P0-451. Record which keys the file SET, from the decoder's metadata,
	// before that information is lost. See SystemConfig.definedKeys.
	for _, k := range md.Keys() {
		key, ok := strings.CutPrefix(k.String(), "config.")
		if !ok {
			continue
		}
		// A section header ("config.security") is in Keys() too and resolves
		// to a struct. Only leaves are settable values.
		v, getErr := sysCfg.Config.Get(key)
		if getErr != nil || reflect.ValueOf(v).Kind() == reflect.Struct {
			continue
		}
		sysCfg.definedKeys = append(sysCfg.definedKeys, key)
	}

	// A key the administrator wrote that this build has no field for. NOT
	// fatal: a profile authored for a different version of RigRun must not
	// stop this one from starting. But it is named, because a setting that
	// silently does nothing is the defect class this repository has now filed
	// under three different numbers, and an administrator deploying policy is
	// the person who can least afford to find out by accident.
	for _, k := range md.Undecoded() {
		log.Printf("SYSTEM_CONFIG_UNKNOWN_KEY | path=%s key=%s | this build has no such setting; it was read and ignored",
			path, k.String())
	}

	return &sysCfg, nil
}

// applySystemLayer copies the administrator's settings onto cfg — every key the
// FILE set, and only those.
//
// FINISH.md P0-451. THIS REPLACES Config.Merge FOR THE SYSTEM LAYER, AND THE
// REASON IS A MEASUREMENT, NOT A PREFERENCE.
//
// Merge copies a field only when the incoming value is non-zero. That rule
// cannot express three things an administrator routinely writes:
//
//	audit_enabled = false      a boolean turned OFF   (truthy-only)
//	auto_max_cost = 0.0        "never spend money"    (zero is a real value)
//	max_login_attempts = 3     a field Merge omits entirely
//
// The third is the largest and was the surprise. Merge names about twenty
// fields; Config has far more. Probed key by key against the shipped CUI
// profile — set one key to a value that DIFFERS from Default(), load, read it
// back — Merge carried 13 probes and dropped 56, including security.fips_mode,
// security.mfa_required, security.encryption_enabled, security.tls_min_version
// and security.halt_on_audit_failure.
//
// Those five arrived anyway on the shipped profile, and ONLY because they are
// listed in admin_lock_fields: applyLockedFields re-applies a locked key by
// dot-path afterwards, which has none of Merge's blind spots. So the lock list
// was not an additional control layered on top of the admin layer. The CUI
// profile locks 14 keys and Merge carried only THREE of them
// (routing.paranoid_mode, security.classification, security.banner_enabled),
// so for the other ELEVEN -- fips_mode, mfa_required, mfa_enabled,
// audit_enabled, halt_on_audit_failure, consent_required, tls_min_version,
// encryption_enabled, encrypt_config, encrypt_cache, spillage_detection -- the
// lock list WAS the admin layer. A key the administrator forgot to lock was a
// key the administrator did not set. TestP0451TheLockListWasTheAdminLayer
// derives those numbers rather than restating them.
//
// Two keys in the SHIPPED CUI profile were in exactly that state, measured
// before this change:
//
//	security.integrity_check_on_startup   profile true   -> effective false  (SI-7)
//	security.spillage_action              profile block  -> effective warn   (IR-9)
//
// The decoder's metadata is what makes the honest rule expressible: apply the
// keys the file DEFINED, whatever their values. Nothing is inferred from a
// value's zero-ness, which is the assumption P3-297 rules out one layer up —
// an absent setting is absent, and `false` is not absence.
//
// A key that resolves but cannot be set is FATAL, on the same reasoning Load
// already applies to a system config it cannot parse: an administrator's policy
// that is present on disk and not in force is the state this whole cascade
// exists to prevent. It is not reachable in practice — Get and Set walk the
// same reflection path — which is why it is an error return rather than a
// branch with behaviour.
func applySystemLayer(cfg *Config, sysCfg *SystemConfig) error {
	if cfg == nil || sysCfg == nil {
		return nil
	}
	for _, key := range sysCfg.definedKeys {
		val, err := sysCfg.Config.Get(key)
		if err != nil {
			// definedKeys only holds keys Get resolved a moment ago.
			return fmt.Errorf("system configuration key %q could not be read back: %w", key, err)
		}
		if err := cfg.Set(key, val); err != nil {
			return fmt.Errorf("system configuration sets %q, which this build cannot apply (%w); "+
				"refusing to start on a policy that is on disk and not in force", key, err)
		}
	}
	return nil
}

// isFieldLocked checks if a given dot-notation field key is in the admin lock list.
func isFieldLocked(field string, lockedFields []string) bool {
	lowerField := strings.ToLower(field)
	for _, locked := range lockedFields {
		if strings.ToLower(locked) == lowerField {
			return true
		}
	}
	return false
}

// applyLockedFields reverts any user-overridden locked fields back to system values.
// This enforces admin-locked fields by restoring the system config value.
//
// CALL THIS LAST. P0-520: it used to run after the environment and before
// SetDefaults, and SetDefaults is a layer — the lowest one in the documented
// cascade. A locked field that the defaults layer can still overwrite is not
// locked. See Config.finalize.
//
// P3-740. Both silent skips are now named. An entry in admin_lock_fields that
// this build has no field for enforced nothing and said nothing, which is the
// same shape as a profile key with no field (SYSTEM_CONFIG_UNKNOWN_KEY) and
// gets the same answer: NAMED, NOT FATAL. A lock list authored for another
// version of RigRun must not stop this one from starting, but an administrator
// who believes a setting is locked and is wrong is the person who can least
// afford to find out by accident.
func applyLockedFields(cfg *Config, sysCfg *SystemConfig) {
	if sysCfg == nil || len(sysCfg.AdminLockFields) == 0 {
		return
	}

	for _, field := range sysCfg.AdminLockFields {
		sysVal, err := sysCfg.Config.Get(field)
		if err != nil {
			log.Printf("SYSTEM_CONFIG_UNKNOWN_LOCK | path=%s key=%s | admin_lock_fields names a setting "+
				"this build does not have; nothing is locked by that entry",
				SystemConfigPath(), field)
			continue
		}
		// Overwrite user value with system-locked value
		if err := cfg.Set(field, sysVal); err != nil {
			log.Printf("SYSTEM_CONFIG_LOCK_NOT_APPLIED | path=%s key=%s | %v | the administrator's value "+
				"could not be written back, so this field is NOT locked",
				SystemConfigPath(), field, err)
		}
	}
}

// LoadConfigCascade loads configuration using the full cascade priority:
//
//  1. Environment variables (highest priority, except admin-locked fields)
//  2. User config (~/.rigrun/config.toml or %APPDATA%\rigrun\config.toml)
//  3. System config (/etc/rigrun/config.toml or %PROGRAMDATA%\rigrun\config.toml)
//  4. Built-in defaults (lowest priority)
//
// AdminLockFields in the system config prevent users and environment variables
// from overriding specific fields, enforcing organizational security policy.
func LoadConfigCascade() (*Config, error) {
	// Layer 4: Start with built-in defaults
	cfg := Default()

	// Layer 3: Apply system config
	sysCfg, sysErr := LoadSystemConfig()
	if sysErr != nil {
		fmt.Fprintf(os.Stderr, "Warning: failed to load system config: %v\n", sysErr)
	}
	// P3-741. This was cfg.Merge(&sysCfg.Config). Merge is truthy-only and
	// names about twenty of Config's fields, so wiring this function would have
	// reintroduced P0-451 verbatim — the row that measured a shipped compliance
	// profile delivering 13 of 43 keys. A doc comment saying "do not use this
	// for a configuration layer" is not protection while the call is still
	// sitting in the tree waiting to be switched on.
	if err := applySystemLayer(cfg, sysCfg); err != nil {
		return nil, err
	}

	// Layer 2: Apply user config
	//
	// P3-741. This was decode-into-a-fresh-Config-then-Merge, which dropped
	// every zero the user wrote and every field Merge does not name. Decoding
	// straight onto cfg is what config.Load already does for this same layer,
	// so the two paths now agree about what a user file means.
	userPath := UserConfigPath()
	if userPath != "" {
		if _, err := os.Stat(userPath); err == nil {
			if err := LoadTOML(cfg, userPath); err != nil {
				fmt.Fprintf(os.Stderr, "Warning: failed to load user config from %s: %v\n", userPath, err)
			}
		}
	}

	// Layer 1: Apply environment variable overrides (highest priority)
	cfg.ApplyEnvOverrides()
	// Also apply the new cascade-specific env overrides. An unparseable
	// security boolean stops the load here rather than being read as false:
	// P0-195, see applyCascadeEnvOverrides.
	if err := applyCascadeEnvOverrides(cfg); err != nil {
		return nil, err
	}

	// Apply migration and defaults, THEN the locks. P0-520: this function used
	// to enforce the locks here, before SetDefaults, and cascade.go's own
	// header named that as one of the five reasons config.Load was not simply
	// replaced by it ("it runs SetDefaults AFTER the locks, so a lock to an
	// empty value is overwritten"). It is fixed in Config.finalize; leaving it
	// broken here would keep it one wiring change away from coming back.
	if err := cfg.Migrate(); err != nil {
		return nil, fmt.Errorf("config migration failed: %w", err)
	}
	cfg.SetDefaults()

	// Enforce admin-locked fields: revert any locked field to the system value.
	// This runs after EVERY other layer — environment, user file and the
	// built-in defaults — because a layer that can still overwrite a lock is a
	// layer the lock does not cover.
	if sysCfg != nil {
		applyLockedFields(cfg, sysCfg)
	}
	// The locked values have not been through Migrate; it is idempotent.
	if err := cfg.Migrate(); err != nil {
		return nil, fmt.Errorf("config migration failed after admin locks: %w", err)
	}

	if err := cfg.Validate(); err != nil {
		return nil, fmt.Errorf("invalid config after cascade: %w", err)
	}

	return cfg, nil
}

// applyCascadeEnvOverrides applies additional environment variable overrides
// specific to the cascade system. These supplement the existing ApplyEnvOverrides.
//
// Supported:
//   - RIGRUN_CLOUD_API_KEY: alias for RIGRUN_OPENROUTER_KEY
//   - RIGRUN_SECURITY_LEVEL: sets classification (UNCLASSIFIED, CUI, SECRET, etc.)
//
// And three booleans, all of which take 1/true/yes/on or 0/false/no/off and
// REFUSE anything else. Their real defaults, which is the thing an operator
// hardening a deployment actually needs to know:
//
//   - RIGRUN_FIPS_MODE: default OFF. Setting it on requires a boringcrypto
//     build; see internal/security/fips_boring.go.
//
//   - RIGRUN_MFA_REQUIRED: default ON (Default() sets MFARequired: true for
//     IA-2(1)). This variable's usual effect is therefore to turn MFA OFF.
//
//   - RIGRUN_AUDIT_ENABLED: default ON (Default() sets AuditEnabled: true).
//     Same: the reason to set this variable is almost always to disable.
//
// FINISH.md P0-195. Those last two defaults are why the parsing changed. This
// function used to read each one as `v == "1" || lower(v) == "true"`, so
// RIGRUN_AUDIT_ENABLED=yes — a value every other RIGRUN_ flag in this binary
// treats as true — set AuditEnabled to FALSE over a default of true, and
// RIGRUN_MFA_REQUIRED=on switched off the control it names. A variable whose
// documented purpose is "enable X" silently disabling X is the same defect as
// a comment that documents a default backwards, one layer down.
//
// An unparseable value is an error rather than a silent false, because every
// one of these three overrides a security posture and the repo's rule for
// those is already written down twice — ResolveHostExecutionPolicy and
// ResolveUploadPolicy both refuse rather than guess. LoadConfigCascade returns
// the error, so the process does not start.
func applyCascadeEnvOverrides(cfg *Config) error {
	// RIGRUN_CLOUD_API_KEY (alias for RIGRUN_OPENROUTER_KEY)
	if key := os.Getenv("RIGRUN_CLOUD_API_KEY"); key != "" {
		cfg.Cloud.OpenRouterKey = key
	}

	// RIGRUN_SECURITY_LEVEL
	if level := os.Getenv("RIGRUN_SECURITY_LEVEL"); level != "" {
		cfg.Security.Classification = strings.ToUpper(level)
	}

	for _, b := range []struct {
		name string
		dst  *bool
	}{
		{"RIGRUN_FIPS_MODE", &cfg.Security.FIPSMode},
		{"RIGRUN_MFA_REQUIRED", &cfg.Security.MFARequired},
		{"RIGRUN_AUDIT_ENABLED", &cfg.Security.AuditEnabled},
	} {
		v, set, err := envutil.Bool(b.name)
		if err != nil {
			return err
		}
		if set {
			*b.dst = v
		}
	}

	// Requiring MFA implies the machinery for it is on. Not the reverse: an
	// operator who set RIGRUN_MFA_REQUIRED=0 asked for MFA not to be demanded,
	// not for enrolment to be withdrawn from users who have it.
	if cfg.Security.MFARequired {
		cfg.Security.MFAEnabled = true
	}

	return nil
}
