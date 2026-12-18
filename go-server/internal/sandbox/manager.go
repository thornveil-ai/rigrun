// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"bytes"
	"context"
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

	"crypto/rand"
	"encoding/hex"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

// MANAGER: Docker container lifecycle management
//
// Uses os/exec to call the Docker CLI directly, avoiding the Docker Go SDK
// dependency. All container operations are performed through `docker` commands.

// Manager manages the lifecycle of sandbox Docker containers.
type Manager struct {
	// sandboxes maps sandbox ID -> *Sandbox
	sandboxes map[string]*Sandbox

	// conversationMap maps conversation ID -> sandbox ID for affinity
	conversationMap map[string]string

	mu     sync.RWMutex
	config ManagerConfig

	// ------------------------------------------------------------------
	// FINISH.md P0-432 — THE REACHABILITY READING HAD NO EXPIRY AND NO AGE.
	//
	// `available` was written exactly once, by NewManager, and read forever
	// after. It is the bit /health publishes as `isolated` and the bit
	// handleCodegenExecute branches on, so a server that started with Docker
	// up and lost the daemon an hour later still answered from a measurement
	// taken at boot — and a server that started WITHOUT Docker never noticed
	// the user starting it, which made "install Docker" carry a silent "then
	// restart RigRun" (P0-194's family).
	//
	// The coherence test between /health and the execution branch could not
	// catch either, because both halves read the same stale bit, which is
	// exactly why they agreed.
	//
	// Three things changed and none of them is only a TTL:
	//
	//  1. The reading carries WHEN it was taken. A bit without an age cannot
	//     be told apart from a fact.
	//  2. It is refreshed, single-flight and off the caller's path, once it is
	//     older than AvailabilityTTL. Lazily, not on a ticker: a server nobody
	//     is asking spawns no `docker info`.
	//  3. Past AvailabilityUnknownAfter the reading is not offered at all.
	//     /health then reports status "unknown" with isolated null, and a
	//     caller ABOUT TO RUN CODE (IsAvailable) blocks for one real ping
	//     rather than branching on a guess.
	//
	// Point 3 is the part a TTL alone does not give you. No refresh interval,
	// however short, can make /health's `isolated` a fact: it is a claim about
	// a FUTURE execution, and the daemon can stop between the poll and the run.
	// A fresher wrong answer is a more believable wrong answer. So the age
	// travels with the reading, and past the horizon the honest answer is that
	// there isn't one yet.
	// ------------------------------------------------------------------

	// availMu guards available, availableAt and refreshing. Deliberately NOT
	// mu: mu is held across container lifecycle work, and a health poll must
	// not queue behind a `docker run`.
	availMu sync.RWMutex

	// available indicates whether Docker was reachable as of availableAt.
	available bool

	// availableAt is when that reading was taken. Zero means never.
	availableAt time.Time

	// refreshing is the single-flight latch: one background ping at a time,
	// however many callers find the reading stale at once.
	refreshing bool

	// lastProbeAt is when a probe last FINISHED, answered or not.
	//
	// P0-1340. It is distinct from availableAt, which only moves when the
	// engine actually answered. A container engine that never answers must not
	// be re-probed once per /health poll, and its READING must still age toward
	// `unknown` — one timestamp cannot do both jobs.
	lastProbeAt time.Time

	// noAnswerAt is when a probe last ENDED WITHOUT AN ANSWER, and noAnswers
	// counts how many have.
	//
	// P0-1500. P0-1340 correctly stopped recording a non-answer as a reading,
	// and in doing so removed the only trace it left: /health went from
	// claiming `unavailable` to saying `unknown`, which is honest but is the
	// same thing it says when the server has simply not been asked yet. So a
	// container engine that has been hanging for an hour and a freshly booted
	// server were indistinguishable on the one endpoint that reports this.
	//
	// Not recording a non-answer as a READING and not recording that it
	// HAPPENED are different requirements. This is the second one.
	noAnswerAt time.Time
	noAnswers  int

	// imageNoAnswers counts inspects that ended WITHOUT AN ANSWER.
	//
	// Separate from noAnswers above, and the separation is the point:
	// InspectImage has its OWN deadline (ImageInspectBudget) and can return
	// ImageUnknown without probeDocker ever running. A test that read
	// NoAnswer() to tell "wrong" from "unmeasurable" therefore saw zero and
	// reported a defect -- FINISH.md P0-1725 is the same discriminator applied
	// to the wrong counter, by the lead, one wave earlier.
	imageNoAnswers int

	// reapNoAnswers counts sweep listings that ended WITHOUT AN ANSWER.
	//
	// The THIRD such counter, and separate from the two above for the reason
	// P0-1763 records at length: `docker ps` in SweepOrphans has its own
	// deadline (ReapBudget) on its own path, and a test that read one of these
	// counters while meaning another is how P0-1725's fix failed a wave after
	// it landed. Three deadlines, three counters, each named after its path.
	reapNoAnswers int

	// owner is this process's identity and its OS lease. FINISH.md P0-1664:
	// it is what lets a LATER process prove that this one died, on every exit
	// path including the ones that run no code of ours. See owner.go.
	owner *ownerLease

	// image is this server's record of getting the sandbox image ONTO this
	// machine. FINISH.md P0-1631: before image.go there was no such record,
	// because there was no mechanism — the image name was compiled in and
	// nothing anywhere built or fetched it. See image.go.
	image imageProvision

	// capability is the record of whether code has actually RUN in a
	// container, which is a different question from whether the engine
	// answered. FINISH.md P0-1631/P0-1641/P0-1650. See capability.go.
	capability capabilityRecord

	// stopCleanup signals the idle cleanup goroutine to stop
	stopCleanup chan struct{}

	// cleanupOnce makes Cleanup idempotent. See Cleanup (P0-505).
	cleanupOnce sync.Once
}

// AvailabilityTTL is how long a reachability reading is treated as describing
// the present. Past it the next reader triggers a refresh in the background
// and still gets the old value — with its age attached, so it can see that.
//
// The refresh never runs on the caller's path except in the one case below:
// /health is polled, and an endpoint that spawns a subprocess per poll is a
// worse defect than the one being fixed.
//
// CORRECTED, P0-1340. This comment used to justify that with "`docker info`
// costs ~760 ms (772/756/762 ms over three runs)". Those three runs were one
// quiet window; re-measured over 400+ samples on the same box, `docker info`
// runs 1.3 s median with a 12.3 s tail, which is how it came to blow through
// its own 5 s deadline on a perfectly healthy engine. The probe is now
// `docker version` at 172 ms median / 297 ms max — see probeDocker — so the
// trade-off this constant encodes is worth re-deriving rather than inheriting.
//
// RE-DERIVED, P0-1500, AND THE ANSWER IS STILL NO. The 8.5x cheaper probe was
// supposed to make a synchronous /health probe affordable, which would have
// turned `isolated` from a prediction into a measurement. Four measurements,
// and three of them say don't:
//
//  1. `/health` IS UNAUTHENTICATED — auth_middleware.go's publicPaths. A
//     synchronous probe makes an anonymous GET spawn a process. That is not a
//     latency trade, it is a process-spawn amplifier reachable without a
//     credential, and it is the one argument here that no amount of cheapness
//     answers.
//  2. The cost ratio is not 8.5x, it is 1,830x. A cached /health poll is
//     0.1 ms (20 polls in 2 ms, measured); the probe is 183 ms median, 409 ms
//     p100 over 60 fresh processes, and 5 s when the engine hangs — which is
//     the exact condition a health endpoint most needs to stay answerable in.
//  3. IT WOULD NOT BUY FRESHNESS ANYWAY, and this is the measurement that
//     actually settles it. The desktop polls /health every 30 s
//     (use-backend-status.ts POLL_INTERVAL_MS) and this TTL is 30 s, so the
//     lazy refresh already fires about once per poll. The published reading's
//     age is bounded by the POLL interval, not by this constant — lowering the
//     TTL moves nothing while the poll is the slower clock.
//  4. And it still would not be a measurement. `isolated` is a claim about a
//     FUTURE execution; the engine can stop between the poll and the run. The
//     place that genuinely needs a fresh answer is the execution decision, and
//     ContainerEngine already probes synchronously there — on a path that is
//     authenticated, user-initiated, and about to spend far more than 183 ms.
//
// So the freshness that matters was moved to where the decision is made, and
// /health keeps publishing a reading WITH ITS AGE (P0-432), which is the honest
// shape for something that cannot be a fact.
const AvailabilityTTL = 30 * time.Second

// AvailabilityUnknownAfter is when a reading stops being offered as an answer.
//
// It is reachable in normal operation precisely BECAUSE the refresh is lazy: a
// server nobody has asked for an hour holds an hour-old reading, and the honest
// answer to the first question after that hour is "I do not know yet, asking
// now" — not the hour-old bit.
const AvailabilityUnknownAfter = 5 * time.Minute

