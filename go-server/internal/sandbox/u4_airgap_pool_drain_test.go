// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

// TestU4_DrainNetworkedStopsBridgedWarmAndIdleAffinityContainers verifies U4:
// when Air-gapped mode turns on, DrainNetworked stops idle bridge-networked
// containers in both the warm pool and conversation-affinity map, preserves
// already-isolated (--network none) warm containers, and does not kill a
// container that is actively executing.
func TestU4_DrainNetworkedStopsBridgedWarmAndIdleAffinityContainers(t *testing.T) {
	// Do not call t.Parallel(): mutates PATH and captures global log output.
	t.Setenv("PATH", "")

	m := NewManager(DefaultManagerConfig())
	t.Cleanup(m.Cleanup)

	p := &Pool{
		manager:  m,
		warmPool: make(chan *Sandbox, 4),
		poolSize: 2,
		stopCh:   make(chan struct{}),
	}

	warmBridge := &Sandbox{
		ID:          "sb_u4_warm_bridge",
		ContainerID: "deadbeef0001",
		Status:      StatusReady,
		Config:      SandboxConfig{NetworkMode: "bridge"},
		CreatedAt:   time.Now(),
	}
	warmNone := &Sandbox{
		ID:          "sb_u4_warm_none",
		ContainerID: "deadbeef0002",
		Status:      StatusReady,
		Config:      SandboxConfig{NetworkMode: "none"},
		CreatedAt:   time.Now(),
	}
	idleAffinityBridge := &Sandbox{
		ID:             "sb_u4_idle_affinity",
		ConversationID: "conv-idle",
		ContainerID:    "deadbeef0003",
		Status:         StatusReady,
		Config:         SandboxConfig{NetworkMode: "bridge"},
		CreatedAt:      time.Now(),
	}
	executingBridge := &Sandbox{
		ID:             "sb_u4_executing",
		ConversationID: "conv-busy",
		ContainerID:    "deadbeef0004",
		Status:         StatusExecuting,
		Config:         SandboxConfig{NetworkMode: "bridge"},
		CreatedAt:      time.Now(),
	}

	m.mu.Lock()
	m.sandboxes[warmBridge.ID] = warmBridge
	m.sandboxes[warmNone.ID] = warmNone
	m.sandboxes[idleAffinityBridge.ID] = idleAffinityBridge
	m.sandboxes[executingBridge.ID] = executingBridge
	m.conversationMap[idleAffinityBridge.ConversationID] = idleAffinityBridge.ID
	m.conversationMap[executingBridge.ConversationID] = executingBridge.ID
	m.mu.Unlock()

	p.warmPool <- warmBridge
	p.warmPool <- warmNone

	var stopped int
	out := captureLog(t, func() {
		stopped = p.DrainNetworked()
	})

	if stopped != 2 {
		t.Fatalf("DrainNetworked() stopped = %d, want 2 (warm bridge + idle affinity bridge)", stopped)
	}
	if p.Size() != 1 {
		t.Fatalf("pool size after DrainNetworked() = %d, want 1 (the --network none warm container)", p.Size())
	}

	// Verify the surviving warm container is warmNone.
	select {
	case remaining := <-p.warmPool:
		if remaining.ID != warmNone.ID {
			t.Errorf("remaining warm container = %q, want %q", remaining.ID, warmNone.ID)
		}
		p.warmPool <- remaining
	default:
		t.Fatal("expected warmNone to remain in warmPool")
	}

	if _, err := m.GetSandbox(warmBridge.ID); err == nil {
		t.Errorf("warm bridge sandbox %s is still registered in Manager after DrainNetworked()", warmBridge.ID)
	}
	if _, err := m.GetSandbox(idleAffinityBridge.ID); err == nil {
		t.Errorf("idle affinity bridge sandbox %s is still registered in Manager after DrainNetworked()", idleAffinityBridge.ID)
	}
	if _, ok := m.GetSandboxForConversation(idleAffinityBridge.ConversationID); ok {
		t.Errorf("conversation %s still maps to a bridged sandbox after DrainNetworked()", idleAffinityBridge.ConversationID)
	}
	if _, err := m.GetSandbox(warmNone.ID); err != nil {
		t.Errorf("isolated warm sandbox %s was unexpectedly removed: %v", warmNone.ID, err)
	}
	if _, err := m.GetSandbox(executingBridge.ID); err != nil {
		t.Errorf("actively executing sandbox %s was unexpectedly stopped mid-run: %v", executingBridge.ID, err)
	}
	if !strings.Contains(out, "SANDBOX_POOL_AIRGAP_DRAIN | stopped=2 pool_remaining=1") {
		t.Errorf("expected SANDBOX_POOL_AIRGAP_DRAIN log line, got:\n%s", out)
	}
}

