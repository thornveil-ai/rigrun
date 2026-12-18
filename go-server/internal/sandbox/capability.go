// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

// A PROBE OF THE DEPENDENCY IS NOT A PROBE OF THE CAPABILITY
//
// FINISH.md P0-1631 / P0-1641 / P0-1650, and WAVES.md wave 60 names it as a
// CLASS rather than a bug because the same mistake was found in three places in
// one wave:
//
//   - /health reported sandbox:{status:"ok", isolated:true} while POST
//     /v1/sandbox could not start a container at all.
//   - Settings -> Capabilities painted that same bit as a green-ticked SECURITY
//     claim about where the user's code runs.
//   - Code Mode's badge mapped the plan state `Idle` to the word "Ready".
//
// All three were reading `IsAvailable()`, which is `docker version` — a probe
// of the DEPENDENCY. The manager's own comment already said the bit "is a claim
// about a future execution rather than an observation of one"; nothing stopped
// three surfaces publishing it as fact.
//
// AND THE DIRECTION IS THE SURPRISE, WHICH IS WHY THIS FILE IS CAREFUL: the
// DEGRADED path told the truth and the HAPPY path lied. With a bogus
// DOCKER_HOST the product correctly says "the container engine this server
// would use is not responding". That half is right and nothing here touches it.
//
// WHAT A CAPABILITY OBSERVATION IS HERE.
//
// Not a prediction, and not a probe of a component. It is a RECORD OF A
// COMPLETED ROUND-TRIP: a container was created from the image this product
// ships, a script was written into it, the script ran, and its output came
// back. Anything short of that is a component test, and a component test is
// exactly what was being published as a capability claim.
//
// The round-trip matters in a way that was measured rather than assumed. While
// closing P0-1631 the image was built and the container started cleanly under
// the production hardening flags — and code still could not run, because
// `--tmpfs /workspace:...` mounts root-owned over a directory the image had
// chowned to uid 1000, so the very first thing ExecuteCode does (write the
// script) failed with "Permission denied". A capability probe that stopped at
// "the container started" would have reported READY on a machine where Code
// Mode was still dead. See buildDockerRunArgs.
//
// THREE STATES, AND THE ZERO VALUE IS THE ONE THAT CLAIMS NOTHING. Same
// discipline as EngineStatus (P0-1500): "I could not tell" is not a synonym for
// either answer, and it is not permission.

// Capability is the three-valued answer to "has this server actually run code
// inside a container".
type Capability int

const (
	// CapabilityUnknown means no round-trip has been observed, or the last
	// observation is too old to describe the present. It is the zero value on
	// purpose.
	CapabilityUnknown Capability = iota

	// CapabilityReady means a complete round-trip was observed: container
	// created, script written, script executed, output returned.
	CapabilityReady

	// CapabilityUnavailable means a round-trip was attempted and definitely
	// failed, or a premise of one is definitely missing (no engine, no image).
	// It carries a Reason.
	CapabilityUnavailable
)

// String renders the capability for logs and for the reasons users read.
func (c Capability) String() string {
	switch c {
	case CapabilityReady:
		return "ready"
	case CapabilityUnavailable:
		return "unavailable"
	case CapabilityUnknown:
		return "unknown"
	default:
		return fmt.Sprintf("Capability(%d)", int(c))
	}
}

// CapabilityUnknownAfter is when an observation stops being offered as an
// answer about the present.
//
// It is NOT the refresh interval and it is deliberately long. The reading is a
// record of a real container start with a real execution in it, which costs
// seconds, not the 183 ms a `docker version` costs — so the honest way to keep
// it current is to observe the product doing its job, not to manufacture work.
// Every CreateSandbox the pool or a user performs is an observation, so a
// server in use refreshes this for free.
//
// Past this horizon the reading is not published as a verdict; the AGE is still
// published, because the age is what lets a caller see why (P0-432).
const CapabilityUnknownAfter = 30 * time.Minute

// CapabilityRefreshAfter is when the pool's background tick will spend one real
// round-trip to refresh a stale reading.
//
// Once per this interval, on the pool goroutine, and never on an HTTP path —
// which is the constraint that keeps this from becoming a per-request cost. It
// is the same argument AvailabilityTTL makes against a synchronous /health
// probe, and it is STRONGER here because the probe is a container rather than a
// metadata read: /health is unauthenticated, so a synchronous capability probe
// there would let an anonymous caller start containers.
const CapabilityRefreshAfter = 15 * time.Minute

