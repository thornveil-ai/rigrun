// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"context"
	"io"
	"os/exec"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

var (
	serveOwnerLogRe   = regexp.MustCompile(`SANDBOX_MANAGER \|[^\n]*\bowner=([0-9a-f]+)`)
	serveLeaseLogRe   = regexp.MustCompile(`SANDBOX_OWNER_LEASE \|[^\n]*\binstance=([0-9a-f]+)`)
	serveCreatedLogRe = regexp.MustCompile(`SANDBOX_CREATED \|[^\n]*\bid=(sb_[0-9a-f]+)`)
)

// parseServeOwnersAndContainers extracts the sandbox owner instance IDs and
// explicit sandbox container names logged by a child rigrun-server process.
func parseServeOwnersAndContainers(logOutput string) (owners []string, names []string) {
	seenOwner := map[string]struct{}{}
	for _, re := range []*regexp.Regexp{serveOwnerLogRe, serveLeaseLogRe} {
		for _, m := range re.FindAllStringSubmatch(logOutput, -1) {
			if len(m) >= 2 && m[1] != "" {
				if _, ok := seenOwner[m[1]]; !ok {
					seenOwner[m[1]] = struct{}{}
					owners = append(owners, m[1])
				}
			}
		}
	}

	seenName := map[string]struct{}{}
	for _, m := range serveCreatedLogRe.FindAllStringSubmatch(logOutput, -1) {
		if len(m) >= 2 && m[1] != "" {
			if _, ok := seenName[m[1]]; !ok {
				seenName[m[1]] = struct{}{}
				names = append(names, m[1])
			}
		}
	}
	return owners, names
}

// containersForOwner returns Docker container IDs carrying both the RigRun
// sandbox scope label and the exact owner instance ID. It never inspects or
// matches unowned containers or containers belonging to other processes.
func containersForOwner(owner string) []string {
	if owner == "" {
		return nil
	}
	if _, err := exec.LookPath("docker"); err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, "docker", "ps", "-a", "-q",
		"--filter", "label="+sandbox.SandboxLabel+"=1",
		"--filter", "label="+sandbox.OwnerLabel+"="+owner,
	)
	cmd.WaitDelay = 2 * time.Second
	out, err := cmd.Output()
	if err != nil {
		return nil
	}
	var ids []string
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if id := strings.TrimSpace(line); id != "" {
			ids = append(ids, id)
		}
	}
	return ids
}

// removeServeContainers removes only containers proven to belong to this child
// server process (by exact dev.rigrun.sandbox-owner label or explicit logged
// SANDBOX_CREATED id).
func removeServeContainers(logOutput string) int {
	owners, names := parseServeOwnersAndContainers(logOutput)
	if len(owners) == 0 && len(names) == 0 {
		return 0
	}
	if _, err := exec.LookPath("docker"); err != nil {
		return 0
	}

	toRemove := map[string]struct{}{}
	for _, owner := range owners {
		for _, cid := range containersForOwner(owner) {
			toRemove[cid] = struct{}{}
		}
	}
	for _, name := range names {
		toRemove[name] = struct{}{}
	}
	if len(toRemove) == 0 {
		return 0
	}

	args := make([]string, 0, len(toRemove)+2)
	args = append(args, "rm", "-f")
	for id := range toRemove {
		args = append(args, id)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	rmCmd := exec.CommandContext(ctx, "docker", args...)
	rmCmd.WaitDelay = 2 * time.Second
	_ = rmCmd.Run()
	return len(toRemove)
}

// stopServeProcess stops a child rigrun-server process started by a cmd/serve
// E2E test and ensures every Docker sandbox container spawned by that child
// process is removed (W2).
//
// When forceKill is false and stdin is non-nil (paired with
// RIGRUN_STOP_ON_STDIN_EOF=1 in cmd.Env), closing stdin triggers Server.Shutdown
// -> sandboxPool.Shutdown -> sandboxMgr.Cleanup cleanly on every OS including
// Windows. If the child does not exit within 20s (or forceKill is true for
// early-boot tests that stop the process before the shutdown loop is armed),
// stopServeProcess kills the process and runs an owner-label Docker backstop so
// warm-pool containers cannot be stranded.
func stopServeProcess(
	t *testing.T,
	cmd *exec.Cmd,
	stdin io.WriteCloser,
	exitDone <-chan struct{},
	getOutput func() string,
	forceKill bool,
) {
	t.Helper()

	exitedCleanly := false
	if !forceKill && stdin != nil {
		_ = stdin.Close()
		select {
		case <-exitDone:
			exitedCleanly = true
		case <-time.After(20 * time.Second):
		}
	} else if stdin != nil {
		_ = stdin.Close()
	}

	killed := false
	if !exitedCleanly {
		select {
		case <-exitDone:
		default:
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
				killed = true
			}
			<-exitDone
		}
	}

	output := getOutput()
	removeServeContainers(output)

	// If we had to force-kill a server that had already initialised a sandbox
	// manager, a child `docker run` CLI may still finish registering its
	// container with the daemon a few hundred milliseconds after the parent
	// exits. Sweep once more by exact owner label to prevent stranding it.
	if killed {
		if owners, names := parseServeOwnersAndContainers(output); len(owners) > 0 || len(names) > 0 {
			time.Sleep(750 * time.Millisecond)
			removeServeContainers(getOutput())
		}
	}
}
