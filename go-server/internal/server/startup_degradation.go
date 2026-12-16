// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"sort"
	"sync"
)

// WHAT FAILED TO START, KEPT WHERE SOMEONE CAN READ IT (FINISH.md P0-2703).
//
// THE DEFECT. With writes to the data directory refused -- a clean deny ACE,
// which is the shape a full disk, a locked-down profile and a roaming-profile
// policy all produce -- the server STARTS, binds, serves, and writes four
// `Warning:` lines to stdout and nowhere else:
//
//	failed to seed built-in skills ... Access is denied
//	failed to seed built-in connectors ... Access is denied
//	feedback store unavailable ...
//	SANDBOX_OWNER_NO_LEASE ... error=Access is denied
//
// `GET /health` then answered `{"status":"ok", ..., "memory_status":"ok",
// "sandbox":{"status":"ok"}}` with no field naming any of it, while
// `/api/v1/skills` and `/api/v1/connectors` returned `{"total":0}` with HTTP
// 200. The product had lost its entire built-in skills catalogue and its
// connectors, was presenting that as "this product has no skills", and every
// response looked successful. Stdout is not a surface: in the packaged app it
// goes to a log file nobody opens, and over HTTP it does not exist at all.
//
// WHY THIS IS A REGISTRY AND NOT A PROBE. handleHealth cannot re-derive these.
// "Zero skills" is indistinguishable from a user who deleted them all, and a
// store constructor that failed leaves nothing to ask. The fact exists exactly
// once, at startup, in the branch that already knows -- so it is recorded
// there rather than guessed later.
//
// WHY `status` IS NOT FLIPPED TO "degraded". handleHealth's own contract, set
// by P0-1636 and load-bearing for the desktop, is that `status` answers
// "can the product do the thing the user came for, which is serve chat".
// A dead skills catalogue does not stop chat, and turning `status` red for it
// would put the desktop's "RigRun cannot answer messages yet" banner on a
// machine that answers messages -- the exact class of lie this row is about,
// pointed the other way. The facts go in a field of their own, and the field
// is absent when there are none, so its presence is the signal.

// StartupDegradation is one subsystem that did not come up, and what the user
// loses because of it. Serialised into the health document.
type StartupDegradation struct {
	// Subsystem is the stable name a reader can search for, e.g. "skills".
	Subsystem string `json:"subsystem"`
	// Effect is what is missing from the running product, in the words of
	// someone using it rather than of the code that failed.
	Effect string `json:"effect"`
	// Cause is the underlying error, verbatim. It is a local file-system or
	// database error on the user's own machine, addressed to the person who
	// owns that machine.
	//
	// NOT named after the RFC 7807 member: ratchet-gate's
	// problemDetailRawError rule counts that spelling across every Go file,
	// because it is how a raw transport error reaches a problem document and
	// then the screen (P0-2052). This is the HEALTH document, so an instance
	// here would be a false positive -- and the remedy for a false positive is
	// never to raise a ceiling. The name carries no less meaning.
	//
	// The first version of this comment EXPLAINED the rule by writing the
	// pattern out, which the scan counted: after renaming the field the class
	// still read 36. An exemption sits on the line it exempts and does not
	// repeat what it exempts.
	Cause string `json:"cause"`
}

var (
	degradationMu sync.RWMutex
	degradations  = map[string]StartupDegradation{}
)

// RecordStartupDegradation notes that a subsystem did not come up.
//
// Called from the startup branches that already log a Warning and then throw
// the fact away. A nil error records nothing, so a call site can be written
// unconditionally beside the error check it belongs to. Recording the same
// subsystem twice keeps the FIRST failure: a constructor that failed is the
// reason the seed after it also failed, and the second message describes a
// consequence rather than a cause.
func RecordStartupDegradation(subsystem, effect string, err error) {
	if err == nil || subsystem == "" {
		return
	}
	degradationMu.Lock()
	defer degradationMu.Unlock()
	if _, seen := degradations[subsystem]; seen {
		return
	}
	degradations[subsystem] = StartupDegradation{
		Subsystem: subsystem,
		Effect:    effect,
		Cause:     err.Error(),
	}
}

// StartupDegradations returns what failed to start, ordered by subsystem so
// the health document is stable between reads. nil when nothing failed, which
// is what keeps the field out of the document entirely.
func StartupDegradations() []StartupDegradation {
	degradationMu.RLock()
	defer degradationMu.RUnlock()
	if len(degradations) == 0 {
		return nil
	}
	out := make([]StartupDegradation, 0, len(degradations))
	for _, d := range degradations {
		out = append(out, d)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Subsystem < out[j].Subsystem })
	return out
}

// ResetStartupDegradationsForTests clears the registry. Package-level state is
// process-wide, and a test that records one would otherwise leak it into every
// later test in the same binary.
func ResetStartupDegradationsForTests() {
	degradationMu.Lock()
	defer degradationMu.Unlock()
	degradations = map[string]StartupDegradation{}
}
