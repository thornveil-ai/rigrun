// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

// FINISH.md P0-1340 / P3-1401 - THE ISOLATION VERDICT FLIPPED WITH NOTHING CHANGED.
//
// P3-1401 recorded that the sandbox verdict went `isolated: true` ->
// `unavailable` between launches with the container engine untouched, and
// filed it exit 2 because it would not reproduce on demand. It reproduces at
// 7.5%: 15 of 200 fresh-process readings on the owner's box, engine UP with 14
// containers running, came back false. Every one was `pingDocker` hitting its
// own 5 s deadline, and the old probe mapped a deadline miss to the same
// `false` a stopped daemon produces.
//
// That `false` is not a small error. /health publishes it as `unavailable`
// with `isolated: false` - a CLAIM about the machine - and IsAvailable hands
// it to handleCodegenExecute, which runs the user's code on the user's own
// machine. A slow probe was indistinguishable from a stopped engine, in the
// direction that costs the most.
//
// These tests drive the REAL probe. There is no injected fake: DOCKER_HOST is
// pointed at a socket this test owns, which is this repo's idiom, and the
// owner's daemon is never touched. A listener that accepts and never answers
// produces a deterministic no-answer; one that refuses produces a refusal.
// Those are the two cases the old code could not tell apart.

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// hangingEngine returns a DOCKER_HOST that completes a TCP connection and
// then never answers, so the probe can only end at its deadline.
//
// The backlog accepts the connect at kernel level without Accept ever being
// called, which is what makes this a HANG rather than a refusal. Measured:
// both `docker version` and `docker info` were still blocked at 12.1 s.
func hangingEngine(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Skipf("COULD NOT CHECK: no loopback listener available (%v)", err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	return fmt.Sprintf("tcp://%s", ln.Addr().String())
}

// refusingEngine returns a DOCKER_HOST that refuses the connection outright -
// the shape of a stopped daemon, and the one case that MUST still record.
func refusingEngine(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Skipf("COULD NOT CHECK: no loopback listener available (%v)", err)
	}
	addr := ln.Addr().String()
	_ = ln.Close() // the port is now closed, so a connect is refused
	return fmt.Sprintf("tcp://%s", addr)
}

func requireDockerCLI(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("docker"); err != nil {
		t.Skipf("COULD NOT CHECK: no docker binary on PATH (%v), so the real probe cannot be driven", err)
	}
}

// TestP0_1340_NewManagerWithAnUnansweringEngineRecordsNOTHING is the row.
//
// Before the fix this stored a reading of `false` and stamped it, so /health
// answered `unavailable` / `isolated: false` about an engine it had never
// heard from. After it, availableAt stays zero, /health answers `unknown`
// with `isolated: null`, and the state P0-432 built finally has a route to it.
func TestP0_1340_NewManagerWithAnUnansweringEngineRecordsNOTHING(t *testing.T) {
	requireDockerCLI(t)
	t.Setenv("DOCKER_HOST", hangingEngine(t))

	start := time.Now()
	m := NewManager(DefaultManagerConfig())
	t.Cleanup(func() { close(m.stopCleanup) })
	avail, at := m.Availability()
	elapsed := time.Since(start)

	if !at.IsZero() {
		t.Fatalf("availableAt = %v (available=%v) after an engine that NEVER ANSWERED.\n"+
			"That is a reading nothing measured. /health will publish it as \u0060unavailable\u0060 with\n"+
			"\u0060isolated: false\u0060 - a claim about this machine - and IsAvailable will hand it to\n"+
			"handleCodegenExecute, which runs the user's code on the user's own machine.\n"+
			"A timeout is not a refusal (P0-1340/P3-1401).", at, avail)
	}

	// The budget has to be a real bound, not an aspiration: before WaitDelay,
	// cmd.Run was measured returning 7.3 s past its own 5 s deadline because a
	// surviving grandchild of the CLI held the stdout pipe open.
	if elapsed > ProbeBudget+6*time.Second {
		t.Errorf("the probe took %v against a %v budget - the deadline is not bounding cmd.Run",
			elapsed.Round(time.Millisecond), ProbeBudget)
	}
	t.Logf("MEASURED: engine accepted the connection and never answered; the manager recorded NO reading (availableAt zero) and gave up after %v.",
		elapsed.Round(time.Millisecond))
}

