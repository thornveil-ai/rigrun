// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

const airGappedSandboxImageReason = "RigRun has not built the container it runs code in, because Air-gapped is on and building it needs the internet. Code execution stays off until Air-gapped is turned off once so it can be built."

// IMAGE PROVISIONING — HOW `rigrun-sandbox:latest` GETS ONTO A USER'S MACHINE
//
// FINISH.md P0-1631. Before this file there was no answer to that question.
// The image name is compiled into the product at types.go:47 and :183; the only
// thing that built it was a hand-typed `docker build` line in a COMMENT at the
// top of sandbox/Dockerfile. Nothing in .github/workflows/, before-pack.js,
// after-pack.js, electron-builder.yml or rigrun-desktop/scripts/ built it, the
// installer did not carry it, and no registry served it. A stranger who
// installed RigRun, installed Docker, and did everything else right got
//
//     pull access denied for rigrun-sandbox, repository does not exist
//
// on the first line of code they tried to run.
//
// THE THREE WAYS TO FIX IT, AND WHY THIS ONE.
//
//  (a) BUILD DURING PACKAGING AND SHIP THE IMAGE. Rejected on a measurement,
//      not a feeling: the image this Dockerfile produces is 1.35 GB (`docker
//      images rigrun-sandbox` after a clean build on the owner's box). The
//      whole Windows installer is ~200 MB today. It is also a LINUX image, so
//      it would have to ride inside the macOS and Windows installers to be
//      useful, and every packaging leg — including the macOS one this repo has
//      never been able to run (P5-7) — would need a working Docker daemon on
//      the build machine. GitHub release assets cap at 2 GB.
//
//  (b) BUILD ON FIRST USE FROM A DOCKERFILE THE INSTALLER CARRIES.  <-- chosen
//      The Dockerfile is 1.9 KB. Measured cold on the owner's box: 91 s wall
//      clock, including pulling python:3.12-slim and every pip wheel. The user
//      never sees a terminal — the server runs the build itself, in the
//      background, and says so. It needs the network, but so does a pull, so
//      this adds no requirement that (c) would not also impose.
//
//  (c) PUBLISH TO A REGISTRY. Ruled out twice over. It is not $0 at any volume
//      the product would reach, and the free case — GHCR for a PUBLIC package —
//      is unavailable because thornveil-ai/rigrun is private and publication is
//      gated behind a decision this code cannot make (electron-builder.yml's
//      `publish:` comment, FINISH.md P5-14/P5-12). If the repo is ever
//      published, (c) becomes worth re-deriving: it would turn 91 s of build
//      into ~40 s of pull. It would NOT remove this file, because an air-gapped
//      install has no registry either and the Dockerfile is what it has.
//
// THE PART THAT IS NOT OPTIONAL, WHICHEVER IS CHOSEN: the Dockerfile has to be
// IN the installer. DockerfilePath resolves it beside the server's own
// executable, which is the shape .github/scripts/check-packaging.mjs RULE 4
// scans for — so adding this code FAILS the packaging gate until
// electron-builder.yml and rigrun-desktop/scripts/backend-payload.json carry
// it, and rigrun-desktop/scripts/after-pack.js then proves it physically landed
// in the artefact. That is deliberate: P0-1631 happened because the product's
// dependence on an artefact was invisible to every gate.

// ImageBuildBudget is how long a build gets before it is abandoned.
//
// The measured cold build is 91 s. This is 20x that, because the variable it
// has to absorb is the user's network rather than the CPU: the build pulls a
// ~50 MB base layer and ~700 MB of wheels, and a slow line is a legitimate
// state to be patient with. It is NOT a per-request cost — nothing on an HTTP
// path waits on this; see EnsureImage, which never blocks its caller.
const ImageBuildBudget = 30 * time.Minute

// ImageInspectBudget bounds the "is the image here" question.
//
// `docker image inspect` is a local metadata read; it is in the same cost class
// as the `docker version` probe P0-1340 measured at 183 ms median. The budget
// matches ProbeBudget for the same reason: a miss at 29x the median means
// something is wrong rather than that the box was busy.
const ImageInspectBudget = ProbeBudget

