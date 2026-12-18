// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

// FINISH.md P0-1631 / P0-1633.
//
// Code Mode could not run on any machine on earth: rigrun-sandbox:latest was
// named in production code and built by nothing — no workflow, no packaging
// hook, no installer payload, no registry. The only thing that produced it was
// a hand-typed `docker build` line in a COMMENT.
//
// Everything in this file is chosen so that it CANNOT be green for the wrong
// reason, which is the whole of wave 60's vacuous-pass family:
//
//   - The static tests need no container engine and therefore never skip. They
//     are the ones that catch the two walls found while closing this row.
//   - The live tests exit 2 (t.Skipf "COULD NOT CHECK") when the engine will
//     not answer, and FAIL when it answers badly. The skip branch cannot
//     absorb a real regression, because a real regression is an ANSWER.

// ---------------------------------------------------------------- static

// TestSuiteAndProductNameTheSameImage is P0-1633's second half.
//
// Seven references in this package named "rigrun-sandbox-test:latest" against
// two production references to "rigrun-sandbox:latest". Neither image existed
// on the box the suite was green on. A suite pointed at a different artefact
// than the product is not measuring the product, and no amount of coverage
// inside it says anything about what ships.
func TestSuiteAndProductNameTheSameImage(t *testing.T) {
	want := DefaultManagerConfig().ImageName
	if want == "" {
		t.Fatal("DefaultManagerConfig().ImageName is empty; the product would run an unnamed image")
	}
	if got := DefaultSandboxConfig().Image; got != want {
		t.Fatalf("DefaultSandboxConfig().Image = %q but DefaultManagerConfig().ImageName = %q; "+
			"the two production references to the sandbox image must not drift", got, want)
	}

	// IT PARSES THE SOURCE AND LOOKS AT STRING LITERALS, not at the text.
	//
	// The first version of this grepped the file, and it FAILED ON ITS OWN FIX:
	// the comment in manager_test.go explaining what the dead image name was
	// contains that name. That is wave 59's "a gate that fires on the fix"
	// exactly, and the two wrong answers to it are rewording the comment (blurs
	// the record to satisfy a rule about something else) and baselining the hit
	// (files the false positive where nobody reads it again). The right answer
	// is to fix the discriminator: what matters is whether any CODE names that
	// image, and go/ast can tell a literal from prose where a regex cannot.
	fset := token.NewFileSet()
	for _, f := range []string{"manager_test.go", "pool_test.go"} {
		file, err := parser.ParseFile(fset, f, nil, 0)
		if err != nil {
			t.Fatalf("COULD NOT CHECK (exit 2): %s did not parse (%v). A gate whose input it "+
				"cannot read has proven nothing.", f, err)
		}
		ast.Inspect(file, func(n ast.Node) bool {
			lit, ok := n.(*ast.BasicLit)
			if !ok || lit.Kind != token.STRING {
				return true
			}
			if strings.Contains(lit.Value, "rigrun-sandbox-test") {
				t.Errorf("%s:%d has the string literal %s. That image is built by nothing and "+
					"shipped by nothing; a test that constructs a manager around it exercises a "+
					"product that does not exist (P0-1633).",
					f, fset.Position(lit.Pos()).Line, lit.Value)
			}
			return true
		})
	}
}

