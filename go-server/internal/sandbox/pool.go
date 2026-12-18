// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

// POOL: Pre-warmed container pool for low-latency sandbox creation
//
// Maintains a pool of idle, pre-created containers that can be assigned to
// conversations on demand. When a sandbox is requested, the pool tries to:
//   1. Return an existing sandbox for the conversation (affinity)
//   2. Assign a pre-warmed container from the pool
//   3. Create a new container on-demand (fallback)
//
// A background goroutine keeps the pool topped up to the target size.

// Pool manages a set of pre-warmed sandbox containers.
type Pool struct {
	manager  *Manager
	warmPool chan *Sandbox // buffered channel of ready-to-use sandboxes
	poolSize int           // target number of warm containers

	mu         sync.Mutex
	stopCh     chan struct{}
	warmUpDone chan struct{}
	stopped    bool

	// lastUnknown is the last unattributable-container count this pool
	// PUBLISHED, so a steady state is reported once instead of every 30 s.
	//
	// Measured on the owner's box: 41 pre-fix containers carry no owner label
	// and can never be attributed (P0-1664), so an unconditional log line
	// would write the same sentence 2,880 times a day and teach every reader
	// to filter SANDBOX_REAP out. A number that never changes is not news; a
	// number that MOVES is, and a sweep that removed something always is.
	// Guarded by mu, which tick already takes.
	lastUnknown int

	// sweepLogged is false until the first sweep result has been published,
	// so a first-ever count of zero is still said out loud once.
	sweepLogged bool

	// lastSweep is the most recent sweep this pool ran, and lastSweptAt when.
	//
	// FINISH.md P3-2082. The row's expensive half -- "remove every RigRun-
	// shaped container whose owner I cannot prove" -- is a posture the owner
	// has to choose, because its cost is another instance's running code. Its
	// CHEAP half needs no posture at all: surface the count where an operator
	// sees it, so a GROWING unknown is legible instead of living only in a log
	// line that shouldPublishSweep deliberately suppresses while the number is
	// steady. That suppression is right for a log and wrong for a gauge, which
	// is why this is stored every sweep rather than only when one is published.
	lastSweep   SweepResult
	lastSweptAt time.Time
}

// LastSweep returns the most recent orphan sweep this pool ran and when it
// ran, or ok=false if none has completed.
//
// FINISH.md P3-2082. Read by /health. It reports what the sweep OBSERVED and
// never re-probes: a health endpoint that spawned `docker ps` would be a
// process-spawn amplifier on a route that needs no credential, which is the
// same argument sandboxHealth already makes for using the cached availability
// reading rather than the decision accessor.
// recordSweep stores one answered sweep. Called for EVERY answered sweep,
// including the ones shouldPublishSweep declines to log.
//
// FINISH.md P3-2082. It is a named step of tick rather than three lines inside
// it because that is the distinction the row is about: recording an
// observation and publishing news about it are different jobs, and they were
// one job before this.
func (p *Pool) recordSweep(res SweepResult) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.lastSweep = res
	p.lastSweptAt = time.Now()
}

