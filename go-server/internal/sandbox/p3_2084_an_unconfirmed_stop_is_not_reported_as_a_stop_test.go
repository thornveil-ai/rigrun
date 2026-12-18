// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"bytes"
	"log"
	"strings"
	"sync"
	"testing"
	"time"
)

// FINISH.md P3-2084 -- ONE MECHANISM CLOSED THE LEAK AND LEFT THE REPORT THAT
// HID IT STANDING.
//
// [[P0-2080]]'s sweep closed the LEAK: an OwnerSelf container this process
// created that this process's map no longer holds is reaped on the next
// Pool.tick, proven by TestP3_1700_AContainerThisServerForgotIsReaped and its
// inverse. It did not close the REPORT. `stopSandboxLocked` wrote
//
//	SANDBOX_STOP_NO_ANSWER | ... | this container is UNACCOUNTED FOR
//	SANDBOX_STOPPED        | ...
//
// one after the other, for the same container, in the same call. The two facts
// were separable -- and the SUMMARY line, the one a reader greps for to find
// the end of a sandbox's life, asserted a stop nobody had observed.
//
// This file pins the distinction in both directions, because the one-armed
// version is satisfiable by never printing SANDBOX_STOPPED at all:
//
//   - unconfirmed -> SANDBOX_FORGOTTEN, and NOT SANDBOX_STOPPED. Engine-free:
//     a bogus container id makes `docker rm -f` fail on any box, with or
//     without a reachable engine.
//   - confirmed   -> SANDBOX_STOPPED, and NOT SANDBOX_FORGOTTEN. Needs a real
//     container, so it reports COULD NOT CHECK rather than passing when no
//     engine answers.
//
// WHAT THIS DOES NOT CLOSE, named rather than left to be found: the container
// is still removed by the sweep up to 30 s later rather than at the moment of
// the failed stop, and only while a pool exists and the engine is reachable.
// The row's other half. This file is about what the log SAYS.

// captureLog redirects the standard logger for the duration of fn and returns
// what was written.
//
// Serialised across tests in this file: the standard logger is process-global,
// so two of these running at once would each read the other's lines. No
// t.Parallel() anywhere in this file, for the same reason.
var captureLogMu sync.Mutex

func captureLog(t *testing.T, fn func()) string {
	t.Helper()
	captureLogMu.Lock()
	defer captureLogMu.Unlock()

	var buf bytes.Buffer
	prevOut := log.Writer()
	prevFlags := log.Flags()
	log.SetOutput(&buf)
	log.SetFlags(0)
	defer func() {
		log.SetOutput(prevOut)
		log.SetFlags(prevFlags)
	}()

	fn()
	return buf.String()
}

func TestP3_2084_AnUnconfirmedStopIsNotReportedAsAStop(t *testing.T) {
	m := NewManager(DefaultManagerConfig())
	t.Cleanup(m.Cleanup)

	const id = "sb-p3-2084-unconfirmed"
	m.mu.Lock()
	m.sandboxes[id] = &Sandbox{
		ID:          id,
		ContainerID: "0000000000000000000000000000000000000000000000000000000000000000",
		Status:      StatusReady,
		CreatedAt:   time.Now(),
	}
	m.mu.Unlock()

	// HOW THE UNCONFIRMED STATE IS REACHED, and the first attempt at this
	// fixture was wrong in a way worth recording: a bogus container id does
	// NOT produce it. Measured on this box --
	//
	//	docker rm -f 0000...0000  ->  "No such container", EXIT 0
	//
	// `--force` makes a missing container a success by design, so the fixture
	// took the CONFIRMED branch and the arm failed for a reason that had
	// nothing to do with the product. (It also means the "already gone" shrug
	// stopSandboxLocked's comment describes is unreachable by that route.)
	//
	// Removing the CLI from PATH is the state the product cannot distinguish
	// from any other failed removal, and it is the honest one: `cmd.Run()`
	// returns an error, nothing observed the container stop, and the map entry
	// is dropped anyway. t.Setenv restores PATH at the end of the test.
	t.Setenv("PATH", "")

	out := captureLog(t, func() {
		if err := m.StopSandbox(id); err != nil {
			t.Fatalf("StopSandbox returned %v; the map entry is dropped either way and this "+
				"test is about what gets logged, so an error here means the fixture is wrong", err)
		}
	})

	if strings.Contains(out, "SANDBOX_STOPPED") {
		t.Errorf("an UNCONFIRMED stop was summarised as SANDBOX_STOPPED.\n"+
			"P3-2084: `docker rm -f` did not succeed, so nothing observed this container stop. "+
			"The line directly above it says UNACCOUNTED FOR or reports the engine's error; a "+
			"summary asserting a stop contradicts it, and the summary is the line a reader "+
			"greps for.\n--- log ---\n%s", out)
	}
	if !strings.Contains(out, "SANDBOX_FORGOTTEN") {
		t.Errorf("an unconfirmed stop logged no summary naming the state it actually left.\n"+
			"P3-2084: dropping the map entry without a confirmed removal is a real state and it "+
			"has a name -- the sweep owns the container from here. Silence is not an improvement "+
			"on a false claim.\n--- log ---\n%s", out)
	}
}

func TestP3_2084_AConfirmedStopIsStillReportedAsAStop(t *testing.T) {
	// The inverse arm, and it is not decorative: without it, `confirmed` could
	// be hardcoded false -- or the SANDBOX_STOPPED line deleted outright -- and
	// the test above would still pass while the product had lost the ability to
	// report a successful stop at all.
	m := reapTestManager(t)
	defer m.Cleanup()
	sb := createForReap(t, m)

	out := captureLog(t, func() {
		if err := m.StopSandbox(sb.ID); err != nil {
			t.Fatalf("COULD NOT CHECK (exit 2): StopSandbox on a real container returned %v", err)
		}
	})

	if strings.Contains(out, "SANDBOX_STOP_NO_ANSWER") || strings.Contains(out, "SANDBOX_STOP_WARN") {
		t.Skipf("COULD NOT CHECK (exit 2): the engine did not cleanly remove the container, so "+
			"this run measured the unconfirmed path rather than the confirmed one.\n--- log ---\n%s", out)
	}
	if !strings.Contains(out, "SANDBOX_STOPPED") {
		t.Errorf("a CONFIRMED stop was not summarised as SANDBOX_STOPPED.\n"+
			"P3-2084 asked for the unconfirmed case to stop claiming a stop; it did not ask for "+
			"the confirmed case to stop reporting one.\n--- log ---\n%s", out)
	}
	if strings.Contains(out, "SANDBOX_FORGOTTEN") {
		t.Errorf("a confirmed stop was reported as FORGOTTEN.\n"+
			"That is the opposite error and it is just as misleading: the container IS gone and "+
			"the sweep has nothing to own.\n--- log ---\n%s", out)
	}
}