// NewManager creates a new sandbox manager. It pings Docker to determine
// availability. If Docker is unreachable, the manager still initializes
// but IsAvailable() returns false, triggering host-based fallback.
func NewManager(config ManagerConfig) *Manager {
	if config.MaxSandboxes <= 0 {
		config.MaxSandboxes = DefaultManagerConfig().MaxSandboxes
	}
	if config.IdleTimeout <= 0 {
		config.IdleTimeout = DefaultManagerConfig().IdleTimeout
	}
	if config.MaxOutputBytes <= 0 {
		config.MaxOutputBytes = DefaultManagerConfig().MaxOutputBytes
	}
	if config.ImageName == "" {
		config.ImageName = DefaultManagerConfig().ImageName
	}

	m := &Manager{
		sandboxes:       make(map[string]*Sandbox),
		conversationMap: make(map[string]string),
		config:          config,
		stopCleanup:     make(chan struct{}),
		// P0-1664. Taken HERE, before any container can be created, because a
		// container labelled with an instance whose lease was never taken is
		// one no later process can prove orphaned. The lease costs one file
		// open; it spawns nothing and cannot fail the server.
		owner: newOwnerLease(),
	}

	// Check Docker availability by pinging the daemon. P0-432: the reading is
	// stamped, so every later reader can see how old it is.
	//
	// P0-1340: only a real answer is recorded. If the engine does not answer
	// inside the budget, availableAt stays zero and /health says `unknown` with
	// `isolated: null` — which is the state P0-432 built and which, until now,
	// nothing could reach, because every non-answer was laundered into a
	// definite `false`.
	reachable, answered := m.probeDocker()
	if answered {
		m.setAvailability(reachable)
	}
	switch {
	case !answered:
		log.Printf("SANDBOX_MANAGER | docker_available=unknown owner=%s endpoint=%s image=%s max_sandboxes=%d "+
			"(the container engine did not answer within %s; this server will say so rather than "+
			"claim the engine is stopped)", m.InstanceID(), ProbeEndpoint(), config.ImageName, config.MaxSandboxes, ProbeBudget)
	case reachable:
		log.Printf("SANDBOX_MANAGER | docker_available=true owner=%s endpoint=%s image=%s max_sandboxes=%d",
			m.InstanceID(), ProbeEndpoint(), config.ImageName, config.MaxSandboxes)
	default:
		// Deliberately not "will fall back": since P0-6 the fallback is
		// authorised per classification by sandbox.host_execution, and saying
		// otherwise here is how the missing control stayed invisible.
		log.Printf("SANDBOX_MANAGER | docker_available=false owner=%s "+
			"(host execution is limited by sandbox.host_execution in ~/.rigrun/config.toml; "+
			"default: UNCLASSIFIED only, SECRET and above never)", m.InstanceID())
	}

	// Start idle cleanup goroutine
	go m.cleanupIdle()

	return m
}

// EngineStatus is the THREE-valued answer to "can this server put code in a
// container right now".
//
// FINISH.md P0-1500, the half P0-1340 left standing. P0-1340 stopped a probe
// that could not answer from being RECORDED as a refusal, so /health stopped
// publishing an unmeasured `unavailable`. It did not stop the decision accessor
// from returning `false` on a non-answer, and `false` is what routes an
// execution to the user's own machine. The window narrowed from ~7.5% of
// readings to near zero and the SHAPE was untouched — worse, the remaining case
// got quieter, because /health now says `unknown` instead of `unavailable` and
// so no longer signals that anything happened at all.
//
// A bool cannot carry this. There are three states and they lead to three
// different correct actions:
//
//   - EngineReachable — a container. Measured.
//   - EngineUnreachable — the engine ANSWERED and the answer was no, or there
//     is no engine to ask. This is a fact, and host execution under
//     sandbox.host_execution is the authorised response to it (P0-6).
//   - EngineUnknown — nobody answered. This is not evidence of absence, and it
//     is therefore not the premise sandbox.host_execution was configured
//     against. An operator who set "unclassified" answered the question "may
//     UNCLASSIFIED code run here when there is no container", not "may it run
//     here when RigRun cannot tell".
type EngineStatus int

const (
	// EngineUnknown means no answer was obtained. It is the zero value on
	// purpose: a caller that forgets to set this field gets the state that
	// refuses, not the state that executes.
	EngineUnknown EngineStatus = iota

	// EngineReachable means the engine answered and is usable.
	EngineReachable

	// EngineUnreachable means the engine answered by refusing, or is absent.
	EngineUnreachable
)

// String renders the status for logs and for the reasons users read.
func (s EngineStatus) String() string {
	switch s {
	case EngineReachable:
		return "reachable"
	case EngineUnreachable:
		return "unreachable"
	case EngineUnknown:
		return "unknown"
	default:
		return fmt.Sprintf("EngineStatus(%d)", int(s))
	}
}

// ContainerEngine is the DECISION accessor, and it is the one a caller ABOUT TO
// RUN CODE must use.
//
// Past AvailabilityUnknownAfter it re-probes SYNCHRONOUSLY and answers from
// that: one `docker version` is 183 ms median / 409 ms p100 over 60 fresh
// processes on the owner's box (re-measured for P0-1500), which is cheap
// against a user-initiated execution and very cheap against running their code
// on their own machine because the last reading was an hour old.
//
// Inside the horizon it answers from the cached reading and leaves a background
// refresh running if that reading is stale — the same non-blocking path
// Availability uses. /health must use Availability, never this, so a poll can
// never spawn a subprocess.
func (m *Manager) ContainerEngine() EngineStatus {
	m.availMu.RLock()
	available, at := m.available, m.availableAt
	m.availMu.RUnlock()

	if time.Since(at) > AvailabilityUnknownAfter {
		// No usable reading. A caller about to run code gets a real answer if
		// one can be had (P3-297: unknown is not a synonym for either verdict).
		log.Printf("SANDBOX_AVAILABILITY_EXPIRED | age=%s | re-checking the container engine before "+
			"choosing between a container and this machine", time.Since(at).Round(time.Second))
		got, answered := m.probeDocker()
		if answered {
			m.setAvailability(got)
			if got {
				return EngineReachable
			}
			return EngineUnreachable
		}
		// P0-1340 stopped this being recorded. P0-1500 stops it being
		// LAUNDERED: the caller is told there is no answer, and the branch that
		// runs the user's code on the user's machine is not reachable from
		// here. See AuthorizeHostFallback, which is where that is enforced.
		log.Printf("SANDBOX_AVAILABILITY_NO_ANSWER | the container engine did not answer within %s; "+
			"this request gets NO answer, not a `false` — nothing is recorded and nothing is executed "+
			"outside a container on the strength of it", ProbeBudget)
		return EngineUnknown
	}

	m.refreshAvailabilityIfStale()
	if available {
		return EngineReachable
	}
	return EngineUnreachable
}

// IsAvailable reports whether a container is CONFIRMED usable.
//
// P0-1500. Read the negative carefully, because it used to be read wrongly at
// the one call site where it mattered: `false` means "not confirmed". It does
// NOT mean the engine is absent, and it is NOT permission to run code on the
// user's machine. It merges EngineUnreachable and EngineUnknown, which is safe
// for every caller that REFUSES on false — sandboxapi's eight 503 branches, the
// verification loop that skips, cmd/serve deciding whether to warm a pool — and
// unsafe for any caller that DOWNGRADES on false.
//
// A caller about to choose between a container and the host must call
// ContainerEngine instead, and hand the result to AuthorizeHostFallback.
// p0_1500_an_unknown_is_not_a_downgrade_test.go reads this repository's source
// and fails when a host-execution branch is taken on this bool again.
func (m *Manager) IsAvailable() bool {
	return m.ContainerEngine() == EngineReachable
}

// Availability reports the reading AND when it was taken, and never blocks.
//
// measuredAt is the zero time when no reading has ever been taken. A caller
// that wants to publish this — /health does — must publish the age with it:
// the bit alone is indistinguishable from a fact, and it is a claim about a
// future execution rather than an observation of one.
func (m *Manager) Availability() (available bool, measuredAt time.Time) {
	m.availMu.RLock()
	available, measuredAt = m.available, m.availableAt
	m.availMu.RUnlock()
	m.refreshAvailabilityIfStale()
	return available, measuredAt
}

// setAvailability records a reading and the moment it was taken.
func (m *Manager) setAvailability(got bool) {
	m.availMu.Lock()
	prev, had := m.available, !m.availableAt.IsZero()
	m.available = got
	m.availableAt = time.Now()
	m.availMu.Unlock()

	if had && prev != got {
		// The transition nobody could observe before. It is logged on BOTH
		// edges: docker_available=false -> true is the user starting Docker
		// after RigRun, which used to require restarting the app.
		log.Printf("SANDBOX_AVAILABILITY_CHANGED | was=%v now=%v | the container engine's reachability "+
			"changed while this server was running", prev, got)
	}
}