// TestTheWorkspaceIsWritableByTheUserTheContainerRUNSAS is the second wall,
// and it is a STATIC test on purpose.
//
// Found only by completing the round-trip after the image finally existed: the
// container started cleanly under every hardening flag and code still could not
// run, because `--tmpfs /workspace:rw,noexec,nosuid,size=200m` mounts
// root-owned 0755 OVER the directory the Dockerfile chowned to uid 1000. The
// first thing ExecuteCode does is write /workspace/script.py as uid 1000:
//
//	sh: 1: cannot create /workspace/script.py: Permission denied
//
// So every execution failed on its first line, on a correctly built image, on a
// healthy engine. A capability probe that stopped at "the container started"
// would have reported READY.
//
// It is static because it must hold on a machine with no Docker at all — the
// argument list is the artefact, and asserting it here means the defect cannot
// come back on a CI runner that has no engine to catch it with.
func TestTheWorkspaceIsWritableByTheUserTheContainerRUNSAS(t *testing.T) {
	m := NewManager(DefaultManagerConfig())
	cfg := DefaultSandboxConfig()
	if !cfg.ReadOnlyRootfs {
		t.Fatal("DefaultSandboxConfig no longer sets ReadOnlyRootfs; this test asserts the " +
			"interaction between --read-only and the tmpfs mounts and has gone blind")
	}
	args := m.buildDockerRunArgs("test-id", cfg, []string{"--network", "none"})

	var user string
	var tmpfs []string
	for i, a := range args {
		if a == "--user" && i+1 < len(args) {
			user = args[i+1]
		}
		if a == "--tmpfs" && i+1 < len(args) {
			tmpfs = append(tmpfs, args[i+1])
		}
	}
	if user == "" {
		t.Fatal("no --user in the run arguments; this test cannot tell whose uid the tmpfs " +
			"has to match")
	}
	uid := strings.SplitN(user, ":", 2)[0]
	if len(tmpfs) == 0 {
		t.Fatal("ReadOnlyRootfs is set and no tmpfs is mounted; the container has nowhere " +
			"writable at all")
	}

	var sawWorkDir bool
	for _, mount := range tmpfs {
		target := strings.SplitN(mount, ":", 2)[0]
		if target == cfg.WorkDir {
			sawWorkDir = true
		}
		if !strings.Contains(mount, "uid="+uid) {
			t.Errorf("tmpfs %q is mounted over %s with no uid=%s option, so it lands root-owned "+
				"and the container's own user cannot write to it. `docker exec` runs as the "+
				"image's USER, so ExecuteCode's first act — writing the script — fails with "+
				"Permission denied. This is P0-1631's second wall.", mount, target, uid)
		}
	}
	if !sawWorkDir {
		t.Errorf("no tmpfs is mounted over the working directory %s, so the script write "+
			"lands on the read-only rootfs", cfg.WorkDir)
	}
}

// TestSandboxIdentityMatchesTheShippedDockerfile.
//
// SandboxUID/SandboxGID decide the tmpfs ownership above; the Dockerfile
// decides who the container actually runs as. P0-1631's second wall was two
// places stating the same uid and only one of them being believed, so the two
// are compared rather than assumed equal.
func TestSandboxIdentityMatchesTheShippedDockerfile(t *testing.T) {
	src := readShippedDockerfile(t)

	useradd := regexp.MustCompile(`useradd\s+-u\s+(\d+)\s+-g\s+(\S+)`).FindStringSubmatch(src)
	if useradd == nil {
		t.Fatalf("COULD NOT CHECK (exit 2): no `useradd -u <n> -g <g>` found in the shipped " +
			"Dockerfile, so the uid the container runs as cannot be read. A scanner that has " +
			"gone blind says so; it does not pass.")
	}
	uid, err := strconv.Atoi(useradd[1])
	if err != nil {
		t.Fatalf("COULD NOT CHECK (exit 2): useradd uid %q is not a number", useradd[1])
	}
	if uid != SandboxUID {
		t.Errorf("the shipped Dockerfile creates uid %d but sandbox.SandboxUID is %d. The tmpfs "+
			"mounts are built from the constant and the container runs as the Dockerfile's user; "+
			"when they disagree /workspace is unwritable and every execution fails on its first "+
			"line (P0-1631).", uid, SandboxUID)
	}

	groupadd := regexp.MustCompile(`groupadd\s+-g\s+(\d+)`).FindStringSubmatch(src)
	if groupadd == nil {
		t.Fatalf("COULD NOT CHECK (exit 2): no `groupadd -g <n>` found in the shipped Dockerfile")
	}
	gid, err := strconv.Atoi(groupadd[1])
	if err != nil {
		t.Fatalf("COULD NOT CHECK (exit 2): groupadd gid %q is not a number", groupadd[1])
	}
	if gid != SandboxGID {
		t.Errorf("the shipped Dockerfile creates gid %d but sandbox.SandboxGID is %d", gid, SandboxGID)
	}
}

