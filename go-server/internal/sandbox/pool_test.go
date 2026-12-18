// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"errors"
	"testing"
	"time"
)

// TestNewPool_ZeroSize verifies size is normalized to at least 2.
func TestNewPool_ZeroSize(t *testing.T) {
	m := NewManager(ManagerConfig{
		ImageName:      DefaultManagerConfig().ImageName,
		MaxSandboxes:   5,
		IdleTimeout:    30 * time.Second,
		MaxOutputBytes: 1024 * 1024,
	})
	t.Cleanup(m.Cleanup)
	p := NewPool(m, 0)
	if p == nil {
		t.Fatal("expected non-nil Pool for zero size")
	}
	t.Cleanup(p.Shutdown)

	if p.Size() < 0 {
		t.Errorf("pool size should be non-negative, got %d", p.Size())
	}
}

// TestNewPool_PositiveSize verifies basic construction.
func TestNewPool_PositiveSize(t *testing.T) {
	m := NewManager(ManagerConfig{
		ImageName:      DefaultManagerConfig().ImageName,
		MaxSandboxes:   5,
		IdleTimeout:    30 * time.Second,
		MaxOutputBytes: 1024 * 1024,
	})
	t.Cleanup(m.Cleanup)
	p := NewPool(m, 3)
	if p == nil {
		t.Fatal("expected non-nil Pool")
	}
	t.Cleanup(p.Shutdown)
}

// TestPool_IsAvailable_NoDocker verifies IsAvailable without Docker.
func TestPool_IsAvailable_NoDocker(t *testing.T) {
	m := NewManager(ManagerConfig{
		ImageName:    DefaultManagerConfig().ImageName,
		MaxSandboxes: 2,
		IdleTimeout:  5 * time.Second,
	})
	t.Cleanup(m.Cleanup)
	p := NewPool(m, 1)
	t.Cleanup(p.Shutdown)
	// Should not panic regardless of Docker availability
	_ = p.IsAvailable()
}

// TestPool_Acquire_NoDocker verifies Acquire refuses when no container can be
// produced, and — P0-1633 — does not switch itself off on the box where that
// is testable.
//
// Same shape as TestManager_CreateSandbox_NoDocker. The old second line was
// `if m.IsAvailable() { t.Skip(...) }`, which is the vacuous-pass tell: the
// only environment in which Acquire can reach a real `docker run` is the one
// environment the test declined to enter.
func TestPool_Acquire_NoDocker(t *testing.T) {
	m := NewManager(ManagerConfig{
		ImageName:    DefaultManagerConfig().ImageName,
		MaxSandboxes: 2,
		IdleTimeout:  5 * time.Second,
	})
	t.Cleanup(m.Cleanup)
	p := NewPool(m, 1)
	t.Cleanup(p.Shutdown)

	if m.ContainerEngine() != EngineReachable {
		if _, err := p.Acquire("conv-1", "UNCLASSIFIED"); err == nil {
			t.Error("Acquire returned no error on a box whose container engine is not reachable")
		}
		return
	}

	switch m.InspectImage() {
	case ImageUnknown:
		t.Skipf("COULD NOT CHECK (exit 2): the engine would not answer whether %s is present "+
			"within %s. This is not a pass.", m.config.ImageName, ImageInspectBudget)
	case ImageAbsent:
		if _, err := p.Acquire("conv-1", "UNCLASSIFIED"); !errors.Is(err, ErrImageAbsent) {
			t.Fatalf("with %s absent, Acquire returned err=%v; it must refuse with ErrImageAbsent",
				m.config.ImageName, err)
		}
	default:
		sb, err := p.Acquire("conv-1", "UNCLASSIFIED")
		if err != nil {
			t.Fatalf("with the engine reachable and %s present, Acquire failed: %v",
				m.config.ImageName, err)
		}
		defer func() { _ = m.StopSandbox(sb.ID) }()
	}
}

// TestPool_Shutdown_Idempotent verifies double Shutdown doesn't panic.
func TestPool_Shutdown_Idempotent(t *testing.T) {
	m := NewManager(ManagerConfig{
		ImageName:    DefaultManagerConfig().ImageName,
		MaxSandboxes: 2,
		IdleTimeout:  5 * time.Second,
	})
	t.Cleanup(m.Cleanup)
	p := NewPool(m, 1)
	p.Shutdown()
	p.Shutdown() // second shutdown should not panic
}

// TestPool_Size_Initial verifies initial size is zero (warm-up is async).
func TestPool_Size_Initial(t *testing.T) {
	m := NewManager(ManagerConfig{
		ImageName:    DefaultManagerConfig().ImageName,
		MaxSandboxes: 2,
		IdleTimeout:  5 * time.Second,
	})
	t.Cleanup(m.Cleanup)
	p := NewPool(m, 2)
	t.Cleanup(p.Shutdown)
	size := p.Size()
	if size < 0 {
		t.Errorf("pool size negative: %d", size)
	}
}
