// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Command rigrun is the terminal client for RigRun: a one-shot question
// (`rigrun ask`), an interactive chat (`rigrun chat`), and the NIST 800-53
// administration surface (`rigrun audit`, `verify`, `consent`, `classify`,
// `crypto`, `backup`, `conmon`, `lockout`, `boundary`, `sectest`,
// `maintenance`, `doctor`, and the rest).
//
// P3-6 -- WHAT THIS BINARY NO LONGER IS.
//
// It used to also be a full-screen Bubble Tea application, and that
// application is retired. It had drifted ten weeks behind the server, and the
// drift was not cosmetic: it advertised Write, Edit and Bash to the model and
// then refused all three at the executor with "permission denied", because it
// called SetAutoApproveLevel and never SetPermissionCallback. A complete
// 343-line approval modal sat in internal/ui/components with zero callers
// anywhere in the module. That defect existed twice, because there were two
// parallel Bubble Tea chat models -- one here in main.go, one in
// internal/ui/chat -- each with its own executor, streaming path and message
// types. Its plan-execution seam (SetPlanExecutor) had zero callers and its
// PlanExecuteMsg was never emitted.
//
// So the thing that distinguished the full-screen UI from `rigrun chat` was
// agentic tool use, and agentic tool use was the part that did not work. Two
// commits in twelve weeks were not going to close that, and closing it would
// have meant building the same approval flow twice into a client nobody was
// maintaining. The terminal client survives as `rigrun ask` and `rigrun chat`,
// which are real, tested, and share the code the compliance subcommands need
// anyway. Rich chat lives in the desktop app.
//
// The IL5 startup controls the full-screen UI used to run on its own way in --
// SI-7 integrity, SC-28 cache encryption, SC-7 offline mode, AC-8 consent,
// AC-9 previous logon -- moved to cli.Preflight and now run for EVERY command,
// which is more coverage than they had, not less.
package main

import (
	"fmt"
	"os"

	"github.com/thornveil-ai/rigrun/internal/auditid"
	"github.com/thornveil-ai/rigrun/internal/cli"
)

// Version information (set at build time)
var (
	Version   = "0.3.0"
	GitCommit = "unknown"
	BuildDate = "unknown"
)

func init() {
	// Sync version info with cli package
	cli.Version = Version
	cli.GitCommit = GitCommit
	cli.BuildDate = BuildDate
}

func main() {
	// AU-3: name the human this process is acting for, before anything can
	// write an audit record.
	//
	// This binary is the CLI: one process, one person at one terminal, no
	// login. The authenticated principal is therefore the operating system
	// account that started it, and because there is only ever one of them, the
	// process-wide setter behind AttachProcessOwner is the right shape here --
	// it back-fills the identity onto every audit event this binary emits,
	// including the ~100 call sites down inside internal/security and
	// internal/cli that no HTTP request ever reaches.
	//
	// The server binary (cmd/serve) deliberately does NOT do this. See the
	// package comment in internal/auditid: on a process serving several users
	// at once, a process-wide identity attributes one person's actions to
	// another, which is worse than recording none.
	auditid.AttachProcessOwner()

	// Parse CLI arguments
	cmd, args := cli.Parse()

	// Commands that must work on a machine the startup controls would refuse,
	// because they are how you fix it. `consent` is the remedy AC-8 points at,
	// `verify` is the remedy SI-7 points at, `setup` and `config` are how a
	// fresh install becomes compliant at all, `doctor` is the diagnostic, and
	// `help`/`version` must never be gated by anything.
	switch cmd {
	case cli.CmdConsent, cli.CmdVerify, cli.CmdSetup, cli.CmdConfig,
		cli.CmdHelp, cli.CmdVersion, cli.CmdDoctor:
		// no preflight
	default:
		cli.RunPreflightOrExit(cmd, args)
	}

	// Route to appropriate handler
	switch cmd {
	case cli.CmdTUI:
		runDefault(args)
	case cli.CmdAsk:
		cli.HandleAsk(args)
	case cli.CmdChat:
		cli.HandleChat(args)
	case cli.CmdStatus:
		exitOnError(cli.HandleStatus(args))
	case cli.CmdConfig:
		exitOnError(cli.HandleConfig(args))
	case cli.CmdSetup:
		exitOnError(cli.HandleSetup(args))
	case cli.CmdCache:
		exitOnError(cli.HandleCache(args))
	case cli.CmdSession:
		exitOnError(cli.HandleSession(args))
	case cli.CmdAudit:
		exitOnError(cli.HandleAudit(args))
	case cli.CmdVerify:
		exitOnError(cli.HandleVerify(args))
	case cli.CmdDoctor:
		exitOnError(cli.HandleDoctor(args))
	case cli.CmdClassify:
		exitOnError(cli.HandleClassify(args))
	case cli.CmdConsent:
		exitOnError(cli.HandleConsent(args))
	case cli.CmdTest:
		exitOnError(cli.HandleTest(args))
	case cli.CmdEncrypt:
		exitOnError(cli.HandleEncrypt(args))
	case cli.CmdCrypto:
		exitOnError(cli.HandleCrypto(args))
	case cli.CmdBackup:
		exitOnError(cli.HandleBackup(args))
	case cli.CmdIncident:
		exitOnError(cli.HandleIncident(args))
	case cli.CmdData:
		exitOnError(cli.HandleData(args))
	case cli.CmdConmon:
		exitOnError(cli.HandleConmon(args))
	case cli.CmdLockout:
		exitOnError(cli.HandleLockout(args))
	case cli.CmdAuth:
		exitOnError(cli.HandleAuth(args))
	case cli.CmdRBAC:
		exitOnError(cli.HandleRBAC(args))
	case cli.CmdBoundary:
		exitOnError(cli.HandleBoundary(args))
	case cli.CmdVuln:
		exitOnError(cli.HandleVuln(args))
	case cli.CmdTraining:
		exitOnError(cli.HandleTraining(args))
	case cli.CmdTransport:
		exitOnError(cli.HandleTransport(args))
	case cli.CmdSecTest:
		exitOnError(cli.HandleSecTest(args))
	case cli.CmdConfigMgmt:
		exitOnError(cli.HandleConfigMgmt(args))
	case cli.CmdMaintenance:
		exitOnError(cli.HandleMaintenance(args))
	case cli.CmdIntel:
		exitOnError(cli.HandleIntel(args))
	case cli.CmdVersion:
		cli.HandleVersionWithJSON(args)
	case cli.CmdHelp:
		cli.HandleHelp()
	case cli.CmdUnknown:
		// P3-196. Parse() has classified this word as one the CLI does not
		// recognise; without this arm it fell into `default:` below, which
		// called runDefault, which opened a chat session and exited 0. That is
		// how `rigrun serve` — a command that has never existed — appeared to
		// work, and stayed in INSTALL.md for months: nothing could tell it was
		// wrong, because it did something.
		exitOnError(cli.HandleUnknown(args))
	default:
		// Every Command constant is routed above, so reaching here means one
		// was ADDED without a case. That is the same omission P3-196 is about,
		// and starting a chat for it would hide it exactly as it hid `serve`:
		// the command would appear to work. Refuse instead, and name the value.
		exitOnError(fmt.Errorf(
			"internal: command %d has no dispatch case in main.go — "+
				"add one rather than letting it fall through to the chat session", cmd))
	}
}

