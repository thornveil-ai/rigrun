// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"strings"
	"time"
)

// THE REAPER
//
// FINISH.md P0-1664 (containers outliving the server that made them) and
// P3-1700 (a `docker rm -f` that never answered, after which one container is
// unaccounted for). One sweep serves both, and the two are distinguished by
// which OwnerState the container lands in -- see owner.go.
//
// WHAT IT WILL AND WILL NOT REMOVE
//
//	OwnerDead      remove. A foreign instance whose OS lease the kernel has
//	               released: that process is gone, on every exit path.
//	OwnerSelf      remove ONLY when this manager's map does not hold it. That
//	               is P3-1700: stopSandboxLocked drops the map entry after an
//	               unanswered `docker rm -f`, so the container keeps running
//	               with nothing tracking it. A self-owned container that IS in
//	               the map is live and is never touched.
//	OwnerAlive     never. This is the concurrent-server case and it is the
//	               reason the whole ownership apparatus exists.
//	OwnerUnknown   never. P0-1340's rule: a non-answer is not a verdict. It is
//	               counted and named in the log so an operator can see that
//	               containers exist which this server declines to judge.
//
// THE ORDER OF THE TWO READS IS LOAD-BEARING. `docker ps` runs FIRST and the
// manager's map is read AFTER. CreateSandbox holds m.mu for the whole of
// `docker run` plus the map write, so any container already visible to a `ps`
// is necessarily in the map by the time a later RLock can be taken. Reading the
// map first and listing second would invert that and let the sweep kill a
// container created in between -- the race that makes naive reapers dangerous.
//
// IT IS NOT ON A REQUEST PATH. Pool.tick owns it, for the same reason Pool.tick
// owns image provisioning (P0-1631): a handler that can make this server spawn
// `docker` subprocesses is a process-spawn amplifier, and /health is
// unauthenticated.

// ReapBudget is how long the container engine gets to answer the sweep's
// listing call.
//
// Same value as ProbeBudget and derived the same way rather than tuned: this is
// one `docker ps` against the same endpoint. It is NOT raised to make a loaded
// box behave (P0-1627) -- a miss is reported as a non-answer and the sweep
// declines to reap anything at all that pass.
const ReapBudget = ProbeBudget

// ReapRemoveBudget is how long a single `docker rm -f` gets during a sweep.
//
// It matches stopSandboxLocked's 15 s, because it is the same operation on the
// same kind of container and two different budgets for one call would be this
// repository's dominant defect in miniature.
const ReapRemoveBudget = 15 * time.Second

// SweepResult is what one sweep observed. Every field is a COUNT of containers,
// and Answered is what separates "nothing to do" from "nothing was measured".
type SweepResult struct {
	// Answered is false when the engine did not answer the listing call. Every
	// other field is then meaningless and no removal was attempted.
	Answered bool

	// Listed is how many RigRun sandbox containers the engine reported.
	Listed int

	// Reaped is how many were removed and CONFIRMED removed.
	Reaped int

	// ReapNoAnswer is how many removals were attempted and never answered.
	// Those containers are unaccounted for -- the P3-1700 state, arriving
	// inside the mechanism that exists to fix it -- and are deliberately not
	// counted as Reaped.
	ReapNoAnswer int

	// ReapFailed is how many removals the engine actively refused.
	ReapFailed int

	// Alive is how many belong to another process that is still running.
	Alive int

	// SelfLive is how many belong to this process and are in its map.
	SelfLive int

	// Unknown is how many could not be attributed. NOT reaped, and the number
	// an operator needs in order to know this sweep is not a guarantee.
	Unknown int
}

// String renders the result for one log line.
func (r SweepResult) String() string {
	if !r.Answered {
		return "answered=false"
	}
	return fmt.Sprintf("listed=%d reaped=%d reap_no_answer=%d reap_failed=%d alive=%d self_live=%d unknown=%d",
		r.Listed, r.Reaped, r.ReapNoAnswer, r.ReapFailed, r.Alive, r.SelfLive, r.Unknown)
}

// sweepEntry is one row of the listing.
type sweepEntry struct {
	containerID string
	name        string
	owner       string
}