// TestShippedDockerfileNeedsNoBuildContext.
//
// The fix chosen for P0-1631 ships ONE 1.9 KB file and builds from it. That is
// only correct while the Dockerfile is a pure FROM/RUN recipe: a COPY or ADD
// would reference a file the installer does not carry, and the build would
// either fail or — worse — succeed against a stale context and produce an image
// that is subtly not the one intended.
//
// This is the assumption behind option (b) in image.go. It is asserted rather
// than trusted, because the person who adds the first COPY will be solving an
// unrelated problem.
func TestShippedDockerfileNeedsNoBuildContext(t *testing.T) {
	src := readShippedDockerfile(t)
	for i, line := range strings.Split(src, "\n") {
		trimmed := strings.TrimSpace(line)
		upper := strings.ToUpper(trimmed)
		if strings.HasPrefix(upper, "COPY ") || strings.HasPrefix(upper, "ADD ") {
			t.Errorf("sandbox/Dockerfile:%d is %q. The installer ships this file ALONE and the "+
				"build context is its own directory, so a COPY/ADD references something that "+
				"will not be there on a user's machine. Either ship the referenced file too "+
				"(electron-builder.yml + scripts/backend-payload.json, so check-packaging RULE 4 "+
				"and after-pack both see it) or keep the recipe self-contained.", i+1, trimmed)
		}
	}
}

// TestDockerfileIsResolvableFromThisBuild.
//
// The whole fix rests on the server being able to FIND the recipe. In an
// installed build that is resources/backend/sandbox/Dockerfile, enforced by
// .github/scripts/check-packaging.mjs RULE 4 and verified in the artefact by
// rigrun-desktop/scripts/after-pack.js. In a source checkout it is
// go-server/sandbox/Dockerfile. If neither resolves, image provisioning is
// dead and Code Mode is back to where P0-1631 found it.
func TestDockerfileIsResolvableFromThisBuild(t *testing.T) {
	src, err := DockerfilePath()
	if err != nil {
		t.Fatalf("DockerfilePath found no sandbox Dockerfile: %v.\nWithout it this server can "+
			"never build rigrun-sandbox:latest, and no other mechanism in this product puts "+
			"that image on a machine (P0-1631).", err)
	}
	if src.From == "" {
		t.Error("DockerfilePath returned a path with no source label; evidence that does not " +
			"name what it measured is the P0-1501 defect")
	}
	if _, err := os.Stat(src.Path); err != nil {
		t.Errorf("DockerfilePath returned %q (%s) which does not stat: %v", src.Path, src.From, err)
	}
}

// TestACapabilityReadingIsNotDerivedFromTheEngineReading.
//
// The unifying defect behind P0-1631/P0-1641/P0-1650 was three surfaces reading
// a probe of the DEPENDENCY and publishing it as a claim about the CAPABILITY.
// A fresh manager has answered `docker version` (NewManager does) and has
// observed no container run, so the two readings must disagree on any box with
// a healthy engine. If they agree, the capability has been wired back to the
// dependency and the row is undone.
func TestACapabilityReadingIsNotDerivedFromTheEngineReading(t *testing.T) {
	m := NewManager(DefaultManagerConfig())
	if m.ContainerEngine() != EngineReachable {
		t.Skipf("COULD NOT CHECK (exit 2): this box's container engine is not reachable, so " +
			"the two readings cannot be shown to be independent. This is not a pass.")
	}
	got := m.ContainerCapability()
	if got.Status != CapabilityUnknown {
		t.Errorf("a manager that has never run a container reports capability %q; it must be "+
			"%q. A reachable engine is not a delivered capability (P0-1641).",
			got.Status, CapabilityUnknown)
	}
	if !got.ObservedAt.IsZero() {
		t.Errorf("capability ObservedAt is %v on a manager that has observed nothing; "+
			"'never observed' and 'observed a while ago' must stay distinguishable", got.ObservedAt)
	}
}

