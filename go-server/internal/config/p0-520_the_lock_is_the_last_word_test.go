// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package config

import (
	"bytes"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/BurntSushi/toml"
)

// FINISH.md P0-520 / P0-521 / P0-522 / P3-740 / P3-741.
//
// THE ROW AS HANDED TO ME said: SetDefaults() runs inside finalize AFTER the
// system layer and after applyLockedFields, so an administrator who sets -- or
// LOCKS -- a field to a zero value has it refilled with the default, and that
// is "a lock bypass for every zero-valued lock, in production, on every machine
// with a profile deployed".
//
// THE MECHANISM IS REAL AND THE BLAST RADIUS IS NOT. Measured on this branch
// before the fix, by probing every leaf key whose Default() value is non-zero
// (39 of 78), writing a system config that locks that one key to the zero value
// of its type, and reading the key back out of config.Load:
//
//	13 arrived      -- every one a bool, and only because SetDefaults
//	                   deliberately does not default booleans
//	26 refilled     -- every string, int and float, replaced by the default
//	 0 refused
//
// The locked and unlocked probes returned the SAME 26. The lock made no
// difference to a single key, which is the row's point and is worse than the
// row's wording: it is not that a zero-valued lock leaks, it is that the lock
// list has no effect at all on this class.
//
// BUT "on every machine with a profile deployed" is not what the evidence
// supports. Both shipped profiles were loaded key by key, zero values included,
// and BOTH DELIVER EVERYTHING: config-cui.toml 43 of 43, config-unclassified.toml
// 40 of 40. The only zero values either file writes are booleans, which is the
// one class this defect cannot touch. So it is a defect in the mechanism that
// bites the NEXT profile author, not a live drop in the two we ship, and
// TestP0520TheShippedProfilesWereNotTheVictim keeps that distinction measured
// rather than asserted.
//
// THE SHARPEST LIVE INSTANCE IS NOT A ZERO VALUE AT ALL (P0-521).
// security.session_timeout_secs was not defaulted, it was CLAMPED:
// `== 0 || < 900 -> 1800`. So a LOCKED policy of 300, 600 or 899 seconds became
// 1800 -- six times the administrator's number, at the loosest end of the AC-12
// band, silently. The same field refused 1801 loudly, from Validate. And
// Validate's own AC-12 MINIMUM check could never fire, because SetDefaults ran
// first on every path that reaches it.
//
// WHAT I REFUSED TO BUILD, and why, since the row named a shape:
// "SetDefaults should fill only fields no layer defined" cannot be honestly
// implemented in this build. The system layer has definedKeys from the TOML
// decoder's metadata. The user TOML layer discards its metadata but could keep
// it. The user JSON layer has NO metadata -- encoding/json has no Undecoded()
// and no Keys(), so "which keys did this file set" needs a second unmarshal
// into map[string]any and a recursive walk, which is a new mechanism rather
// than a carry-through. ApplyEnvOverrides records nothing. And SetDefaults has
// three other callers (LoadFromPath, Global, LoadConfigCascade) with no
// definedKeys to hand it. Worse, the rule would CHANGE behaviour where nothing
// is broken: version = "", classification = "" and local.ollama_url = "" are
// not policies an administrator expresses, and honouring them turns installs
// that work today into installs that refuse to start. The narrow fix -- apply
// the locks LAST, and stop conflating "unset" with "set too tight" -- closes
// the lock bypass with zero effect on any machine without a deployed profile.

// leafKeysOfConfig walks Config by reflection and returns every settable leaf
// key in dot notation, from the toml tags. Derived, not listed: GetAllKeys is a
// hand-maintained list and this must not inherit its blind spots.
func leafKeysOfConfig(t reflect.Type, prefix string) []string {
	var out []string
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		if f.PkgPath != "" {
			continue
		}
		tag := f.Tag.Get("toml")
		if tag == "" || tag == "-" {
			continue
		}
		key := strings.Split(tag, ",")[0]
		if prefix != "" {
			key = prefix + "." + key
		}
		if f.Type.Kind() == reflect.Struct {
			out = append(out, leafKeysOfConfig(f.Type, key)...)
			continue
		}
		switch f.Type.Kind() {
		case reflect.Bool, reflect.String, reflect.Int, reflect.Int64, reflect.Float64:
			out = append(out, key)
		}
	}
	return out
}

