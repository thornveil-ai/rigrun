// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"log"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// TestU4_AirGappedActivationDrainsSandboxPool verifies U4 at the Server layer:
// enabling Air-gapped mode via SetParanoidMode(true), PinParanoidMode(), or
// LoadPersistedParanoidMode() drains networked containers from the sandbox
// pool, while disabling Air-gapped mode via SetParanoidMode(false) does not.
func TestU4_AirGappedActivationDrainsSandboxPool(t *testing.T) {
	// Do not call t.Parallel(): mutates PATH, global offline mode, and logger.
	t.Setenv("PATH", "")
	t.Setenv(envutil.DataDirEnvVar, t.TempDir())
	t.Setenv("RIGRUN_ROLLING_MEMORY_DISABLE", "1")

	prevOffline := offline.IsOfflineMode()
	t.Cleanup(func() { offline.SetOfflineMode(prevOffline) })
	offline.SetOfflineMode(false)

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

	mgr := sandbox.NewManager(sandbox.ManagerConfig{
		ImageName:    sandbox.DefaultManagerConfig().ImageName,
		MaxSandboxes: 2,
		IdleTimeout:  30 * time.Second,
	})
	pool := sandbox.NewPool(mgr, 1)
	t.Cleanup(func() {
		pool.Shutdown()
		mgr.Cleanup()
	})

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:           NoAuthConfig(),
		SandboxManager: mgr,
		SandboxPool:    pool,
	})
	t.Cleanup(func() { _ = srv.SetParanoidMode(false) })

	// 1. Turning Air-gapped ON drains networked sandboxes.
	onLog := capture(func() {
		if err := srv.SetParanoidMode(true); err != nil {
			t.Fatalf("SetParanoidMode(true): %v", err)
		}
	})
	if !strings.Contains(onLog, "SANDBOX_POOL_AIRGAP_DRAIN") {
		t.Errorf("SetParanoidMode(true) did not drain sandbox pool; log:\n%s", onLog)
	}

	// 2. LoadPersistedParanoidMode (with routing.paranoid_mode = true just saved above) also drains.
	srv2 := NewServerWithConfig(0, ServerConfig{
		Auth:           NoAuthConfig(),
		SandboxManager: mgr,
		SandboxPool:    pool,
	})
	persistedLog := capture(func() {
		if !srv2.LoadPersistedParanoidMode() {
			t.Fatal("LoadPersistedParanoidMode() = false, want true after SetParanoidMode(true)")
		}
	})
	if !strings.Contains(persistedLog, "SANDBOX_POOL_AIRGAP_DRAIN") {
		t.Errorf("LoadPersistedParanoidMode() did not drain sandbox pool; log:\n%s", persistedLog)
	}

	// 3. Turning Air-gapped OFF does NOT trigger an air-gap drain.
	offLog := capture(func() {
		if err := srv.SetParanoidMode(false); err != nil {
			t.Fatalf("SetParanoidMode(false): %v", err)
		}
	})
	if strings.Contains(offLog, "SANDBOX_POOL_AIRGAP_DRAIN") {
		t.Errorf("SetParanoidMode(false) unexpectedly triggered SANDBOX_POOL_AIRGAP_DRAIN; log:\n%s", offLog)
	}

	// 4. PinParanoidMode() drains networked sandboxes too.
	srv3 := NewServerWithConfig(0, ServerConfig{
		Auth:           NoAuthConfig(),
		SandboxManager: mgr,
		SandboxPool:    pool,
	})
	pinLog := capture(func() {
		srv3.PinParanoidMode()
	})
	if !strings.Contains(pinLog, "SANDBOX_POOL_AIRGAP_DRAIN") {
		t.Errorf("PinParanoidMode() did not drain sandbox pool; log:\n%s", pinLog)
	}
}