// refreshAvailabilityIfStale starts at most one background ping when the
// current reading is older than AvailabilityTTL.
//
// Background, because the readers are a polled health endpoint and a hot
// execution branch, and a subprocess on either is a worse defect than the
// staleness it removes — 183 ms measured against a 0.1 ms cached poll, on an
// endpoint that needs no credential. Single-flight, because ten concurrent
// health polls must not become ten `docker version` processes.
func (m *Manager) refreshAvailabilityIfStale() {
	m.availMu.Lock()
	// P0-1340: gated on the last ATTEMPT, not the last answer. An engine that
	// never answers would otherwise be probed once per /health poll, because a
	// non-answer no longer moves availableAt.
	if m.refreshing || time.Since(m.lastProbeAt) <= AvailabilityTTL {
		m.availMu.Unlock()
		return
	}
	m.refreshing = true
	m.availMu.Unlock()

	go func() {
		// P0-1340: a non-answer is not recorded, so the reading ages toward
		// `unknown` instead of being replaced by a `false` nobody measured.
		if got, answered := m.probeDocker(); answered {
			m.setAvailability(got)
		}
		m.availMu.Lock()
		m.refreshing = false
		m.availMu.Unlock()
	}()
}

// SANDBOX LIFECYCLE

// CreateSandbox creates and starts a new Docker container for code execution.
// The container is configured with security hardening appropriate to the
// classification level.
func (m *Manager) CreateSandbox(conversationID, classification string, config SandboxConfig) (*Sandbox, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	// Check sandbox limit
	if len(m.sandboxes) >= m.config.MaxSandboxes {
		return nil, fmt.Errorf("sandbox limit reached (%d/%d)", len(m.sandboxes), m.config.MaxSandboxes)
	}

	// Check conversation affinity
	if existingID, ok := m.conversationMap[conversationID]; ok {
		if sb, exists := m.sandboxes[existingID]; exists && sb.Status == StatusReady {
			needsAirGap := isCUIClassification(classification) || offline.IsOfflineMode()
			if needsAirGap == (sb.Config.NetworkMode == "none") {
				sb.LastUsedAt = time.Now()
				return sb, nil
			}
			delete(m.sandboxes, existingID)
			if sb.ContainerID != "" {
				cid := sb.ContainerID
				go func() { _ = exec.Command("docker", "rm", "-f", cid).Run() }()
			}
		}
		// Stale or mismatched mapping; clean up
		delete(m.conversationMap, conversationID)
	}

	// FINISH.md P0-1631. Refuse on a KNOWN-ABSENT image instead of shelling
	// out to a `docker run` that will fail with Docker's own
	//
	//     pull access denied for rigrun-sandbox, repository does not exist ...
	//     Run 'docker run --help' for more information
	//
	// which is a third party's stderr ending in a terminal instruction — the
	// homework P0-1624 exists to forbid — attached to an HTTP 500 for a
	// condition this server knew about before the request arrived (P0-353).
	//
	// IT READS THE CACHED PRESENCE AND NEVER ASKS. An inspect here would be a
	// per-request subprocess on the hot path, which is the cost AvailabilityTTL
	// refuses for /health and refuses again here. ImageUnknown — nobody has
	// answered — falls THROUGH to the attempt, deliberately: not knowing is not
	// a reason to refuse work that might succeed, and the attempt is itself the
	// better measurement.
	// IT DOES NOT START A BUILD. Provisioning has exactly one owner —
	// Pool.tick, on a background goroutine — and this is a request path. Two
	// owners would be this repository's dominant defect (one capability, two
	// implementations) with a 30-minute subprocess attached, and it would make
	// any caller able to trigger a build: the unit suite proved that the moment
	// it was tried, by launching a real `docker build` from a test whose whole
	// point was that the image was absent.
	//
	// The cost of not kicking is up to one 30 s tick of extra wait, once per
	// machine.
	if st := m.ImageState(); st.Presence == ImageAbsent {
		return nil, fmt.Errorf("%w (%s)", ErrImageAbsent, m.config.ImageName)
	}

	// Generate sandbox ID
	sandboxID, err := generateSandboxID()
	if err != nil {
		return nil, err
	}

	// Apply classification-based security
	securityArgs, err := SecurityArgsForClassification(classification)
	if err != nil {
		return nil, fmt.Errorf("classification policy: %w", err)
	}

	// Override network mode from security policy
	for i, arg := range securityArgs {
		if arg == "--network" && i+1 < len(securityArgs) {
			config.NetworkMode = securityArgs[i+1]
			break
		}
	}

	sb := &Sandbox{
		ID:             sandboxID,
		ConversationID: conversationID,
		Config:         config,
		Status:         StatusCreating,
		Classification: classification,
		CreatedAt:      time.Now(),
		LastUsedAt:     time.Now(),
	}

	// Build docker run command
	args := m.buildDockerRunArgs(sandboxID, config, securityArgs)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.WaitDelay = engineWaitDelay
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		sb.Status = StatusError
		// P0-1500. A `docker run` that did not answer is not a `docker run`
		// that failed, and the difference decides where the user's code runs:
		// executeCodegenViaSandbox answers a create failure by falling back to
		// the host. It may now tell the two apart.
		if noAnswer := noAnswerErr(ctx, "docker run"); noAnswer != nil {
			log.Printf("SANDBOX_CREATE_NO_ANSWER | classification=%s endpoint=%s | the engine did not "+
				"answer within %s; a container may still be starting, so this is NOT evidence that "+
				"containers are unavailable", NormalizeClassificationForLog(classification),
				ProbeEndpoint(), 30*time.Second)
			// Deliberately NOT observed. P0-1340's rule one layer up: a
			// non-answer is not a verdict, and recording it here would publish
			// "containers do not work on this machine" on the strength of a
			// silence.
			return nil, noAnswer
		}
		// P0-1631. An ANSWERED failure is a real observation of the capability,
		// and it is free — this is the product's own path failing, not a probe.
		// The engine's stderr goes to the log, never to the user (P0-194).
		m.observeCapability(CapabilityUnavailable, capabilityReasonFor(stderr.String()))
		// P0-2083: the stderr is LOGGED and is no longer part of the error
		// string. It was in the string for diagnosis, and the diagnosis is what
		// a log is for; being in the string is what let a handler forward it to
		// a user verbatim. `%v` on err keeps the exit status, which is ours.
		log.Printf("SANDBOX_CREATE_REFUSED | endpoint=%s exit=%v | engine stderr: %s",
			ProbeEndpoint(), err, strings.TrimSpace(stderr.String()))
		return nil, fmt.Errorf("%w (exit: %v)", ErrEngineRefused, err)
	}

	sb.ContainerID = strings.TrimSpace(stdout.String())
	if offline.IsOfflineMode() && config.NetworkMode != "none" {
		// U4: Air-gapped mode turned on while `docker run --network bridge`
		// was in flight. Remove the container immediately instead of
		// registering a networked sandbox under an active air-gap.
		sb.Status = StatusStopped
		_ = m.removeContainerAndReport(sandboxID, sb.ContainerID)
		return nil, fmt.Errorf("air-gapped mode enabled while networked sandbox %s was starting", sandboxID)
	}
	sb.Status = StatusReady

	m.sandboxes[sandboxID] = sb
	if conversationID != "" {
		m.conversationMap[conversationID] = sandboxID
	}

	log.Printf("SANDBOX_CREATED | id=%s container=%s classification=%s network=%s",
		sandboxID, truncateContainerID(sb.ContainerID), classification, config.NetworkMode)

	return sb, nil
}

// GetSandbox returns the sandbox with the given ID.
func (m *Manager) GetSandbox(id string) (*Sandbox, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()

	sb, ok := m.sandboxes[id]
	if !ok {
		return nil, fmt.Errorf("sandbox not found: %s", id)
	}
	return sb, nil
}

// GetSandboxForConversation returns an existing sandbox for a conversation, if any.
func (m *Manager) GetSandboxForConversation(conversationID string) (*Sandbox, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()

	sandboxID, ok := m.conversationMap[conversationID]
	if !ok {
		return nil, false
	}
	sb, exists := m.sandboxes[sandboxID]
	if !exists || sb.Status != StatusReady {
		return nil, false
	}
	return sb, true
}

// StopSandbox stops and removes a sandbox container.
func (m *Manager) StopSandbox(id string) error {
	m.mu.Lock()
	sb, ok := m.sandboxes[id]
	if !ok {
		m.mu.Unlock()
		return fmt.Errorf("sandbox not found: %s", id)
	}
	containerID := sb.ContainerID
	sb.Status = StatusStopped
	if sb.ConversationID != "" {
		delete(m.conversationMap, sb.ConversationID)
	}
	delete(m.sandboxes, id)
	m.mu.Unlock()

	return m.removeContainerAndReport(id, containerID)
}

// StopNetworkedIdle stops and removes every idle sandbox managed by m whose
// network mode is not "none" (U4). Active executions (StatusExecuting) are left
// to finish and will be dropped instead of pooled when released.
func (m *Manager) StopNetworkedIdle() int {
	if m == nil {
		return 0
	}

	m.mu.RLock()
	var ids []string
	for id, sb := range m.sandboxes {
		if (sb.Status == StatusReady || sb.Status == StatusError) && sb.Config.NetworkMode != "none" {
			ids = append(ids, id)
		}
	}
	m.mu.RUnlock()

	if len(ids) == 0 {
		return 0
	}

	var (
		wg      sync.WaitGroup
		countMu sync.Mutex
		stopped int
	)
	for _, id := range ids {
		id := id
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := m.StopSandbox(id); err == nil {
				countMu.Lock()
				stopped++
				countMu.Unlock()
			}
		}()
	}
	wg.Wait()
	return stopped
}