// oneKeyProfile renders a system config that sets exactly one key.
func oneKeyProfile(key, literal string, lock bool) string {
	parts := strings.Split(key, ".")
	leaf := parts[len(parts)-1]
	section := "config"
	if len(parts) > 1 {
		section = "config." + strings.Join(parts[:len(parts)-1], ".")
	}
	head := ""
	if lock {
		head = "admin_lock_fields = [\"" + key + "\"]\n\n"
	}
	return head + "[" + section + "]\n" + leaf + " = " + literal + "\n"
}

// zeroTOMLLiteral returns the TOML spelling of the zero value for v's type.
func zeroTOMLLiteral(v any) (literal string, zero any, ok bool) {
	switch v.(type) {
	case bool:
		return "false", false, true
	case string:
		return "\"\"", "", true
	case int:
		return "0", int(0), true
	case int64:
		return "0", int64(0), true
	case float64:
		return "0.0", float64(0), true
	}
	return "", nil, false
}

// TestP0520ALockedValueArrivesOrTheProcessSaysWhy is the row, stated as an
// invariant instead of a list of keys.
//
// An administrator's LOCKED value has exactly two honest outcomes: it is in
// force, or config.Load refuses and names it. Being silently replaced by the
// built-in default is the third outcome, and it is the one that produces a
// profile stating a control the process does not hold.
//
// BEFORE the fix this failed for 26 of the 39 keys it probes -- every string,
// int and float in the struct.
func TestP0520ALockedValueArrivesOrTheProcessSaysWhy(t *testing.T) {
	keys := leafKeysOfConfig(reflect.TypeOf(Config{}), "")
	sort.Strings(keys)

	var probed int
	var silentlyReplaced []string
	for _, key := range keys {
		def := Default()
		cur, err := def.Get(key)
		if err != nil {
			t.Errorf("COULD NOT CHECK %s: %v", key, err)
			continue
		}
		if reflect.ValueOf(cur).IsZero() {
			// The default is already the zero value; there is nothing for
			// SetDefaults to overwrite and nothing to prove.
			continue
		}
		literal, want, ok := zeroTOMLLiteral(cur)
		if !ok {
			t.Errorf("COULD NOT CHECK %s: unhandled kind %T", key, cur)
			continue
		}
		probed++
		t.Run(key, func(t *testing.T) {
			cfg, err := systemConfigFixture(t, oneKeyProfile(key, literal, true))
			if err != nil {
				// Refused, loudly, naming the field. That is an honest answer.
				if !strings.Contains(err.Error(), lastSegment(key)) {
					t.Errorf("Load refused but did not name %s: %v", key, err)
				}
				return
			}
			got, gerr := cfg.Get(key)
			if gerr != nil {
				t.Errorf("COULD NOT CHECK %s: %v", key, gerr)
				return
			}
			if reflect.DeepEqual(got, want) {
				return // in force
			}
			if reflect.DeepEqual(got, cur) {
				silentlyReplaced = append(silentlyReplaced,
					fmt.Sprintf("%s | administrator LOCKED %v, process holds the DEFAULT %v", key, want, got))
				t.Errorf("%s was locked to %v and the running config holds %v -- the built-in "+
					"defaults layer overwrote an administrator's lock", key, want, got)
				return
			}
			t.Errorf("%s was locked to %v and the running config holds %v (default %v)", key, want, got, cur)
		})
	}

	if probed < 30 {
		t.Fatalf("COULD NOT CHECK: only %d keys have a non-zero default, so this probe no longer "+
			"exercises the class it was written for", probed)
	}
	if len(silentlyReplaced) > 0 {
		sort.Strings(silentlyReplaced)
		t.Errorf("%d of %d locked settings were silently replaced by the defaults layer:\n  %s",
			len(silentlyReplaced), probed, strings.Join(silentlyReplaced, "\n  "))
	}
}

func lastSegment(key string) string {
	parts := strings.Split(key, ".")
	return parts[len(parts)-1]
}

