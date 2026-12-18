// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"errors"
	"testing"
	"time"
)

// newTestManager creates a Manager configured the way the PRODUCT is.
//
// FINISH.md P0-1633 — THE SUITE WAS POINTED AT AN ARTEFACT THE PRODUCT NEVER
// SHIPS. This helper hard-coded "rigrun-sandbox-test:latest" and pool_test.go
// repeated it six more times: seven references to an image name that appears
// nowhere in production, against two production references to
// "rigrun-sandbox:latest". Measured on the owner's box with the engine UP,
// NEITHER image existed and the whole package was green — so the suite was not
// failing to catch P0-1631, it was not looking at the same product.
//
// The name now comes from DefaultManagerConfig, which is the same constant the
// server uses, so the two cannot drift again. A test that wants a deliberately
// absent image says so locally and says why.
func newTestManager(t *testing.T) *Manager {
	t.Helper()
	cfg := ManagerConfig{
		ImageName:      DefaultManagerConfig().ImageName,
		MaxSandboxes:   5,
		IdleTimeout:    30 * time.Second,
		MaxOutputBytes: 1024 * 1024,
	}
	m := NewManager(cfg)
	if m == nil {
		t.Fatal("NewManager returned nil")
	}
	t.Cleanup(m.Cleanup)
	return m
}

// TestNewManager_Defaults verifies NewManager applies defaults for zero-value config.
func TestNewManager_Defaults(t *testing.T) {
	m := NewManager(ManagerConfig{})
	if m == nil {
		t.Fatal("NewManager returned nil for zero-value config")
	}
	t.Cleanup(m.Cleanup)
}

// TestNewManager_IsAvailable_NoDocker verifies IsAvailable returns false when Docker is absent.
func TestNewManager_IsAvailable_NoDocker(t *testing.T) {
	m := newTestManager(t)
	// In CI without Docker, IsAvailable should be false — not panic.
	_ = m.IsAvailable()
}

// TestManager_GetSandbox_Unknown verifies unknown ID returns error.
func TestManager_GetSandbox_Unknown(t *testing.T) {
	m := newTestManager(t)
	_, err := m.GetSandbox("nonexistent-id")
	if err == nil {
		t.Error("expected error for unknown sandbox ID")
	}
}

// TestManager_GetSandboxForConversation_Unknown verifies missing conversation returns false.
func TestManager_GetSandboxForConversation_Unknown(t *testing.T) {
	m := newTestManager(t)
	_, ok := m.GetSandboxForConversation("unknown-conv")
	if ok {
		t.Error("expected false for unknown conversation")
	}
}

// TestManager_StopSandbox_Unknown verifies stopping unknown sandbox returns error.
func TestManager_StopSandbox_Unknown(t *testing.T) {
	m := newTestManager(t)
	err := m.StopSandbox("nonexistent-id")
	if err == nil {
		t.Error("expected error when stopping unknown sandbox")
	}
}

// TestManager_CreateSandbox_NoDocker verifies CreateSandbox returns an error
// when no container can be produced — WITHOUT SKIPPING ON THE BOX WHERE THAT
// MATTERS.
//
// FINISH.md P0-1633. The second line of this test used to be
//
//	if m.IsAvailable() { t.Skip("Docker is available — skipping no-docker test") }
//
// so on every machine with a working engine — the only machine where the
// interesting failure is reachable at all — the one container-creating test in
// this package did not run. A gate that switches itself off exactly when its
// subject becomes testable is a vacuous pass wearing a skip, and it is the
// reason a production image that existed on no machine on earth survived every
// gate this repository has (P0-1631).
//
// The test now asserts the PROPERTY in whichever environment it finds itself,
// which is what makes it unable to opt out:
//
//	engine not reachable  -> CreateSandbox must refuse.
//	engine reachable      -> it must EITHER produce a real container (which it
//	                         can only do if the image is present, i.e. if
//	                         P0-1631 is fixed on this box) OR refuse with
//	                         ErrImageAbsent. The one outcome that fails is the
//	                         old one: a create that goes to the engine and
//	                         comes back with a pull failure.
func TestManager_CreateSandbox_NoDocker(t *testing.T) {
	m := newTestManager(t)

	if m.ContainerEngine() != EngineReachable {
		_, err := m.CreateSandbox("conv-1", "UNCLASSIFIED", SandboxConfig{})
		if err == nil {
			t.Error("CreateSandbox returned no error on a box whose container engine is " +
				"not reachable; a sandbox that was not created must not look like one that was")
		}
		return
	}

	// The engine IS reachable. Tell the manager whether the image is here —
	// this is the question the old skip refused to ask.
	presence := m.InspectImage()
	if presence == ImageUnknown {
		t.Skipf("COULD NOT CHECK (exit 2): the engine would not answer whether %s is present "+
			"within %s, so nothing about container creation was measured. This is not a pass.",
			m.config.ImageName, ImageInspectBudget)
	}

	sb, err := m.CreateSandbox("conv-1", "UNCLASSIFIED", DefaultSandboxConfig())
	if presence == ImageAbsent {
		if !errors.Is(err, ErrImageAbsent) {
			t.Fatalf("with %s absent, CreateSandbox returned err=%v; it must refuse with "+
				"ErrImageAbsent rather than shelling out to a `docker run` whose failure is "+
				"Docker's own \"pull access denied\" stderr (P0-1631)", m.config.ImageName, err)
		}
		return
	}

	// Image present: the product must actually work.
	if err != nil {
		t.Fatalf("with the engine reachable and %s present, CreateSandbox failed: %v",
			m.config.ImageName, err)
	}
	defer func() { _ = m.StopSandbox(sb.ID) }()
	if sb.ContainerID == "" {
		t.Fatal("CreateSandbox reported success with no container id")
	}
}

// TestManager_ExecuteCode_UnknownSandbox verifies error for unknown sandbox.
func TestManager_ExecuteCode_UnknownSandbox(t *testing.T) {
	m := newTestManager(t)
	_, err := m.ExecuteCode("ghost-id", ExecRequest{Code: "echo hi", Language: "bash"})
	if err == nil {
		t.Error("expected error executing code in unknown sandbox")
	}
}

// TestManager_Cleanup_Empty verifies Cleanup on empty manager doesn't panic.
func TestManager_Cleanup_Empty(t *testing.T) {
	m := newTestManager(t)
	m.Cleanup() // Should not panic
}

// TestDefaultManagerConfig verifies sensible defaults are set.
func TestDefaultManagerConfig(t *testing.T) {
	cfg := DefaultManagerConfig()
	if cfg.MaxSandboxes <= 0 {
		t.Errorf("MaxSandboxes = %d, want > 0", cfg.MaxSandboxes)
	}
	if cfg.IdleTimeout <= 0 {
		t.Errorf("IdleTimeout = %v, want > 0", cfg.IdleTimeout)
	}
	if cfg.ImageName == "" {
		t.Error("ImageName should not be empty")
	}
}