// ImageBuildRetryAfter is how long a FAILED build is left alone.
//
// Without it the pool's 30 s tick would re-run a 30-minute build forever on a
// machine with no network, which is a worse defect than the one being fixed. A
// failure is recorded with its reason and its age instead, and /health can say
// so.
const ImageBuildRetryAfter = 10 * time.Minute

// RecipeLabel is the Docker label the built image carries, holding a digest of
// the Dockerfile it was built from.
//
// WITHOUT IT THE FIX HAS AN UPGRADE DEFECT AS BAD AS THE ONE IT CLOSES. Image
// presence is a binary question — `rigrun-sandbox:latest` either exists or it
// does not — so a machine that built the image once would keep it forever. Ship
// a new RigRun with a new recipe (a security update to the base layer, a
// package the product now needs) and every existing install runs the OLD
// container, silently, for the life of the machine, while /health reports the
// capability ready. That is the same shape as P0-1631: a claim about an
// artefact nobody checked.
//
// The label is applied by `docker build --label`, NOT by a LINE IN THE
// DOCKERFILE. A label in the recipe would be part of the text being digested,
// so the digest would have to be written into the file that produces it.
const RecipeLabel = "dev.rigrun.sandbox-recipe"

// RecipeDigest returns the digest of a Dockerfile's bytes, as the label value.
//
// sha256 of the file, truncated to 16 hex characters. Truncated because it is
// an equality check against a value this same code wrote, not a signature: the
// threat it answers is "the recipe changed", not "someone forged a label", and
// a machine that can forge a Docker label can replace the image.
func RecipeDigest(path string) (string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	// Line endings are normalised first. This repository is LF throughout
	// (.gitattributes) but an installer unpacking onto Windows and a developer
	// checkout must not disagree about whether the recipe changed, and a CRLF
	// difference is not a recipe difference.
	b = bytes.ReplaceAll(b, []byte("\r\n"), []byte("\n"))
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])[:16], nil
}

// ErrImageAbsent is returned by CreateSandbox when the engine is reachable but
// the sandbox image is not on this machine.
//
// It exists so the HTTP layer can tell "this machine cannot run containers"
// from "this machine has not finished preparing the container yet". Those look
// identical in a 503 and they are not the same thing to a user: one is a
// property of their computer and the other resolves itself in about 91 s.
var ErrImageAbsent = errors.New("the sandbox container image is not on this machine yet")

// ImagePresence is the THREE-valued answer to "is the image here".
//
// Same discipline as EngineStatus (P0-1500) and for the same reason: the zero
// value is the one that does not authorise anything. A `docker image inspect`
// that times out has not established absence, and "absent" is what would
// trigger a 30-minute build.
type ImagePresence int

const (
	// ImageUnknown means nobody answered. Not evidence of absence.
	ImageUnknown ImagePresence = iota
	// ImagePresent means the engine answered and the image is here.
	ImagePresent
	// ImageAbsent means the engine answered and the image is not here.
	ImageAbsent
)

// String renders the presence for logs and for the reasons users read.
func (p ImagePresence) String() string {
	switch p {
	case ImagePresent:
		return "present"
	case ImageAbsent:
		return "absent"
	case ImageUnknown:
		return "unknown"
	default:
		return fmt.Sprintf("ImagePresence(%d)", int(p))
	}
}

// DockerfileSource is where the Dockerfile was found, named so that evidence
// says which file it built from instead of leaving it to be inferred from the
// environment of whoever collected it.
//
// Same lesson as ProbeEndpoint (P0-1501): an instrument that does not name what
// it measured is an instrument that can be wrong invisibly.
type DockerfileSource struct {
	Path string
	// From is "RIGRUN_SANDBOX_DOCKERFILE", "beside the executable", or
	// "source checkout".
	From string
}