func (p *Pool) LastSweep() (SweepResult, time.Time, bool) {
	if p == nil {
		return SweepResult{}, time.Time{}, false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.lastSweptAt.IsZero() {
		return SweepResult{}, time.Time{}, false
	}
	return p.lastSweep, p.lastSweptAt, true
}

// NewPool creates a sandbox pool with the given target size.
// It starts a background goroutine to keep the pool warm.
func NewPool(manager *Manager, size int) *Pool {
	if size <= 0 {
		size = 2
	}

	p := &Pool{
		manager:    manager,
		warmPool:   make(chan *Sandbox, size),
		poolSize:   size,
		stopCh:     make(chan struct{}),
		warmUpDone: make(chan struct{}),
	}

	// Start warm-up in background
	go p.warmUp()

	log.Printf("SANDBOX_POOL | started pool_size=%d", size)
	return p
}

// Acquire gets a sandbox for the given conversation. It checks:
//  1. Conversation affinity (reuse existing sandbox)
//  2. Pre-warmed pool
//  3. On-demand creation (if pool is empty)
func (p *Pool) Acquire(conversationID, classification string) (*Sandbox, error) {
	p.mu.Lock()
	if p.stopped {
		p.mu.Unlock()
		return nil, fmt.Errorf("sandbox pool is shut down")
	}
	p.mu.Unlock()

	needsAirGap := isCUIClassification(classification) || offline.IsOfflineMode()

	// 1. Check conversation affinity
	if sb, ok := p.manager.GetSandboxForConversation(conversationID); ok {
		p.manager.mu.RLock()
		currentlyAirGapped := sb.Config.NetworkMode == "none"
		p.manager.mu.RUnlock()
		if needsAirGap != currentlyAirGapped {
			log.Printf("SANDBOX_POOL_NETWORK_MISMATCH | id=%s need_airgap=%v has_airgap=%v",
				sb.ID, needsAirGap, currentlyAirGapped)
			_ = p.manager.StopSandbox(sb.ID)
		} else {
			log.Printf("SANDBOX_POOL_REUSE | id=%s conversation=%s", sb.ID, conversationID)
			return sb, nil
		}
	}

	// 2. Try to get from warm pool (non-blocking)
drainWarm:
	for {
		select {
		case sb := <-p.warmPool:
			p.manager.mu.Lock()
			currentlyAirGapped := sb.Config.NetworkMode == "none"
			if needsAirGap != currentlyAirGapped {
				p.manager.mu.Unlock()
				// Network mismatch — can't reuse, stop and try next warm container
				log.Printf("SANDBOX_POOL_NETWORK_MISMATCH | id=%s need_airgap=%v has_airgap=%v",
					sb.ID, needsAirGap, currentlyAirGapped)
				_ = p.manager.StopSandbox(sb.ID)
				continue
			}

			// Assign the pre-warmed sandbox to this conversation
			sb.ConversationID = conversationID
			sb.Classification = classification
			sb.LastUsedAt = time.Now()
			if conversationID != "" {
				p.manager.conversationMap[conversationID] = sb.ID
			}
			p.manager.mu.Unlock()

			log.Printf("SANDBOX_POOL_ASSIGN | id=%s conversation=%s classification=%s",
				sb.ID, conversationID, classification)
			return sb, nil

		default:
			// Pool empty — fall through
			break drainWarm
		}
	}

	// 3. On-demand creation
	config := DefaultSandboxConfig()
	sb, err := p.manager.CreateSandbox(conversationID, classification, config)
	if err != nil {
		return nil, fmt.Errorf("on-demand sandbox creation failed: %w", err)
	}

	log.Printf("SANDBOX_POOL_ONDEMAND | id=%s conversation=%s classification=%s",
		sb.ID, conversationID, classification)
	return sb, nil
}

// Release returns a sandbox to the pool if it's still healthy, or stops it.
func (p *Pool) Release(sb *Sandbox) {
	p.mu.Lock()
	if p.stopped {
		p.mu.Unlock()
		_ = p.manager.StopSandbox(sb.ID)
		return
	}
	p.mu.Unlock()

	// Only return to pool if in ready state, pool isn't full, and network mode
	// complies with the current Air-gapped posture (U4).
	p.manager.mu.Lock()
	ready := sb.Status == StatusReady
	networkedInAirGap := offline.IsOfflineMode() && sb.Config.NetworkMode != "none"
	if !ready || networkedInAirGap {
		p.manager.mu.Unlock()
		_ = p.manager.StopSandbox(sb.ID)
		return
	}

	// Clear conversation affinity before returning to pool
	if sb.ConversationID != "" {
		delete(p.manager.conversationMap, sb.ConversationID)
	}
	sb.ConversationID = ""
	sb.Classification = "UNCLASSIFIED"
	sb.LastUsedAt = time.Now()
	p.manager.mu.Unlock()

	// Try to return to pool (non-blocking)
	select {
	case p.warmPool <- sb:
		log.Printf("SANDBOX_POOL_RETURNED | id=%s", sb.ID)
	default:
		// Pool is full — stop the sandbox
		log.Printf("SANDBOX_POOL_FULL | id=%s (stopping excess sandbox)", sb.ID)
		_ = p.manager.StopSandbox(sb.ID)
	}
}

// warmUp is a background goroutine that keeps the pool at the target size, and
// since P0-1631 it is ALSO the only thing in this product that provisions the
// sandbox image and refreshes the capability reading.
//
// Those three jobs belong on one goroutine because they share the constraint
// that decides the design: none of them may ever happen on a request path. A
// build is minutes; a capability round-trip starts a container; /health is
// unauthenticated. Put any of them behind an HTTP handler and an anonymous
// caller can make this server spawn work.
func (p *Pool) warmUp() {
	if p.warmUpDone != nil {
		defer close(p.warmUpDone)
	}
	// Initial warm-up with a small delay to let the server finish starting.
	//
	// IT IS A SELECT, NOT A SLEEP, and that changed with P0-1631. A bare
	// time.Sleep here ignored Shutdown for two seconds, which was harmless when
	// the next statement only created a container — and is not harmless now
	// that it can start a 30-minute image build. The sandbox unit tests
	// construct and immediately shut down several pools; under a bare sleep
	// every one of them would have raced a `docker build` onto the box running
	// the suite.
	select {
	case <-p.stopCh:
		return
	case <-time.After(2 * time.Second):
	}
	p.tick()

	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-p.stopCh:
			return
		case <-ticker.C:
			p.tick()
		}
	}
}

