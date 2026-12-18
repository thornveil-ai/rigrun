// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package envutil

import "testing"

// TestFlag guards the truthy-parsing contract that security switches depend on
// (RIGRUN_OFFLINE, RIGRUN_MEMORY_DISABLE, etc.). The original bug was a "== 1"
// check that failed OPEN on "true"; every accepted spelling must stay accepted.
func TestFlag(t *testing.T) {
	truthy := []string{"1", "true", "TRUE", "True", "yes", "YES", "on", "ON", " true ", "\t1\n"}
	falsy := []string{"", "0", "false", "no", "off", "2", "enabled", "y", "t"}

	for _, v := range truthy {
		t.Setenv("RIGRUN_TEST_FLAG", v)
		if !Flag("RIGRUN_TEST_FLAG") {
			t.Errorf("Flag(%q) = false, want true", v)
		}
	}
	for _, v := range falsy {
		t.Setenv("RIGRUN_TEST_FLAG", v)
		if Flag("RIGRUN_TEST_FLAG") {
			t.Errorf("Flag(%q) = true, want false", v)
		}
	}

	// Unset var is false.
	if Flag("RIGRUN_DEFINITELY_UNSET_XYZ") {
		t.Error("Flag(unset) = true, want false")
	}
}
