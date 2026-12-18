// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/memory"
	"github.com/thornveil-ai/rigrun/internal/updater"
)

// P0-195. A DOCUMENTED DEFAULT IS THE DEFAULT.
//
// POST /v1/chat/confidence was described at its registration site as opt-in
// and has been opt-OUT since it was written: confidenceEnabled() treats only
// 0/false/no/off as a refusal, so an unset variable leaves it serving, at four
// model round trips a click. The endpoint worked; the sentence beside it did
// not, and that sentence is what an operator hardening a deployment reads, and
// what every agent that has touched this file since has read.
//
// TestConfidenceEnabledByDefault in confidence_wiring_test.go already pinned
// the BEHAVIOUR. It could not have caught this, because nothing was wrong with
// the behaviour. So this file checks the other half:
//
//  1. every toggle's real default, measured with the variable unset, so the
//     table below cannot drift from the code it describes; and
//  2. the PROSE — every comment in go-server that names one of these
//     variables is checked for a phrase asserting the opposite polarity.
//
// Both halves are needed. Without (1) the table is just a second set of
// claims; without (2) the original defect walks straight back in.

// toggle is one environment switch with a documented default.
type toggle struct {
	env string

	// onByDefault is what the FEATURE does when the variable is unset.
	// For a switch named ..._DISABLE this is the feature's state, not the
	// variable's: RIGRUN_MEMORY_DISABLE unset means memory is ON.
	onByDefault bool

	// measured evaluates the real default. Nil for the toggles whose default
	// cannot be read without loading a configuration file from the user's
	// profile; those get the prose check only, and say so here rather than
	// being quietly listed as if they were measured.
	measured func(t *testing.T) bool

	// note records why a toggle is prose-only, or anything a reader of this
	// table needs that the name does not carry.
	note string
}