// DockerfilePath resolves the Dockerfile this server would build the sandbox
// image from, and says where it found it.
//
// THE ENVIRONMENT VARIABLE IS CONFIGURATION, NOT ISOLATION, AND THAT
// DISTINCTION IS THE WHOLE OF WAVE 60's VACUOUS-PASS FAMILY. P0-1632 is a
// harness that set RIGRUN_SERVER_URL "for isolation" and the product read it as
// a setting, so every packaged run skipped first-run. Ask of every variable:
// does the code under test read this? This one is read here, by the product, on
// purpose — a test or an operator pointing at a different Dockerfile is
// choosing what gets built. It is not a way to isolate a run, and a harness
// that sets it is measuring a different image.
func DockerfilePath() (DockerfileSource, error) {
	if p := strings.TrimSpace(os.Getenv("RIGRUN_SANDBOX_DOCKERFILE")); p != "" {
		if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
			return DockerfileSource{Path: p, From: "RIGRUN_SANDBOX_DOCKERFILE"}, nil
		}
		return DockerfileSource{}, fmt.Errorf(
			"RIGRUN_SANDBOX_DOCKERFILE names %q, which is not a readable file", p)
	}

	// The installed shape. electron-builder puts rigrun-server.exe at
	// resources/backend/, so filepath.Dir(exePath) is resources/backend and the
	// Dockerfile has to arrive at resources/backend/sandbox/Dockerfile.
	// check-packaging.mjs RULE 4 reads this literal and requires the
	// extraResources entry that delivers it.
	exePath, exeErr := os.Executable()
	if exeErr == nil {
		candidate := filepath.Join(filepath.Dir(exePath), "sandbox", "Dockerfile")
		if fi, err := os.Stat(candidate); err == nil && !fi.IsDir() {
			return DockerfileSource{Path: candidate, From: "beside the executable"}, nil
		}
	}

	// The source-checkout shape, for `go run ./cmd/serve` and for tests. Walk
	// up from the working directory looking for go-server/sandbox/Dockerfile,
	// because a Go test's working directory is its own package directory.
	if wd, err := os.Getwd(); err == nil {
		dir := wd
		for i := 0; i < 8; i++ {
			candidate := filepath.Join(dir, "go-server", "sandbox", "Dockerfile")
			if fi, err := os.Stat(candidate); err == nil && !fi.IsDir() {
				return DockerfileSource{Path: candidate, From: "source checkout"}, nil
			}
			candidate = filepath.Join(dir, "sandbox", "Dockerfile")
			if fi, err := os.Stat(candidate); err == nil && !fi.IsDir() {
				return DockerfileSource{Path: candidate, From: "source checkout"}, nil
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}

	where := "(os.Executable failed)"
	if exeErr == nil {
		if exe, err := os.Executable(); err == nil {
			where = filepath.Join(filepath.Dir(exe), "sandbox", "Dockerfile")
		}
	}
	return DockerfileSource{}, fmt.Errorf(
		"no sandbox Dockerfile found; this build looked beside its own executable at %s "+
			"and in the surrounding source tree", where)
}

// imageProvision is the state of this server's attempts to put the sandbox
// image on this machine.
//
// It is a RECORD OF ATTEMPTS, not a prediction, which is the same shape P0-432
// imposed on the reachability reading: every field below can be published with
// an age, and none of them is offered as a fact about the present.
type imageProvision struct {
	mu sync.Mutex

	// building is the single-flight latch. One build at a time, however many
	// callers find the image missing at once.
	building  bool
	startedAt time.Time

	// lastPresence is the most recent ANSWERED inspect, with its timestamp. A
	// non-answer moves neither (P0-1340).
	lastPresence   ImagePresence
	lastPresenceAt time.Time

	// failedAt / failReason record the last build that finished badly, so the
	// retry can be backed off and /health can say why rather than going quiet.
	failedAt   time.Time
	failReason string

	// builds counts completed builds, succeeded or failed, so a test can tell
	// "it did not build" from "it built and the build failed" — the
	// discrimination P0-1628 had to add to a test that could not tell a
	// re-probe from a silent engine.
	builds int
}

// ImageProvisionState is the publishable snapshot of the above.
type ImageProvisionState struct {
	// Image is the tag this server would run.
	Image string
	// Presence is the last ANSWERED inspect. ImageUnknown when none has
	// answered.
	Presence ImagePresence
	// PresenceAt is when that answer was obtained. Zero means never.
	PresenceAt time.Time
	// Building is true while a build is in flight, and StartedAt is when it
	// began, so a caller can render elapsed time rather than a spinner that
	// says nothing.
	Building  bool
	StartedAt time.Time
	// FailedAt / FailReason describe the last failed build. Zero means none.
	FailedAt   time.Time
	FailReason string
	// Builds is how many builds have COMPLETED, either way.
	Builds int
}

// ImageState returns the provisioning snapshot without asking the engine
// anything. It never blocks and never spawns a process, so /health may call it.
func (m *Manager) ImageState() ImageProvisionState {
	m.image.mu.Lock()
	defer m.image.mu.Unlock()
	return ImageProvisionState{
		Image:      m.config.ImageName,
		Presence:   m.image.lastPresence,
		PresenceAt: m.image.lastPresenceAt,
		Building:   m.image.building,
		StartedAt:  m.image.startedAt,
		FailedAt:   m.image.failedAt,
		FailReason: m.image.failReason,
		Builds:     m.image.builds,
	}
}

// InspectImage asks the engine whether the sandbox image is on this machine.
//
// It SPAWNS A PROCESS, so it is not for /health. Callers: the pool's background
// tick and EnsureImage. Both are off every request path.
//
// A deadline miss returns ImageUnknown and records nothing, for the reason
// P0-1340 gives: a probe we killed has not established absence, and "absent"
// here is what starts a 30-minute build.
func (m *Manager) InspectImage() ImagePresence {
	ctx, cancel := context.WithTimeout(context.Background(), ImageInspectBudget)
	defer cancel()

	// The recipe label is read in the SAME call, because "is it here" and "is it
	// the one this build ships" are one question with one answer and asking
	// them separately is how they drift.
	//
	// `{{json .Config.Labels}}`, NOT `{{index .Config.Labels "..."}}`, AND THIS
	// WAS CAUGHT BY MEASURING RATHER THAN BY READING. An image with NO labels at
	// all carries an untyped nil there, and `index` on it makes the Docker CLI
	// exit 1 with
	//
	//     template parsing error: ... error calling index: index of untyped nil
	//
	// which this function would have read as "the image is absent". It IS absent
	// of the label, so the answer looked right — and it was produced by a
	// template error rather than by an observation, so an unrelated inspect
	// failure would have read the same way and a REBUILD would have been
	// triggered by a formatting bug. A `json` of a nil map is the literal
	// `null`, which unmarshals to a nil map and asserts nothing.
	cmd := exec.CommandContext(ctx, "docker", "image", "inspect",
		"--format", "{{.Id}}|{{json .Config.Labels}}",
		m.config.ImageName)
	cmd.WaitDelay = engineWaitDelay
	var stdout bytes.Buffer
	cmd.Stdout = &stdout

	err := cmd.Run()
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		log.Printf("SANDBOX_IMAGE_NO_ANSWER | image=%s endpoint=%s budget=%s | the engine did not "+
			"answer whether the image is present. This is NOT evidence that it is absent and does "+
			"not start a build.", m.config.ImageName, ProbeEndpoint(), ImageInspectBudget)
		m.availMu.Lock()
		m.imageNoAnswers++
		m.availMu.Unlock()
		return ImageUnknown
	}

	got := ImageAbsent
	if err == nil && strings.TrimSpace(stdout.String()) != "" {
		got = ImagePresent

		// An image built from a DIFFERENT recipe is treated as absent, so the
		// provisioning path rebuilds it. A stale container that /health reports
		// as ready is the P0-1631 shape one upgrade later.
		//
		// A recipe this build cannot read is NOT a reason to discard a working
		// image: that would be a non-answer laundered into a verdict, which is
		// P0-1340's whole finding. The image stays present and the reason is
		// logged.
		parts := strings.SplitN(strings.TrimSpace(stdout.String()), "|", 2)
		onImage := ""
		if len(parts) == 2 {
			var labels map[string]string
			// A nil map (the image has no labels) and an absent key are the
			// same answer here: this image was not built by a RigRun that
			// stamps recipes, so it is not known to be this build's image.
			if err := json.Unmarshal([]byte(strings.TrimSpace(parts[1])), &labels); err == nil {
				onImage = strings.TrimSpace(labels[RecipeLabel])
			}
		}
		if src, srcErr := DockerfilePath(); srcErr == nil {
			if want, digErr := RecipeDigest(src.Path); digErr == nil && want != onImage {
				log.Printf("SANDBOX_IMAGE_STALE | image=%s on_image=%q ships=%q | this machine's "+
					"sandbox container was built from a different recipe than this build of "+
					"RigRun ships, so it will be rebuilt. Code execution is unavailable until "+
					"that finishes; nothing is required of the user.",
					m.config.ImageName, onImage, want)
				got = ImageAbsent
			}
		}
	}

	m.image.mu.Lock()
	prev, had := m.image.lastPresence, !m.image.lastPresenceAt.IsZero()
	m.image.lastPresence = got
	m.image.lastPresenceAt = time.Now()
	m.image.mu.Unlock()

	if !had || prev != got {
		log.Printf("SANDBOX_IMAGE | image=%s presence=%s endpoint=%s",
			m.config.ImageName, got, ProbeEndpoint())
	}
	return got
}