// TestU4_ReleaseDropsBridgedSandboxWhenAirGapped verifies that a bridged
// container finishing execution after Air-gapped turned on is stopped instead
// of being returned to the warm pool, while a --network none container can be
// returned normally.
func TestU4_ReleaseDropsBridgedSandboxWhenAirGapped(t *testing.T) {
	// Do not call t.Parallel(): mutates PATH and global offline mode.
	t.Setenv("PATH", "")
	prevOffline := offline.IsOfflineMode()
	t.Cleanup(func() { offline.SetOfflineMode(prevOffline) })
	offline.SetOfflineMode(true)

	m := NewManager(DefaultManagerConfig())
	t.Cleanup(m.Cleanup)

	p := &Pool{
		manager:  m,
		warmPool: make(chan *Sandbox, 4),
		poolSize: 2,
		stopCh:   make(chan struct{}),
	}

	bridgeSB := &Sandbox{
		ID:             "sb_u4_release_bridge",
		ConversationID: "conv-rel-1",
		ContainerID:    "deadbeef0010",
		Status:         StatusReady,
		Config:         SandboxConfig{NetworkMode: "bridge"},
		CreatedAt:      time.Now(),
	}
	noneSB := &Sandbox{
		ID:             "sb_u4_release_none",
		ConversationID: "conv-rel-2",
		ContainerID:    "deadbeef0011",
		Status:         StatusReady,
		Config:         SandboxConfig{NetworkMode: "none"},
		CreatedAt:      time.Now(),
	}

	m.mu.Lock()
	m.sandboxes[bridgeSB.ID] = bridgeSB
	m.sandboxes[noneSB.ID] = noneSB
	m.conversationMap[bridgeSB.ConversationID] = bridgeSB.ID
	m.conversationMap[noneSB.ConversationID] = noneSB.ID
	m.mu.Unlock()

	p.Release(bridgeSB)
	if p.Size() != 0 {
		t.Fatalf("bridged sandbox was returned to warmPool while Air-gapped is ON (pool size = %d)", p.Size())
	}
	if _, err := m.GetSandbox(bridgeSB.ID); err == nil {
		t.Errorf("bridged sandbox %s was not stopped on Release() while Air-gapped is ON", bridgeSB.ID)
	}

	p.Release(noneSB)
	if p.Size() != 1 {
		t.Fatalf("isolated --network none sandbox was not returned to warmPool (pool size = %d)", p.Size())
	}
}

// TestU4_DrainNetworkedNilSafe verifies nil Pool and Manager do not panic.
func TestU4_DrainNetworkedNilSafe(t *testing.T) {
	var p *Pool
	if got := p.DrainNetworked(); got != 0 {
		t.Errorf("(*Pool)(nil).DrainNetworked() = %d, want 0", got)
	}
	var m *Manager
	if got := m.StopNetworkedIdle(); got != 0 {
		t.Errorf("(*Manager)(nil).StopNetworkedIdle() = %d, want 0", got)
	}
}