// TestAnUnansweredImageQuestionIsNotAnAbsence.
//
// P0-1340's rule, applied to the new probe. `ImageAbsent` is what starts a
// 30-minute build and what makes CreateSandbox refuse, so a probe that was
// killed at its own deadline must not produce it. Driven by pointing
// DOCKER_HOST at a listener that accepts the connection and never speaks —
// the same shape P0-1500's falsification used.
func TestAnUnansweredImageQuestionIsNotAnAbsence(t *testing.T) {
	requireDockerCLI(t)
	// hangingEngine is p0_1340's helper, reused deliberately: one listener
	// shape for "the engine accepts the connection and never speaks", not two
	// that can drift.
	t.Setenv("DOCKER_HOST", hangingEngine(t))
	t.Setenv("DOCKER_CONTEXT", "")

	m := NewManager(DefaultManagerConfig())
	start := time.Now()
	got := m.InspectImage()
	elapsed := time.Since(start)

	if elapsed < ImageInspectBudget/2 {
		t.Skipf("COULD NOT CHECK (exit 2): the silent endpoint answered in %v, well inside the "+
			"%v budget, so no deadline miss was produced and nothing about the no-answer path "+
			"was measured.", elapsed.Round(time.Millisecond), ImageInspectBudget)
	}
	if got != ImageUnknown {
		t.Errorf("InspectImage returned %q against an endpoint that never answered; it must "+
			"return %q. Absence is what triggers a build and a refusal, and a probe we killed "+
			"has not established absence (P0-1340).", got, ImageUnknown)
	}
	if st := m.ImageState(); st.Presence == ImageAbsent {
		t.Error("a non-answer was RECORDED as ImageAbsent; P0-1340's whole finding is that a " +
			"non-answer must move no reading a reader can see")
	}
}