// EnsureImage makes sure the sandbox image exists, and NEVER BLOCKS ITS CALLER.
//
// It returns the current provisioning state immediately. If the image is
// absent, no build is already running, and the last failure is old enough, it
// starts one in the background and returns with Building set.
//
// THE NON-BLOCKING CONTRACT IS THE DESIGN, NOT A CONVENIENCE. A build is
// minutes. Every caller of this is either a background tick or an HTTP handler
// that must answer now; an HTTP handler that waited would turn a launch blocker
// into a hang, which is the harder defect to diagnose. The handler's job is to
// REPORT the state this returns — "RigRun is preparing the container, started
// 40s ago" is a different sentence from "this machine cannot run containers",
// and a user can act on the difference.
func (m *Manager) EnsureImage() ImageProvisionState {
	// Cheap exit: a recent ANSWERED inspect saying present.
	m.image.mu.Lock()
	if m.image.building {
		st := ImageProvisionState{
			Image: m.config.ImageName, Presence: m.image.lastPresence,
			PresenceAt: m.image.lastPresenceAt, Building: true, StartedAt: m.image.startedAt,
			FailedAt: m.image.failedAt, FailReason: m.image.failReason, Builds: m.image.builds,
		}
		m.image.mu.Unlock()
		return st
	}
	m.image.mu.Unlock()

	switch m.InspectImage() {
	case ImagePresent:
		return m.ImageState()
	case ImageUnknown:
		// Nothing was established. Do not build on a silence.
		return m.ImageState()
	}

	if offline.IsOfflineMode() {
		st := m.ImageState()
		st.FailReason = airGappedSandboxImageReason
		return st
	}

	// Absent, measured. Back off from a recent failure rather than looping.
	m.image.mu.Lock()
	if !m.image.failedAt.IsZero() && time.Since(m.image.failedAt) < ImageBuildRetryAfter {
		st := ImageProvisionState{
			Image: m.config.ImageName, Presence: m.image.lastPresence,
			PresenceAt: m.image.lastPresenceAt, Building: false, StartedAt: m.image.startedAt,
			FailedAt: m.image.failedAt, FailReason: m.image.failReason, Builds: m.image.builds,
		}
		m.image.mu.Unlock()
		return st
	}
	if m.image.building {
		m.image.mu.Unlock()
		return m.ImageState()
	}
	m.image.building = true
	m.image.startedAt = time.Now()
	m.image.mu.Unlock()

	go m.buildImage()
	return m.ImageState()
}