// TestP0520TheShippedProfilesWereNotTheVictim keeps the row's scope honest in
// BOTH directions.
//
// The row said the defect hits "every machine with a profile deployed". It does
// not: both profiles this repository ships deliver every key they set, zero
// values included, because the only zeros they write are booleans. If that ever
// stops being true -- a profile author adds `auto_max_cost = 0` or
// `spillage_action = ""` -- this fails and names the key, which is the failure
// mode the row was actually about.
func TestP0520TheShippedProfilesWereNotTheVictim(t *testing.T) {
	for _, name := range []string{"config-cui.toml", "config-unclassified.toml"} {
		t.Run(name, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join("..", "..", "deploy", "configs", name))
			if err != nil {
				t.Fatalf("COULD NOT CHECK: %v", err)
			}
			var declared SystemConfig
			md, err := toml.Decode(string(raw), &declared)
			if err != nil {
				t.Fatalf("COULD NOT CHECK: %s does not parse: %v", name, err)
			}
			cfg, err := systemConfigFixture(t, string(raw))
			if err != nil {
				t.Fatalf("Load refused the shipped profile %s: %v", name, err)
			}

			var delivered int
			var dropped []string
			for _, k := range md.Keys() {
				key, ok := strings.CutPrefix(k.String(), "config.")
				if !ok {
					continue
				}
				want, gerr := declared.Config.Get(key)
				if gerr != nil || reflect.ValueOf(want).Kind() == reflect.Struct {
					continue // a section header, or a key P3-740's gate covers
				}
				got, gerr := cfg.Get(key)
				if gerr != nil {
					t.Errorf("COULD NOT CHECK %s: %v", key, gerr)
					continue
				}
				if reflect.DeepEqual(got, want) {
					delivered++
					continue
				}
				zero := ""
				if reflect.ValueOf(want).IsZero() {
					zero = "  [a ZERO value, which is the P0-520 class]"
				}
				dropped = append(dropped, fmt.Sprintf("%s | profile=%v effective=%v%s", key, want, got, zero))
			}
			if len(dropped) > 0 {
				sort.Strings(dropped)
				t.Errorf("%s states %d setting(s) the running process does not hold:\n  %s",
					name, len(dropped), strings.Join(dropped, "\n  "))
			}
			if delivered < 35 {
				t.Errorf("COULD NOT CHECK: only %d keys measured in %s; the profile has been gutted "+
					"and a pass here would prove nothing", delivered, name)
			}
			t.Logf("%s: %d settings measured in force", name, delivered)
		})
	}
}