// TestAMissingProductionImageIsAFailure is the gate P0-1633 asked for, stated
// as the property rather than as a skip.
//
// MEASURED AT HEAD FIRST, in a detached worktree at 2f0b4cfd, with the engine
// UP (docker 28.5.1) and NEITHER rigrun-sandbox:latest nor
// rigrun-sandbox-test:latest present: `go test ./internal/sandbox/...` was
// GREEN. That is the whole of P0-1633 — the product named an image that
// existed on no machine on earth and every gate in this repository agreed it
// was fine.
//
// THE PROPERTY IS NOT "THE IMAGE IS PRESENT". A fresh CI runner legitimately
// has no image; the image is built at runtime by design (image.go option (b)).
// The property is that THIS PRODUCT CAN PRODUCE THE IMAGE IT NAMES. A build
// box where the image is absent and the product cannot make it is exactly the
// state a user's machine was in, and it fails here.
//
// IT COSTS A BUILD, ONCE. On a box that already has the image this is one
// `docker image inspect` — sub-second, the common case after the first run.
// On a box without it, it spends the ~91 s the product would have spent
// anyway, which is the honest price of a gate that actually exercises the
// mechanism instead of asserting that a constant is spelled correctly.
func TestAMissingProductionImageIsAFailure(t *testing.T) {
	m := NewManager(DefaultManagerConfig())

	if m.ContainerEngine() != EngineReachable {
		t.Skipf("COULD NOT CHECK (exit 2): this box's container engine is not reachable, so " +
			"whether this product can produce its own image was not measured. This is not a pass.")
	}

	switch m.InspectImage() {
	case ImageUnknown:
		t.Skipf("COULD NOT CHECK (exit 2): the engine would not answer whether %s is present "+
			"within %s. Nothing was measured.", m.config.ImageName, ImageInspectBudget)
	case ImagePresent:
		return
	}

	// GitHub windows-latest runners run Docker Engine in Windows Containers mode
	// (OSType=windows), which cannot build RigRun's Linux python:3.12-slim
	// Dockerfile ("no matching manifest for windows/amd64"). Exercise the real
	// EnsureImage -> docker build (--label dev.rigrun.sandbox-recipe=<digest>)
	// -> InspectImage state machine via a hermetic docker shim instead of
	// skipping or failing on the host daemon OS mismatch.
	if runtime.GOOS == "windows" {
		if osTypeOut, err := exec.Command("docker", "info", "--format", "{{.OSType}}").Output(); err == nil &&
			strings.EqualFold(strings.TrimSpace(string(osTypeOut)), "windows") {
			src, err := DockerfilePath()
			if err != nil {
				t.Fatalf("DockerfilePath: %v", err)
			}
			wantDigest, err := RecipeDigest(src.Path)
			if err != nil {
				t.Fatalf("RecipeDigest: %v", err)
			}
			binDir := t.TempDir()
			tmpStateDir := t.TempDir()
			payloadFile := filepath.Join(tmpStateDir, "payload.txt")
			stateFile := filepath.Join(tmpStateDir, "built_image.txt")
			payload := fmt.Sprintf("sha256:hermetic|{\"%s\":\"%s\"}\n", RecipeLabel, wantDigest)
			if err := os.WriteFile(payloadFile, []byte(payload), 0o600); err != nil {
				t.Fatalf("write docker payload: %v", err)
			}
			script := "@echo off\r\n" +
				"if \"%~1\"==\"info\" exit /b 0\r\n" +
				"if \"%~1\"==\"version\" exit /b 0\r\n" +
				"if \"%~1\"==\"image\" (\r\n" +
				"  if exist \"" + stateFile + "\" (\r\n" +
				"    type \"" + stateFile + "\"\r\n" +
				"    exit /b 0\r\n" +
				"  )\r\n" +
				"  exit /b 1\r\n" +
				")\r\n" +
				"if \"%~1\"==\"build\" (\r\n" +
				"  echo %* | findstr /C:\"" + RecipeLabel + "=" + wantDigest + "\" >nul\r\n" +
				"  if errorlevel 1 exit /b 1\r\n" +
				"  copy /Y \"" + payloadFile + "\" \"" + stateFile + "\" >nul\r\n" +
				"  exit /b 0\r\n" +
				")\r\n" +
				"exit /b 1\r\n"
			if err := os.WriteFile(filepath.Join(binDir, "docker.cmd"), []byte(script), 0o755); err != nil {
				t.Fatalf("write docker shim: %v", err)
			}
			t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
			m = NewManager(DefaultManagerConfig())
			t.Cleanup(m.Cleanup)
		}
	}

	t.Logf("%s is absent on this box; asking the product to produce it (P0-1631's exact "+
		"condition). This is the one expensive test in this package.", m.config.ImageName)

	st := m.EnsureImage()
	if !st.Building && st.Presence != ImagePresent {
		t.Fatalf("the sandbox image %s is not on this machine and EnsureImage started no build "+
			"(presence=%s failed=%q). THE PRODUCT NAMES AN IMAGE IT CANNOT PRODUCE, which is "+
			"P0-1631: every install got `pull access denied for rigrun-sandbox` on the first line "+
			"of code it ran.", m.config.ImageName, st.Presence, st.FailReason)
	}

	deadline := time.Now().Add(10 * time.Minute)
	for time.Now().Before(deadline) {
		st = m.ImageState()
		if st.Presence == ImagePresent && !st.Building {
			return
		}
		if !st.Building && st.FailReason != "" {
			t.Fatalf("the product tried to build %s and could not: %s\nIf this box has no network "+
				"the build genuinely cannot run, but that is not a pass — the capability is "+
				"unavailable here and this gate says so rather than going quiet.",
				m.config.ImageName, st.FailReason)
		}
		time.Sleep(2 * time.Second)
	}
	t.Fatalf("the product has been building %s for 10 minutes without finishing or failing; "+
		"nothing was established either way", m.config.ImageName)
}

