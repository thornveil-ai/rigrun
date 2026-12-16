// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// p0_2321_the_staleness_label_test.go -- FINISH.md P0-2321.
//
// THE RECIPE LABEL HAD NEVER BEEN DRIVEN IN EITHER DIRECTION.
//
// image.go's RecipeLabel comment states the upgrade defect it exists to close:
// image presence is a binary question, so a machine that built
// `rigrun-sandbox:latest` once keeps it forever, and the next RigRun with a new
// recipe silently runs the OLD container while /health reports ready. The label
// is the cure. Nothing measured it.
//
// A ONE-DIRECTION TEST OF THIS IS WORSE THAN NONE, and that is the whole shape
// of the row:
//
//   - Prove only "a changed recipe rebuilds" and you cannot distinguish the
//     real mechanism from a build that rebuilds ON EVERY LAUNCH. That version
//     passes, and it costs every user a 91-second build every time they start
//     the product.
//   - Prove only "an unchanged recipe does not rebuild" and you cannot
//     distinguish the mechanism from a label check that never fires at all --
//     which is precisely the defect, restored.
//
// Both directions or neither is proven. This file drives both.
//
// IT DOES NOT TOUCH `rigrun-sandbox:latest`. The image under test is a
// throwaway tag built from a two-line recipe based on an image already on the
// box, so the shared 1.35 GB artefact -- and any other work running against it
// -- is untouched, and a rebuild costs seconds rather than minutes.
package sandbox

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// stalenessTestImage is deliberately NOT DefaultImageName. See the file
// comment: this test rebuilds its subject twice.
const stalenessTestImage = "rigrun-sandbox-p0-2321:latest"

// recipeV1 and recipeV2 differ ONLY IN A COMMENT.
//
// That is the hard case on purpose. The layers are byte-identical, so the
// engine's own cache makes the second build nearly free and `docker build`
// produces the same layer digests -- meaning nothing about the IMAGE changes
// except the label this code writes. A mechanism that detected staleness by
// comparing image ids, or by noticing a slow build, would pass direction B on a
// recipe that changed a RUN line and fail on this one.
const recipeV1 = "FROM busybox:latest\nCMD [\"sleep\", \"infinity\"]\n"
const recipeV2 = "# P0-2321: this comment is the only difference from v1.\n" +
	"FROM busybox:latest\nCMD [\"sleep\", \"infinity\"]\n"

// baseImageLocal reports whether the recipe's FROM is already on this box, so a
// build needs no registry. Bounded by ProbeBudget so a hung Docker engine skips
// cleanly instead of stalling the package until go test's 10m alarm (T9/S11).
func baseImageLocal(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("docker"); err != nil {
		t.Skipf("COULD NOT CHECK (exit 2): no `docker` on PATH.")
	}
	ctx, cancel := context.WithTimeout(context.Background(), ProbeBudget)
	defer cancel()
	cmd := exec.CommandContext(ctx, "docker", "image", "inspect", "--format", "{{.Id}}",
		"busybox:latest")
	cmd.WaitDelay = 2 * time.Second
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Skipf("COULD NOT CHECK (exit 2): busybox:latest is not on this box or engine did not answer within %s (%v: %s), so this test "+
			"would measure a registry pull or hung engine rather than the staleness label.",
			ProbeBudget, err, strings.TrimSpace(string(out)))
	}
}

// writeRecipe writes one of the recipes above and returns its digest, asserting
// the bytes landed by reading them back.
func writeRecipe(t *testing.T, path, body string) string {
	t.Helper()
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatalf("writing the recipe: %v", err)
	}
	// READ IT BACK AND COUNT. A recipe that did not land as intended would make
	// every digest below agree with itself and prove nothing.
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading the recipe back: %v", err)
	}
	if string(got) != body {
		t.Fatalf("the recipe on disk is not the recipe intended: wrote %d bytes, read %d",
			len(body), len(got))
	}
	dig, err := RecipeDigest(path)
	if err != nil {
		t.Fatalf("digesting the recipe: %v", err)
	}
	return dig
}

// imageRecipeLabel reads the recipe label off the built image, or "" when the
// image is absent.
func imageRecipeLabel(t *testing.T, image string) string {
	t.Helper()
	out, err := exec.Command("docker", "image", "inspect",
		"--format", "{{index .Config.Labels \""+RecipeLabel+"\"}}", image).CombinedOutput()
	if err != nil {
		return ""
	}
	v := strings.TrimSpace(string(out))
	if v == "<no value>" {
		return ""
	}
	return v
}

// settle drives EnsureImage until it is not building, and returns the state.
func settle(t *testing.T, m *Manager, why string) ImageProvisionState {
	t.Helper()
	deadline := time.Now().Add(5 * time.Minute)
	for {
		st := m.EnsureImage()
		if !st.Building {
			if st.FailReason != "" {
				t.Skipf("COULD NOT CHECK (exit 2): %s: this box could not build %s: %s",
					why, st.Image, st.FailReason)
			}
			return st
		}
		if time.Now().After(deadline) {
			t.Skipf("COULD NOT CHECK (exit 2): %s: %s was still building after 5m", why, st.Image)
		}
		time.Sleep(time.Second)
	}
}

