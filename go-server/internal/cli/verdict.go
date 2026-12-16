// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// verdict.go - P0-50. One place where "this command failed" becomes true.
//
// THE DEFECT THIS EXISTS TO CLOSE. Nineteen CLI commands printed a compliance
// verdict -- "[FAIL]", "NON-COMPLIANT", "FIPS Compliance: Non-Compliant",
// "Security tests FAILED", "[CRITICAL]" audit storage at 94% -- and then
// returned nil, so the process exited 0. One of them was `rigrun vulnscan`,
// which exited 0 with CRITICAL vulnerabilities on the screen. Every one is a
// command a CI pipeline or an assessor would wire up and trust, and every one
// of them lied to it.
//
// WHY A LEDGER RATHER THAN NINETEEN FIXES. Fixing nineteen handlers by hand
// produces a twentieth: the defect is an OMISSION, and the omission is
// invisible in review precisely because the handler LOOKS right -- it computes
// the verdict correctly and prints it correctly. What was missing was the last
// link, and nothing in the shape of the code made that link mandatory.
//
// So the verdict is recorded at the moment it is PRODUCED, in the same
// expression that produces the text a human reads, and main.go's exitOnError
// consults the ledger for every dispatched command. A handler no longer has to
// remember to return an error: if it produced a failure verdict and returned
// nil, the process still exits non-zero. The wiring is not per-command, which
// is what "enforced structurally" in the acceptance criterion has to mean.
//
// THE THREE WAYS IN, and when to use which:
//
//   - FailBadge   -- the verdict is a marker in a rendered row or field, e.g.
//     status = FailBadge(redStyle.Render, "[FAIL]").
//   - FailPrintln / FailPrintf
//     -- the whole printed line IS the verdict, e.g.
//     FailPrintln(red.Render("Some integrity checks FAILED")).
//   - RecordFailure
//     -- the verdict is not a string at all: a count, a boolean, a
//     JSON field. This is the one --json paths need, and it is
//     why `vulnscan --json` now fails on CRITICAL findings even
//     though it never prints the word FAIL.
//
// WHAT KEEPS IT HONEST. verdict_gate_test.go parses this package and fails if a
// failure-verdict marker string is produced anywhere except through these
// helpers, unless the site carries a FAIL-OPEN-EXEMPT comment stating why. The
// exemptions are real and deliberate -- preflight.go's SI-7 check and
// intel_cmd.go's per-module failures are fail-open BY DESIGN -- and they are
// registered with their reasoning inline rather than left as silent omissions
// of the same shape as the bug.
//
// WHAT IT CANNOT DO, stated so nobody over-trusts it: it recognises failure by
// the vocabulary this CLI actually uses. A command that invents a new way to
// say "broken" -- "verdict: unsound" -- prints a failure this file has never
// heard of, and the gate stays quiet. The marker list is the boundary of the
// guarantee, not a proof about all future wording.

package cli