// stopSandboxLocked stops a sandbox when the caller already holds m.mu write lock.
func (m *Manager) stopSandboxLocked(id string) error {
	sb, ok := m.sandboxes[id]
	if !ok {
		return fmt.Errorf("sandbox not found: %s", id)
	}
	containerID := sb.ContainerID
	sb.Status = StatusStopped
	if sb.ConversationID != "" {
		delete(m.conversationMap, sb.ConversationID)
	}
	delete(m.sandboxes, id)
	return m.removeContainerAndReport(id, containerID)
}

func (m *Manager) removeContainerAndReport(id, containerID string) error {
	// Stop and remove the container
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, "docker", "rm", "-f", containerID)
	cmd.WaitDelay = engineWaitDelay
	var stderr bytes.Buffer
	cmd.Stderr = &stderr

	// FINISH.md P3-2084. `confirmed` is the whole point of this variable: the
	// summary line below used to assert a stop nobody had observed. The engine
	// answering `docker rm -f` without error is the ONLY evidence this process
	// has that the container is gone; everything else is a hope.
	confirmed := true

	if err := cmd.Run(); err != nil {
		confirmed = false
		if noAnswer := noAnswerErr(ctx, "docker rm -f"); noAnswer != nil {
			log.Printf("SANDBOX_STOP_NO_ANSWER | id=%s container=%s endpoint=%s | the engine did not "+
				"answer, so this container is UNACCOUNTED FOR rather than known stopped (P3-1700)",
				id, truncateContainerID(containerID), ProbeEndpoint())
		} else {
			log.Printf("SANDBOX_STOP_WARN | id=%s error=%v stderr=%s", id, err, strings.TrimSpace(stderr.String()))
		}
		// Continue cleanup even if docker rm fails (container may already be gone)
	}

	if confirmed {
		log.Printf("SANDBOX_STOPPED | id=%s container=%s", id, truncateContainerID(containerID))
	} else {
		log.Printf("SANDBOX_FORGOTTEN | id=%s container=%s | removed from this server's map WITHOUT a "+
			"confirmed stop; the reap sweep owns it from here (P3-2084)",
			id, truncateContainerID(containerID))
	}
	return nil
}

// CODE EXECUTION

const pythonNotebookRunner = `import ast, os, sys
_p = sys.argv[1]
_d = os.path.dirname(os.path.abspath(_p))
if _d:
    sys.path[0] = _d
sys.argv = [_p]
with open(_p, 'rb') as _f:
    _src = _f.read()
_ns = {'__name__': '__main__', '__file__': _p, '__builtins__': __builtins__}
_mod = ast.parse(_src, filename=_p, mode='exec')
if _mod.body and isinstance(_mod.body[-1], ast.Expr):
    _last = ast.Expression(_mod.body.pop().value)
    ast.fix_missing_locations(_mod)
    ast.fix_missing_locations(_last)
    exec(compile(_mod, _p, 'exec'), _ns, _ns)
    _val = eval(compile(_last, _p, 'eval'), _ns, _ns)
    if _val is not None:
        print(_val if isinstance(_val, str) and _val != '' else repr(_val))
else:
    exec(compile(_mod, _p, 'exec'), _ns, _ns)
`

func buildContainerExecArgs(containerID, interpreter, ext, scriptPath string) []string {
	if ext == ".py" {
		return []string{"exec", containerID, interpreter, "-c", pythonNotebookRunner, scriptPath}
	}
	return []string{"exec", containerID, interpreter, scriptPath}
}

// ExecuteCode runs code in a sandbox container and returns the result.
func (m *Manager) ExecuteCode(sandboxID string, req ExecRequest) (*ExecResult, error) {
	m.mu.Lock()
	sb, ok := m.sandboxes[sandboxID]
	if !ok {
		m.mu.Unlock()
		return nil, fmt.Errorf("sandbox not found: %s", sandboxID)
	}
	if offline.IsOfflineMode() && sb.Config.NetworkMode != "none" {
		m.mu.Unlock()
		return nil, fmt.Errorf("Air-gapped mode is on and sandbox %s has network %q", sandboxID, sb.Config.NetworkMode)
	}
	sb.Status = StatusExecuting
	sb.LastUsedAt = time.Now()
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		if s, exists := m.sandboxes[sandboxID]; exists {
			s.Status = StatusReady
		}
		m.mu.Unlock()
	}()

	start := time.Now()

	// Determine the execution command based on language
	interpreter, ext, err := resolveInterpreter(req.Language)
	if err != nil {
		return nil, err
	}

	// Calculate timeout
	timeout := time.Duration(req.Timeout) * time.Second
	if timeout <= 0 || timeout > 5*time.Minute {
		timeout = sb.Config.Timeout
	}

	// Write the code file into the container
	scriptName := fmt.Sprintf("script%s", ext)
	scriptPath := filepath.ToSlash(filepath.Join(sb.Config.WorkDir, scriptName))

	if err := m.writeFileToContainer(sb.ContainerID, scriptPath, []byte(req.Code)); err != nil {
		return nil, fmt.Errorf("failed to write script: %w", err)
	}

	// Execute the script
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	execArgs := buildContainerExecArgs(sb.ContainerID, interpreter, ext, scriptPath)

	cmd := exec.CommandContext(ctx, "docker", execArgs...)
	cmd.WaitDelay = engineWaitDelay
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	execErr := cmd.Run()
	duration := time.Since(start)

	// Capture and truncate output
	stdoutStr, stdoutTruncated := SanitizeOutput(stdout.String(), m.config.MaxOutputBytes)
	stderrStr, stderrTruncated := SanitizeOutput(stderr.String(), m.config.MaxOutputBytes)

	result := &ExecResult{
		Stdout:    stdoutStr,
		Stderr:    stderrStr,
		Duration:  duration,
		Truncated: stdoutTruncated || stderrTruncated,
	}

	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		// P0-1500. This branch used to produce exit 124, "execution timed out
		// after 60s" — a VERDICT ABOUT THE USER'S CODE — for every reason a
		// `docker exec` can fail to return, including a wedged daemon that
		// never started their code at all. Same shape as the row: a non-answer
		// laundered into a definite finding, and here the finding is attributed
		// to the user's work.
		//
		// There are TWO discriminators and between them the answer is almost
		// always decidable, which matters: a long-running program that prints
		// nothing is COMMON, and answering "I cannot tell" to it would trade a
		// rare false verdict for a frequent useless one. Refusing to guess is
		// the goal; refusing to LOOK is not.
		//
		//  1. Any byte on stdout or stderr proves the container ran the script.
		//     Free, already in hand, and conclusive.
		//  2. Otherwise ASK the engine. It is one probe, 183 ms median, on a
		//     path that has just spent the whole execution timeout — and it is
		//     the difference between "your program is slow" and "this machine's
		//     container engine stopped answering", which are different things
		//     for a user to do something about.
		//
		// Only when the engine ALSO will not answer is the result genuinely
		// unknown, and only then does this stop producing a verdict.
		if len(stdoutStr)+len(stderrStr) > 0 {
			result.ExitCode = 124 // Timeout exit code (consistent with GNU timeout)
			result.Stderr = fmt.Sprintf("execution timed out after %v\n%s", timeout, stderrStr)
			return result, nil
		}
		if m.execDeadlineIsTheProgram(false) {
			// The engine is fine, so the deadline is a fact about the program.
			result.ExitCode = 124
			result.Stderr = fmt.Sprintf("execution timed out after %v (it produced no output; "+
				"the container engine was reachable when this was checked, so this is the program "+
				"itself)\n%s", timeout, stderrStr)
			return result, nil
		}
		log.Printf("SANDBOX_EXEC_NO_ANSWER | id=%s lang=%s timeout=%v endpoint=%s | no output, no exit "+
			"status, AND the engine would not answer a follow-up probe; whether this code ran at all "+
			"is unknown and it is NOT reported as the code timing out",
			sandboxID, req.Language, timeout, ProbeEndpoint())
		return nil, fmt.Errorf("%w: docker exec produced no output and no exit status within %v, and "+
			"this machine's container engine did not answer a follow-up check, so RigRun cannot tell "+
			"whether your program was still running or the engine stopped responding",
			ErrEngineNoAnswer, timeout)
	}

	if execErr != nil {
		// Try to extract exit code
		if exitErr, ok := execErr.(*exec.ExitError); ok {
			result.ExitCode = exitErr.ExitCode()
		} else {
			result.ExitCode = 1
		}
	}

	// List output files.
	//
	// P0-1500. `if err == nil` dropped the error on the floor, so a listing
	// that timed out was indistinguishable from a program that produced
	// nothing — and "your code generated no files" is a product-visible verdict
	// the server had no evidence for. The error is no longer discarded: it is
	// logged, and OutputFilesListed records whether the answer is a
	// measurement, so a caller can avoid telling the user something it does not
	// know.
	outputFiles, listErr := m.ListOutputFiles(sandboxID)
	if listErr == nil {
		result.OutputFiles = outputFiles
		result.OutputFilesListed = true
	} else {
		log.Printf("SANDBOX_OUTPUT_LIST_FAILED | id=%s error=%v | this run's output files are UNKNOWN, "+
			"not empty", sandboxID, listErr)
	}

	log.Printf("SANDBOX_EXEC | id=%s lang=%s exit=%d duration=%v files=%d truncated=%v",
		sandboxID, req.Language, result.ExitCode, duration, len(result.OutputFiles), result.Truncated)

	// FINISH.md P0-1631. THIS IS THE OBSERVATION EVERY CAPABILITY CLAIM IN THIS
	// PRODUCT SHOULD HAVE BEEN RESTING ON, and it is free: a container was
	// created, a script was written into it, it ran, and its exit status came
	// back. That is the whole round-trip a user asks for.
	//
	// The user's exit code is irrelevant to it. Code that exits 1 has still
	// PROVED the capability; code that never got a script written has not, and
	// that is the case (a root-owned /workspace tmpfs) that would otherwise
	// read as working. writeFileToContainer failing returns above without
	// reaching here, which is why that failure never becomes a Ready.
	m.observeCapability(CapabilityReady, "")

	return result, nil
}