// tick is one pass of the background work: provision the image if this machine
// does not have it, keep the pool topped up, and refresh the capability reading
// if it has gone stale.
func (p *Pool) tick() {
	// Every entry point to work checks this, not just fillPool. Shutdown can
	// land between the select above and here.
	p.mu.Lock()
	stopped := p.stopped
	p.mu.Unlock()
	if stopped {
		return
	}

	// FINISH.md P0-1631. The engine is re-read EVERY tick rather than
	// once at boot. cmd/serve used to decide whether to build a pool at all
	// from a single boot-time IsAvailable(), so a user who started Docker after
	// RigRun never got a warm pool — and, once this file became the thing that
	// builds the image, would never have got an image either. "Install Docker"
	// would have carried a silent "then restart RigRun", which is P0-194's
	// shape and the exact thing P0-432 removed from the health reading.
	//
	// FINISH.md P3-2586 -- AND THIS IS THE RETURN THAT MADE code_execution
	// UNREACHABLE. ObserveCapabilityRoundTrip has exactly one caller in the
	// product, at the bottom of this function, so on a machine with no
	// container engine the tick returned here and the capability reading was
	// never taken -- not stale, never taken, permanently, on the one machine
	// whose answer costs nothing to learn. /health therefore published
	// {"status":"unknown","observed_age_seconds":null} before and after a
	// create had already been refused with a 503.
	//
	// The two non-reachable states are NOT the same and this is where they
	// separate: an answered refusal is an outcome of the capability, a silence
	// is not. Neither starts a container, so recording the first is free.
	// Deliberately not gated on capabilityIsStale(): a machine with no engine
	// should keep saying so rather than ageing back into "unknown".
	switch p.manager.ContainerEngine() {
	case EngineUnreachable:
		p.manager.ObserveCapabilityRoundTrip()
		return
	case EngineUnknown:
		return
	}

	// REAP BEFORE PROVISIONING, P0-1664. Ahead of EnsureImage deliberately:
	// EnsureImage returns early whenever the image is not present, and orphans
	// from a previous run outlive the image state entirely. A sweep placed
	// after that gate would be skipped on exactly the machine that had just
	// rebuilt its image, which is the machine most likely to have restarted.
	//
	// It is HERE and not in a handler for the same reason provisioning is:
	// this is the one background owner, and a route that can make the server
	// spawn `docker` subprocesses is a process-spawn amplifier on an endpoint
	// that may be unauthenticated.
	if res := p.manager.SweepOrphans(); res.Answered {
		// P3-2082: RECORD every answered sweep, PUBLISH only the ones that are
		// news. The two are different jobs and were one before this: the log
		// suppression that stops 2,880 identical lines a day was also the only
		// thing keeping the number anywhere, so a steady 41 was invisible to
		// anything but the first line after a restart.
		p.recordSweep(res)

		if p.shouldPublishSweep(res) {
			log.Printf("SANDBOX_REAP | %s | reaped containers belonged to processes that are gone; "+
				"unknown ones could not be attributed and were left alone (P0-1664)", res)
		}
	}

	// Provision before filling. EnsureImage never blocks: if a build is needed
	// it starts one and returns, and this tick simply finds no image and does
	// nothing else. The next tick, 30 s later, finds the build still running
	// and again does nothing. When it completes, the pool fills.
	if st := p.manager.EnsureImage(); st.Presence != ImagePresent {
		return
	}

	p.fillPool()

	// One real round-trip per CapabilityRefreshAfter, here and nowhere else.
	// On a server in use this almost never fires, because every user execution
	// is already an observation.
	p.mu.Lock()
	stopped = p.stopped
	p.mu.Unlock()
	if !stopped && p.manager.capabilityIsStale() {
		p.manager.ObserveCapabilityRoundTrip()
	}
}

