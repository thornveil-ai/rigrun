// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"
)

// FINISH.md P0-189 — the REAL binary, launched the way the harnesses launch it.
//
// WHY THIS EXISTS SEPARATELY FROM port_test.go. Those tests drive
// resolveListenPort directly, and a pure function can be perfectly correct
// while main() never calls it — which is precisely the state the binary was in
// for the life of this defect: backend-port.ts had a complete, tested,
// well-documented resolver for RIGRUN_BACKEND_PORT, and the server it was
// resolving for read a flag. "Where the value comes from" is a property of
// main()'s statement order, and statement order is only observable from outside
// the process.
//
// ---------------------------------------------------------------------------
// SAFETY, WRITTEN AFTER THIS FILE GOT IT WRONG ONCE
// ---------------------------------------------------------------------------
// The first draft launched the binary with NO -port and an unusable variable,
// reasoning that the process would die before opening a socket. That is true of
// the FIXED binary. It is false of the broken one — and the broken one is the
// state every falsification run puts the tree into. Reverting the fix and
// running this file left `serve-under-test.exe` LISTENING ON 127.0.0.1:8787,
// the owner's port, for five minutes until the -timeout fired; it was killed by
// its specific PID. That is 39D's incident, reproduced by the test written to
// prevent it.
//
// So the rule here is stronger than "the test must fail when the fix is
// reverted". It is:
//
//	NO PATH THROUGH THIS FILE — passing, failing, or timing out — MAY LEAVE A
//	PROCESS ON 8787.
//
// which is enforced twice:
//
//	the refusal test  passes an explicit -port on a free port, so even a binary
//	                  that ignores the variable entirely lands somewhere
//	                  harmless. The flag is not what is being tested; the
//	                  variable's power to VETO it is.
//	the binding test  holds 8787 itself for the duration, so a binary that falls
//	                  back to the default cannot bind it and dies instead. If
//	                  something else already holds 8787 the test SKIPS rather
//	                  than running a binary that might fall onto it.
//
// Neither test ever connects to 8787 or sends it a byte.

// serveEnv is the minimum environment that keeps a launched server inside a
// scratch profile. Mirrors runServe() in deployment_profile_test.go.
func serveEnv(home string, extra ...string) []string {
	env := append(os.Environ(),
		"HOME="+home,
		"USERPROFILE="+home,
		"RIGRUN_AUDIT_HMAC_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		// Cleared FIRST, then re-set by `extra` in the two tests that want a value.
		// Without this, a developer with the variable already exported would be
		// testing their own shell rather than the argument this file passes.
		BackendPortEnvVar+"=",
	)
	return append(env, extra...)
}

// scratchServe is one launched server: its output, and an exit signal that MORE
// THAN ONE reader can wait on.
//
// The multiple-reader part is not incidental. The first version of this helper
// returned a `chan error` of capacity one that the test body consumed and the
// t.Cleanup then waited on a second time — so every run of the refusal test
// deadlocked in cleanup and died at the package timeout, printing a goroutine
// dump and no test result. A harness that hangs looks exactly like a harness
// that found nothing.
type scratchServe struct {
	cmd  *exec.Cmd
	out  *lockedBuffer
	exit chan struct{} // CLOSED when the process has been reaped
	err  error         // the Wait() result; read only after <-exit
}

// startScratchServe launches the built binary under a scratch profile and
// guarantees the process is dead when the test ends, however the test ends.
func startScratchServe(t *testing.T, args []string, env []string) *scratchServe {
	t.Helper()

	bin := buildServe(t)
	cmd := exec.Command(bin, args...)
	cmd.Env = env

	s := &scratchServe{cmd: cmd, out: &lockedBuffer{}, exit: make(chan struct{})}
	cmd.Stdout = s.out
	cmd.Stderr = s.out

	if err := cmd.Start(); err != nil {
		t.Fatalf("starting %s: %v", bin, err)
	}
	go func() {
		s.err = cmd.Wait()
		close(s.exit)
	}()
	t.Cleanup(func() {
		stopServeProcess(t, cmd, nil, s.exit, s.out.String, true)
	})
	return s
}