func toggles() []toggle {
	return []toggle{
		// ---- Default ON. Setting the variable is how you turn it OFF. ----
		{
			env:         "RIGRUN_CONFIDENCE_ENABLED",
			onByDefault: true,
			measured:    func(*testing.T) bool { return confidenceEnabled() },
			note:        "THE P0-195 ROW. Four model round trips per click, live on every install.",
		},
		{
			env:         "RIGRUN_QA_AFTER_BUILD",
			onByDefault: true,
			measured:    func(*testing.T) bool { return !qaAfterBuildDisabled() },
		},
		{
			env:         "RIGRUN_UPDATE_ENABLED",
			onByDefault: true,
			measured:    func(*testing.T) bool { return updater.ConfigFromEnv("0.0.0").Enabled },
		},
		{
			env:         "RIGRUN_CONV_INDEX",
			onByDefault: true,
			measured:    func(*testing.T) bool { return memory.IndexerConfigFromEnv("").Enabled },
		},
		{
			env:         "RIGRUN_AUDIT_ENABLED",
			onByDefault: true,
			measured:    func(*testing.T) bool { return config.Default().Security.AuditEnabled },
			note: "Default() sets AuditEnabled: true, so this variable's usual effect is to " +
				"DISABLE audit logging. P0-195 also fixed its parsing: =yes used to mean false.",
		},
		{
			env:         "RIGRUN_MFA_REQUIRED",
			onByDefault: true,
			measured:    func(*testing.T) bool { return config.Default().Security.MFARequired },
			note:        "IA-2(1). Same shape as RIGRUN_AUDIT_ENABLED: setting it usually turns MFA off.",
		},
		{
			env:         "RIGRUN_CACHE_SEMANTIC",
			onByDefault: true,
			note: "prose-only: cache.ConfigFromEnv() calls config.Load(), which reads the " +
				"user profile, and this test does not touch it.",
		},
		{
			env:         "RIGRUN_MEMORY_DISABLE",
			onByDefault: true,
			note:        "prose-only: read in cmd/serve, which this package cannot import.",
		},
		{
			env:         "RIGRUN_ROLLING_MEMORY_DISABLE",
			onByDefault: true,
			note:        "prose-only: read behind a server field this test does not construct.",
		},
		{
			env:         "RIGRUN_DISABLE_SPECULATIVE",
			onByDefault: true,
			measured:    func(*testing.T) bool { return !envutil.Restriction("RIGRUN_DISABLE_SPECULATIVE") },
			note: "FINISH.md P0-201. TWO corrections in one row. (1) It was compared with " +
				"== \"1\" inline in a request path, so =true disabled nothing; it is " +
				"envutil.Restriction now, so any truthy spelling disables and an " +
				"UNPARSEABLE value disables TOO (logging CONFIG_REFUSED), because a value " +
				"nobody can read must not silently leave a kill switch off. (2) It was " +
				"listed under \"Default OFF\" with onByDefault:false, which contradicts " +
				"this table's own rule that for a ..._DISABLE switch the field is the " +
				"FEATURE's state -- speculative streaming is ON when the variable is unset, " +
				"exactly like RIGRUN_MEMORY_DISABLE above. Being prose-only is what let " +
				"that sit there; measuring it is what found it.",
		},

		// ---- Default OFF. Setting the variable is how you turn it ON. ----
		{
			env:         "RIGRUN_PARANOID",
			onByDefault: false,
			measured:    func(*testing.T) bool { return config.Default().Routing.ParanoidMode },
		},
		{
			env:         "RIGRUN_OFFLINE",
			onByDefault: false,
			measured:    func(*testing.T) bool { return config.Default().Routing.OfflineMode },
			note:        "An unset RIGRUN_OFFLINE does NOT air-gap the process.",
		},
		{
			env:         "RIGRUN_NO_NETWORK",
			onByDefault: false,
			measured:    func(*testing.T) bool { return config.Default().Routing.OfflineMode },
			note:        "Alias for RIGRUN_OFFLINE; same field, same default.",
		},
		{
			env:         "RIGRUN_FIPS_MODE",
			onByDefault: false,
			measured:    func(*testing.T) bool { return config.Default().Security.FIPSMode },
		},
		{
			env:         "RIGRUN_CONFIDENCE_CLAIM_GRAPH",
			onByDefault: false,
			measured:    func(*testing.T) bool { return confidenceModuleConfig().EnableClaimGraph },
		},
		{
			env:         "RIGRUN_CODEBASE_WATCH",
			onByDefault: false,
			note:        "prose-only: internal/index.watchEnabled is unexported.",
		},
		{
			env:         "RIGRUN_DEV_MODE",
			onByDefault: false,
			measured:    func(*testing.T) bool { return envutil.OptIn("RIGRUN_DEV_MODE") },
			note: "FINISH.md P0-201. Was compared with == \"true\" exactly, so =1 did NOT " +
				"enable it. Now envutil.OptIn: any truthy spelling enables, and an " +
				"unparseable value is refused loudly rather than ignored silently. Exercised " +
				"at the call site by p0_201_toggle_parsing_test.go.",
		},
		{
			env:         "RIGRUN_ALLOW_HEADER_AUTH",
			onByDefault: false,
			measured:    func(*testing.T) bool { return envutil.OptIn("RIGRUN_ALLOW_HEADER_AUTH") },
			note:        "FINISH.md P0-201. Same fix as RIGRUN_DEV_MODE; both are required.",
		},
		{
			env:         "RIGRUN_ALLOW_NOAUTH_NONLOCAL",
			onByDefault: false,
			note:        "prose-only: envutil.Flag, read in the exposure guard.",
		},
		{
			env:         "RIGRUN_TLS",
			onByDefault: false,
			note:        "prose-only: envutil.Flag in internal/server/tls.go.",
		},
	}
}

// TestEveryToggleHasTheDefaultItIsDocumentedWith measures the defaults.
//
// t.Setenv with an empty value, not os.Unsetenv, so the variable is restored
// for whatever else runs after this; and every row that claims to be measured
// IS measured, so a row cannot be added with a nil func and a confident note.
func TestEveryToggleHasTheDefaultItIsDocumentedWith(t *testing.T) {
	measured := 0
	for _, tg := range toggles() {
		tg := tg
		if tg.measured == nil {
			if tg.note == "" {
				t.Errorf("%s has no way to measure its default and no note saying why", tg.env)
			}
			continue
		}
		measured++
		t.Run(tg.env, func(t *testing.T) {
			t.Setenv(tg.env, "")
			if got := tg.measured(t); got != tg.onByDefault {
				t.Errorf("with %s unset the feature is on=%t; this table and every comment "+
					"naming the variable say on=%t. One of the two is a lie, and the comment "+
					"is what an operator reads.", tg.env, got, tg.onByDefault)
			}
		})
	}
	// A positive control. If the measured rows ever drop to nothing -- an
	// import removed, a helper renamed, the table gutted -- this test would go
	// green having checked no code at all, which is the failure mode the whole
	// file is about.
	if measured < 9 {
		t.Fatalf("only %d toggles were actually measured; the rest of this test is vacuous", measured)
	}
}