// capabilityRecord is the observation and its age.
type capabilityRecord struct {
	mu     sync.RWMutex
	status Capability
	at     time.Time
	reason string

	// observations counts every recorded outcome, so a test can tell "it did
	// not observe" from "it observed and the observation was negative" — the
	// discrimination P0-1628 had to add after a stale timestamp collapsed two
	// different findings into one.
	observations int
}

// CapabilityReading is the publishable snapshot.
type CapabilityReading struct {
	// Status is the reading, already aged: past CapabilityUnknownAfter it is
	// CapabilityUnknown regardless of what was last observed.
	Status Capability
	// ObservedAt is when the underlying observation was made. Zero means
	// never — which is distinct from "observed and negative", and the pair
	// (Status, ObservedAt) is what makes them distinguishable.
	ObservedAt time.Time
	// Reason explains a CapabilityUnavailable, in the product's own words. It
	// never carries a third party's stderr and never contains an instruction to
	// run something (P0-194, P0-1624).
	Reason string
	// Observations is how many outcomes have been recorded.
	Observations int
}

// Age is how long ago the observation was made, and false when there has never
// been one.
func (r CapabilityReading) Age() (time.Duration, bool) {
	if r.ObservedAt.IsZero() {
		return 0, false
	}
	return time.Since(r.ObservedAt), true
}

// ContainerCapability returns the capability reading. It never blocks and never
// spawns a process, so /health may call it.
func (m *Manager) ContainerCapability() CapabilityReading {
	m.capability.mu.RLock()
	status, at, reason, n := m.capability.status, m.capability.at,
		m.capability.reason, m.capability.observations
	m.capability.mu.RUnlock()

	if at.IsZero() {
		return CapabilityReading{Status: CapabilityUnknown, Observations: n}
	}
	if time.Since(at) > CapabilityUnknownAfter {
		// The observation has expired. Publishing it would be publishing a fact
		// about a time that has passed. The AGE survives; the verdict does not.
		return CapabilityReading{Status: CapabilityUnknown, ObservedAt: at, Observations: n,
			Reason: "RigRun's last container run is too old to describe the present"}
	}
	return CapabilityReading{Status: status, ObservedAt: at, Reason: reason, Observations: n}
}

// observeCapability records an outcome. A NON-ANSWER IS NOT AN OUTCOME and must
// not reach here — P0-1340's rule, in the layer above the probe: a `docker run`
// that never returned has not established that containers do not work, and
// recording it would be exactly the laundering P0-1500 removed one level down.
func (m *Manager) observeCapability(status Capability, reason string) {
	if status == CapabilityUnknown {
		return
	}
	m.capability.mu.Lock()
	prev, had := m.capability.status, !m.capability.at.IsZero()
	m.capability.status = status
	m.capability.at = time.Now()
	m.capability.reason = reason
	m.capability.observations++
	m.capability.mu.Unlock()

	if !had || prev != status {
		log.Printf("SANDBOX_CAPABILITY | status=%s image=%s endpoint=%s | %s",
			status, m.config.ImageName, ProbeEndpoint(),
			strings.TrimSpace(reason+" (this is an observation of a container run, not a probe of the engine)"))
	}
}

// capabilityReasonFor turns a `docker run` failure into a sentence RigRun is
// willing to say to a user.
//
// P0-194 / P0-1624. What this replaces is the engine's own stderr forwarded
// verbatim — an `open //./pipe/docker_engine` path, an `exit status 125`, and
// `Run 'docker run --help' for more information`, which is a terminal
// instruction this product does not issue. The stderr still goes to the log,
// where an operator can read it; only the log gets it.
func capabilityReasonFor(stderr string) string {
	s := strings.ToLower(stderr)
	switch {
	case strings.Contains(s, "pull access denied"),
		strings.Contains(s, "manifest unknown"),
		strings.Contains(s, "not found") && strings.Contains(s, "image"):
		// P0-1631's original symptom, kept as a named case because it is the
		// one a user is most likely to meet and it is self-healing.
		return "the container RigRun runs code in is not on this machine yet"
	case strings.Contains(s, "no space left"):
		return "there is not enough free disk space to start the container RigRun runs code in"
	case strings.Contains(s, "permission denied"):
		return "this machine's container engine refused to start the container RigRun runs code in"
	default:
		return "this machine's container engine could not start the container RigRun runs code in"
	}
}

// capabilityIsStale reports whether the reading is old enough to be worth one
// real round-trip. Used only by the pool's background tick.
func (m *Manager) capabilityIsStale() bool {
	m.capability.mu.RLock()
	at := m.capability.at
	m.capability.mu.RUnlock()
	return at.IsZero() || time.Since(at) > CapabilityRefreshAfter
}

