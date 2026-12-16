// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// verdict_commands_test.go - P0-50, the third angle on the same invariant.
//
// verdict_gate_test.go asserts the SOURCE shape and vulnscan_exit_test.go
// asserts one command's real EXIT CODE. This one runs the whole compliance
// surface -- all nineteen commands from the P0-50 ledger row that can be run
// without a network or a prompt -- and asserts the invariant against whatever
// each of them actually prints on this machine:
//
//	if the output contains a failure verdict, the command must not report success.
//
// It is deliberately not a table of expected verdicts. Writing "boundary status
// must fail" would be asserting a fixture's compliance posture, which changes
// with the config, and the test would then be green on a machine where the
// command never printed a failure at all -- passing while proving nothing. So
// the assertion is conditional on the OUTPUT: whatever this machine's posture,
// the printed verdict and the exit status have to agree.
//
// That makes it the runtime counterpart of the source gate. The source gate
// catches a marker string that skips the ledger; this catches a command whose
// verdict reaches the screen through some path nobody thought about -- a helper
// in another file, a format string assembled at runtime -- and it needed no new
// per-command wiring to do so.

package cli

import (
	"io"
	"os"
	"strings"
	"testing"
)

// complianceCommand is one command to run and the handler to run it with.
type complianceCommand struct {
	name    string
	args    []string
	handler func(Args) error

	// exemptOutput marks a command whose output legitimately contains a marker
	// that is not a verdict about this installation. Both entries are the
	// listing case: a [FAIL] badge next to something that is BLOCKED, which is
	// the compliant state. They are still run -- a crash still fails the test --
	// but their output is not held to the invariant.
	exemptOutput string
}

// complianceCommands is the P0-50 ledger row, minus the ones that cannot run
// unattended: `transport verify` needs a TLS peer, `sectest run/static/deps/fuzz`
// shell out to Go tooling, and the `agreements`/`rules` pair is unreachable from
// Parse (verified: CmdAgreements and CmdRules are declared in cli.go and never
// dispatched in main.go). Everything else in the row is here.
var complianceCommands = []complianceCommand{
	{name: "verify all", args: []string{"all"}, handler: HandleVerify},
	{name: "verify binary", args: []string{"binary"}, handler: HandleVerify},
	{name: "verify config", args: []string{"config"}, handler: HandleVerify},
	{name: "verify audit", args: []string{"audit"}, handler: HandleVerify},
	{name: "verify checksum", args: []string{"checksum"}, handler: HandleVerify},
	{name: "audit capacity", args: []string{"capacity"}, handler: HandleAudit},
	{name: "crypto verify", args: []string{"verify"}, handler: HandleCrypto},
	{name: "configmgmt check", args: []string{"check"}, handler: HandleConfigMgmt},
	{name: "sectest report", args: []string{"report"}, handler: HandleSecTest},
	{name: "transport status", args: []string{"status"}, handler: HandleTransport},
	{
		name: "transport ciphers", args: []string{"ciphers"}, handler: HandleTransport,
		exemptOutput: "the [FAIL] badges list ciphers that are BLOCKED by SC-13 policy",
	},
	{name: "training status", args: []string{"status"}, handler: HandleTraining},
	{name: "training report", args: []string{"report"}, handler: HandleTraining},
	{name: "boundary status", args: []string{"status"}, handler: HandleBoundary},
	{
		name: "boundary policy", args: []string{"policy"}, handler: HandleBoundary,
		exemptOutput: "the [FAIL] badges list hosts that are BLOCKED by SC-7 policy",
	},
	{name: "auth status", args: []string{"status"}, handler: HandleAuth},
	{name: "lockout status", args: []string{"status"}, handler: HandleLockout},
	{name: "rbac status", args: []string{"status"}, handler: HandleRBAC},
	{name: "vuln scan", args: []string{"scan", "--config"}, handler: HandleVuln},
	{name: "vuln status", args: []string{"status"}, handler: HandleVuln},
}

// TestPrintedVerdictsAgreeWithTheExitStatus is the invariant, run for real.
func TestPrintedVerdictsAgreeWithTheExitStatus(t *testing.T) {
	// A config the RA-5 scanner has something to say about, so at least one of
	// these commands definitely produces a verdict and the run is not vacuous.
	writeScannedConfig(t, os.Getenv("HOME"), vulnerableConfig)
	freshScanner(t)

	sawAVerdict := false

	for _, cmd := range complianceCommands {
		t.Run(cmd.name, func(t *testing.T) {
			ResetFailureVerdicts()
			t.Cleanup(ResetFailureVerdicts)

			output, err := captureStdout(t, func() error {
				return cmd.handler(Args{Raw: cmd.args, Subcommand: cmd.args[0]})
			})

			printedFailure := ContainsFailureVerdictMarker(stripANSI(output))
			reportedFailure := err != nil || PrintedFailureVerdict() != nil

			if reportedFailure {
				sawAVerdict = true
			}
			if cmd.exemptOutput != "" {
				return
			}
			if printedFailure && !reportedFailure {
				t.Fatalf("`rigrun %s` printed a failure verdict and reported success, "+
					"so the process exits 0 over it (P0-50).\noutput:\n%s", cmd.name, output)
			}
		})
	}

	if !sawAVerdict {
		t.Fatal("not one of the nineteen commands produced a verdict on this machine, " +
			"so this run proves nothing. The fixture is meant to guarantee at least " +
			"the RA-5 scan fails.")
	}
}

// captureStdout runs fn with os.Stdout replaced by a pipe and returns what it
// wrote.
//
// The pipe is drained on a goroutine rather than read afterwards, because these
// commands print more than a pipe buffer holds and a handler blocked on a full
// pipe would hang the suite rather than fail it.
func captureStdout(t *testing.T, fn func() error) (string, error) {
	t.Helper()

	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("creating pipe: %v", err)
	}
	previous := os.Stdout
	os.Stdout = w

	done := make(chan string, 1)
	go func() {
		data, _ := io.ReadAll(r)
		done <- string(data)
	}()

	runErr := fn()

	os.Stdout = previous
	w.Close()
	out := <-done
	r.Close()

	return strings.TrimSpace(out), runErr
}