// ExecuteCodeStream runs code with real-time output streaming via callbacks.
func (m *Manager) ExecuteCodeStream(sandboxID string, req ExecRequest, onOutput func(stream string, data string)) error {
	m.mu.Lock()
	sb, ok := m.sandboxes[sandboxID]
	if !ok {
		m.mu.Unlock()
		return fmt.Errorf("sandbox not found: %s", sandboxID)
	}
	if offline.IsOfflineMode() && sb.Config.NetworkMode != "none" {
		m.mu.Unlock()
		return fmt.Errorf("Air-gapped mode is on and sandbox %s has network %q", sandboxID, sb.Config.NetworkMode)
	}
	sb.Status = StatusExecuting
	sb.LastUsedAt = time.Now()
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		if s, exists := m.sandboxes[sandboxID]; exists {
			s.Status = StatusReady
		}
		m.mu.Unlock()
	}()

	// Determine the execution command
	interpreter, ext, err := resolveInterpreter(req.Language)
	if err != nil {
		return err
	}

	// Calculate timeout
	timeout := time.Duration(req.Timeout) * time.Second
	if timeout <= 0 || timeout > 5*time.Minute {
		timeout = sb.Config.Timeout
	}

	// Write code into container
	scriptName := fmt.Sprintf("script%s", ext)
	scriptPath := filepath.ToSlash(filepath.Join(sb.Config.WorkDir, scriptName))

	if err := m.writeFileToContainer(sb.ContainerID, scriptPath, []byte(req.Code)); err != nil {
		return fmt.Errorf("failed to write script: %w", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	execArgs := buildContainerExecArgs(sb.ContainerID, interpreter, ext, scriptPath)

	cmd := exec.CommandContext(ctx, "docker", execArgs...)
	cmd.WaitDelay = engineWaitDelay

	// Set up pipes for real-time streaming
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("stdout pipe: %w", err)
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		return fmt.Errorf("stderr pipe: %w", err)
	}

	if err := cmd.Start(); err != nil {
		return fmt.Errorf("exec start: %w", err)
	}

	// Stream stdout and stderr concurrently.
	//
	// P0-1500: sawOutput is the same discriminator ExecuteCode uses. A byte on
	// either stream proves the container ran the script, which is what makes
	// "your code timed out" a finding rather than a guess.
	var wg sync.WaitGroup
	var outMu sync.Mutex
	sawOutput := false
	note := func(stream string, data string) {
		outMu.Lock()
		sawOutput = true
		outMu.Unlock()
		onOutput(stream, data)
	}
	wg.Add(2)

	go func() {
		defer wg.Done()
		buf := make([]byte, 4096)
		for {
			n, err := stdoutPipe.Read(buf)
			if n > 0 {
				note("stdout", string(buf[:n]))
			}
			if err != nil {
				break
			}
		}
	}()

	go func() {
		defer wg.Done()
		buf := make([]byte, 4096)
		for {
			n, err := stderrPipe.Read(buf)
			if n > 0 {
				note("stderr", string(buf[:n]))
			}
			if err != nil {
				break
			}
		}
	}()

	wg.Wait()

	if err := cmd.Wait(); err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			outMu.Lock()
			ran := sawOutput
			outMu.Unlock()
			if ran {
				onOutput("stderr", fmt.Sprintf("\nexecution timed out after %v", timeout))
				return nil
			}
			// Nothing came back at all, so ask the engine before deciding —
			// the same decision ExecuteCode makes, through the same function so
			// the two routes cannot drift into answering it differently.
			if m.execDeadlineIsTheProgram(false) {
				onOutput("stderr", fmt.Sprintf("\nexecution timed out after %v (it produced no "+
					"output; the container engine was reachable when this was checked, so this is "+
					"the program itself)", timeout))
				return nil
			}
			// The engine will not answer either. Telling the user their code
			// timed out would be attributing a verdict to code this server
			// cannot show ever started.
			log.Printf("SANDBOX_EXEC_STREAM_NO_ANSWER | id=%s timeout=%v endpoint=%s | no output, no "+
				"status, and no answer to a follow-up probe", sandboxID, timeout, ProbeEndpoint())
			return fmt.Errorf("%w: docker exec produced no output and no exit status within %v, and "+
				"this machine's container engine did not answer a follow-up check, so RigRun cannot "+
				"tell whether your program was still running or the engine stopped responding",
				ErrEngineNoAnswer, timeout)
		}
		// Non-zero exit is not necessarily a fatal error
	}

	return nil
}

// FILE OPERATIONS

// UploadFile copies a file into the sandbox container's workspace.
func (m *Manager) UploadFile(sandboxID string, name string, content []byte) error {
	m.mu.RLock()
	sb, ok := m.sandboxes[sandboxID]
	m.mu.RUnlock()
	if !ok {
		return fmt.Errorf("sandbox not found: %s", sandboxID)
	}

	destPath := filepath.ToSlash(filepath.Join(sb.Config.WorkDir, name))
	return m.writeFileToContainer(sb.ContainerID, destPath, content)
}

// ListOutputFiles lists files in the container's /workspace/output directory.
func (m *Manager) ListOutputFiles(sandboxID string) ([]OutputFile, error) {
	m.mu.RLock()
	sb, ok := m.sandboxes[sandboxID]
	m.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("sandbox not found: %s", sandboxID)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// List files in /workspace/output and /workspace with details
	// Use find to get file info in a parseable format
	cmd := exec.CommandContext(ctx, "docker", "exec", sb.ContainerID,
		"find", sb.Config.WorkDir, "-maxdepth", "2", "-type", "f",
		"-not", "-name", "script.*",
		"-printf", "%p\\t%s\\n",
	)
	cmd.WaitDelay = engineWaitDelay
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		// P0-1500. The fallback exists because `find -printf` is a GNU
		// extension a busybox image will not have — that is a REFUSAL, and
		// retrying with `ls` is right. A deadline miss is not that: the engine
		// said nothing, a second exec against the same engine will say nothing
		// either, and the only thing the retry buys is another 10 s before the
		// same empty answer is reported as "no files".
		if noAnswer := noAnswerErr(ctx, "docker exec find"); noAnswer != nil {
			return nil, noAnswer
		}
		// find may not exist; try ls as fallback
		return m.listOutputFilesFallback(sb)
	}

	var files []OutputFile
	for _, line := range strings.Split(strings.TrimSpace(stdout.String()), "\n") {
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "\t", 2)
		if len(parts) != 2 {
			continue
		}
		path := parts[0]
		name := filepath.Base(path)

		var size int64
		fmt.Sscanf(parts[1], "%d", &size)

		if size == 0 {
			continue
		}

		files = append(files, OutputFile{
			Name:      name,
			Path:      path,
			SizeBytes: size,
			MIMEType:  guessMIMEType(name),
		})
	}

	return files, nil
}

// listOutputFilesFallback uses `ls` when `find -printf` is unavailable.
func (m *Manager) listOutputFilesFallback(sb *Sandbox) ([]OutputFile, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, "docker", "exec", sb.ContainerID,
		"ls", "-la", "--time-style=+%s", sb.Config.WorkDir,
	)
	cmd.WaitDelay = engineWaitDelay
	var stdout bytes.Buffer
	cmd.Stdout = &stdout

	if err := cmd.Run(); err != nil {
		if noAnswer := noAnswerErr(ctx, "docker exec ls"); noAnswer != nil {
			return nil, noAnswer
		}
		return nil, fmt.Errorf("ls failed: %w", err)
	}

	var files []OutputFile
	for _, line := range strings.Split(stdout.String(), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 7 {
			continue
		}
		name := fields[len(fields)-1]
		if name == "." || name == ".." || strings.HasPrefix(name, "script.") {
			continue
		}

		var size int64
		fmt.Sscanf(fields[4], "%d", &size)
		if size == 0 {
			continue
		}

		files = append(files, OutputFile{
			Name:      name,
			Path:      filepath.ToSlash(filepath.Join(sb.Config.WorkDir, name)),
			SizeBytes: size,
			MIMEType:  guessMIMEType(name),
		})
	}

	return files, nil
}