// offendingPhrases are the phrases that assert a polarity. Keyed by the
// polarity they assert, so each is checked only against toggles whose real
// default is the opposite.
var offendingPhrases = map[bool][]string{
	// Asserts "this is off unless you turn it on" -- wrong for a default-ON
	// toggle. The first entry is verbatim what server.go said about
	// RIGRUN_CONFIDENCE_ENABLED.
	true: {
		"off unless", "disabled unless", "not enabled unless", "inactive unless",
		"opt-in", "opt in", "off by default", "disabled by default",
		"defaults to off", "default: off", "default off",
	},
	// Asserts "this is on unless you turn it off" -- wrong for a default-OFF
	// toggle.
	false: {
		"on unless", "enabled unless", "opt-out", "opt out",
		"on by default", "enabled by default",
		"defaults to on", "default: on", "default on",
	},
}

// commentWindow is how far from a variable's name a polarity claim is taken to
// be ABOUT that variable: the line it is on, and two either side.
//
// Not the whole comment block, and the narrowness is deliberate. The defect
// was the sentence BESIDE the variable -- "Off unless" ended one line and
// "RIGRUN_CONFIDENCE_ENABLED=1" began the next -- which is also the only text
// an operator skimming a registration site actually reads. Widening this to
// the enclosing block makes the check fire on any paragraph that discusses
// several toggles with different defaults, or that explains this class of
// defect in passing, and a check that cries wolf gets deleted. What it
// therefore does NOT catch: a paragraph that describes a toggle backwards
// several lines away from its name.
const commentWindow = 2

// TestNoCommentDescribesAToggleBackwards is the half that would have caught
// P0-195.
//
// It reads every non-test .go file under go-server, finds each comment line
// naming one of the variables above, and fails if a phrase asserting the
// opposite of that variable's MEASURED default appears within commentWindow
// lines of it.
func TestNoCommentDescribesAToggleBackwards(t *testing.T) {
	t.Parallel()

	root := goServerRoot(t)
	byEnv := map[string]toggle{}
	for _, tg := range toggles() {
		byEnv[tg.env] = tg
	}

	var findings []string
	files := 0
	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			switch info.Name() {
			case "archive", "node_modules", ".git", "vendor", "testdata", "dist", "build":
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		data, rerr := os.ReadFile(path)
		if rerr != nil {
			return rerr
		}
		files++
		rel, _ := filepath.Rel(root, path)
		rel = filepath.ToSlash(rel)

		lines := strings.Split(string(data), "\n")
		for i, line := range lines {
			if !isCommentLine(line) {
				continue
			}
			for env, tg := range byEnv {
				if !strings.Contains(line, env) {
					continue
				}
				// The window, clamped to this contiguous run of comment lines
				// so it can never read code.
				lo, hi := i, i
				for lo > 0 && i-lo < commentWindow && isCommentLine(lines[lo-1]) {
					lo--
				}
				for hi+1 < len(lines) && hi-i < commentWindow && isCommentLine(lines[hi+1]) {
					hi++
				}
				window := strings.ToLower(strings.Join(lines[lo:hi+1], "\n"))
				for _, phrase := range offendingPhrases[tg.onByDefault] {
					if strings.Contains(window, phrase) {
						findings = append(findings, fmt.Sprintf(
							"%s:%d names %s (measured default: on=%t) beside %q",
							rel, i+1, env, tg.onByDefault, phrase))
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		// Exit 2 territory: a scan that could not read the tree has not
		// cleared it.
		t.Fatalf("walking go-server: %v", err)
	}
	if files < 100 {
		t.Fatalf("only %d .go files scanned; the check below would pass vacuously", files)
	}
	sort.Strings(findings)

	if len(findings) > 0 {
		t.Errorf("%d comment(s) describe a toggle's default backwards:\n  %s\n\n"+
			"Fix the SENTENCE, not the table -- the table is measured against the running "+
			"code by TestEveryToggleHasTheDefaultItIsDocumentedWith. A default documented "+
			"backwards is what an operator hardening a deployment acts on.",
			len(findings), strings.Join(findings, "\n  "))
	}
}

func isCommentLine(line string) bool {
	return strings.HasPrefix(strings.TrimSpace(line), "//")
}