// TestP0521TheAC12FloorIsReachable. session_timeout_secs was clamped rather
// than defaulted, so a stated policy below the floor was silently widened to
// 1800 and Validate's own minimum check was unreachable code.
//
// Zero is still UNSET and still takes the default -- that half is load-bearing
// for every install with no file at all.
func TestP0521TheAC12FloorIsReachable(t *testing.T) {
	if Default().Security.SessionTimeoutSecs != 1800 {
		t.Fatalf("COULD NOT CHECK: the default is now %d, not 1800", Default().Security.SessionTimeoutSecs)
	}

	// BOTH lock states, and the distinction matters: with the field LOCKED,
	// P0-520's reordering alone rescues it, because applyLockedFields now runs
	// after SetDefaults and writes the administrator value back over the clamp.
	// UNLOCKED there is nothing after the clamp, so the unlocked rows are the
	// ones that falsify P0-521 on its own.
	for _, tc := range []struct {
		secs      int
		lock      bool
		wantRefus bool
		wantSecs  int
	}{
		// UNLOCKED. Nothing runs after SetDefaults to rescue these, which is
		// what makes the clamp fix load-bearing on its own. With the field
		// LOCKED, P0-520's reordering alone rescues it -- applyLockedFields now
		// runs after SetDefaults and writes the administrator's value back over
		// the clamp -- so a locked-only table would have certified this fix
		// without ever exercising it. It did, on the first falsification run.
		{300, false, true, 0}, // 5 min: below the floor, stated on purpose
		{600, false, true, 0}, // 10 min: measured as silently becoming 1800
		{899, false, true, 0}, // one second under
		{900, false, false, 900},
		{1200, false, false, 1200},
		{1801, false, true, 0}, // above the ceiling: already refused before this change

		// LOCKED. The same answers, and they must not differ: a lock is not a
		// licence to hold a value this build cannot honour.
		{300, true, true, 0},
		{600, true, true, 0},
		{899, true, true, 0},
		{900, true, false, 900}, // the floor itself, and what config-cui.toml ships
		{1200, true, false, 1200},
		{1801, true, true, 0},
	} {
		t.Run(fmt.Sprintf("%d_locked_%v", tc.secs, tc.lock), func(t *testing.T) {
			head := ""
			if tc.lock {
				head = "admin_lock_fields = [\"security.session_timeout_secs\"]\n\n"
			}
			body := fmt.Sprintf(head+"[config.security]\nsession_timeout_secs = %d\n", tc.secs)
			cfg, err := systemConfigFixture(t, body)
			if tc.wantRefus {
				if err == nil {
					t.Fatalf("an administrator set session_timeout_secs = %d (locked=%v) and Load "+
						"accepted it, returning %d. A stated policy this build cannot honour must be "+
						"refused by name, not replaced.", tc.secs, tc.lock, cfg.Security.SessionTimeoutSecs)
				}
				if !strings.Contains(err.Error(), "session_timeout_secs") {
					t.Errorf("Load refused %d without naming the field: %v", tc.secs, err)
				}
				if !strings.Contains(err.Error(), fmt.Sprintf("%d", tc.secs)) {
					t.Errorf("Load refused %d without saying what it read: %v", tc.secs, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("Load refused a compliant %d: %v", tc.secs, err)
			}
			if cfg.Security.SessionTimeoutSecs != tc.wantSecs {
				t.Errorf("locked %d -> effective %d, want %d", tc.secs, cfg.Security.SessionTimeoutSecs, tc.wantSecs)
			}
		})
	}

	// Unset is still unset: a profile that says nothing about the timeout gets
	// the default, which is what every install with no file relies on.
	t.Run("unset_takes_the_default", func(t *testing.T) {
		cfg, err := systemConfigFixture(t, "[config.security]\nmax_login_attempts = 4\n")
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if cfg.Security.SessionTimeoutSecs != 1800 {
			t.Errorf("a profile that does not mention session_timeout_secs got %d, want the default 1800",
				cfg.Security.SessionTimeoutSecs)
		}
	})
	t.Run("explicit_zero_takes_the_default", func(t *testing.T) {
		cfg, err := systemConfigFixture(t, "[config.security]\nsession_timeout_secs = 0\n")
		if err != nil {
			t.Fatalf("Load refused session_timeout_secs = 0: %v", err)
		}
		if cfg.Security.SessionTimeoutSecs != 1800 {
			t.Errorf("session_timeout_secs = 0 gave %d, want the default 1800", cfg.Security.SessionTimeoutSecs)
		}
	})
}

// TestP0522SetDefaultsIsNotASecondOpinion.
//
// SetDefaults said `MaxTier = "sonnet"` while Default() says "opus", and
// fillDefaults -- the other place missing values are filled -- reads
// defaults.Routing.MaxTier. So the SAME administrator file resolved an empty
// max_tier to "sonnet" on a machine with no user config.toml and to "opus" on a
// machine that happened to have one. Measured both ways.
//
// The invariant, which needs no list: every key SetDefaults fills, starting
// from a zero Config, must be filled with the value Default() states.
func TestP0522SetDefaultsIsNotASecondOpinion(t *testing.T) {
	filled := &Config{}
	filled.SetDefaults()
	stated := Default()

	var disagreements []string
	for _, key := range leafKeysOfConfig(reflect.TypeOf(Config{}), "") {
		got, err := filled.Get(key)
		if err != nil {
			t.Errorf("COULD NOT CHECK %s: %v", key, err)
			continue
		}
		if reflect.ValueOf(got).IsZero() {
			continue // SetDefaults does not fill this key at all
		}
		want, err := stated.Get(key)
		if err != nil {
			t.Errorf("COULD NOT CHECK %s: %v", key, err)
			continue
		}
		if !reflect.DeepEqual(got, want) {
			disagreements = append(disagreements,
				fmt.Sprintf("%s | SetDefaults fills %v, Default() states %v", key, got, want))
		}
	}
	if len(disagreements) > 0 {
		sort.Strings(disagreements)
		t.Errorf("SetDefaults holds %d opinion(s) Default() does not. Which one a machine gets depends "+
			"on which code path filled the field, and no configuration file says either:\n  %s",
			len(disagreements), strings.Join(disagreements, "\n  "))
	}
}

// TestP0522DefaultIsAlreadyComplete is the other half: running SetDefaults on
// Default() must change nothing. A value that only exists inside the function
// that patches up missing values is a hardcoded fallback, not a default --
// security.allowed_ciphers was one, and Default() returned "" for it.
func TestP0522DefaultIsAlreadyComplete(t *testing.T) {
	cfg := Default()
	before := map[string]any{}
	keys := leafKeysOfConfig(reflect.TypeOf(Config{}), "")
	for _, key := range keys {
		v, err := cfg.Get(key)
		if err != nil {
			t.Errorf("COULD NOT CHECK %s: %v", key, err)
			continue
		}
		before[key] = v
	}
	cfg.SetDefaults()
	var changed []string
	for _, key := range keys {
		after, err := cfg.Get(key)
		if err != nil {
			continue
		}
		if !reflect.DeepEqual(before[key], after) {
			changed = append(changed, fmt.Sprintf("%s | Default() %v -> SetDefaults %v", key, before[key], after))
		}
	}
	if len(changed) > 0 {
		sort.Strings(changed)
		t.Errorf("SetDefaults changed %d field(s) of a freshly-built Default(), so Default() is not the "+
			"complete answer it is used as:\n  %s", len(changed), strings.Join(changed, "\n  "))
	}
}

// TestP3740AShippedProfileDocumentsNoSettingThisBuildLacks.
//
// Both profiles carried a [config.ui] section -- theme, show_cost, show_tokens,
// compact_mode -- and this build has no fields for any of them; GetAllKeys
// records that the seven ui.* keys were removed with the [ui] section. Found by
// the SYSTEM_CONFIG_UNKNOWN_KEY line on its first ever run.
//
// The RUNTIME answer stays what it is: an unknown key from an administrator is
// NAMED, NOT FATAL, because a profile authored for another version of RigRun
// must not brick this one. That is TestP0451AKeyThisBuildDoesNotHaveIsNamedAndNotFatal.
// This is the other side of it -- the profiles in THIS repository are ours, and
// a file we ship that documents a setting we cannot apply is a claim with no
// code behind it, which is the class the whole P0-340 line of rows is about.
func TestP3740AShippedProfileDocumentsNoSettingThisBuildLacks(t *testing.T) {
	for _, name := range []string{"config-cui.toml", "config-unclassified.toml"} {
		t.Run(name, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join("..", "..", "deploy", "configs", name))
			if err != nil {
				t.Fatalf("COULD NOT CHECK: %v", err)
			}
			var sysCfg SystemConfig
			md, err := toml.Decode(string(raw), &sysCfg)
			if err != nil {
				t.Fatalf("COULD NOT CHECK: %s does not parse: %v", name, err)
			}
			var unknown []string
			for _, k := range md.Undecoded() {
				unknown = append(unknown, k.String())
			}
			sort.Strings(unknown)
			if len(unknown) > 0 {
				t.Errorf("%s documents %d setting(s) this build has no field for:\n  %s\n"+
					"An administrator reads a shipped profile and believes it. Remove the keys, or add "+
					"the fields -- do not leave a file we author stating a control the product ignores.",
					name, len(unknown), strings.Join(unknown, "\n  "))
			}

			// A lock list entry that names nothing locks nothing, and before
			// P3-740 applyLockedFields skipped it in silence.
			for _, field := range sysCfg.AdminLockFields {
				if _, err := sysCfg.Config.Get(field); err != nil {
					t.Errorf("%s locks %q, which this build has no field for: %v -- that entry enforces nothing",
						name, field, err)
				}
			}
			if len(sysCfg.AdminLockFields) == 0 {
				t.Errorf("COULD NOT CHECK: %s has no admin_lock_fields", name)
			}
		})
	}
}