// TestARecipeChangeRebuildsAndAnUnchangedOneDoesNot is the row.
func TestARecipeChangeRebuildsAndAnUnchangedOneDoesNot(t *testing.T) {
	baseImageLocal(t)

	dir := t.TempDir()
	path := filepath.Join(dir, "Dockerfile")
	digestV1 := writeRecipe(t, path, recipeV1)

	// RIGRUN_SANDBOX_DOCKERFILE is CONFIGURATION, not isolation -- image.go's
	// DockerfilePath comment makes that distinction explicitly, and this is the
	// use it names: an operator or a test choosing what gets built.
	t.Setenv("RIGRUN_SANDBOX_DOCKERFILE", path)

	// Start from a clean slate so the first build is observable, and leave none
	// behind. P0-1664 is this tree's standing lesson about test debris.
	_ = exec.Command("docker", "image", "rm", "-f", stalenessTestImage).Run()
	t.Cleanup(func() { _ = exec.Command("docker", "image", "rm", "-f", stalenessTestImage).Run() })

	cfg := DefaultManagerConfig()
	cfg.ImageName = stalenessTestImage
	m := NewManager(cfg)
	t.Cleanup(m.Cleanup)

	// ---- FIRST BUILD -------------------------------------------------------
	st := settle(t, m, "the first build")
	if st.Presence != ImagePresent {
		t.Fatalf("after the first build %s is %s, want present", stalenessTestImage, st.Presence)
	}
	if st.Builds != 1 {
		t.Fatalf("the first provisioning ran %d builds, want exactly 1", st.Builds)
	}
	if got := imageRecipeLabel(t, stalenessTestImage); got != digestV1 {
		t.Fatalf("THE BUILD DID NOT STAMP THE RECIPE. %s carries %s=%q, want %q. Without the "+
			"stamp every later launch reads the image as foreign and rebuilds it forever.",
			stalenessTestImage, RecipeLabel, got, digestV1)
	}

	// ---- DIRECTION A: UNCHANGED RECIPE MUST NOT REBUILD --------------------
	//
	// Asserted on the BUILD COUNTER, not on elapsed time. A cached rebuild of
	// this recipe takes well under a second, so a timing assertion would pass
	// against a product that rebuilt on every launch -- which is the failure
	// mode this direction exists to exclude.
	if p := m.InspectImage(); p != ImagePresent {
		t.Fatalf("AN UNCHANGED RECIPE READ AS %s. The image was built from this exact file "+
			"moments ago; reading it as anything but present means every launch rebuilds.", p)
	}
	after := settle(t, m, "the unchanged re-check")
	if after.Builds != 1 {
		t.Fatalf("AN UNCHANGED RECIPE TRIGGERED A REBUILD: builds went 1 -> %d. Every launch "+
			"would pay for a build the machine already has.", after.Builds)
	}
	if got := imageRecipeLabel(t, stalenessTestImage); got != digestV1 {
		t.Fatalf("the label moved without a rebuild: %q, want %q", got, digestV1)
	}

	// ---- DIRECTION B: A CHANGED RECIPE MUST REBUILD ------------------------
	digestV2 := writeRecipe(t, path, recipeV2)
	if digestV2 == digestV1 {
		t.Fatalf("THE FIXTURE IS BROKEN, NOT THE PRODUCT: both recipes digest to %q, so direction "+
			"B would pass vacuously.", digestV1)
	}

	if p := m.InspectImage(); p != ImageAbsent {
		t.Fatalf("A CHANGED RECIPE READ AS %s. The image on this box was built from a recipe that "+
			"is no longer the one this build ships, and the product would keep running it for the "+
			"life of the machine while /health reported ready -- the exact P0-1631 shape one "+
			"upgrade later.", p)
	}

	rebuilt := settle(t, m, "the rebuild after a recipe change")
	if rebuilt.Builds != 2 {
		t.Fatalf("a changed recipe was detected but no rebuild ran: builds=%d, want 2", rebuilt.Builds)
	}
	if rebuilt.Presence != ImagePresent {
		t.Fatalf("after the rebuild %s is %s, want present", stalenessTestImage, rebuilt.Presence)
	}
	if got := imageRecipeLabel(t, stalenessTestImage); got != digestV2 {
		t.Fatalf("the rebuild did not re-stamp: %s carries %q, want the new recipe's %q. An image "+
			"stamped with the OLD digest would be detected as stale forever and rebuilt on every "+
			"launch.", stalenessTestImage, got, digestV2)
	}

	// ---- AND IT SETTLES. The new state must be stable, or the cure is an
	// infinite rebuild loop wearing the mechanism's clothes.
	if p := m.InspectImage(); p != ImagePresent {
		t.Fatalf("after a successful rebuild the image reads as %s, so the next launch would "+
			"rebuild again", p)
	}
	final := settle(t, m, "the post-rebuild settle")
	if final.Builds != 2 {
		t.Fatalf("the rebuild did not settle: builds=%d, want 2", final.Builds)
	}
	t.Logf("BOTH DIRECTIONS PROVEN: v1=%s built once; unchanged re-check ran 0 further builds; "+
		"v2=%s detected stale and rebuilt exactly once; settled.", digestV1, digestV2)
}