// DownloadFile reads a file from the sandbox container.
func (m *Manager) DownloadFile(sandboxID, path string) ([]byte, error) {
	m.mu.RLock()
	sb, ok := m.sandboxes[sandboxID]
	m.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("sandbox not found: %s", sandboxID)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// Use docker cp to get the file
	// docker cp produces a tar archive; we pipe through tar to extract
	cmd := exec.CommandContext(ctx, "docker", "cp", fmt.Sprintf("%s:%s", sb.ContainerID, path), "-")
	cmd.WaitDelay = engineWaitDelay
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		if noAnswer := noAnswerErr(ctx, "docker cp"); noAnswer != nil {
			return nil, noAnswer
		}
		return nil, fmt.Errorf("docker cp failed: %w (stderr: %s)", err, strings.TrimSpace(stderr.String()))
	}

	// docker cp outputs a tar archive to stdout; extract it
	return extractTarContent(stdout.Bytes())
}

// CLEANUP

// Cleanup stops all sandboxes. Called on server shutdown.
//
// P0-505 -- THE THIRD BARE close() ON Server.Shutdown's PATH, found only by
// re-running a double Shutdown after fixing the first two. The ledger row named
// one site (auth.SessionStore.Close); the stack named a different one
// (server.RateLimiter.Stop); and with both guarded, the second Shutdown reached
// here and panicked again with "close of closed channel", at server.go:8083.
//
// THAT SEQUENCE IS THE FINDING. Three independent sites on one path is not three
// careless authors -- it is a package boundary with no shared convention for
// "this is a lifecycle channel". Two idioms already existed in this tree and
// neither was reused here: Pool.Shutdown (pool.go:216) guards with a `stopped`
// bool under its mutex, and memory.ConversationIndexer.Stop (indexer.go:386)
// uses a sync.Once. StreamRegistry.Shutdown (registry.go:317) invented a third,
// a select/default, which is idempotent for SERIAL callers but still races two
// concurrent ones into the same close. sync.Once is the one that is correct
// under concurrency and needs no lock of its own, so it is what all of P0-504
// and P0-505 now use.
func (m *Manager) Cleanup() {
	m.cleanupOnce.Do(func() {
		close(m.stopCleanup)
	})

	m.mu.Lock()
	defer m.mu.Unlock()

	ids := make([]string, 0, len(m.sandboxes))
	for id := range m.sandboxes {
		ids = append(ids, id)
	}
	stopFailed := false
	for _, id := range ids {
		if err := m.stopSandboxLocked(id); err != nil {
			stopFailed = true
			log.Printf("SANDBOX_CLEANUP_WARN | id=%s error=%v", id, err)
		}
	}

	// The lease is dropped LAST, after every container this process owns has
	// been stopped. Dropping it first would open a window in which another
	// server reads this instance as dead and reaps containers that are still
	// being shut down here -- harmless in outcome, but it would make the two
	// mechanisms race for no reason. On an ungraceful exit none of this runs,
	// which is the entire point: the kernel releases the lease either way.
	if stopFailed {
		m.owner.dropHandle()
	} else {
		m.owner.release()
	}

	log.Printf("SANDBOX_CLEANUP | all sandboxes stopped")
}

// cleanupIdle periodically stops sandboxes that have been idle too long.
func (m *Manager) cleanupIdle() {
	ticker := time.NewTicker(1 * time.Minute)
	defer ticker.Stop()

	for {
		select {
		case <-m.stopCleanup:
			return
		case <-ticker.C:
			m.mu.Lock()
			var toStop []string
			for id, sb := range m.sandboxes {
				if sb.Status == StatusReady && time.Since(sb.LastUsedAt) > m.config.IdleTimeout {
					toStop = append(toStop, id)
				}
			}
			for _, id := range toStop {
				log.Printf("SANDBOX_IDLE_CLEANUP | id=%s idle_for=%v", id, time.Since(m.sandboxes[id].LastUsedAt))
				_ = m.stopSandboxLocked(id)
			}
			m.mu.Unlock()
		}
	}
}

// DOCKER CLI HELPERS

// ErrEngineNoAnswer marks an operation that ended because the container engine
// did not answer inside its deadline, as distinct from the engine answering
// with a failure.
//
// FINISH.md P0-1500, the audit half. P0-1340 was opened about probeDocker
// because probeDocker was the one anybody had looked at. Every other call in
// this file shells out to the same CLI under the same kind of deadline, and
// FOUR of them turned a deadline miss into a product-visible verdict:
//
//	CreateSandbox      a `docker run` that did not answer inside 30 s was
//	                   reported as "docker run failed", and the codegen handler
//	                   answers that by RUNNING THE CODE ON THE HOST. That is
//	                   the row's own shape, one function away from the row.
//	ExecuteCode        a `docker exec` that did not answer was reported to the
//	                   user as exit 124, "execution timed out after 60s" — a
//	                   verdict about THEIR CODE, produced by an engine that
//	                   never said whether their code ever started.
//	ListOutputFiles    a deadline miss fell through to the `ls` fallback and
//	                   then to `if err == nil`, so a chart the code really did
//	                   produce was reported as no files at all, silently.
//	stopSandboxLocked  a `docker rm -f` that did not answer logged a warning
//	                   and the sandbox was deleted from the map anyway, so
//	                   RigRun reported SANDBOX_STOPPED for a container that may
//	                   still be running. Filed as P3-1700 rather than fixed
//	                   here: the correct behaviour is a retry/reap queue, which
//	                   is a lifecycle change, not a reporting one.
//
// None of them set WaitDelay either, so none of those deadlines was an actual
// bound — the same defect measured on the probe, where cmd.Run returned 7.3 s
// past a 5 s deadline because a surviving grandchild of the CLI held the stdout
// pipe open. Every exec site in this file now sets it.
var ErrEngineNoAnswer = errors.New("the container engine did not answer")

// ErrEngineRefused is an ANSWERED create failure: the engine ran, replied, and
// declined. It is the counterpart of ErrEngineNoAnswer and the two must stay
// distinguishable, because a non-answer is not a verdict and a refusal is.
//
// FINISH.md P0-2083. This sentinel exists so a handler can recognise the class
// with errors.Is instead of matching the words "docker run failed", and so the
// error STRING no longer has to carry the engine's stderr in order for the
// stderr to be recoverable. It used to:
//
//	fmt.Errorf("docker run failed: %w (stderr: %s)", err, stderr.String())
//
// and the create handler put that whole string into an HTTP 500's Detail --
// so `Run 'docker run --help' for more information`, a third party's
// diagnostics and an internal named-pipe path all reached the user, which is
// the homework P0-1624 forbids arriving through somebody else's error text.
// The comment two lines above the construction already said "the engine's
// stderr goes to the log, never to the user (P0-194)"; the code said otherwise.
var ErrEngineRefused = errors.New("the container engine refused to start the container")

// engineWaitDelay is how long after a deadline the CLI's pipes are given to
// close before they are abandoned. Without it the context deadline bounds when
// the process is SIGNALLED, not when Run returns.
const engineWaitDelay = 2 * time.Second

// SandboxUID / SandboxGID are the unprivileged identity a sandbox container
// runs as, and they are ONE pair of constants because the P0-1631 round-trip
// failure was two places stating the same uid independently: the Dockerfile
// chowned /workspace to 1000, `--user 1000:1000` ran as 1000, and the tmpfs
// mounted over /workspace as root — so the ownership the image established was
// true and irrelevant.
//
// They must match the `useradd -u 1000 -g 1000` in sandbox/Dockerfile.
// TestSandboxIdentityMatchesTheShippedDockerfile reads that file and holds it.
const (
	SandboxUID = 1000
	SandboxGID = 1000
)

// execDeadlineIsTheProgram decides what a `docker exec` deadline MEANS.
//
// P0-1500. Both execution routes used to answer this with exit 124 and
// "execution timed out after 60s" unconditionally — a verdict about the user's
// program, produced by an engine that had not said whether the program ever
// started. But refusing to guess is the goal and refusing to LOOK is not: a
// long-running program that prints nothing is COMMON, and answering "I cannot
// tell" to it would trade a rare false verdict for a frequent useless one.
//
// So there are two discriminators and between them the answer is nearly always
// decidable:
//
//  1. sawOutput — any byte on stdout or stderr proves the container ran the
//     script. Free, already in hand, conclusive.
//  2. Otherwise ASK. One probe, 183 ms median, on a path that has just spent
//     the entire execution timeout. If the engine answers and is reachable, the
//     deadline is a fact about the program.
//
// Only when the engine will not answer either is the result genuinely unknown,
// and that is the one case where neither route produces a verdict.
//
// It is a method rather than two copies because ExecuteCode and
// ExecuteCodeStream are the same decision reached from two call sites, and this
// repository's dominant defect is one capability with two implementations.
func (m *Manager) execDeadlineIsTheProgram(sawOutput bool) bool {
	if sawOutput {
		return true
	}
	reachable, answered := m.probeDocker()
	return answered && reachable
}