// TestP3741MergeHasNoLayeringCaller.
//
// Config.Merge is truthy-only and names about twenty of Config's fields, and it
// carries a doc comment saying not to use it for a configuration layer. It kept
// two callers anyway -- LoadConfigCascade's -- on the grounds that the cascade
// is not wired. That is a schedule, not a defence: wiring it would have
// reintroduced P0-451 verbatim. Both are gone.
//
// A comment cannot fail. This can. If Merge acquires a caller anywhere in the
// module outside the two tests that interrogate its behaviour, this names the
// file and the line.
func TestP3741MergeHasNoLayeringCaller(t *testing.T) {
	root := filepath.Join("..", "..")
	allowed := map[string]bool{
		filepath.Join("internal", "config", "config_test.go"):                                        true,
		filepath.Join("internal", "config", "p0-451_the_admin_layer_carries_what_it_states_test.go"): true,
	}

	// Built at runtime rather than written as a literal: a source-scanning gate
	// whose own source contains the pattern it looks for reports itself, and
	// the obvious fix -- exempting this file -- would stop the gate covering
	// the file that IS the gate.
	needle := "." + "Merge("

	var found []string
	var scanned int
	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			if info.Name() == "node_modules" || info.Name() == ".git" || info.Name() == "vendor" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") {
			return nil
		}
		rel, rerr := filepath.Rel(root, path)
		if rerr != nil {
			return rerr
		}
		data, rerr := os.ReadFile(path)
		if rerr != nil {
			return rerr
		}
		scanned++
		for i, line := range strings.Split(string(data), "\n") {
			code := line
			if idx := strings.Index(code, "//"); idx >= 0 {
				code = code[:idx]
			}
			if !strings.Contains(code, needle) {
				continue
			}
			if allowed[rel] {
				continue
			}
			found = append(found, fmt.Sprintf("%s:%d: %s", rel, i+1, strings.TrimSpace(line)))
		}
		return nil
	})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: walking %s: %v", root, err)
	}
	if scanned < 100 {
		t.Fatalf("COULD NOT CHECK: only %d .go files scanned under %s; a clean result here would not "+
			"mean anything", scanned, root)
	}
	// The allow-list must not rot into a list of files that no longer exist.
	for rel := range allowed {
		if _, err := os.Stat(filepath.Join(root, rel)); err != nil {
			t.Errorf("COULD NOT CHECK: this test exempts %s and it is not there: %v", rel, err)
		}
	}
	if len(found) > 0 {
		sort.Strings(found)
		t.Errorf("Config.Merge has %d caller(s) outside the two tests that interrogate it:\n  %s\n"+
			"Merge drops every zero value and every field it does not name by hand. It carried 13 of "+
			"the 43 keys the shipped CUI profile sets. Use applySystemLayer for the system layer and "+
			"decode straight onto the config for a file layer.", len(found), strings.Join(found, "\n  "))
	}
	t.Logf("scanned %d .go files", scanned)
}