// SweepOrphans removes sandbox containers whose owning process is provably
// gone, and containers this process owns that its own map has lost.
//
// It removes nothing it cannot attribute. See the file comment.
func (m *Manager) SweepOrphans() SweepResult {
	var res SweepResult

	entries, answered := m.listSandboxContainers()
	if !answered {
		log.Printf("SANDBOX_REAP_NO_ANSWER | endpoint=%s | the engine did not answer the sweep listing "+
			"within %s; nothing was removed, and this is NOT evidence that there are no orphans",
			ProbeEndpoint(), ReapBudget)
		return res
	}
	res.Answered = true
	res.Listed = len(entries)
	if len(entries) == 0 {
		return res
	}

	// The map is read AFTER the listing. See the file comment: CreateSandbox
	// holds the write lock across `docker run` and the map write, so anything
	// the listing saw is registered by the time this lock is granted.
	m.mu.RLock()
	live := make(map[string]struct{}, len(m.sandboxes))
	for id := range m.sandboxes {
		live[id] = struct{}{}
	}
	m.mu.RUnlock()

	selfInstance := m.InstanceID()
	dir, dirErr := ownersDir()
	if dirErr != nil {
		dir = ""
	}

	// Lease files of foreign instances that were found dead, so they can be
	// removed once -- and ONLY once -- every container they own is confirmed
	// gone. A lease file deleted while one of its containers survives would
	// turn that container from OwnerDead into OwnerUnknown permanently.
	deadOwners := make(map[string]bool) // instance -> all its containers reaped

	for _, e := range entries {
		state := ownerOf(e.owner, selfInstance, dir)
		switch state {
		case OwnerAlive:
			res.Alive++
			continue
		case OwnerUnknown:
			res.Unknown++
			continue
		case OwnerSelf:
			if _, ok := live[e.name]; ok {
				res.SelfLive++
				continue
			}
			// P3-1700: this process created it, this process has forgotten it,
			// and it is still running.
			log.Printf("SANDBOX_REAP_SELF_ORPHAN | id=%s container=%s | this server created this "+
				"container and its own map no longer holds it; it was UNACCOUNTED FOR (P3-1700)",
				e.name, truncateContainerID(e.containerID))
		case OwnerDead:
			if _, seen := deadOwners[e.owner]; !seen {
				deadOwners[e.owner] = true
			}
		}

		outcome := m.removeContainer(e)
		switch outcome {
		case removeConfirmed:
			res.Reaped++
		case removeNoAnswer:
			res.ReapNoAnswer++
			if state == OwnerDead {
				deadOwners[e.owner] = false
			}
		default:
			res.ReapFailed++
			if state == OwnerDead {
				deadOwners[e.owner] = false
			}
		}
	}

	if dir != "" {
		for instance, allGone := range deadOwners {
			if !allGone {
				continue
			}
			if err := os.Remove(leasePathFor(dir, instance)); err != nil && !os.IsNotExist(err) {
				log.Printf("SANDBOX_REAP_LEASE_WARN | instance=%s error=%v", instance, err)
			}
		}
	}

	return res
}

// ReapNoAnswers reports how many sweep listings ended without an answer.
//
// Separate from NoAnswer() and ImageNoAnswers() and for the reason P0-1763
// records: three deadlines are three non-answers, and a discriminator reads the
// counter that the path it guards can actually move.
func (m *Manager) ReapNoAnswers() int {
	m.availMu.RLock()
	defer m.availMu.RUnlock()
	return m.reapNoAnswers
}

// InstanceID is this process's sandbox-owner identity, stamped on every
// container it creates. Empty only when no id could be minted, in which case
// nothing is labelled -- see newOwnerLease.
func (m *Manager) InstanceID() string {
	if m == nil || m.owner == nil {
		return ""
	}
	return m.owner.instance
}