// noAnswerErr wraps a CLI failure that was a deadline miss, so callers can
// branch on "no answer" instead of inferring it from an exit status they never
// got. It returns nil when ctx did not expire, which makes the call site read
// as a guard.
func noAnswerErr(ctx context.Context, op string) error {
	if !errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return nil
	}
	return fmt.Errorf("%w: %s did not complete inside its deadline (endpoint %s)",
		ErrEngineNoAnswer, op, ProbeEndpoint())
}

// ProbeBudget is how long the container engine gets to answer a reachability
// question before the probe is abandoned.
//
// It is 29x the measured median cost of the probe below (172 ms), which is the
// headroom that makes a deadline miss mean "something is wrong" rather than
// "the box was busy". Under the previous probe the same 5 s was barely 3x the
// median and BELOW the observed tail — see probeDocker.
const ProbeBudget = 5 * time.Second

// probeDocker asks whether the container engine is reachable, and reports
// SEPARATELY whether it answered at all.
//
// FINISH.md P0-1340 / P3-1401. The previous form returned one bool and mapped
// every failure — including "we killed the probe at its own deadline" — to
// false. /health publishes that as `unavailable` with `isolated: false`, which
// is a CLAIM about the machine, and IsAvailable hands it to
// handleCodegenExecute, which then runs the user's code on the user's own
// machine. So a slow probe was indistinguishable from a stopped engine, in the
// direction that costs the most.
//
// MEASURED on the owner's box, engine UP and untouched, 14 containers running:
// 15 of 200 fresh-process readings (7.5%) and 1 of 200 in-process readings came
// back false. Every single one was a deadline miss, not a refusal. That is
// P3-1401's "flipped between launches with Docker untouched", and it reproduces
// on demand at that rate.
//
// Two changes, each backed by a measurement rather than a guess:
//
//  1. `docker version` REPLACES `docker info`. `info` builds the whole system
//     report — containers, images, plugins, warnings, registry config — and
//     measured 1.45 s median with a 4.8 s p100 in one window and a 12.3 s tail
//     across 400 samples. The probe's own cost was sitting in the same order as
//     its deadline. `version` asks the daemon's /version endpoint and nothing
//     else: 172 ms median, 297 ms max over 25 runs against the live engine, and
//     it discriminates IDENTICALLY — exit 0 with a version string when the
//     engine answers, exit 1 with empty output when it does not.
//
//     This also corrects the figure the surrounding design rests on. The ~760 ms
//     recorded on AvailabilityTTL was measured three times in one quiet window;
//     the real distribution of that command is 1.3–12.3 s.
//
//  2. A deadline miss returns answered=false. Callers must not record it.
//
// WaitDelay makes the budget an actual bound. Without it Run waits for the
// stdout pipe to close, which a surviving grandchild of the CLI holds open —
// measured returning 7.3 s past a 5 s deadline (12,352 ms total).
func (m *Manager) probeDocker() (reachable, answered bool) {
	// The attempt is stamped however it ends, so a container engine that never
	// answers is re-probed once per AvailabilityTTL rather than once per
	// /health poll. The READING still ages toward `unknown`; only the retry
	// rate is bounded.
	defer func() {
		m.availMu.Lock()
		m.lastProbeAt = time.Now()
		m.availMu.Unlock()
	}()

	ctx, cancel := context.WithTimeout(context.Background(), ProbeBudget)
	defer cancel()

	cmd := exec.CommandContext(ctx, "docker", "version", "--format", "{{.Server.Version}}")
	cmd.WaitDelay = 2 * time.Second
	var stdout bytes.Buffer
	cmd.Stdout = &stdout

	if err := cmd.Run(); err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			m.availMu.Lock()
			m.noAnswerAt = time.Now()
			m.noAnswers++
			n := m.noAnswers
			m.availMu.Unlock()
			// P0-1500: the endpoint is named because WHICH engine was asked is
			// not a constant of this machine — see ProbeEndpoint.
			log.Printf("SANDBOX_PROBE_NO_ANSWER | budget=%s endpoint=%s no_answers=%d | the container "+
				"engine did not answer inside the probe budget. This is NOT a refusal, is not recorded "+
				"as one, and does not authorise running code outside a container.",
				ProbeBudget, ProbeEndpoint(), n)
			return false, false
		}
		return false, true
	}
	return strings.TrimSpace(stdout.String()) != "", true
}

// NoAnswer reports whether the most recent probe ended without an answer, when
// that happened, and how many have.
//
// P0-1500. It exists so /health can distinguish "this server has never got an
// answer out of the container engine" from "this server has never ASKED" —
// which /health could not do once P0-1340 (correctly) stopped a non-answer
// from moving any timestamp a reader could see.
// ImageNoAnswers reports how many image inspects ended without an answer.
//
// `ImageUnknown` is a real third state, not a failure, so a caller that
// needs to separate "the image is not this build's" from "this engine did
// not say" asks here rather than inferring it from the verdict.
func (m *Manager) ImageNoAnswers() int {
	m.availMu.RLock()
	defer m.availMu.RUnlock()
	return m.imageNoAnswers
}

func (m *Manager) NoAnswer() (at time.Time, count int) {
	m.availMu.RLock()
	defer m.availMu.RUnlock()
	return m.noAnswerAt, m.noAnswers
}

