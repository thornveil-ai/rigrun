// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import "time"

// QAPass is the interface review of the project a build changed.
//
// FINISH.md P4-1. The pass itself already worked and already ran from the app;
// what it did not do was happen. Somebody had to think of it, find the button,
// and remember which project to point it at — which means the one check that
// looks at the thing a user actually touches ran least often of any gate in the
// system. A build that changes a screen and never looks at the screen has
// checked the half a compiler can see.
//
// So it runs at the end of every build against a project that has a QA pass,
// and the result lands here, on the build record, next to the suite and the
// acceptance check.
//
// The state machine matters more than it looks. A build that ends with no `qa`
// field at all reads as "fine" to every human and every renderer, and that is
// the failure this codebase keeps producing in other forms — so the field is
// written the moment the build finishes, saying `pending`, and is never absent
// while something is still owed. `Ran` is the same idea as SuiteState.Ran and
// Acceptance.Ran: false means nobody looked, which is unknown and is not green.
type QAPass struct {
	// State is pending | running | ran | skipped | failed.
	//
	//   pending  — queued, nothing has happened yet
	//   running  — the pass is executing now
	//   ran      — it completed and produced a report
	//   skipped  — it could not run, and Skipped says why. NOT a clean result.
	//   failed   — a step of the pass failed; Skipped names the step.
	State string `json:"state"`
	// Ran is true only when the whole pass completed and wrote a report.
	// Anything else is unknown. A caller that treats !Ran as "no problems
	// found" has made the mistake this whole field exists to prevent.
	Ran bool `json:"ran"`
	// Skipped says why, whenever Ran is false. Always populated in that case:
	// silence here would be indistinguishable from success.
	Skipped string `json:"skipped,omitempty"`
	// RunID is the QA run this came from, so its per-phase output stays
	// reachable at /v1/qa/runs/{id} instead of being flattened into a string.
	RunID string `json:"run_id,omitempty"`
	// Report is the finished markdown, attached to the build.
	Report string `json:"report,omitempty"`
	// Phases is a one-line summary per step, so a failure says which step.
	Phases    []QAPhaseResult `json:"phases,omitempty"`
	StartedAt time.Time       `json:"started_at"`
	EndedAt   time.Time       `json:"ended_at"`
}

// QAPhaseResult is one step of the pass as recorded on the build.
type QAPhaseResult struct {
	Name     string `json:"name"`
	Explains string `json:"explains,omitempty"`
	OK       bool   `json:"ok"`
	Done     bool   `json:"done"`
	// Output is the tail of the step's output — where the answer is when a step
	// fails, and omitted when it did not.
	Output string `json:"output,omitempty"`
}