func TestTheBinaryRefusesAnUnusableRIGRUN_BACKEND_PORT(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs the server binary; skipped in -short")
	}

	port := freePort(t)
	if port == DefaultBackendPort {
		t.Fatalf("the OS handed back %d; refusing to run", DefaultBackendPort)
	}
	home := scratchHome(t)

	// "not-a-port" is the literal value 39D's packaged run used.
	//
	// The -port argument is deliberate and is NOT the subject: it is the safety
	// floor described in the header. What is asserted is that an unusable
	// variable VETOES a perfectly good flag — a binary that ignores the variable
	// starts happily on `port` and fails this test by never exiting.
	s := startScratchServe(t,
		[]string{"-port", strconv.Itoa(port)},
		serveEnv(home, BackendPortEnvVar+"=not-a-port"),
	)

	select {
	case <-s.exit:
		if s.err == nil {
			t.Fatalf("the server started with %s=not-a-port and exited 0.\noutput:\n%s",
				BackendPortEnvVar, s.out.String())
		}
	case <-time.After(45 * time.Second):
		t.Fatalf("the server did not exit with %s=not-a-port; it ignored the variable and "+
			"carried on. That is the defect.\noutput:\n%s", BackendPortEnvVar, s.out.String())
	}

	text := s.out.String()
	for _, want := range []string{BackendPortEnvVar, "not-a-port"} {
		if !strings.Contains(text, want) {
			t.Errorf("the refusal does not name %q. An error about a port that does not name "+
				"the offending value sends the operator to the wrong place.\noutput:\n%s", want, text)
		}
	}
	if strings.Contains(text, strconv.Itoa(DefaultBackendPort)) &&
		strings.Contains(text, "listening on port "+strconv.Itoa(DefaultBackendPort)) {
		t.Fatalf("the binary announced the %d default after refusing the variable.\noutput:\n%s",
			DefaultBackendPort, text)
	}
}

func TestTheBinaryListensOnRIGRUN_BACKEND_PORTWithNoFlag(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs the server binary; skipped in -short")
	}

	// THE GUARD. A binary that ignores the variable and takes no flag falls back
	// to 8787. Holding it here turns that fallback from "a process on the
	// owner's port" into "a bind failure and an immediate exit", which is what
	// makes this test safe to run against a reverted tree. Never accepted from,
	// never written to; closed when the test ends.
	guard, guardErr := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(DefaultBackendPort))
	if guardErr != nil {
		t.Skipf("port %d is already held by another process, so this test cannot guarantee "+
			"that a binary which ignores %s would not land on it. Refusing to run: %v",
			DefaultBackendPort, BackendPortEnvVar, guardErr)
	}
	defer func() { _ = guard.Close() }()

	port := freePort(t)
	if port == DefaultBackendPort {
		t.Fatalf("the OS handed back %d; refusing to run", DefaultBackendPort)
	}
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	home := scratchHome(t)

	// NO -port argument. This is exactly how an isolating harness launches it,
	// and exactly the case that used to bind 8787.
	s := startScratchServe(t, nil, serveEnv(home, BackendPortEnvVar+"="+strconv.Itoa(port)))

	// The server binds before it does any expensive work (P0-161), so this is a
	// fast signal even on a cold machine.
	deadline := time.Now().Add(45 * time.Second)
	for {
		select {
		case <-s.exit:
			t.Fatalf("the server exited without ever listening on %d, which %s asked for.\n"+
				"Before FINISH.md P0-189 it ignored the variable and went for %d — which this "+
				"test is holding, so the exit below is that fallback failing.\noutput:\n%s",
				port, BackendPortEnvVar, DefaultBackendPort, s.out.String())
		default:
		}
		if conn, err := net.DialTimeout("tcp", addr, 250*time.Millisecond); err == nil {
			_ = conn.Close()
			if !strings.Contains(s.out.String(), BackendPortEnvVar) {
				t.Errorf("the server bound %d but its startup log never names %s, so an "+
					"operator cannot tell which mechanism decided.\noutput:\n%s",
					port, BackendPortEnvVar, s.out.String())
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("the server never listened on %d, which %s asked for.\noutput:\n%s",
				port, BackendPortEnvVar, s.out.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
}