import (
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

// FailureVerdictMarker is one entry in this CLI's failure vocabulary.
type FailureVerdictMarker struct {
	Text          string
	CaseSensitive bool
}

// FailureVerdictMarkers are the strings this CLI uses to tell a human that a
// check failed. They are the vocabulary the structural gate enforces and the
// vocabulary the helpers below record.
//
// CaseSensitive matters. "NON-COMPLIANT" is matched case-insensitively because
// the CLI spells it four different ways ("NON-COMPLIANT", "Non-Compliant",
// "Non-compliant", "non-compliant"). "FAILED", "[FAIL]" and "[CRITICAL]" are
// matched case-sensitively because their lowercase forms are ordinary English
// -- "failed to open file" is an error message, not a compliance verdict, and a
// gate that could not tell those apart would be switched off within a week.
var FailureVerdictMarkers = []FailureVerdictMarker{
	{Text: "[FAIL]", CaseSensitive: true},
	{Text: "[CRITICAL]", CaseSensitive: true},
	{Text: "FAILED", CaseSensitive: true},
	{Text: "NON-COMPLIANT", CaseSensitive: false},
}

// ContainsFailureVerdictMarker reports whether s contains any marker.
func ContainsFailureVerdictMarker(s string) bool {
	for _, m := range FailureVerdictMarkers {
		if m.CaseSensitive {
			if strings.Contains(s, m.Text) {
				return true
			}
			continue
		}
		if strings.Contains(strings.ToUpper(s), strings.ToUpper(m.Text)) {
			return true
		}
	}
	return false
}

// maxRecordedFindings bounds the ledger. `verify checksum` over a large
// baseline can produce hundreds of [FAIL] rows, and the error message only ever
// shows the first; the count stays exact.
const maxRecordedFindings = 32

var (
	verdictMu       sync.Mutex
	verdictCount    int
	verdictFindings []string
)

// RecordFailure records that this command has produced a failure verdict.
//
// Use it where the verdict is not a marker string: a non-zero CRITICAL count, a
// "compliant": false JSON field, a boolean the handler is about to branch on.
// Called BEFORE the human/--json fork, one call covers both output modes, which
// is how `vulnscan --json` and `crypto verify --json` stopped exiting 0.
func RecordFailure(check, finding string) {
	text := check
	if finding != "" {
		text = check + ": " + finding
	}
	record(text)
}

// FailBadge records a failure verdict and returns the marker to print.
//
// render is normally a lipgloss Style.Render, and may be nil for unstyled
// output. The recording happens where the badge is BUILT, which is deliberate:
// several of these badges are built into a variable and printed a dozen lines
// later, so a rule that fired on printing would have to trace the variable. A
// badge that is built and then not printed records a failure nobody saw --
// fail-closed, and it does not happen in this package.
func FailBadge(render func(...string) string, marker string) string {
	record(marker + callerSuffix(2))
	if render == nil {
		return marker
	}
	return render(marker)
}

// FailPrintln prints a line that IS a failure verdict, and records it.
func FailPrintln(a ...any) {
	record(stripANSI(strings.TrimSpace(fmt.Sprint(a...))) + callerSuffix(2))
	fmt.Println(a...)
}

// FailPrintf prints a failure verdict line, and records it.
func FailPrintf(format string, a ...any) {
	record(stripANSI(strings.TrimSpace(fmt.Sprintf(format, a...))) + callerSuffix(2))
	fmt.Printf(format, a...)
}

func record(text string) {
	verdictMu.Lock()
	defer verdictMu.Unlock()
	verdictCount++
	if len(verdictFindings) < maxRecordedFindings {
		verdictFindings = append(verdictFindings, text)
	}
}

// PrintedFailureVerdict returns a non-nil error if this process produced a
// failure verdict, and nil otherwise.
//
// main.go's exitOnError calls it for every dispatched command whose handler
// returned nil. That is the whole gate: the handler no longer has to remember.
func PrintedFailureVerdict() error {
	verdictMu.Lock()
	defer verdictMu.Unlock()
	if verdictCount == 0 {
		return nil
	}
	findings := append([]string(nil), verdictFindings...)
	if verdictCount > len(findings) {
		findings = append(findings, fmt.Sprintf("(%d further finding(s) not recorded)",
			verdictCount-len(findings)))
	}
	return &VerificationFailedError{
		Check:    "this command reported a failure",
		Findings: findings,
	}
}

// FailureVerdictCount reports how many failure verdicts this process produced.
func FailureVerdictCount() int {
	verdictMu.Lock()
	defer verdictMu.Unlock()
	return verdictCount
}

// ResetFailureVerdicts clears the ledger. For tests: the CLI runs one command
// per process, so nothing in production needs it.
func ResetFailureVerdicts() {
	verdictMu.Lock()
	defer verdictMu.Unlock()
	verdictCount = 0
	verdictFindings = nil
}

// callerSuffix returns " (file.go:line)" for the recorded finding, so the error
// a pipeline sees names the line that produced the verdict instead of merely
// asserting that one existed.
func callerSuffix(skip int) string {
	_, file, line, ok := runtime.Caller(skip)
	if !ok {
		return ""
	}
	return fmt.Sprintf(" (%s:%d)", filepath.Base(file), line)
}

// stripANSI removes the escape sequences lipgloss adds, so a recorded finding
// is readable in a log file that has no terminal.
func stripANSI(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == 0x1b {
			for i < len(s) && s[i] != 'm' {
				i++
			}
			continue
		}
		b.WriteByte(s[i])
	}
	return b.String()
}