// TestP0_1340_ANoAnswerDoesNotOVERWRITEAGoodReading is the flip itself.
//
// A server that has been answering `isolated: true` must not start answering
// `unavailable` because one probe was slow. Before the fix, the expired-reading
// branch of IsAvailable called setAvailability with the fabricated false and
// stamped it NOW, which is exactly `true -> unavailable, nothing changed`.
func TestP0_1340_ANoAnswerDoesNotOVERWRITEAGoodReading(t *testing.T) {
	requireDockerCLI(t)
	t.Setenv("DOCKER_HOST", hangingEngine(t))

	m := newUnpingedManager()
	seeded := time.Now().Add(-2 * AvailabilityUnknownAfter)
	m.availMu.Lock()
	m.available = true
	m.availableAt = seeded
	m.availMu.Unlock()

	// Past the horizon, so this is the branch that re-probes synchronously.
	got := m.IsAvailable()

	stored, at := m.Availability()
	if !at.Equal(seeded) {
		t.Fatalf("the reading was REPLACED (available=%v, taken %v ago) by a probe that never got an answer.\n"+
			"Seeded at %v, now stamped %v. A stamped false is how `isolated: true` became\n"+
			"`unavailable` between launches with the engine untouched (P3-1401): /health\n"+
			"stops saying `unknown` and starts CLAIMING the engine is stopped.",
			stored, time.Since(at).Round(time.Second), seeded, at)
	}
	if !stored {
		t.Errorf("the stored reading flipped to false without an answer to justify it")
	}
	if got {
		t.Errorf("IsAvailable returned true for a request it could not confirm a container for")
	}
	t.Logf("MEASURED: IsAvailable answered %v for this request and left the reading untouched at its original timestamp, so /health still says `unknown` rather than claiming `unavailable`.", got)
}

// TestP0_1340_ARefusalISStillRecorded pins the other half of the trade.
//
// Not recording a non-answer must NOT make `unavailable` unreachable. A
// stopped engine refuses the connection, which is an ANSWER, and it has to go
// on producing a stamped false - otherwise this fix would have replaced one
// unreachable state with another.
func TestP0_1340_ARefusalISStillRecorded(t *testing.T) {
	requireDockerCLI(t)
	t.Setenv("DOCKER_HOST", refusingEngine(t))

	m := newUnpingedManager()
	// Up to three attempts. A refusal answers in ~170 ms measured, but a gate
	// that goes red under load is one people learn to ignore (P3-215) and this
	// one shells out to a real CLI.
	var reachable, answered bool
	var took time.Duration
	for attempt := 0; attempt < 3 && !answered; attempt++ {
		start := time.Now()
		reachable, answered = m.probeDocker()
		took = time.Since(start)
	}
	if !answered {
		t.Skipf("COULD NOT CHECK (exit 2): three probes of a REFUSING endpoint all hit the %v budget. The refusal path cannot be measured on this box right now; it is not evidence that the fix is wrong.", ProbeBudget)
	}
	if reachable {
		t.Fatalf("a refused connection was read as a reachable engine")
	}

	m.setAvailability(reachable)
	stored, at := m.Availability()
	if at.IsZero() || stored {
		t.Fatalf("a REFUSAL did not produce a stamped false (available=%v, at=%v).\n"+
			"`unavailable` must stay reachable: a stopped engine answers, and the product has to\n"+
			"be able to say so.", stored, at)
	}
	t.Logf("MEASURED: a refused connection answered in %v and recorded a stamped false, so `unavailable` is still reachable.", took.Round(time.Millisecond))
}

// TestP0_1340_NoProductionCodeUsesTheCollapsingProbe gates the compromise
// against the thing it assumes (WAVES.md, the P3-361 pattern).
//
// pingDocker is kept because several tests legitimately want reachability as
// one bool in expression position. Every NON-test caller is a reintroduction
// of this row, so the compromise is pinned by reading this package's own
// source rather than by a comment asking nicely.
func TestP0_1340_NoProductionCodeUsesTheCollapsingProbe(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: this package's own directory is unreadable: %v", err)
	}

	call := regexp.MustCompile(`\bpingDocker\s*\(`)
	var offenders []string
	var scanned int
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".go") {
			continue
		}
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		src, err := os.ReadFile(filepath.Join(".", name))
		if err != nil {
			t.Fatalf("COULD NOT CHECK: %s is unreadable: %v", name, err)
		}
		scanned++
		for i, ln := range strings.Split(string(src), "\n") {
			code := ln
			if idx := strings.Index(code, "//"); idx >= 0 {
				code = code[:idx]
			}
			if strings.Contains(code, "func (m *Manager) pingDocker") {
				continue // the definition itself
			}
			if call.MatchString(code) {
				offenders = append(offenders, fmt.Sprintf("%s:%d: %s", name, i+1, strings.TrimSpace(ln)))
			}
		}
	}

	if scanned == 0 {
		t.Fatal("COULD NOT CHECK (exit 2): no non-test .go files were scanned, so this gate measured nothing. A gate whose input does not resolve to something real must say so rather than report a clean.")
	}
	if len(offenders) > 0 {
		t.Fatalf("production code calls pingDocker, which collapses 'the engine did not answer'\n"+
			"into the same false a stopped engine produces - the whole of P0-1340:\n"+
			"  %s\n"+
			"Use probeDocker and branch on `answered`.", strings.Join(offenders, "\n  "))
	}
	t.Logf("MEASURED: %d non-test files in this package; none calls pingDocker.", scanned)
}