// listSandboxContainers enumerates RigRun sandbox containers, including stopped
// ones, and reports SEPARATELY whether the engine answered.
//
// The filter is the LABEL, not the `sb_` name prefix. A name prefix would make
// the sweep's scope a convention rather than a fact, and it is exactly the
// over-broad selector that would let this reaper reach a container RigRun did
// not create.
func (m *Manager) listSandboxContainers() (entries []sweepEntry, answered bool) {
	ctx, cancel := context.WithTimeout(context.Background(), ReapBudget)
	defer cancel()

	cmd := exec.CommandContext(ctx, "docker", "ps", "-a",
		"--filter", "label="+SandboxLabel+"=1",
		"--format", "{{.ID}}\t{{.Names}}\t{{.Label \""+OwnerLabel+"\"}}")
	cmd.WaitDelay = engineWaitDelay
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		if noAnswer := noAnswerErr(ctx, "docker ps"); noAnswer != nil {
			// A THIRD non-answer counter, and it is separate on purpose.
			// FINISH.md P0-1763: `NoAnswer()` counts probeDocker's misses and
			// `ImageNoAnswers()` counts InspectImage's, and a test that read
			// one while meaning the other reported a defect that was not
			// there. `docker ps` has its own deadline on its own path, so it
			// gets its own count rather than borrowing a neighbour's.
			m.availMu.Lock()
			m.reapNoAnswers++
			n := m.reapNoAnswers
			m.availMu.Unlock()
			log.Printf("SANDBOX_REAP_LIST_NO_ANSWER | budget=%s endpoint=%s reap_no_answers=%d | the "+
				"container engine did not answer the sweep listing. This is NOT evidence that there "+
				"are no orphaned containers.", ReapBudget, ProbeEndpoint(), n)
			return nil, false
		}
		// An ANSWERED failure is still not a listing. There is no such thing
		// as a partial sweep here: acting on half a list is how a live
		// container gets reaped for being absent from it.
		log.Printf("SANDBOX_REAP_LIST_ERR | endpoint=%s error=%v stderr=%s",
			ProbeEndpoint(), err, strings.TrimSpace(stderr.String()))
		return nil, false
	}

	for _, ln := range strings.Split(stdout.String(), "\n") {
		ln = strings.TrimRight(ln, "\r")
		if strings.TrimSpace(ln) == "" {
			continue
		}
		parts := strings.Split(ln, "\t")
		if len(parts) < 2 {
			continue
		}
		e := sweepEntry{
			containerID: strings.TrimSpace(parts[0]),
			name:        strings.TrimSpace(parts[1]),
		}
		if len(parts) > 2 {
			e.owner = strings.TrimSpace(parts[2])
		}
		if e.containerID == "" {
			continue
		}
		entries = append(entries, e)
	}
	return entries, true
}

type removeOutcome int

const (
	removeFailed removeOutcome = iota
	removeConfirmed
	removeNoAnswer
)

// removeContainer removes one container by ID and reports which of the three
// things happened, because "gone" and "we stopped waiting" are different facts
// and only one of them may be counted as a reap.
func (m *Manager) removeContainer(e sweepEntry) removeOutcome {
	ctx, cancel := context.WithTimeout(context.Background(), ReapRemoveBudget)
	defer cancel()

	cmd := exec.CommandContext(ctx, "docker", "rm", "-f", e.containerID)
	cmd.WaitDelay = engineWaitDelay
	var stderr bytes.Buffer
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		if noAnswer := noAnswerErr(ctx, "docker rm -f"); noAnswer != nil {
			log.Printf("SANDBOX_REAP_NO_ANSWER | container=%s name=%s endpoint=%s | the engine did not "+
				"answer, so this container is UNACCOUNTED FOR rather than reaped",
				truncateContainerID(e.containerID), e.name, ProbeEndpoint())
			return removeNoAnswer
		}
		msg := strings.TrimSpace(stderr.String())
		if strings.Contains(msg, "No such container") {
			// Somebody else removed it between the listing and now. That is a
			// confirmed absence, which is what a reap is for.
			return removeConfirmed
		}
		log.Printf("SANDBOX_REAP_WARN | container=%s name=%s error=%v stderr=%s",
			truncateContainerID(e.containerID), e.name, err, msg)
		return removeFailed
	}

	log.Printf("SANDBOX_REAPED | container=%s name=%s owner=%s | its owning process is gone; "+
		"nothing in this product would ever have stopped it (P0-1664)",
		truncateContainerID(e.containerID), e.name, e.owner)
	return removeConfirmed
}
