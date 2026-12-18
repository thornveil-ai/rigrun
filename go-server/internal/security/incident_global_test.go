// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import "testing"

// TestSetGlobalIncidentManager_SurvivesLazyInit is the same regression test as
// TestSetGlobalAuditLogger_SurvivesLazyInit, for the second surface that had
// the identical bug.
//
// Found by 45A wiring the AU-5 notifier (FINISH.md P0-220): the setter assigned
// globalIncidentManager without burning the sync.Once, so the first later
// GlobalIncidentManager() call ran the constructor over the top of the manager
// that had just been installed. Incidents were then filed into an instance
// nobody held -- silently, because Report still succeeded.
//
// If this fails, an explicitly installed incident manager is being replaced,
// and every incident raised through GlobalIncidentManager goes somewhere the
// installer cannot see.
func TestSetGlobalIncidentManager_SurvivesLazyInit(t *testing.T) {
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())

	custom, err := NewIncidentManager()
	if err != nil {
		t.Fatalf("NewIncidentManager: %v", err)
	}
	t.Cleanup(func() {
		globalIncidentManagerMu.Lock()
		globalIncidentManager = nil
		globalIncidentManagerReady = false
		globalIncidentManagerMu.Unlock()
	})

	SetGlobalIncidentManager(custom)

	if got := GlobalIncidentManager(); got != custom {
		t.Fatalf("GlobalIncidentManager() replaced the installed manager: got %p, want %p", got, custom)
	}
	if got := GlobalIncidentManager(); got != custom {
		t.Fatalf("the second GlobalIncidentManager() call replaced the installed manager")
	}
}