// ObserveCapabilityRoundTrip spends ONE real round-trip and records what
// happened: create a container from the shipped image, write a script into it,
// run it, read the output back, destroy the container.
//
// IT IS THE PRODUCT'S OWN PATH, not a parallel one. CreateSandbox, ExecuteCode
// and StopSandbox are the three calls a user's execution makes, in that order,
// with the same arguments and the same hardening. A probe that reimplemented
// them would be this repository's dominant defect — one capability with two
// implementations — and would be able to pass while the real path failed.
//
// CALLERS: the pool's background tick, and nothing else. It starts a container,
// so it must never be reachable from an HTTP handler, least of all from
// unauthenticated /health.
func (m *Manager) ObserveCapabilityRoundTrip() CapabilityReading {
	// FINISH.md P3-2586. THESE TWO WERE ONE BRANCH, AND THE COMMENT ON IT WAS
	// WRONG IN THE HALF IT MERGED. It read: "the engine either said no or
	// said nothing. Either way this has observed nothing about containers."
	// The first half is not true. EngineUnreachable means the engine ANSWERED
	// by refusing, or there is no engine to ask -- and on a machine with no
	// container engine, "has this server run code inside a container" has a
	// definite answer, which is no. Merging it with EngineUnknown is exactly
	// the collapse P0-1500 removed one layer down, running in reverse: there,
	// a silence was laundered into a NO; here, a real NO was laundered into a
	// silence, so `code_execution.status` stayed "unknown" permanently on the
	// one machine where the answer matters most -- before AND after a create
	// had already been refused with a 503.
	switch m.ContainerEngine() {
	case EngineUnreachable:
		// An answered refusal is an observation, and it costs nothing: no
		// container is started to learn it. The sentence is the product's own
		// and carries no third-party stderr and no instruction (P0-194).
		m.observeCapability(CapabilityUnavailable,
			"the container engine this server would use is not responding, so RigRun "+
				"cannot run code inside a container on this machine")
		return m.ContainerCapability()
	case EngineUnknown:
		// Nobody answered. Not an outcome. observeCapability would refuse a
		// CapabilityUnknown anyway; returning here says so at the call site.
		return m.ContainerCapability()
	}

	st := m.EnsureImage()
	if st.Presence == ImageAbsent {
		switch {
		case st.Building:
			m.observeCapability(CapabilityUnavailable,
				"RigRun is building the container it runs code in; this happens once and needs "+
					"nothing from you")
		case offline.IsOfflineMode():
			m.observeCapability(CapabilityUnavailable, airGappedSandboxImageReason)
		case st.FailReason != "":
			m.observeCapability(CapabilityUnavailable, st.FailReason)
		default:
			m.observeCapability(CapabilityUnavailable,
				"the container RigRun runs code in is not on this machine yet")
		}
		return m.ContainerCapability()
	}
	if st.Presence == ImageUnknown {
		// Nothing established. Record nothing.
		return m.ContainerCapability()
	}

	cfg := DefaultSandboxConfig()
	sb, err := m.CreateSandbox("", "UNCLASSIFIED", cfg)
	if err != nil {
		// CreateSandbox already observed the outcome, including refusing to
		// observe a non-answer. Nothing to add.
		return m.ContainerCapability()
	}
	defer func() { _ = m.StopSandbox(sb.ID) }()

	const marker = "rigrun-capability-ok"
	res, err := m.ExecuteCode(sb.ID, ExecRequest{
		Language: "python",
		Code:     "print('" + marker + "')",
		Timeout:  30,
	})
	switch {
	case err != nil:
		// ExecuteCode returns ErrEngineNoAnswer for a deadline it could not
		// attribute; that is not an outcome.
		if strings.Contains(err.Error(), ErrEngineNoAnswer.Error()) {
			return m.ContainerCapability()
		}
		m.observeCapability(CapabilityUnavailable,
			"RigRun started a container but could not run code inside it")
	case res.ExitCode != 0 || !strings.Contains(res.Stdout, marker):
		// THE DEFECT THIS BRANCH EXISTS FOR: P0-1631's second wall. The image
		// built, the container started, and the script write failed with
		// "Permission denied" because /workspace was mounted root-owned. A
		// probe that stopped at "the container started" reads READY here.
		m.observeCapability(CapabilityUnavailable,
			"RigRun started a container but the code it ran did not come back with the "+
				"expected result")
	default:
		m.observeCapability(CapabilityReady, "")
	}
	return m.ContainerCapability()
}