// exitOnError reports a handler's error and fails the process.
//
// P0-47: EVERY error-returning handler in the switch above must go through
// here. Five did not -- status, config, setup, cache and doctor were called as
// bare statements, so their errors were computed and discarded. `rigrun doctor`
// was the visible casualty: it built the string "N health check(s) failed",
// returned it, and exited 0 regardless, because nobody read the answer.
// internal/cli.TestEveryCommandDispatchChecksItsError now asserts this
// structurally, since the defect is an omission and an omission is what a
// behavioural test cannot see.
//
// P0-50 ADDS THE SECOND HALF. Checking the handler's error is only worth
// something if the handler returns one. Nineteen of them did not: they printed
// "[FAIL]", "NON-COMPLIANT", "Security tests FAILED" or "[CRITICAL]" and then
// `return nil`, and `rigrun vulnscan` exited 0 with CRITICAL vulnerabilities on
// the screen. So a nil error is no longer taken at face value -- it is checked
// against the verdict ledger in internal/cli/verdict.go, which every failure
// verdict in that package now passes through. A command that printed a failure
// and forgot to say so still fails the process, and a command added next month
// inherits that without anyone having to remember to wire it.
//
// P0-50 ALSO WIRES THE EXIT CODES. This used to hardcode os.Exit(1), which made
// all eight categorised codes in internal/cli/errors.go unreachable while the
// documentation described them as distinguishable. They are reachable now:
// GetExitCode maps a compliance check that ran and failed to 6
// (ExitSecurityError), a bad argument to 2, a missing resource to 7, and
// anything uncategorised to 1. The alternative was to delete the categories and
// the prose describing them; both are honest, and this one is chosen because a
// CI job that can tell "you typed it wrong" from "your audit chain is broken"
// is exactly the caller these commands exist for. It is a behavioural change
// for anyone scripting the CLI, which is affordable precisely once -- before
// the CLI is public.
func exitOnError(err error) {
	if err == nil {
		// The handler said nothing went wrong. Ask the output whether it agrees.
		err = cli.PrintedFailureVerdict()
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "Error: %v\n", err)
		os.Exit(cli.GetExitCode(err))
	}
}

// runDefault handles a bare `rigrun` with no recognised subcommand.
//
// It starts the interactive chat. That is what a bare `rigrun` did before
// P3-6, and it is what it does now -- the difference is the shape of the chat,
// not whether you get one. The one-line notice is there because somebody who
// typed `rigrun` expecting an alternate-screen UI deserves to be told where it
// went rather than left wondering whether their terminal is broken.
func runDefault(args cli.Args) {
	// P3-196: the typo-suggestion block that used to stand here has moved into
	// cli.HandleUnknown, and moving it rather than copying it is the point. It
	// only refused when SuggestCommand found a match within two edits, so
	// `rigrun serve` — nothing in the command list is that close to "serve" —
	// walked straight past it into the chat below and exited 0. A mistyped
	// command no longer reaches this function at all: Parse returns CmdUnknown
	// and the dispatch refuses it.
	if !args.Quiet && !args.JSON {
		fmt.Fprintf(os.Stderr,
			"The full-screen terminal UI was retired; this is 'rigrun chat'. "+
				"Run 'rigrun help' for the full command list, or use the RigRun desktop app for rich chat.\n")
	}

	cli.HandleChat(args)
}