// TestP0523TheRefusalSurvivesACallerThatDropsIt.
//
// FOUND BY DRIVING THE REAL BINARY, which is the only reason it was found at
// all. The package test for P0-521 proves config.Load REFUSES a stated
// session_timeout_secs below the AC-12 floor. Running cmd/serve against a
// profile deployed to a redirected %PROGRAMDATA% proves the refusal then went
// nowhere: main.go:214 tests the error with errors.As(*ProfileViolationError),
// finds it is not one, and falls through WITHOUT LOGGING. Its three later
// config.Load calls each re-load, each get the same error, and each skip their
// block. The server came up with NONE of the administrator's profile in force
// and printed nothing about it.
//
// Whether an invalid config file should stop the server is a decision
// registered at that call site and is not this package's to reverse. The
// SILENCE is this package's: a layer that refuses and lets the refusal
// evaporate has produced the same machine as a layer that did not refuse.
//
// Measured after the change, same binary, same fixture: 8 SYSTEM_CONFIG_NOT_IN_FORCE
// lines on stderr (config.Load is called eight times during boot), naming the
// path, the field and the value read.
func TestP0523TheRefusalSurvivesACallerThatDropsIt(t *testing.T) {
	var buf bytes.Buffer
	prev := log.Writer()
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(prev) })

	// A system profile that exists and produces an invalid configuration.
	cfg, err := systemConfigFixture(t, "[config.security]\nsession_timeout_secs = 600\n")
	if err == nil {
		t.Fatalf("COULD NOT CHECK: Load accepted session_timeout_secs = 600 and returned %d; "+
			"P0-521 is what makes this refusal exist", cfg.Security.SessionTimeoutSecs)
	}

	got := buf.String()
	for _, want := range []string{
		"SYSTEM_CONFIG_NOT_IN_FORCE",
		"session_timeout_secs",
		"600",
		"NONE of",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("the startup line does not contain %q, so an operator whose caller drops the "+
				"error learns nothing. Got:\n%s", want, got)
		}
	}
	if !strings.Contains(got, "rigrun") {
		t.Errorf("the line does not name the file it is about:\n%s", got)
	}
}

// TestP0523NoSystemProfileStaysQuiet. The line is for the population that
// deployed policy. A user with a malformed config.toml and no administrator
// profile gets the error return and no machine-policy language, because there
// is no machine policy.
func TestP0523NoSystemProfileStaysQuiet(t *testing.T) {
	progData := t.TempDir() // empty: no rigrun\config.toml
	home := t.TempDir()
	setSystemConfigDirForTest(t, progData)
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_DATA_DIR", filepath.Join(home, ".rigrun"))

	var buf bytes.Buffer
	prev := log.Writer()
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(prev) })

	if _, err := Load(); err != nil {
		t.Fatalf("Load failed on a machine with no system config: %v", err)
	}
	if strings.Contains(buf.String(), "SYSTEM_CONFIG_NOT_IN_FORCE") {
		t.Errorf("a machine with no deployed profile was told its administrator policy is not in "+
			"force:\n%s", buf.String())
	}
}
