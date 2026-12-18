// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// FINISH.md [[P3-2326]] -- "the stranger's path is proven as far as the
// packaging manifest and no further".
//
// `DockerfilePath()` has three branches and only two had ever run. Every
// measurement in the tree resolved the recipe through `RIGRUN_SANDBOX_DOCKERFILE`
// or through the source-checkout walk; the FIRST branch -- beside the
// executable, which is the only one a user's installed copy can take -- was
// covered by `check-packaging.mjs` RULE 4 asserting that the MANIFEST ships the
// file, and by nothing that ran the code.
//
// A manifest is not an execution. The branch reads `os.Executable()`, and the
// one thing a normal `go test` cannot vary is where its own binary lives.
//
// SO THIS RELOCATES THE BINARY. The test copies ITSELF into the directory shape
// electron-builder produces --
//
//     <root>/resources/backend/rigrun-server.exe
//     <root>/resources/backend/sandbox/Dockerfile
//
// -- and re-executes the copy with a working directory outside any checkout, so
// the source-checkout branch CANNOT fire and a pass can only mean branch one
// resolved it. The Dockerfile copied in is the repository's real one, found
// through the branch that does work.
//
// WHAT IT STILL DOES NOT PROVE: that the bytes electron-builder actually placed
// in an installer are these bytes. `scripts/after-pack.js` verifies the packed
// artefact and `check-packaging.mjs` RULE 4 verifies the manifest; this
// verifies the RESOLVER against the shape they produce. Three instruments, one
// path, and each one says which part it holds.

const relocatedEnv = "RIGRUN_P3_2326_RELOCATED"

func TestP3_2326_InstalledShapeResolvesBesideTheExecutable(t *testing.T) {
	// THE CHILD ARM. When the parent re-executes this binary from the relocated
	// directory, this is the whole of the run.
	if os.Getenv(relocatedEnv) == "1" {
		t.Setenv("RIGRUN_SANDBOX_DOCKERFILE", "")
		src, err := DockerfilePath()
		if err != nil {
			t.Fatalf("DockerfilePath from the installed shape: %v", err)
		}
		if src.From != "beside the executable" {
			t.Fatalf("resolved through %q at %q; the installed shape must take the "+
				"beside-the-executable branch", src.From, src.Path)
		}
		exe, _ := os.Executable()
		want := filepath.Join(filepath.Dir(exe), "sandbox", "Dockerfile")
		if src.Path != want {
			t.Fatalf("resolved %q, want %q", src.Path, want)
		}
		return
	}

	// THE PARENT ARM.
	self, err := os.Executable()
	if err != nil {
		t.Fatalf("locating the test binary: %v", err)
	}

	// The recipe, found through the branch that already works. Read from the
	// repository so the relocated copy is the real file, not a fixture.
	real, err := DockerfilePath()
	if err != nil {
		t.Fatalf("could not find the repository's own Dockerfile: %v", err)
	}
	recipe, err := os.ReadFile(real.Path)
	if err != nil {
		t.Fatalf("reading %s: %v", real.Path, err)
	}
	if len(recipe) == 0 {
		t.Fatal("the repository's Dockerfile is empty; nothing below would be a check")
	}

	// electron-builder's installed shape, byte for byte in its layout.
	root := t.TempDir()
	backend := filepath.Join(root, "resources", "backend")
	if err := os.MkdirAll(filepath.Join(backend, "sandbox"), 0o755); err != nil {
		t.Fatal(err)
	}
	name := "rigrun-server"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	selfBytes, err := os.ReadFile(self)
	if err != nil {
		t.Fatalf("reading the test binary: %v", err)
	}
	relocated := filepath.Join(backend, name)
	if err := os.WriteFile(relocated, selfBytes, 0o755); err != nil {
		t.Fatalf("relocating the test binary: %v", err)
	}
	if err := os.WriteFile(filepath.Join(backend, "sandbox", "Dockerfile"), recipe, 0o644); err != nil {
		t.Fatal(err)
	}

	// A working directory with no checkout above it, so the source-checkout
	// branch cannot answer. Without this the child could pass for the wrong
	// reason and the whole test would be a vacuous pass.
	outside := t.TempDir()

	cmd := exec.Command(relocated, "-test.run", "TestP3_2326_InstalledShapeResolvesBesideTheExecutable", "-test.v")
	cmd.Dir = outside
	cmd.Env = append(os.Environ(), relocatedEnv+"=1", "RIGRUN_SANDBOX_DOCKERFILE=")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("the relocated binary failed:\n%s", out)
	}
	if !strings.Contains(string(out), "PASS") {
		t.Fatalf("the relocated run did not report PASS:\n%s", out)
	}
	t.Logf("installed shape resolved from %s", relocated)
}

// The control. If the walk that the parent arm relies on could also answer from
// the relocated directory, the test above would prove nothing -- so assert that
// it cannot, from the same place, with the executable branch disabled.
func TestP3_2326_TheSourceWalkCannotAnswerFromOutsideACheckout(t *testing.T) {
	if os.Getenv(relocatedEnv) == "1" {
		t.Skip("child arm; the parent owns this control")
	}
	outside := t.TempDir()
	restore, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(outside); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(restore) }()

	for i := 0; i < 8; i++ {
		dir := outside
		for j := 0; j < i; j++ {
			dir = filepath.Dir(dir)
		}
		for _, c := range []string{
			filepath.Join(dir, "go-server", "sandbox", "Dockerfile"),
			filepath.Join(dir, "sandbox", "Dockerfile"),
		} {
			if _, err := os.Stat(c); err == nil {
				t.Fatalf("the source walk CAN answer from %s (found %s); the "+
					"relocation test above would pass for the wrong reason", outside, c)
			}
		}
	}
}