// shouldPublishSweep decides whether one sweep result is worth a log line, and
// RECORDS the decision, so it is called exactly once per sweep.
//
// A sweep that removed something, tried to and could not, or saw a DIFFERENT
// number of unattributable containers than last time is news. A sweep that saw
// the same steady state is not: on the owner's box 41 pre-fix containers carry
// no owner label and can never be attributed (P0-1664), so an unconditional
// line would write the same sentence 2,880 times a day and train every reader
// to filter SANDBOX_REAP out -- which is how the signal that matters, a count
// that is GROWING, would be lost.
//
// It reports in BOTH directions: an unknown count that falls is published too,
// because "somebody cleaned up by hand" and "the leak is getting worse" are
// both things an operator is entitled to see.
func (p *Pool) shouldPublishSweep(res SweepResult) bool {
	acted := res.Reaped > 0 || res.ReapNoAnswer > 0 || res.ReapFailed > 0

	p.mu.Lock()
	defer p.mu.Unlock()
	// The FIRST result is always published, including a clean zero. A server
	// that has swept and found nothing said so once; one that never swept said
	// nothing at all, and those must not look identical in a log.
	changed := !p.sweepLogged || res.Unknown != p.lastUnknown
	if acted || changed {
		p.lastUnknown = res.Unknown
		p.sweepLogged = true
		return true
	}
	return false
}

// fillPool creates containers to bring the warm pool up to target size.
func (p *Pool) fillPool() {
	p.mu.Lock()
	if p.stopped {
		p.mu.Unlock()
		return
	}
	p.mu.Unlock()

	for len(p.warmPool) < p.poolSize {
		p.mu.Lock()
		if p.stopped {
			p.mu.Unlock()
			return
		}
		p.mu.Unlock()

		// Check that we haven't hit the global sandbox limit
		if p.manager.ActiveCount() >= p.manager.config.MaxSandboxes {
			log.Printf("SANDBOX_POOL_WARMUP | skipping (global limit reached: %d/%d)",
				p.manager.ActiveCount(), p.manager.config.MaxSandboxes)
			break
		}

		config := DefaultSandboxConfig()
		// Pre-warmed containers default to UNCLASSIFIED (bridge network)
		// They will be reconfigured when assigned via Acquire()
		sb, err := p.manager.CreateSandbox("", "UNCLASSIFIED", config)
		if err != nil {
			log.Printf("SANDBOX_POOL_WARMUP_ERR | error=%v", err)
			break
		}

		// Shutdown may have landed while CreateSandbox was running. Stop the
		// newly-created container immediately rather than stranding it in the
		// channel after Shutdown already drained warmPool.
		p.mu.Lock()
		stopped := p.stopped
		p.mu.Unlock()
		if stopped {
			_ = p.manager.StopSandbox(sb.ID)
			return
		}

		// U4: Air-gapped mode may have turned on while CreateSandbox ran.
		// Never queue a networked container into the warm pool while air-gapped.
		if offline.IsOfflineMode() && sb.Config.NetworkMode != "none" {
			_ = p.manager.StopSandbox(sb.ID)
			continue
		}

		select {
		case p.warmPool <- sb:
			log.Printf("SANDBOX_POOL_WARMUP | id=%s pool_size=%d/%d",
				sb.ID, len(p.warmPool), p.poolSize)
		default:
			// Pool filled while we were creating — stop the excess
			_ = p.manager.StopSandbox(sb.ID)
			return
		}
	}
}