// ProbeEndpoint names the container-engine endpoint this process would ask,
// resolved the same way the Docker CLI resolves it and WITHOUT spawning
// anything.
//
// FINISH.md P0-1501 — OUR ISOLATION EVIDENCE WAS COLLECTED AGAINST A DIFFERENT
// ENGINE THAN A USER'S. This project's own isolation doctrine redirects
// USERPROFILE and HOME into a scratch directory before driving a packaged
// build. The Docker CLI resolves its context from $DOCKER_CONFIG, else
// $USERPROFILE\.docker\config.json, so a redirected profile has no config.json,
// falls back to the `default` context, and probes
// npipe:////./pipe/docker_engine — while the owner's real launch probes
// `desktop-linux` at npipe:////./pipe/dockerDesktopLinuxEngine.
//
// MEASURED on the owner's box: `docker context show` returns `desktop-linux`
// under the real profile and `default` under a redirected one; both endpoints
// answered `28.5.1`, but over 60 fresh probes each their tails differ (p100
// 409 ms vs 2,401 ms), and they are separate pipes with separate lifecycles
// that diverge the moment container mode is switched.
//
// The product is not wrong here — a real launch inherits the real profile. The
// INSTRUMENT was: every packaged measurement this effort collected named an
// engine it never said out loud. So the probe says it out loud, and the
// evidence describes what it measured.
func ProbeEndpoint() string {
	if h := strings.TrimSpace(os.Getenv("DOCKER_HOST")); h != "" {
		return "DOCKER_HOST=" + h
	}
	if c := strings.TrimSpace(os.Getenv("DOCKER_CONTEXT")); c != "" {
		return "context=" + c
	}
	dir := strings.TrimSpace(os.Getenv("DOCKER_CONFIG"))
	if dir == "" {
		home := os.Getenv("USERPROFILE")
		if home == "" {
			home = os.Getenv("HOME")
		}
		if home == "" {
			// No profile to read. Say so rather than naming a context this
			// process cannot show it would use.
			return "context=unknown (no DOCKER_CONFIG and no home directory)"
		}
		dir = filepath.Join(home, ".docker")
	}
	raw, err := os.ReadFile(filepath.Join(dir, "config.json"))
	if err != nil {
		// The CLI's own fallback when there is no config to read.
		return "context=default (no readable " + filepath.Join(dir, "config.json") + ")"
	}
	var cfg struct {
		CurrentContext string `json:"currentContext"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil || strings.TrimSpace(cfg.CurrentContext) == "" {
		return "context=default"
	}
	return "context=" + cfg.CurrentContext
}

// pingDocker collapses probeDocker's two answers into one, losing exactly the
// distinction P0-1340 is about.
//
// DELIBERATE, AND NOT FOR PRODUCTION CODE. It exists because several tests
// legitimately want "is the engine reachable on this machine right now" as a
// single bool, in expression position. Every non-test caller is a reintroduction
// of the defect, so p0_1340_a_timeout_is_not_a_refusal_test.go reads this
// package's own source and fails when one appears.
func (m *Manager) pingDocker() bool {
	reachable, _ := m.probeDocker()
	return reachable
}

// buildDockerRunArgs constructs the `docker run` arguments with full
// security hardening. This is the core security boundary.
func (m *Manager) buildDockerRunArgs(sandboxID string, config SandboxConfig, securityArgs []string) []string {
	args := []string{
		"run", "-d",
		"--name", sandboxID,
	}

	// OWNERSHIP, P0-1664. Two labels, and they answer two different questions.
	//
	// SandboxLabel is the SCOPE: it is what a sweep filters on, server-side,
	// instead of enumerating every container on the box and matching an `sb_`
	// name prefix that anything may adopt.
	//
	// OwnerLabel is the OWNER: which process started this container. It is not
	// RecipeLabel, which lives on the IMAGE and is inherited by every container
	// started from it -- verified on the owner's box, where 41 stranded
	// containers all report the recipe of whichever server built the image.
	//
	// An instance id is only stamped when a lease was minted for it. Labelling
	// with an id nothing can look up would produce a container that reads as
	// UNKNOWN forever, which is the leak this is here to close.
	if owner := m.InstanceID(); owner != "" {
		args = append(args, "--label", SandboxLabel+"=1", "--label", OwnerLabel+"="+owner)
	}

	// Security hardening (always applied)
	args = append(args,
		"--cap-drop", "ALL",
		"--security-opt", "no-new-privileges:true",
		"--user", fmt.Sprintf("%d:%d", SandboxUID, SandboxGID),
	)

	// Read-only root filesystem with writable tmpfs mounts.
	//
	// FINISH.md P0-1631, THE SECOND WALL — AND IT WAS FOUND ONLY BY COMPLETING
	// THE ROUND-TRIP. With the image finally present, a container started
	// cleanly under every flag above and code still could not run:
	//
	//     $ docker exec <c> sh -c 'ls -ld /workspace'
	//     drwxr-xr-x 2 root root 40 /workspace
	//     $ printf '...' | docker exec -i <c> sh -c 'cat > /workspace/script.py'
	//     sh: 1: cannot create /workspace/script.py: Permission denied
	//
	// The Dockerfile chowns /workspace to uid 1000 at build time; a tmpfs mount
	// lands ON TOP of that directory at run time with the kernel's default
	// root:root 0755, so the image's ownership is invisible at the only moment
	// it matters. ExecuteCode's very first act is to write script.py there
	// (manager.go, writeFileToContainer), and `docker exec` runs as the image's
	// USER — uid 1000 — so every execution failed on its first line.
	//
	// uid=/gid= are tmpfs mount options the kernel applies to the mountpoint
	// itself. They are derived from the SAME constants as --user above rather
	// than repeated as literals, because the defect is precisely that two
	// places stated the same uid and only one of them was believed.
	//
	// noexec stays on both mounts. Nothing here is executed as a binary: the
	// script is READ by an interpreter that lives on the read-only rootfs.
	if config.ReadOnlyRootfs {
		args = append(args, "--read-only")
		args = append(args,
			"--tmpfs", fmt.Sprintf("/tmp:rw,noexec,nosuid,size=100m,uid=%d,gid=%d",
				SandboxUID, SandboxGID),
			"--tmpfs", fmt.Sprintf("%s:rw,noexec,nosuid,size=200m,uid=%d,gid=%d",
				config.WorkDir, SandboxUID, SandboxGID),
		)
	}

	// Resource limits
	if config.Memory != "" {
		args = append(args, "--memory", config.Memory)
	}
	if config.CPUs != "" {
		args = append(args, "--cpus", config.CPUs)
	}
	if config.PidsLimit > 0 {
		args = append(args, "--pids-limit", fmt.Sprintf("%d", config.PidsLimit))
	}

	// Classification-based security args (network mode, etc.)
	args = append(args, securityArgs...)

	// Image and command
	image := config.Image
	if image == "" {
		image = m.config.ImageName
	}
	args = append(args, image, "sleep", "infinity")

	return args
}

// writeFileToContainer writes content to a file inside a running container.
// Uses `docker exec sh -c 'cat > path'` with stdin piped.
func (m *Manager) writeFileToContainer(containerID, destPath string, content []byte) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// IL5 SECURITY: Sanitize the destination path to prevent shell injection.
	// 1. Extract only the base filename to strip directory traversal.
	// 2. Remove shell metacharacters that could break out of quoting.
	// 3. Re-join with the expected directory prefix from destPath.
	dir := filepath.Dir(destPath)
	base := filepath.Base(destPath)
	// Strip any shell metacharacters: allow only alphanumeric, dot, dash, underscore
	sanitized := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') ||
			r == '.' || r == '-' || r == '_' {
			return r
		}
		return -1
	}, base)
	if sanitized == "" || sanitized == "." || sanitized == ".." {
		return fmt.Errorf("write file: invalid filename after sanitization: %q", base)
	}
	safePath := filepath.ToSlash(filepath.Join(dir, sanitized))
	// Escape single quotes as a defense-in-depth measure
	safePath = strings.ReplaceAll(safePath, "'", "'\\''")
	cmd := exec.CommandContext(ctx, "docker", "exec", "-i", containerID,
		"sh", "-c", fmt.Sprintf("cat > '%s'", safePath))
	cmd.WaitDelay = engineWaitDelay
	cmd.Stdin = bytes.NewReader(content)

	var stderr bytes.Buffer
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		if noAnswer := noAnswerErr(ctx, "docker exec cat"); noAnswer != nil {
			return noAnswer
		}
		return fmt.Errorf("write file: %w (stderr: %s)", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

// UTILITY FUNCTIONS

// generateSandboxID creates a unique sandbox identifier.
//
// P0-260. The fallback this replaced substituted time.Now().UnixNano(). That is
// not a nanosecond clock on Windows, the platform this product ships on:
// measured on the development box the wall clock advances in 0.500 ms steps,
// and 200,000 consecutive UnixNano() calls returned FIVE distinct values. So
// the fallback was a COLLISION generator as well as a predictable one.
//
// A sandbox id names a container that executes untrusted code. Two sandboxes
// sharing an id share m.sandboxes[id] and the conversation affinity map, so one
// conversation's container would have been handed to another conversation.
func generateSandboxID() (string, error) {
	b := make([]byte, 8)
	if _, err := randRead(b); err != nil {
		return "", fmt.Errorf("cannot mint a sandbox id: the system entropy source failed: %w", err)
	}
	return "sb_" + hex.EncodeToString(b), nil
}

// randRead is crypto/rand.Read behind a seam, so the entropy-failure branch
// above is REACHABLE from a test rather than only assertable by reading the
// source. Unexported and never reassigned outside _test.go.
var randRead = rand.Read

// truncateContainerID returns the first 12 characters of a container ID.
func truncateContainerID(id string) string {
	if len(id) > 12 {
		return id[:12]
	}
	return id
}

// resolveInterpreter returns the interpreter command and file extension for a language.
func resolveInterpreter(language string) (interpreter, ext string, err error) {
	switch strings.ToLower(language) {
	case "python", "py", "python3":
		return "python3", ".py", nil
	case "javascript", "js", "node":
		return "node", ".js", nil
	default:
		return "", "", fmt.Errorf("unsupported language: %s (supported: python, javascript)", language)
	}
}

// GuessMIMEType returns a MIME type based on file extension.
// Exported for use by sandbox_handlers.go.
func GuessMIMEType(name string) string {
	return guessMIMEType(name)
}

// guessMIMEType returns a MIME type based on file extension.
func guessMIMEType(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	mimeTypes := map[string]string{
		".py":   "text/x-python",
		".js":   "text/javascript",
		".json": "application/json",
		".csv":  "text/csv",
		".txt":  "text/plain",
		".md":   "text/markdown",
		".html": "text/html",
		".xml":  "application/xml",
		".png":  "image/png",
		".jpg":  "image/jpeg",
		".jpeg": "image/jpeg",
		".gif":  "image/gif",
		".svg":  "image/svg+xml",
		".pdf":  "application/pdf",
		".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
		".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		".zip":  "application/zip",
		".tar":  "application/x-tar",
	}
	if mime, ok := mimeTypes[ext]; ok {
		return mime
	}
	return "application/octet-stream"
}

// extractTarContent extracts the first file from a tar archive (from docker cp output).
func extractTarContent(tarData []byte) ([]byte, error) {
	// docker cp outputs a tar archive; parse it minimally
	// The tar format has a 512-byte header followed by file content.
	if len(tarData) < 512 {
		return nil, fmt.Errorf("tar data too small (%d bytes)", len(tarData))
	}

	// Read file size from the header (bytes 124-135, octal ASCII)
	sizeField := strings.TrimRight(string(tarData[124:136]), "\x00 ")
	var size int64
	if _, err := fmt.Sscanf(sizeField, "%o", &size); err != nil {
		return nil, fmt.Errorf("invalid tar header size: %w", err)
	}

	if size <= 0 {
		return nil, fmt.Errorf("empty file in tar archive")
	}

	start := int64(512) // Content starts after header
	end := start + size
	if end > int64(len(tarData)) {
		return nil, fmt.Errorf("tar content truncated (need %d, have %d)", end, len(tarData))
	}

	return tarData[start:end], nil
}

// SandboxInfo returns a JSON-serializable summary of all active sandboxes.
func (m *Manager) SandboxInfo() []map[string]interface{} {
	m.mu.RLock()
	defer m.mu.RUnlock()

	var info []map[string]interface{}
	for _, sb := range m.sandboxes {
		info = append(info, map[string]interface{}{
			"id":              sb.ID,
			"container_id":    truncateContainerID(sb.ContainerID),
			"conversation_id": sb.ConversationID,
			"status":          sb.Status,
			"classification":  sb.Classification,
			"network":         sb.Config.NetworkMode,
			"created_at":      sb.CreatedAt.Format(time.RFC3339),
			"last_used_at":    sb.LastUsedAt.Format(time.RFC3339),
		})
	}
	return info
}

// ActiveCount returns the number of active sandboxes.
func (m *Manager) ActiveCount() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return len(m.sandboxes)
}

// Ensure Manager methods use json package for SandboxInfo
var _ = json.Marshal
