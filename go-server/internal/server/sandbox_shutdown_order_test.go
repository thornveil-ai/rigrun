// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// TestShutdownDrainsSandboxPoolFirst verifies B2 (REDRIVE_3):
//  1. Sandbox pool drain and manager cleanup run even when s.server was not bound.
//  2. On a live server, SANDBOX_POOL_SHUTDOWN and SANDBOX_CLEANUP run as the
//     first shutdown steps — ahead of session store / stream registry / listener
//     teardown — so nothing upstream can stall container removal until a parent
//     timeout kills the process.
func TestShutdownDrainsSandboxPoolFirst(t *testing.T) {
	// Do not call t.Parallel(): captures process-global log output.
	t.Setenv(envutil.DataDirEnvVar, t.TempDir())
	t.Setenv("RIGRUN_ROLLING_MEMORY_DISABLE", "1")

	capture := func(fn func()) string {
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

	// Part 1: Unbound server still drains sandboxPool and cleans up sandboxManager.
	mgr1 := sandbox.NewManager(sandbox.ManagerConfig{
		ImageName:    sandbox.DefaultManagerConfig().ImageName,
		MaxSandboxes: 2,
		IdleTimeout:  30 * time.Second,
	})
	pool1 := sandbox.NewPool(mgr1, 1)
	t.Cleanup(func() {
		pool1.Shutdown()
		mgr1.Cleanup()
	})

	unboundSrv := NewServerWithConfig(0, ServerConfig{
		Auth:           NoAuthConfig(),
		SandboxManager: mgr1,
		SandboxPool:    pool1,
	})
	unboundLog := capture(func() {
		if err := unboundSrv.Shutdown(context.Background()); err != nil {
			t.Fatalf("unbound Shutdown: %v", err)
		}
	})
	if !strings.Contains(unboundLog, "SANDBOX_POOL_SHUTDOWN") {
		t.Errorf("unbound Server.Shutdown skipped SANDBOX_POOL_SHUTDOWN:\n%s", unboundLog)
	}
	if !strings.Contains(unboundLog, "SANDBOX_CLEANUP") {
		t.Errorf("unbound Server.Shutdown skipped SANDBOX_CLEANUP:\n%s", unboundLog)
	}

	// Part 2: Started full server drains sandbox pool BEFORE session store / stream registry.
	cfg := fullServerConfig(t)
	gate, err := BindEarly(0, true)
	if err != nil {
		t.Fatalf("BindEarly: %v", err)
	}
	liveSrv := NewServerWithConfig(gate.Port(), cfg)
	liveSrv.AdoptBootGate(gate)

	serveErr := make(chan error, 1)
	go func() { serveErr <- liveSrv.Start() }()

	url := fmt.Sprintf("http://127.0.0.1:%d/health", gate.Port())
	client := &http.Client{Timeout: 2 * time.Second}
	deadline := time.Now().Add(bootServingBudget)
	up := false
	for time.Now().Before(deadline) {
		if resp, rerr := client.Get(url); rerr == nil {
			code := resp.StatusCode
			resp.Body.Close()
			if code == http.StatusOK {
				up = true
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !up {
		t.Fatalf("server never answered 200 on %s", url)
	}

	liveLog := capture(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := liveSrv.Shutdown(ctx); err != nil {
			t.Fatalf("live Shutdown: %v", err)
		}
	})

	poolIdx := strings.Index(liveLog, "SANDBOX_POOL_SHUTDOWN")
	cleanupIdx := strings.Index(liveLog, "SANDBOX_CLEANUP")
	convIdxStop := strings.Index(liveLog, "CONVERSATION_INDEX | stopped")
	sessIdx := strings.Index(liveLog, "SESSION_STORE | closed successfully")

	if poolIdx < 0 || cleanupIdx < 0 {
		t.Fatalf("expected SANDBOX_POOL_SHUTDOWN and SANDBOX_CLEANUP in shutdown log; got:\n%s", liveLog)
	}
	if convIdxStop >= 0 && poolIdx > convIdxStop {
		t.Errorf("SANDBOX_POOL_SHUTDOWN (%d) ran AFTER backgroundIndexer.Stop (%d); pool drain must be the first shutdown step:\n%s",
			poolIdx, convIdxStop, liveLog)
	}
	if sessIdx >= 0 && poolIdx > sessIdx {
		t.Errorf("SANDBOX_POOL_SHUTDOWN (%d) ran AFTER SESSION_STORE close (%d):\n%s",
			poolIdx, sessIdx, liveLog)
	}
}
