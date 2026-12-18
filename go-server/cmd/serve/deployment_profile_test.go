// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// P0-33. deployment_profile = "il5" with a violated invariant must stop the
// binary.
//
// Config.ValidateSecurityProfile encodes the IL5 invariants and had ZERO
// non-test callers: every rule in it was written, unit-tested against a
// hand-built Config, and then consulted by nothing that runs. The verification
// therefore cannot be another unit test of that function — that is precisely
// the test that passed all along while the deployment enforced nothing.
//
// So this compiles the real cmd/serve binary and runs it, with a real
// ~/.rigrun/config.toml, and asserts the process exits non-zero having said
// why. Reverting the call in main.go fails it: the server comes up instead.

// serveBinary builds cmd/serve once for this package's tests.
var serveBinary = struct {
	sync.Once
	path string
	err  error
}{}

func buildServe(t *testing.T) string {
	t.Helper()

	serveBinary.Do(func() {
		// Not t.TempDir(): the binary must outlive the first subtest that
		// builds it, and t.TempDir is removed when that test ends.
		dir, err := os.MkdirTemp("", "rigrun-serve-build")
		if err != nil {
			serveBinary.err = err
			return
		}
		name := "serve-under-test"
		if runtime.GOOS == "windows" {
			name += ".exe"
		}
		out := filepath.Join(dir, name)

		cmd := exec.Command("go", "build", "-o", out, ".")
		if combined, err := cmd.CombinedOutput(); err != nil {
			serveBinary.err = err
			t.Logf("go build output:\n%s", combined)
			return
		}
		serveBinary.path = out
	})

	if serveBinary.err != nil {
		t.Fatalf("building cmd/serve: %v", serveBinary.err)
	}
	return serveBinary.path
}

// freePort reserves a port by binding it and letting go, so concurrent runs of
// this test do not collide and a bind failure cannot masquerade as a refusal.
func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserving a port: %v", err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	_ = l.Close()
	return port
}