// buildImage runs `docker build` from the Dockerfile the installer carries.
//
// The build CONTEXT is the Dockerfile's own directory. That is correct only
// because this Dockerfile has no COPY and no ADD — it is a pure FROM/RUN
// recipe — which is also why a single 1.9 KB file is enough to ship.
// TestShippedDockerfileNeedsNoBuildContext holds that property, because a COPY
// added later would silently produce a broken image rather than a failed build.
func (m *Manager) buildImage() {
	defer func() {
		m.image.mu.Lock()
		m.image.building = false
		m.image.builds++
		m.image.mu.Unlock()
	}()

	src, err := DockerfilePath()
	if err != nil {
		m.recordBuildFailure(fmt.Sprintf("RigRun could not find the container recipe it ships: %v", err))
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), ImageBuildBudget)
	defer cancel()

	started := time.Now()
	log.Printf("SANDBOX_IMAGE_BUILD_START | image=%s dockerfile=%s (%s) endpoint=%s budget=%s | "+
		"this machine does not have the sandbox image, so RigRun is building it. Code execution "+
		"is unavailable until it finishes; nothing is required of the user.",
		m.config.ImageName, src.Path, src.From, ProbeEndpoint(), ImageBuildBudget)

	args := []string{"build", "-t", m.config.ImageName, "-f", src.Path}
	if digest, err := RecipeDigest(src.Path); err == nil {
		// Stamped so the NEXT launch can tell this image from one built by an
		// older RigRun with a different recipe. See RecipeLabel.
		args = append(args, "--label", RecipeLabel+"="+digest)
	} else {
		log.Printf("SANDBOX_IMAGE_BUILD_UNSTAMPED | image=%s | the recipe could not be digested "+
			"(%v), so this image will carry no recipe label and a later build of RigRun will "+
			"rebuild it rather than trust it", m.config.ImageName, err)
	}
	args = append(args, filepath.Dir(src.Path))

	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.WaitDelay = engineWaitDelay
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	runErr := cmd.Run()
	elapsed := time.Since(started)

	if runErr != nil {
		if noAnswer := noAnswerErr(ctx, "docker build"); noAnswer != nil {
			m.recordBuildFailure(fmt.Sprintf(
				"the container engine did not finish building the sandbox image within %s",
				ImageBuildBudget))
			return
		}
		// The engine's own stderr is NOT forwarded to a user (P0-194/P0-1624:
		// it ends in "Run 'docker build --help'", which is homework). It is
		// logged, where an operator can read it, and the user-facing reason is
		// written in the product's words.
		log.Printf("SANDBOX_IMAGE_BUILD_ERR | image=%s elapsed=%s error=%v stderr=%s",
			m.config.ImageName, elapsed.Round(time.Second), runErr,
			strings.TrimSpace(tailLines(stderr.String(), 12)))
		m.recordBuildFailure("RigRun could not build the sandbox container on this machine. " +
			"The build needs to reach the container registry the recipe is based on, so this " +
			"usually means the network was unavailable while it ran.")
		return
	}

	m.image.mu.Lock()
	m.image.failedAt = time.Time{}
	m.image.failReason = ""
	m.image.lastPresence = ImagePresent
	m.image.lastPresenceAt = time.Now()
	m.image.mu.Unlock()

	log.Printf("SANDBOX_IMAGE_BUILD_OK | image=%s elapsed=%s dockerfile=%s | code execution in a "+
		"container is now possible on this machine",
		m.config.ImageName, elapsed.Round(time.Second), src.Path)
}

func (m *Manager) recordBuildFailure(reason string) {
	m.image.mu.Lock()
	m.image.failedAt = time.Now()
	m.image.failReason = reason
	m.image.mu.Unlock()
	log.Printf("SANDBOX_IMAGE_BUILD_FAILED | image=%s retry_after=%s | %s",
		m.config.ImageName, ImageBuildRetryAfter, reason)
}

// tailLines keeps the last n lines of s, for logs that must not carry a whole
// build transcript.
func tailLines(s string, n int) string {
	lines := strings.Split(strings.TrimRight(s, "\r\n"), "\n")
	if len(lines) <= n {
		return strings.Join(lines, "\n")
	}
	return strings.Join(lines[len(lines)-n:], "\n")
}
