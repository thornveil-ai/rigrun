// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// TestW2_ServeTestsDoNotBareKillWithoutSandboxCleanup guards against W2:
// cmd/serve E2E tests launch the real rigrun-server binary, which starts the
// sandbox warm pool (2 Docker containers). Calling cmd.Process.Kill() directly
// skips Server.Shutdown() and strands those containers in Docker indefinitely.
// Every cmd/serve test must tear down child servers through the shared
// cleanup helper in test_process_cleanup_test.go (graceful stdin-EOF shutdown
// plus owner-label container backstop).
func TestW2_ServeTestsDoNotBareKillWithoutSandboxCleanup(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("reading cmd/serve test directory: %v", err)
	}
	var offenders []string
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, "_test.go") {
			continue
		}
		if name == "test_process_cleanup_test.go" || name == "w2_sandbox_cleanup_test.go" {
			continue
		}
		raw, readErr := os.ReadFile(filepath.Join(".", name))
		if readErr != nil {
			t.Fatalf("reading %s: %v", name, readErr)
		}
		if strings.Contains(string(raw), ".Process.Kill()") {
			offenders = append(offenders, name)
		}
	}
	if len(offenders) > 0 {
		t.Fatalf("cmd/serve test file(s) call Process.Kill() directly instead of using the shared "+
			"graceful shutdown + sandbox cleanup helper: %v", offenders)
	}
}

// TestW2_ServeTeardownLeavesZeroSandboxContainers drives the real rigrun-server
// binary and verifies BOTH teardown modes (graceful stdin-EOF shutdown and
// force-kill + owner-label backstop) exit cleanly and leave zero containers
// carrying that server's owner label behind. When Docker and the sandbox image
// are present, it waits for the warm pool to create live containers first so
// the zero-remaining assertion is proven against real containers.
func TestW2_ServeTeardownLeavesZeroSandboxContainers(t *testing.T) {
	if testing.Short() {
		return
	}

	probeMgr := sandbox.NewManager(sandbox.DefaultManagerConfig())
	t.Cleanup(probeMgr.Cleanup)
	dockerReady := probeMgr.ContainerEngine() == sandbox.EngineReachable &&
		probeMgr.InspectImage() == sandbox.ImagePresent

	bin := buildServe(t)

	for _, tc := range []struct {
		name      string
		forceKill bool
	}{
		{name: "graceful stdin EOF shutdown", forceKill: false},
		{name: "force kill with owner backstop", forceKill: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := scratchHome(t)
			dataDir := filepath.Join(home, "data")
			if err := os.MkdirAll(dataDir, 0o700); err != nil {
				t.Fatalf("creating scratch data dir: %v", err)
			}

			port := freePort(t)
			base := fmt.Sprintf("http://127.0.0.1:%d", port)

			cmd := exec.Command(bin, "-port", fmt.Sprintf("%d", port))
			cmd.Env = append(os.Environ(),
				"HOME="+home,
				"USERPROFILE="+home,
				envutil.DataDirEnvVar+"="+dataDir,
				BackendPortEnvVar+"=",
				"RIGRUN_OFFLINE=1",
				"RIGRUN_STOP_ON_STDIN_EOF=1",
				"RIGRUN_ROLLING_MEMORY_DISABLE=1",
			)

			var out lockedBuffer
			cmd.Stdout = &out
			cmd.Stderr = &out
			stdinPipe, err := cmd.StdinPipe()
			if err != nil {
				t.Fatalf("creating stdin pipe: %v", err)
			}
			if err := cmd.Start(); err != nil {
				t.Fatalf("starting server: %v", err)
			}
			exitDone := make(chan struct{})
			go func() {
				_ = cmd.Wait()
				close(exitDone)
			}()
			t.Cleanup(func() {
				stopServeProcess(t, cmd, stdinPipe, exitDone, out.String, true)
			})

			waitForHealth(t, base, 90*time.Second)

			var owner string
			owners, _ := parseServeOwnersAndContainers(out.String())
			if len(owners) > 0 {
				owner = owners[0]
			}
			if dockerReady {
				// Wait until the warm pool creates at least one live container
				// owned by this child server so teardown is proven against real
				// containers.
				warmDeadline := time.Now().Add(20 * time.Second)
				for time.Now().Before(warmDeadline) {
					owners, _ = parseServeOwnersAndContainers(out.String())
					if len(owners) > 0 {
						owner = owners[0]
						if len(containersForOwner(owner)) > 0 {
							break
						}
					}
					time.Sleep(250 * time.Millisecond)
				}
			}
			if owner == "" {
				t.Fatalf("server never logged a sandbox owner ID:\n%s", out.String())
			}
			if dockerReady {
				before := containersForOwner(owner)
				if len(before) == 0 {
					t.Fatalf("warm pool created 0 containers for owner %s within 20s; teardown assertion would be vacuous.\noutput:\n%s",
						owner, out.String())
				}
			}

			stopServeProcess(t, cmd, stdinPipe, exitDone, out.String, tc.forceKill)

			if !tc.forceKill && !strings.Contains(out.String(), "Server shutdown complete") {
				t.Fatalf("graceful stdin-EOF shutdown did not complete cleanly:\n%s", out.String())
			}
			if dockerReady {
				if remaining := containersForOwner(owner); len(remaining) > 0 {
					t.Fatalf("W2 REPRODUCED (%s): %d container(s) still exist for owner %s after teardown: %v\noutput:\n%s",
						tc.name, len(remaining), owner, remaining, out.String())
				}
			}
		})
	}
}