// runServe starts the built binary with HOME/USERPROFILE pointed at home and
// reports whether it came up.
//
// "Started" is a positive signal — the process accepted a TCP connection on
// its port — not the absence of an exit. Treating a timeout as success would
// score a binary that hung during init as a running server, which is exactly
// the confusion this test exists to avoid.
func runServe(t *testing.T, home string) (started bool, output string) {
	t.Helper()

	bin := buildServe(t)
	port := freePort(t)
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))

	cmd := exec.Command(bin, "-port", strconv.Itoa(port))
	cmd.Env = append(os.Environ(),
		"HOME="+home,
		"USERPROFILE="+home,
		// FINISH.md P0-189. CLEARED, not inherited. This harness passes -port, and
		// the server now refuses to start when -port and RIGRUN_BACKEND_PORT name
		// different ports rather than picking one silently. A developer who has the
		// variable exported would otherwise turn every test in this package red for
		// a reason that has nothing to do with what they assert. An empty value is
		// "unset" on both sides of the mechanism.
		BackendPortEnvVar+"=",
		// Keep this test off any real service on the box.
		"RIGRUN_AUDIT_HMAC_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
	)

	var buf lockedBuffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf

	if err := cmd.Start(); err != nil {
		t.Fatalf("starting %s: %v", bin, err)
	}

	done := make(chan error, 1)
	exitDone := make(chan struct{})
	go func() {
		done <- cmd.Wait()
		close(exitDone)
	}()

	deadline := time.Now().Add(45 * time.Second)
	for {
		select {
		case <-done:
			// Exited, either way, without ever listening. Not started.
			removeServeContainers(buf.String())
			return false, buf.String()
		default:
		}

		if conn, err := net.DialTimeout("tcp", addr, 250*time.Millisecond); err == nil {
			_ = conn.Close()
			stopServeProcess(t, cmd, nil, exitDone, buf.String, true)
			return true, buf.String()
		}

		if time.Now().After(deadline) {
			stopServeProcess(t, cmd, nil, exitDone, buf.String, true)
			t.Fatalf("the binary neither exited nor began listening within the deadline; "+
				"this test can conclude nothing about it.\noutput:\n%s", buf.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// lockedBuffer is a strings.Builder the reader can touch while the process
// writes into it.
type lockedBuffer struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// writeConfig writes a ~/.rigrun/config.toml under a fresh temp home.
func writeConfig(t *testing.T, body string) string {
	t.Helper()

	home := t.TempDir()
	dir := filepath.Join(home, ".rigrun")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}
	path := filepath.Join(dir, "config.toml")
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
	return home
}

// refusalMarker is the string the P0-33 gate prints. Asserting on it is what
// separates "refused on purpose" from "fell over on the way up".
const refusalMarker = "FATAL: deployment profile not satisfied"

// il5Config is a configuration that declares IL5 and meets it. Each subtest
// below breaks exactly one invariant, so a failure names the invariant.
const il5Config = `
deployment_profile = "il5"

[security]
mfa_enabled = true
mfa_required = true
encrypt_audit = true

[files]
virus_scan = "required"
`

func TestServeRefusesToStartOnIL5ProfileViolation(t *testing.T) {
	if testing.Short() {
		t.Skip("compiles and runs the server binary")
	}

	violations := []struct {
		name    string
		config  string
		wantMsg string
	}{
		{
			name:    "mfa disabled",
			config:  strings.Replace(il5Config, "mfa_enabled = true", "mfa_enabled = false", 1),
			wantMsg: "security.mfa_enabled",
		},
		{
			name:    "mfa not required",
			config:  strings.Replace(il5Config, "mfa_required = true", "mfa_required = false", 1),
			wantMsg: "security.mfa_required",
		},
		{
			name:    "audit encryption off",
			config:  strings.Replace(il5Config, "encrypt_audit = true", "encrypt_audit = false", 1),
			wantMsg: "security.encrypt_audit",
		},
		{
			name:    "uploads unscanned",
			config:  strings.Replace(il5Config, `virus_scan = "required"`, `virus_scan = "off"`, 1),
			wantMsg: "files.virus_scan",
		},
	}

	for _, v := range violations {
		t.Run(v.name, func(t *testing.T) {
			// Each subtest edits exactly one line; if the edit did not apply
			// the case would silently be "valid IL5 config" and pass for the
			// wrong reason.
			if v.config == il5Config {
				t.Fatalf("the %s case did not modify the config; it would test nothing", v.name)
			}

			started, output := runServe(t, writeConfig(t, v.config))

			if started {
				t.Fatalf("the server STARTED with deployment_profile = \"il5\" and %s violated.\n"+
					"P0-33 requires a startup refusal, not a warning.\noutput:\n%s", v.wantMsg, output)
			}

			// "Did not start" is NOT the assertion. Reverting the gate to a
			// log.Printf was caught only because of the three checks below:
			// with the gate reverted the binary still failed to come up, but
			// it did so by running ~40 subsystem initialisations and then
			// panicking with a nil pointer dereference in
			// security.NewIncidentManager, because config.Load's error made
			// config.Global() return nil. A test that accepted any non-start
			// would have certified a crash as a security control.
			if !strings.Contains(output, refusalMarker) {
				t.Fatalf("the binary stopped, but not through the P0-33 gate.\n"+
					"want %q in the output\noutput:\n%s", refusalMarker, output)
			}
			if strings.Contains(output, "panic:") {
				t.Fatalf("the binary panicked rather than refusing:\n%s", output)
			}
			// The gate runs before any subsystem is constructed. If this line
			// appears, the refusal came from somewhere further down and the
			// host had already begun standing itself up.
			if strings.Contains(output, "Starting RigRun API server") {
				t.Errorf("the refusal happened after startup had begun; the P0-33 gate must "+
					"run before any subsystem is built.\noutput:\n%s", output)
			}
			if !strings.Contains(output, v.wantMsg) {
				t.Errorf("the refusal does not say which invariant was violated.\n"+
					"want the message to name %q\noutput:\n%s", v.wantMsg, output)
			}
			if !strings.Contains(output, "deployment_profile") {
				t.Errorf("the refusal does not mention deployment_profile, so an operator "+
					"cannot tell what to change.\noutput:\n%s", output)
			}
		})
	}
}

// TestServeStartsWhenIL5IsActuallySatisfied is the control.
//
// Without it, "refuses to start" could be satisfied by a binary that refuses
// to start for any reason at all, and the four cases above would prove
// nothing about the profile.
func TestServeStartsWhenIL5IsActuallySatisfied(t *testing.T) {
	if testing.Short() {
		t.Skip("compiles and runs the server binary")
	}

	started, output := runServe(t, writeConfig(t, il5Config))
	if !started {
		t.Fatalf("a configuration that MEETS every IL5 invariant was refused.\n"+
			"the P0-33 gate must reject violations, not IL5 itself.\noutput:\n%s", output)
	}
	if strings.Contains(output, "deployment profile not satisfied") {
		t.Errorf("a satisfied IL5 profile produced a profile-violation message:\n%s", output)
	}
}

// TestServeStartsWithNoConfigFile guards the common case.
//
// Most hosts have no ~/.rigrun/config.toml at all. Defaults declare
// deployment_profile = "production", which imposes no extra invariants, so the
// gate must be invisible here. A gate that stops a stock install is a gate
// somebody deletes.
func TestServeStartsWithNoConfigFile(t *testing.T) {
	if testing.Short() {
		t.Skip("compiles and runs the server binary")
	}

	started, output := runServe(t, t.TempDir())
	if !started {
		t.Fatalf("the server refused to start on a host with no configuration file.\n"+
			"output:\n%s", output)
	}
}
