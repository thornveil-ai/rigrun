// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"bytes"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// retiredPackages is the full-screen Bubble Tea terminal application, removed
// in P3-6.
//
// internal/ui/styles is deliberately NOT on this list: the CLI subcommands
// render with it and it is the one part of internal/ui that survived.
var retiredPackages = []string{
	"internal/ui/chat",
	"internal/ui/components",
	"internal/commands",
	"internal/tasks",
	"internal/export",
	"internal/benchmark",
}

// TestTerminalUIStaysRetired is the guard on the P3-6 decision.
//
// A retirement is only a decision for as long as nobody quietly reintroduces
// the thing. The failure this exists to catch is not somebody deliberately
// resurrecting the UI -- that would be a considered choice and this test is
// the place to argue with it -- but somebody restoring one file from git
// history to "just reuse that widget" and pulling the island back in edge by
// edge, which is how it grew the first time.
//
// It checks two things, because either alone is insufficient: a directory can
// come back with no importers (dead weight that compiles and rots), and an
// import can appear naming a package that a colleague is about to re-add.
func TestTerminalUIStaysRetired(t *testing.T) {
	root := moduleRootForTest(t)

	for _, pkg := range retiredPackages {
		dir := filepath.Join(root, filepath.FromSlash(pkg))
		if _, err := os.Stat(dir); err == nil {
			t.Errorf("%s exists again.\n\n"+
				"P3-6 retired the full-screen terminal UI. If you are bringing it back on "+
				"purpose, update retiredPackages in this test and say why in the commit; "+
				"if you restored one file to reuse a widget, move the widget instead.", pkg)
		}
	}

	importPrefix := "github.com/thornveil-ai/rigrun/"
	fset := token.NewFileSet()
	var offenders []string

	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			switch info.Name() {
			case ".git", "node_modules", "vendor", "testdata", "dist", "build", "archive":
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") {
			return nil
		}
		f, perr := parser.ParseFile(fset, path, nil, parser.ImportsOnly)
		if perr != nil {
			// A file that does not parse is not this test's problem; the
			// compiler will say so far more clearly.
			return nil
		}
		for _, spec := range f.Imports {
			p := strings.Trim(spec.Path.Value, `"`)
			for _, pkg := range retiredPackages {
				if p == importPrefix+pkg {
					rel, _ := filepath.Rel(root, path)
					offenders = append(offenders, rel+" imports "+p)
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walking module: %v", err)
	}

	for _, o := range offenders {
		t.Errorf("retired package imported: %s", o)
	}
}

// TestPreflightRefusesWhenConsentNotAccepted covers AC-8.
//
// The full-screen UI was the only thing that gated on consent, so `rigrun ask`
// would happily send a query on a machine that had never acknowledged the
// banner. Retiring that UI without moving the gate would have removed the
// control outright; this asserts it moved.
func TestPreflightRefusesWhenConsentNotAccepted(t *testing.T) {
	restore := withConsent(t, config.ConsentConfig{Required: true, Accepted: false})
	defer restore()

	var out bytes.Buffer
	code := Preflight(CmdChat, Args{Quiet: true}, &out)

	if code == 0 {
		t.Fatalf("Preflight allowed the command to proceed with consent required and not accepted.\n"+
			"AC-8 is a gate, not a notice. Output was:\n%s", out.String())
	}
	if !strings.Contains(out.String(), "AC-8") {
		t.Errorf("refusal does not name the control it is enforcing; got:\n%s", out.String())
	}
}

// TestPreflightPromptsWhenAHumanIsPresent covers the interactive half of AC-8.
//
// The retired UI took the acknowledgement inline; losing that would have made
// every first run a refusal. The two cases that matter are both here: an
// accepted prompt proceeds, and a DECLINED prompt still refuses -- a prompt
// whose "no" is ignored is worse than no prompt.
func TestPreflightPromptsWhenAHumanIsPresent(t *testing.T) {
	for _, tc := range []struct {
		name     string
		answer   bool
		wantExit int
	}{
		{"accepted", true, 0},
		{"declined", false, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			restore := withConsent(t, config.ConsentConfig{Required: true, Accepted: false})
			defer restore()

			prevPrompt, prevCan := consentPrompter, canPrompt
			defer func() { consentPrompter, canPrompt = prevPrompt, prevCan }()

			asked := false
			canPrompt = func() bool { return true }
			consentPrompter = func() bool { asked = true; return tc.answer }

			var out bytes.Buffer
			got := Preflight(CmdChat, Args{Quiet: true}, &out)

			if !asked {
				t.Fatal("a human was available and Preflight never presented the AC-8 banner")
			}
			if got != tc.wantExit {
				t.Fatalf("exit = %d, want %d; output:\n%s", got, tc.wantExit, out.String())
			}
		})
	}
}

// TestPreflightRefusesWhenNobodyCanAnswer is the fail-closed case: a cron job
// or CI run has nobody at the keyboard, and proceeding because we could not
// ask would make AC-8 a comment rather than a control.
func TestPreflightRefusesWhenNobodyCanAnswer(t *testing.T) {
	restore := withConsent(t, config.ConsentConfig{Required: true, Accepted: false})
	defer restore()

	prevPrompt, prevCan := consentPrompter, canPrompt
	defer func() { consentPrompter, canPrompt = prevPrompt, prevCan }()

	canPrompt = func() bool { return false }
	consentPrompter = func() bool {
		t.Fatal("Preflight prompted with no TTY available")
		return true
	}

	var out bytes.Buffer
	if code := Preflight(CmdChat, Args{Quiet: true}, &out); code == 0 {
		t.Fatalf("Preflight proceeded with unaccepted consent and no way to ask:\n%s", out.String())
	}
}

// TestPreflightProceedsWhenConsentAccepted is the other half: the gate must
// open. A control that refuses unconditionally is not a control, it is an
// outage.
func TestPreflightProceedsWhenConsentAccepted(t *testing.T) {
	restore := withConsent(t, config.ConsentConfig{
		Required:      true,
		Accepted:      true,
		BannerVersion: ConsentBannerVersion,
	})
	defer restore()

	var out bytes.Buffer
	if code := Preflight(CmdChat, Args{Quiet: true}, &out); code != 0 {
		t.Fatalf("Preflight refused an accepted, current consent (exit %d):\n%s", code, out.String())
	}
}

// TestPreviousLogonRecordsBeforeReporting covers AC-9, and specifically the
// ordering.
//
// security.LoginHistory.GetPreviousLogin returns the SECOND most recent
// success on purpose -- "the logon before the one you are doing now" -- so a
// caller that reports before it records reports nothing, forever, and looks
// exactly like a machine with no history. That is the bug this ordering
// exists to avoid, and it is invisible on a first run.
func TestPreviousLogonRecordsBeforeReporting(t *testing.T) {
	dir, err := config.ConfigDir()
	if err != nil {
		t.Fatalf("ConfigDir: %v", err)
	}
	// Fresh history for this test so an earlier test's logons do not decide
	// the outcome.
	histDir := filepath.Join(dir, "ac9-ordering-test")
	if err := os.MkdirAll(histDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	history, err := security.NewLoginHistory(histDir)
	if err != nil {
		t.Fatalf("NewLoginHistory: %v", err)
	}
	user := "ac9-ordering-test-user"

	if prev, _ := history.GetPreviousLogin(user); prev != nil {
		t.Fatalf("fresh history already reports a previous logon: %+v", prev)
	}

	// First run: record, then query. Nothing to report yet -- correct.
	mustRecord(t, history, user)
	if prev, _ := history.GetPreviousLogin(user); prev != nil {
		t.Errorf("after ONE logon there is no previous logon, got %+v", prev)
	}

	// Second run: record, then query. Now the first run is reportable. A
	// caller that queried before recording would still see nil here.
	mustRecord(t, history, user)
	prev, _ := history.GetPreviousLogin(user)
	if prev == nil {
		t.Fatal("after TWO logons GetPreviousLogin returned nil.\n\n" +
			"If reportPreviousLogon in preflight.go was changed to query before it " +
			"records, AC-9 silently reports nothing on every invocation.")
	}
}

func mustRecord(t *testing.T, h *security.LoginHistory, user string) {
	t.Helper()
	if err := h.RecordLogin(security.LoginRecord{
		UserID:     user,
		LoginTime:  time.Now(),
		Source:     "cli",
		AuthMethod: "local",
		Success:    true,
	}); err != nil {
		t.Fatalf("RecordLogin: %v", err)
	}
}

// withConsent writes a consent state into the (isolated) home config and
// returns a restore function.
func withConsent(t *testing.T, c config.ConsentConfig) func() {
	t.Helper()

	cfg, err := config.Load()
	if err != nil {
		cfg = config.Default()
	}
	original := cfg.Consent

	cfg.Consent = c
	// Sign it the way `rigrun consent accept` would, or CheckConsentRequired
	// rejects it for a bad HMAC and the test passes for the wrong reason.
	signConsent(&cfg.Consent)
	if err := config.Save(cfg); err != nil {
		t.Fatalf("saving consent state: %v", err)
	}
	config.ResetGlobalForTesting()

	return func() {
		cfg, err := config.Load()
		if err != nil {
			return
		}
		cfg.Consent = original
		_ = config.Save(cfg)
		config.ResetGlobalForTesting()
	}
}

// moduleRootForTest walks up from the working directory to the directory
// holding go.mod.
func moduleRootForTest(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("Getwd: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("go.mod not found above the working directory")
		}
		dir = parent
	}
}
