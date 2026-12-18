// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-161 — the port answers before startup finishes, against the real
// binary.
//
// WHY THIS CANNOT BE A UNIT TEST, AND WHY IT IS NOT A TIMING TEST. The unit test
// in internal/server proves the BootGate answers and survives promotion. It
// cannot prove that cmd/serve BINDS EARLY, because where BindEarly is called
// from is a property of main()'s statement order and statement order is only
// observable from outside the process.
//
// The obvious way to assert it — "the port answers within N seconds" — is a
// timing test, and a timing test is exactly the shape this repository keeps
// getting burned by: it passes on a machine where startup happens to be quick
// and says nothing about the machine where it is not. So the assertion is
// ORDERING, not duration:
//
//	the FIRST HTTP answer must arrive while <dataDir>/local-credential.json
//	does not yet exist.
//
// That file is written in the last second of startup, immediately before the
// listener used to open. If the first answer arrives before it exists, the
// socket was opened early; if it arrives after, the socket was opened at the
// end, which is the defect. It holds on a 5-second machine and a 500-second one
// alike.
//
// And it is not an arbitrary proxy. That file IS the coupling P0-161 broke: the
// desktop signs in with it the moment /health looks healthy, so "the port
// answers before the credential exists" and "/health must not say 200 before
// the credential exists" are the same sentence read from two ends. Both are
// asserted here.
//
// SAFETY. Port from the OS (listen on :0, close, reuse), so this never touches
// the live backend on 8787. HOME, USERPROFILE and RIGRUN_DATA_DIR all redirect
// into a scratch directory.

package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// bootProbe is one observation of the server's port.
type bootProbe struct {
	at             time.Duration
	status         int
	body           string
	credentialSeen bool
}