// TestAnImageBuiltFromADIFFERENTRECIPEIsNotThisBuildsImage.
//
// The upgrade defect the fix would otherwise have left. Image presence is a
// binary question, so a machine that built rigrun-sandbox:latest once would
// keep it forever: ship a new recipe — a base-layer security update, a package
// the product now needs — and every existing install keeps running the OLD
// container while /health reports the capability ready. That is P0-1631's own
// shape, one upgrade later, and it is worse because nothing would ever say so.
//
// Driven end-to-end rather than by unit-testing the digest function: a
// throwaway tag is built with a deliberately wrong label and the manager is
// asked what it sees. A digest test would pass while the label was never
// applied.
func TestAnImageBuiltFromADIFFERENTRECIPEIsNotThisBuildsImage(t *testing.T) {
	requireDockerCLI(t)
	m := NewManager(DefaultManagerConfig())
	if m.ContainerEngine() != EngineReachable {
		t.Skipf("COULD NOT CHECK (exit 2): no reachable container engine.")
	}

	src, err := DockerfilePath()
	if err != nil {
		t.Fatalf("COULD NOT CHECK (exit 2): no recipe resolvable: %v", err)
	}
	want, err := RecipeDigest(src.Path)
	if err != nil {
		t.Fatalf("COULD NOT CHECK (exit 2): recipe not digestible: %v", err)
	}
	if len(want) != 16 {
		t.Fatalf("RecipeDigest returned %q, want 16 hex characters", want)
	}

	// A one-layer throwaway image, so this costs a fraction of a second and
	// leaves nothing behind. FROM scratch needs no network and no registry.
	tag := "rigrun-sandbox-recipe-probe:latest"
	df := filepath.Join(t.TempDir(), "Dockerfile")
	if err := os.WriteFile(df, []byte("FROM scratch\n"), 0o600); err != nil {
		t.Fatalf("COULD NOT CHECK (exit 2): %v", err)
	}
	defer func() {
		_ = exec.Command("docker", "rmi", "-f", tag).Run()
	}()

	build := func(label string) {
		t.Helper()
		args := []string{"build", "-t", tag, "-f", df}
		if label != "" {
			args = append(args, "--label", RecipeLabel+"="+label)
		}
		args = append(args, filepath.Dir(df))
		out, err := exec.Command("docker", args...).CombinedOutput()
		if err != nil {
			t.Skipf("COULD NOT CHECK (exit 2): could not build the probe image (%v): %s",
				err, strings.TrimSpace(string(out)))
		}
	}

	probe := ManagerConfig{ImageName: tag, MaxSandboxes: 1,
		IdleTimeout: time.Minute, MaxOutputBytes: 1024}

	// THE ARM THE FIRST VERSION OF THIS TEST DID NOT HAVE, and it is the one
	// that caught a vacuous pass in the fix itself. An image with NO labels at
	// all — which is what a hand-built image and every pre-P0-1631 install has —
	// made `{{index .Config.Labels "..."}}` exit 1 with "index of untyped nil",
	// and InspectImage read that CLI failure as "the image is absent". The
	// answer was right and the reason was a template error, so any unrelated
	// inspect failure would have triggered a rebuild the same way. Every arm
	// below had a label, so none of them could see it.
	build("") // no label at all
	if got := inspectOrSkip(t, NewManager(probe), "unlabelled"); got != ImageAbsent {
		t.Errorf("an UNLABELLED image reads as %q; it must read as %q. Every install made "+
			"before P0-1631 has one, and it has to be rebuilt rather than trusted.",
			got, ImageAbsent)
	}

	build("deadbeefdeadbeef") // a recipe that is not the one this build ships
	if got := inspectOrSkip(t, NewManager(probe), "differently-labelled"); got != ImageAbsent {
		t.Errorf("an image labelled with a DIFFERENT recipe reads as %q; it must read as %q so "+
			"the provisioning path rebuilds it. Otherwise an upgrade leaves every existing "+
			"machine running the old container while /health calls the capability ready.",
			got, ImageAbsent)
	}

	build(want) // the recipe this build actually ships
	if got := inspectOrSkip(t, NewManager(probe), "current-recipe"); got != ImagePresent {
		t.Errorf("an image labelled with THIS build's recipe reads as %q; it must read as %q, or "+
			"every launch rebuilds a 1.35 GB image it already has", got, ImagePresent)
	}
}

