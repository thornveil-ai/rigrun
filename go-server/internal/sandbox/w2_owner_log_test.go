// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"strings"
	"testing"
)

// TestW2_NewManagerLogsOwnerInstanceID verifies that NewManager publishes its
// owner instance ID on the SANDBOX_MANAGER startup log line so process-level
// test harnesses can attribute and clean up any containers started by a child
// server even if it has to be killed before graceful shutdown runs.
func TestW2_NewManagerLogsOwnerInstanceID(t *testing.T) {
	t.Setenv("PATH", "")

	var mgr *Manager
	out := captureLog(t, func() {
		mgr = NewManager(DefaultManagerConfig())
	})
	t.Cleanup(mgr.Cleanup)

	owner := mgr.InstanceID()
	if owner == "" {
		t.Fatal("NewManager minted an empty InstanceID")
	}
	want := "owner=" + owner
	if !strings.Contains(out, want) {
		t.Fatalf("SANDBOX_MANAGER startup log missing %q; got:\n%s", want, out)
	}
}
