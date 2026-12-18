// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cli

import (
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// consentPrompter presents the AC-8 banner and returns the human's answer.
//
// It is a variable so the refusal branch of Preflight is reachable in a test,
// where there is no TTY and CanPrompt is false anyway. Production wires it to
// PromptForConsent, which prints the DoD banner and reads y/N -- the same
// exchange the retired full-screen UI performed on its consent screen.
var consentPrompter = PromptForConsent

// canPrompt reports whether there is a human at the other end. A variable for
// the same reason as consentPrompter: `go test` has no TTY, so without this
// seam the prompt branch is untestable and would ship unexercised.
var canPrompt = CanPrompt

// Preflight runs the startup controls that must hold before this binary does
// anything on a user's behalf.
//
// P3-6: these five gates used to live inside runTUI, which meant they ran when
// you launched the full-screen terminal UI and did not run for `rigrun ask`,
// `rigrun chat`, or any of the thirty compliance subcommands. The full-screen
// UI is retired; the gates are not, and putting them here rather than in
// main() is what makes them testable. Every command now passes through them,
// which is a widening, not a narrowing: SI-7 and AC-8 previously did not cover
// the CLI at all.
//
// Order is deliberate. Integrity is checked before anything trusts the config
// it just read; egress is restricted before any client is constructed; consent
// is obtained before the first query can be sent.
//
// It returns an exit code. Zero means proceed.
func Preflight(cmd Command, args Args, out io.Writer) int {
	cfg := config.Global()
	if cfg == nil {
		cfg = config.Default()
	}

	// SI-7: startup integrity check.
	//
	// Reports and continues rather than refusing, which is the behaviour this
	// had in the TUI. A missing baseline is not a failure -- it is a machine
	// that has never run `rigrun verify baseline`.
	if cfg.Security.IntegrityCheckOnStartup {
		im := security.GlobalIntegrityManager()
		allValid, results := im.PerformStartupCheck()
		if !allValid {
			fmt.Fprintf(out, "[SI-7 INTEGRITY] Startup integrity check detected issues:\n")
			for _, r := range results {
				if r.Valid || r.Error == "" {
					continue
				}
				if isMissingBaseline(r.Error) {
					continue
				}
				// FAIL-OPEN-EXEMPT: SI-7 startup integrity reports and CONTINUES, by
				// design -- see the comment on this block. This runs before EVERY
				// command, so recording a verdict here would make `rigrun --help` on a
				// machine with a stale baseline exit non-zero, and that noise would get
				// the whole gate switched off. The honest reading: this fail-open is a
				// real weakness -- a modified binary prints one line and proceeds into
				// every command -- but it is a POLICY decision, recorded as such in
				// docs/compliance/CLAIMS-EVIDENCE.md item 10, not an omission of the P0-50 shape.
				// Revisiting it is a separate decision from wiring the gate.
				fmt.Fprintf(out, "  [FAIL] %s: %s\n", r.Path, r.Error)
			}
			fmt.Fprintf(out, "[SI-7 INTEGRITY] Continuing startup. Run 'rigrun verify' for details.\n")
		}
		security.AuditLogEvent("STARTUP", "INTEGRITY_CHECK", map[string]string{
			"passed": fmt.Sprintf("%t", allValid),
		})
	}

	// SC-28: cache encryption.
	if !cfg.Security.EncryptCache {
		fmt.Fprintf(out, "\n*** SECURITY WARNING (IL5 SC-28 VIOLATION) ***\n")
		fmt.Fprintf(out, "Cache encryption is DISABLED. Cached data will be stored in plaintext.\n")
		fmt.Fprintf(out, "This violates IL5 compliance requirements for data-at-rest protection.\n\n")
		fmt.Fprintf(out, "To enable cache encryption:\n")
		fmt.Fprintf(out, "  1. Run: rigrun encrypt init\n")
		fmt.Fprintf(out, "  2. Run: rigrun encrypt cache\n")
		fmt.Fprintf(out, "  3. Or set security.encrypt_cache = true in config\n\n")
		security.AuditLogEvent("STARTUP", "CACHE_ENCRYPTION_DISABLED", map[string]string{
			"compliance_impact": "IL5_SC-28_VIOLATION",
			"severity":          "HIGH",
		})
	}

	// SC-7: offline mode. Set before any client is built so that nothing can
	// construct a cloud transport in the window before the flag lands.
	if args.NoNetwork || cfg.Routing.OfflineMode {
		offline.SetOfflineMode(true)
		fmt.Fprintf(out, "[OFFLINE MODE] IL5 SC-7: Network restricted to localhost only\n")
	}
	if err := offline.ValidateOllamaURL(cfg.Local.OllamaURL); err != nil {
		fmt.Fprintf(out, "Error: %v\n", err)
		return 1
	}

	// AC-8: system use notification.
	//
	// The retired full-screen UI presented the banner and took the
	// acknowledgement inline, and losing that would have turned every first
	// run into a refusal. So: ask when there is a human to ask, refuse when
	// there is not.
	//
	// That second half is the important one. A scripted or CI invocation has
	// nobody at the keyboard, and a gate that proceeds because it could not
	// ask is not a gate -- it is a comment. Refusing is also the only answer
	// that stays true when this binary is run from a cron job.
	//
	// promptForConsent is nil in tests; the field exists so the refusal branch
	// is reachable without a TTY.
	if ok, reason := CheckConsentRequired(); !ok {
		accepted := false
		if consentPrompter != nil && canPrompt() {
			if consentPrompter() {
				security.AuditLogEvent("STARTUP", "CONSENT_ACCEPTED", nil)
				accepted = true
			} else {
				reason = "Consent declined."
			}
		}
		if !accepted {
			fmt.Fprintf(out, "\n*** IL5 AC-8: CONSENT REQUIRED ***\n")
			fmt.Fprintf(out, "%s\n", reason)
			fmt.Fprintf(out, "Accept with 'rigrun consent accept'; review the banner with 'rigrun consent show'.\n\n")
			security.AuditLogEvent("STARTUP", "CONSENT_BLOCKED", map[string]string{
				"reason": reason,
			})
			return 1
		}
	}

	// AC-9: previous logon notification.
	//
	// The full-screen UI drew this as a dismissable banner once per session.
	// Here it is a line on stderr, and it applies ONLY to the commands that
	// open a session -- `rigrun chat` and a bare `rigrun`.
	//
	// Not every invocation, deliberately. `rigrun status` is not a logon, and
	// treating it as one has two costs that compound: the notification becomes
	// noise nobody reads, and the login history fills with entries that make
	// "your last logon" mean "the last time you ran any command", which is not
	// what AC-9 asks for and is not what an auditor reading the history will
	// assume it means.
	//
	// Skipped for --quiet and --json so machine-readable output stays so.
	if isSessionCommand(cmd) && !args.Quiet && !args.JSON {
		reportPreviousLogon(out)
	}

	return 0
}

// isSessionCommand reports whether cmd opens an interactive session, and is
// therefore a logon for AC-9 purposes.
func isSessionCommand(cmd Command) bool {
	return cmd == CmdTUI || cmd == CmdChat
}

// isMissingBaseline reports whether an SI-7 result error means "never
// baselined" rather than "changed since baseline".
func isMissingBaseline(errText string) bool {
	return strings.Contains(errText, "no checksum record") ||
		strings.Contains(errText, "no baseline")
}

// reportPreviousLogon records this invocation in the AC-9 login history and
// prints the previous one.
//
// Recording is the load-bearing half: GetPreviousLogin has nothing to return
// unless something wrote the last one, and until P3-6 the only writer in this
// binary was the full-screen UI's startup path.
func reportPreviousLogon(out io.Writer) {
	dataDir, err := config.ConfigDir()
	if err != nil {
		return
	}
	history, err := security.NewLoginHistory(dataDir)
	if err != nil || history == nil {
		// Non-fatal. A machine that cannot persist login history still gets to
		// run the command; it just does not get the notification.
		return
	}

	userID := getCurrentUserID()

	// Record BEFORE querying, not after. GetPreviousLogin returns the
	// second-most-recent success on purpose -- "the one before the one you are
	// doing now" -- so it reports nothing at all unless this invocation is
	// already in the history. Same for the failed-attempt count, which counts
	// between the two most recent successes.
	_ = history.RecordLogin(security.LoginRecord{
		UserID:     userID,
		LoginTime:  time.Now(),
		Source:     "cli",
		AuthMethod: "local",
		Success:    true,
	})

	prev, _ := history.GetPreviousLogin(userID)
	failed, _ := history.GetFailedAttemptsSinceLastLogin(userID)

	if prev != nil {
		fmt.Fprintf(out, "[AC-9] Last logon: %s (%s)\n",
			prev.LoginTime.Format("2006-01-02 15:04:05 MST"), prev.Source)
	}
	if failed > 0 {
		fmt.Fprintf(out, "[AC-9] %d unsuccessful logon attempt(s) since your last successful logon.\n", failed)
	}
}

// RunPreflightOrExit is the main() convenience wrapper.
func RunPreflightOrExit(cmd Command, args Args) {
	if code := Preflight(cmd, args, os.Stderr); code != 0 {
		os.Exit(code)
	}
}