// Shutdown drains the pool and stops all pooled containers concurrently.
func (p *Pool) Shutdown() {
	p.mu.Lock()
	if p.stopped {
		p.mu.Unlock()
		return
	}
	p.stopped = true
	close(p.stopCh)
	p.mu.Unlock()

	// Wait for the background warmUp goroutine to exit so no in-flight
	// CreateSandbox can strand a container after the drain below completes.
	if p.warmUpDone != nil {
		<-p.warmUpDone
	}

	// Drain all pooled containers and remove them in parallel so multiple warm
	// containers finish within a single `docker rm -f` round-trip.
	var queued []*Sandbox
drainLoop:
	for {
		select {
		case sb := <-p.warmPool:
			queued = append(queued, sb)
		default:
			break drainLoop
		}
	}

	if len(queued) > 0 {
		var wg sync.WaitGroup
		for _, sb := range queued {
			sb := sb
			wg.Add(1)
			go func() {
				defer wg.Done()
				_ = p.manager.StopSandbox(sb.ID)
			}()
		}
		wg.Wait()
	}
	log.Printf("SANDBOX_POOL_SHUTDOWN | drained=%d", len(queued))
}

// DrainNetworked removes every idle container with network access (anything
// other than "--network none") from the warm pool and from the manager's idle
// affinity map when Air-gapped mode turns on (U4). Warm containers already
// created with "--network none" are kept in the pool.
func (p *Pool) DrainNetworked() int {
	if p == nil || p.manager == nil {
		return 0
	}

	var keep, stop []*Sandbox
drainLoop:
	for {
		select {
		case sb := <-p.warmPool:
			p.manager.mu.RLock()
			isNone := sb.Config.NetworkMode == "none"
			p.manager.mu.RUnlock()
			if isNone {
				keep = append(keep, sb)
			} else {
				stop = append(stop, sb)
			}
		default:
			break drainLoop
		}
	}

	for _, sb := range keep {
		select {
		case p.warmPool <- sb:
		default:
			stop = append(stop, sb)
		}
	}

	var (
		wg      sync.WaitGroup
		countMu sync.Mutex
		stopped int
	)
	for _, sb := range stop {
		sb := sb
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := p.manager.StopSandbox(sb.ID); err == nil {
				countMu.Lock()
				stopped++
				countMu.Unlock()
			}
		}()
	}
	wg.Wait()

	stopped += p.manager.StopNetworkedIdle()
	log.Printf("SANDBOX_POOL_AIRGAP_DRAIN | stopped=%d pool_remaining=%d", stopped, len(p.warmPool))
	return stopped
}

// Size returns the current number of warm containers in the pool.
func (p *Pool) Size() int {
	return len(p.warmPool)
}

// IsAvailable returns true if the underlying manager has CONFIRMED a container
// engine.
//
// DELIBERATE ZERO-CALLER, registered rather than left to be found (WAVES.md).
// Nothing in this repository calls it today; cmd/serve asks the manager
// directly. It is kept because a pool is exactly the thing a future caller
// would ask, and deleting it would push that caller to invent the question
// again.
//
// If you are that caller, read the negative carefully: P0-1500. `false` means
// "not confirmed", merging an engine that answered NO with one that did not
// answer at all. That is safe if you REFUSE on false and unsafe if you
// DOWNGRADE on it — running the user's code on the user's own machine because a
// probe timed out is the whole of P0-1500. For that decision use
// Manager.ContainerEngine and hand the reading to
// sandbox.AuthorizeHostFallback.
func (p *Pool) IsAvailable() bool {
	return p.manager.IsAvailable()
}