func TestServerBindsItsPortBeforeItFinishesStarting(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs the server binary; skipped in -short")
	}

	bin := buildServe(t)
	home := scratchHome(t)
	dataDir := filepath.Join(home, "data")
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatalf("creating the scratch profile: %v", err)
	}

	credentialPath := filepath.Join(dataDir, "local-credential.json")
	if _, err := os.Stat(credentialPath); err == nil {
		t.Fatalf("the scratch profile already holds %s; this test needs a profile that has never been served", credentialPath)
	}

	port := freePort(t)
	base := fmt.Sprintf("http://127.0.0.1:%d", port)

	cmd := exec.Command(bin, "-port", fmt.Sprintf("%d", port))
	cmd.Env = append(os.Environ(),
		"HOME="+home,
		"USERPROFILE="+home,
		envutil.DataDirEnvVar+"="+dataDir,
		// FINISH.md P0-189. CLEARED, not inherited. This harness passes -port, and
		// the server now refuses to start when -port and RIGRUN_BACKEND_PORT name
		// different ports rather than picking one silently. A developer who has the
		// variable exported would otherwise turn every test in this package red for
		// a reason that has nothing to do with what they assert. An empty value is
		// "unset" on both sides of the mechanism.
		BackendPortEnvVar+"=",
		// Keep the run self-contained: no cloud routing, no model pulls.
		"RIGRUN_OFFLINE=1",
		// Allow t.Cleanup to trigger graceful Server.Shutdown on stdin EOF so
		// sandbox warm-pool containers are always removed (W2).
		"RIGRUN_STOP_ON_STDIN_EOF=1",
		// The alias listener is not what is under test and binding a fixed 8096
		// would collide with a parallel agent's server.
		"RIGRUN_ROLLING_MEMORY_DISABLE=1",
	)
	var out lockedBuffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	stdinPipe, err := cmd.StdinPipe()
	if err != nil {
		t.Fatalf("creating stdin pipe: %v", err)
	}
	started := time.Now()
	if err := cmd.Start(); err != nil {
		t.Fatalf("starting the server: %v", err)
	}
	exitDone := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(exitDone)
	}()
	t.Cleanup(func() {
		stopServeProcess(t, cmd, stdinPipe, exitDone, out.String, false)
		if t.Failed() {
			t.Logf("server output:\n%s", out.String())
		}
	})

	// A client with keep-alives DISABLED, so every probe is a fresh connection.
	// Reusing one would let a single early success stand in for a socket that
	// had since gone away, and "the port never closes across the hand-off" is
	// one of the things being observed here.
	client := &http.Client{
		Timeout:   3 * time.Second,
		Transport: &http.Transport{DisableKeepAlives: true},
	}

	var (
		first  *bootProbe
		ready  *bootProbe
		errors []string
	)

	deadline := time.Now().Add(4 * time.Minute)
	for time.Now().Before(deadline) {
		resp, err := client.Get(base + "/health")
		if err != nil {
			if first != nil {
				// The port answered and then stopped answering. That is the
				// hand-off dropping a connection, which is what made the first
				// implementation of the gate never reach 200.
				errors = append(errors, err.Error())
			}
			time.Sleep(100 * time.Millisecond)
			continue
		}
		bodyBytes := make([]byte, 2048)
		n, _ := resp.Body.Read(bodyBytes)
		_ = resp.Body.Close()

		_, credErr := os.Stat(credentialPath)
		probe := bootProbe{
			at:             time.Since(started),
			status:         resp.StatusCode,
			body:           string(bodyBytes[:n]),
			credentialSeen: credErr == nil,
		}
		if first == nil {
			first = &probe
		}
		if probe.status == http.StatusOK {
			ready = &probe
			break
		}
		time.Sleep(100 * time.Millisecond)
	}

	if first == nil {
		t.Fatalf("nothing ever answered %s/health", base)
	}
	if ready == nil {
		t.Fatalf("the server answered %d at %v but never became ready", first.status, first.at)
	}
	if len(errors) > 0 {
		t.Fatalf("the port answered at %v and then refused %d connection(s) before becoming ready.\n"+
			"A client polling this port must never see it go away: a refused connection is how it "+
			"concludes the server died.\nFirst: %v", first.at, len(errors), errors[0])
	}

	// THE ASSERTION. The first answer must come from a server that has not yet
	// provisioned the credential the desktop signs in with.
	if first.credentialSeen {
		t.Fatalf("the FIRST answer from %s/health arrived at %v, and by then %s already existed.\n\n"+
			"That means the port was opened at the END of startup, which is P0-161: for the whole of\n"+
			"the preceding %v a client got ECONNREFUSED, which is byte-for-byte what it gets when the\n"+
			"server is never going to exist. The desktop waited 30 seconds, gave up, and tried to sign\n"+
			"in against a server that was not listening.\n\n"+
			"Bind the listener before the expensive initialisation (server.BindEarly in cmd/serve).",
			base, first.at, credentialPath, first.at)
	}

	// ...and it must not have claimed to be ready.
	if first.status != http.StatusServiceUnavailable {
		t.Fatalf("a server that had not yet written %s answered /health with %d, want 503.\n"+
			"200 is a promise that the API is serving AND that this credential exists; the desktop "+
			"acts on it immediately by signing in, and a false 200 lands the user on an email/password "+
			"form for a server on their own computer.\nBody: %s",
			credentialPath, first.status, first.body)
	}

	var phase map[string]any
	if err := json.Unmarshal([]byte(first.body), &phase); err != nil {
		t.Fatalf("the boot response is not JSON a client can render: %v\nBody: %s", err, first.body)
	}
	if phase["status"] != "starting" {
		t.Fatalf("boot response status = %v, want \"starting\"\nBody: %s", phase["status"], first.body)
	}
	if s, _ := phase["phase"].(string); s == "" {
		t.Fatalf("the boot response names no phase, so the app can say a server is starting and not "+
			"what it is waiting for.\nBody: %s", first.body)
	}

	// And the ready answer must come from a server that HAS provisioned it, so
	// the two ends of the coupling are asserted in both directions.
	if !ready.credentialSeen {
		t.Fatalf("/health returned 200 at %v while %s did not exist.\n"+
			"200 means the desktop may sign in; it cannot, and it has no way to know that.",
			ready.at, credentialPath)
	}

	t.Logf("first answer (503, %s) at %v; ready (200) at %v",
		phase["phase"], first.at.Round(time.Millisecond), ready.at.Round(time.Millisecond))
}