// inspectOrSkip runs InspectImage and separates a WRONG verdict from an
// UNMEASURABLE one.
//
// FINISH.md P0-1627, third instance. `ImageUnknown` is not a wrong answer --
// it is the answer P0-1631 built for "the container engine did not answer",
// and under a full `go test ./...` this box misses the 5 s probe budget while
// the rest of the suite drives containers at the same daemon. Reading that as
// a failed staleness check accuses the product of a defect the harness caused.
//
// NOT VACUOUS: the skip is gated on the manager having RECORDED a no-answer.
// A regression that returned ImageUnknown without asking leaves NoAnswer() at
// zero and still fails, which is the branch that matters.
func inspectOrSkip(t *testing.T, m *Manager, arm string) ImagePresence {
	t.Helper()
	got := m.InspectImage()
	if got == ImageUnknown {
		// BOTH counters. `probeDocker` and `InspectImage` have SEPARATE
		// deadlines, and the first version of this helper read only the
		// former -- so an inspect that timed out on its OWN budget left
		// NoAnswer() at zero and fell through to a failure accusing the
		// product of a defect the harness caused. FINISH.md P0-1725 is that
		// same discriminator applied to the wrong counter, one wave earlier.
		if _, n := m.NoAnswer(); n > 0 || m.ImageNoAnswers() > 0 {
			t.Skipf("COULD NOT CHECK (exit 2): the engine did not answer inside %s while "+
				"inspecting the %s image (probe no-answers=%d, image no-answers=%d), so "+
				"staleness was not measured on this run. This is NOT a pass.",
				ProbeBudget, arm, n, m.ImageNoAnswers())
		}
	}
	return got
}

// --------------------------------------------------------------- helpers

func readShippedDockerfile(t *testing.T) string {
	t.Helper()
	src, err := DockerfilePath()
	if err != nil {
		t.Fatalf("COULD NOT CHECK (exit 2): no sandbox Dockerfile resolvable (%v)", err)
	}
	b, err := os.ReadFile(src.Path)
	if err != nil {
		t.Fatalf("COULD NOT CHECK (exit 2): %s is unreadable: %v", src.Path, err)
	}
	return string(b)
}

// TestCreateSandboxRefusesOnAKnownAbsentImageWithoutShellingOut.
//
// The refusal that replaces Docker's own "pull access denied ... Run 'docker
// run --help'" stderr. It is driven with a manager pointed at an image name
// that cannot exist, so it does not depend on the state of the owner's box.
func TestCreateSandboxRefusesOnAKnownAbsentImageWithoutShellingOut(t *testing.T) {
	cfg := DefaultManagerConfig()
	cfg.ImageName = "rigrun-sandbox-p0-1631-absent-on-purpose:latest"
	m := NewManager(cfg)

	if m.ContainerEngine() != EngineReachable {
		t.Skipf("COULD NOT CHECK (exit 2): no reachable container engine, so the engine cannot " +
			"be asked whether this deliberately-absent image is absent.")
	}
	if got := m.InspectImage(); got != ImageAbsent {
		t.Skipf("COULD NOT CHECK (exit 2): the engine answered %q for an image that should not "+
			"exist; the premise of this test does not hold on this box.", got)
	}

	_, err := m.CreateSandbox("conv-p0-1631", "UNCLASSIFIED", DefaultSandboxConfig())
	if !errors.Is(err, ErrImageAbsent) {
		t.Fatalf("CreateSandbox returned %v; it must refuse with ErrImageAbsent so the HTTP "+
			"layer can say \"RigRun is preparing the container\" instead of forwarding a third "+
			"party's stderr and a terminal instruction to the user (P0-1631, P0-1624)", err)
	}
	if err != nil && strings.Contains(err.Error(), "docker run") {
		t.Errorf("the refusal mentions `docker run`: %v — the user-facing path must not name a "+
			"command to run", err)
	}
}
