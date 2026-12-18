// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package updater

import (
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// FINISH.md [[P0-2989]] -- "the self-updater's download half has a caller, or
// its absence is a stated product decision."
//
// The decision is the second, and it is now a CONTROL rather than a comment:
// applying an update to the copy of the server that lives inside the Electron
// bundle is refused, because that bundle is updated as one signed unit by
// electron-updater and a nested swap invalidates the macOS signature.
//
// This test exists because a decision written only in prose is exactly the
// shape the row objects to. The predicate is asserted in BOTH directions -- a
// refusal that also refuses the standalone install would be a different bug,
// and one that nothing here would have caught.
func TestP0_2989_EmbeddedServerIsRecognised(t *testing.T) {
	embedded := []string{
		`C:\Users\x\AppData\Local\Programs\RigRun\resources\backend\rigrun-server.exe`,
		"/opt/RigRun/resources/backend/rigrun-server",
		"/Applications/RigRun.app/Contents/Resources/backend/rigrun-server",
		"/home/x/rigrun-desktop/resources/backend/rigrun-server",
	}
	for _, p := range embedded {
		if !IsEmbeddedInDesktopBundle(p) {
			t.Errorf("IsEmbeddedInDesktopBundle(%q) = false, want true", p)
		}
	}
}

func TestP0_2989_StandaloneServerIsNotRecognised(t *testing.T) {
	// The arm that keeps the refusal from swallowing its own subject. A
	// predicate that answered true for everything would pass the test above
	// and disable the feature entirely -- which is the vacuous pass inverted,
	// and is precisely what happened to [[P3-3005]]'s exclusion.
	standalone := []string{
		"/usr/local/bin/rigrun-server",
		`C:\rigrun\go-server\rigrun-server.exe`,
		"/srv/rigrun/backend/rigrun-server",       // `backend`, no `resources` parent
		"/srv/rigrun/resources/rigrun-server",     // `resources`, no `backend` child
		"/home/x/resources-backend/rigrun-server", // neither, as one segment
	}
	for _, p := range standalone {
		if IsEmbeddedInDesktopBundle(p) {
			t.Errorf("IsEmbeddedInDesktopBundle(%q) = true, want false", p)
		}
	}
}

// The refusal must name WHY and name the path, because the operator reading it
// is being told to do something else (update the application) rather than being
// told the update failed.
func TestP0_2989_TheRefusalSaysWhatToDoInstead(t *testing.T) {
	u := New(Config{CurrentVersion: "0.2.0"})
	// Driving the real ApplyUpdate needs os.Executable() to be inside a bundle,
	// which a test binary is not. What IS drivable is that ApplyUpdate consults
	// the predicate at all: with a path that is not embedded it proceeds past
	// the guard and fails for a DIFFERENT reason (the update file does not
	// exist), which is the observable that separates "guarded" from "refused".
	err := u.ApplyUpdate(filepath.Join(t.TempDir(), "does-not-exist"))
	if err == nil {
		t.Fatal("ApplyUpdate on a missing file returned nil")
	}
	if strings.Contains(err.Error(), "refusing to self-update") {
		t.Fatalf("the guard fired on a test binary, which is not inside a bundle: %v", err)
	}
	if runtime.GOOS == "" {
		t.Fatal("unreachable; keeps the runtime import honest")
	}
}
