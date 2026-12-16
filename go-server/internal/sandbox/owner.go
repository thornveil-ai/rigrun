// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"

	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// CONTAINER OWNERSHIP
//
// FINISH.md P0-1664. Pool.Shutdown and cleanupIdle are in-process only, so a
// crash, a kill, or a `go test` binary exiting strands every sb_* container
// indefinitely: IdleTimeout cannot fire because the process that owns the clock
// is gone. Measured on the owner's box at wave 64 -- 41 stranded containers,
// the oldest alive 8 hours, on a machine where no RigRun process was running.
//
// The obvious cure is a sweep on boot, and the obvious cure has a hazard that
// is worse than the leak: A SECOND RIGRUN MUST NOT REAP THE FIRST ONE'S LIVE
// CONTAINERS. A sweep keyed on the `sb_` name prefix, or on the image, or on
// "any container this server did not create", removes a concurrent server's
// running containers out from under a user mid-execution.
//
// So a sweep needs an OWNERSHIP TEST, and the test has to be able to say it
// does not know.
//
// WHAT WAS REJECTED, AND WHY
//
//	the `sb_` name prefix        names a convention, not an owner. Every
//	                             RigRun on the box uses it, and so may
//	                             anything else.
//
//	the image label              `dev.rigrun.sandbox-recipe` (P0-1663) is
//	                             INHERITED FROM THE IMAGE by every container
//	                             started from it. Verified on this box: a
//	                             stranded container reports the label of the
//	                             server that built the image, which may not be
//	                             the server that started the container. It
//	                             identifies the artefact, never the owner.
//
//	an owner PID                 a pid is recycled. A recycled pid reads as
//	                             ALIVE, which is the safe direction, but it
//	                             also reads as alive across a reboot, where
//	                             the owner is definitively gone. To make a pid
//	                             usable it must be paired with a process start
//	                             time or a boot id -- two more platform-
//	                             specific readings, each of which can fail,
//	                             and each failure is another state to get
//	                             right.
//
//	a lease TIMESTAMP            a heartbeat makes a LIVE container's fate
//	                             depend on a clock this process does not own.
//	                             A paused VM, a suspended laptop or a slow box
//	                             reaps containers that are running the user's
//	                             code. Docker labels are immutable after
//	                             create, so the heartbeat could not even live
//	                             beside the thing it describes.
//
// WHAT IS USED: AN OS-ENFORCED LEASE
//
// Each process mints an instance id, stamps it on every container it creates
// (`dev.rigrun.sandbox-owner`), and holds an exclusive OS lock on
// `<data dir>/sandbox/owners/<instance>.lease` for its whole lifetime.
//
// The property that makes this the right primitive is the one a pid does not
// have: THE KERNEL RELEASES THE LOCK WHEN THE PROCESS DIES, on every exit path
// including SIGKILL, taskkill /F and a panic. There is no cooperation to miss,
// nothing to time out, and no clock. A later process asks the operating system
// "is anybody holding this" and gets an answer that cannot be stale.
//
// THE THREE ANSWERS, AND THE THIRD ONE IS THE POINT
//
// P0-1340's rule -- a non-answer is not a verdict -- applies here with a
// sharper cost than it had on the probe: laundering "I cannot tell" into "not
// mine, therefore reap" deletes a live container. So ownerOf returns three
// states and the ZERO VALUE IS THE ONE THAT REFUSES:
//
//	OwnerUnknown   no owner label; no lease file; the lock could not be
//	               examined. NEVER reaped, always counted, named in the log.
//	OwnerAlive     the lease is held. NEVER reaped.
//	OwnerDead      the lease exists and nobody holds it. Reapable.
//	OwnerSelf      this process's own instance id. Reapable only when the
//	               container is absent from this manager's map, which is
//	               P3-1700's leak and not P0-1664's.
//
// WHAT UNKNOWN COSTS, SAID OUT LOUD: the 41 containers already stranded on the
// owner's box carry no owner label, so this reaper will never touch them, and
// neither will it touch one stranded by a server whose data directory it cannot
// see. This mechanism stops the leak growing; it does not clean up what a
// pre-fix build left behind. That is a deliberate trade and the alternative --
// reaping what cannot be proven orphaned -- is the hazard this whole file
// exists to avoid.

// SandboxLabel marks a container as a RigRun sandbox.
//
// It is a LABEL rather than the `sb_` name prefix because a label is set by
// exactly one line of this repository and a name prefix is a convention that
// anything on the box may adopt. `docker ps --filter label=` also evaluates it
// server-side, so the sweep does not enumerate every container on the machine.
const SandboxLabel = "dev.rigrun.sandbox"

// OwnerLabel carries the instance id of the process that created the container.
//
// Distinct from RecipeLabel, and the distinction is load-bearing: RecipeLabel
// is on the IMAGE and is inherited by every container started from it, so it
// answers "which recipe built this" and can never answer "who started this".
const OwnerLabel = "dev.rigrun.sandbox-owner"

// OwnerState is the three-valued answer to "may this process remove this
// container". See the file comment; the zero value refuses.
type OwnerState int

const (
	// OwnerUnknown means ownership could not be established. NOT a synonym
	// for "not mine": it is the state in which no removal is authorised.
	OwnerUnknown OwnerState = iota

	// OwnerSelf means this process created the container.
	OwnerSelf

	// OwnerAlive means another process created it and that process is still
	// running, proven by it still holding its lease.
	OwnerAlive

	// OwnerDead means another process created it and that process is gone,
	// proven by the operating system having released its lease.
	OwnerDead
)

// String renders the state for logs and for the reasons a sweep publishes.
func (s OwnerState) String() string {
	switch s {
	case OwnerSelf:
		return "self"
	case OwnerAlive:
		return "alive"
	case OwnerDead:
		return "dead"
	case OwnerUnknown:
		return "unknown"
	default:
		return fmt.Sprintf("OwnerState(%d)", int(s))
	}
}

// ownerLease is a process's claim on the containers it creates.
type ownerLease struct {
	// instance is the id stamped on every container this process starts. It
	// is never empty: a process that cannot mint one does not create
	// containers at all, because an unlabelled container is one nothing can
	// ever prove orphaned.
	instance string

	// path is the lease file. Empty when no lease could be taken, which is
	// recorded rather than hidden -- see newOwnerLease.
	path string

	mu     sync.Mutex
	handle leaseHandle
}

// leaseHandle is the platform-specific hold on a lease file. See
// owner_lease_windows.go and owner_lease_unix.go.
type leaseHandle interface {
	release()
}

// ownersDir is where lease files live, under the resolved data directory.
//
// Deliberately NOT the OS temp directory: a temp cleaner deleting a lease file
// while its owner is alive would turn OwnerAlive into OwnerUnknown, which is
// safe, but deleting it after the owner died turns OwnerDead into OwnerUnknown,
// which leaks forever. The data directory is the one this product already
// treats as its own.
func ownersDir() (string, error) {
	root, err := envutil.DataDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(root, "sandbox", "owners"), nil
}

func leasePathFor(dir, instance string) string {
	return filepath.Join(dir, instance+".lease")
}

// FINISH.md P3-3007 -- THE ONLY THING THAT CAN SAY "THIS PROCESS CREATED IT".
//
// The package's leak assertion used to enumerate every container carrying
// RecipeLabel and call the new ones a leak. RecipeLabel is on the IMAGE and is
// inherited by every container started from it (see its own comment), so it
// answers "which recipe built this" and can never answer "who started this" --
// and a peer suite running on the same box in the same seconds therefore read
// as this package's debris. That is exactly the misattribution wave 64 rejected
// the `sb_` name prefix for, arriving through a different label.
//
// OwnerLabel CAN answer it, but only against the set of instance ids this
// PROCESS minted, which exists nowhere else: `ownersDir()` resolves under a
// per-binary, per-PID test home, and a `Manager` is created and discarded many
// times inside one test binary. So the set is recorded here, at the one line
// that mints an id.
//
// Bounded in production by construction: a server mints exactly one instance id
// for its lifetime. It grows only in a test binary, which is where the question
// is asked.
var (
	mintedMu        sync.Mutex
	mintedInstances = map[string]struct{}{}
)

func recordMintedInstance(instance string) {
	if instance == "" {
		return
	}
	mintedMu.Lock()
	mintedInstances[instance] = struct{}{}
	mintedMu.Unlock()
}

// instanceMintedHere reports whether `instance` was minted by THIS process.
//
// False for the empty string on purpose: a container with no owner label is
// unattributable, not foreign, and the caller must treat it as such rather than
// as somebody else's.
func instanceMintedHere(instance string) bool {
	if instance == "" {
		return false
	}
	mintedMu.Lock()
	defer mintedMu.Unlock()
	_, ok := mintedInstances[instance]
	return ok
}

// newOwnerLease mints an instance id and takes an exclusive OS lock on its
// lease file.
//
// IT DOES NOT FAIL THE SERVER. A machine with no resolvable data directory, a
// read-only profile or an exotic filesystem still runs sandboxes; what it loses
// is the ability for a LATER process to prove that this one died. That loss is
// logged at the moment it happens, because the symptom otherwise appears hours
// later as a sweep that reaps nothing and says "unknown".
func newOwnerLease() *ownerLease {
	instance, err := generateInstanceID()
	if err != nil {
		// Same reasoning as generateSandboxID: there is no safe fallback to a
		// clock. Without an id nothing may be labelled, and an unlabelled
		// container is permanently unreapable -- so refuse the id rather than
		// invent a guessable one.
		log.Printf("SANDBOX_OWNER_NO_ID | error=%v | containers created by this server will carry no "+
			"owner label, so no later server will be able to prove them orphaned (P0-1664)", err)
		return &ownerLease{}
	}

	lease := &ownerLease{instance: instance}
	// P3-3007. Recorded at the mint, not at the lease: an instance with no
	// lease still labels containers, and those are still this process's.
	recordMintedInstance(instance)

	dir, err := ownersDir()
	if err != nil {
		log.Printf("SANDBOX_OWNER_NO_LEASE | instance=%s error=%v | no resolvable data directory, so "+
			"this server cannot record a lease; if it is killed, its containers will read as "+
			"UNKNOWN rather than orphaned and will not be reaped (P0-1664)", instance, err)
		return lease
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		log.Printf("SANDBOX_OWNER_NO_LEASE | instance=%s dir=%s error=%v | see above", instance, dir, err)
		return lease
	}

	path := leasePathFor(dir, instance)
	handle, err := acquireLease(path)
	if err != nil {
		log.Printf("SANDBOX_OWNER_NO_LEASE | instance=%s path=%s error=%v | see above", instance, path, err)
		return lease
	}

	lease.path = path
	lease.handle = handle
	log.Printf("SANDBOX_OWNER_LEASE | instance=%s path=%s", instance, path)
	return lease
}

// release drops the lease and removes its file. Called on a GRACEFUL exit only;
// the whole design is that an ungraceful one needs no cooperation.
func (l *ownerLease) release() {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.handle == nil {
		return
	}
	l.handle.release()
	l.handle = nil
	if l.path != "" {
		_ = os.Remove(l.path)
	}
}

// dropHandle releases the OS file lock without deleting the lease file, used
// when a container stop failed so the next reaper sweep sees OwnerDead rather
// than OwnerUnknown.
func (l *ownerLease) dropHandle() {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.handle == nil {
		return
	}
	l.handle.release()
	l.handle = nil
}

// generateInstanceID mints a 16-hex-character process identity.
//
// It uses the same seam as generateSandboxID so the entropy-failure branch is
// reachable from a test rather than only assertable by reading the source.
func generateInstanceID() (string, error) {
	b := make([]byte, 8)
	if _, err := randRead(b); err != nil {
		return "", fmt.Errorf("cannot mint a sandbox owner id: the system entropy source failed: %w", err)
	}
	return hex.EncodeToString(b), nil
}

// ensure crypto/rand stays referenced if randRead is ever moved.
var _ = rand.Read

// ownerOf answers, for one container's owner label, whether this process may
// remove it.
//
// selfInstance is this process's instance id; dir is where lease files live,
// or "" when the data directory could not be resolved -- in which case every
// foreign owner reads UNKNOWN, which is the correct non-answer rather than a
// guess in either direction.
func ownerOf(label, selfInstance, dir string) OwnerState {
	if label == "" {
		// A RigRun sandbox with no owner label: built by a pre-P0-1664 server,
		// or by something else entirely. Not provably orphaned, therefore not
		// reapable. This is the state every container already stranded on a
		// machine will be in, permanently.
		return OwnerUnknown
	}
	if selfInstance != "" && label == selfInstance {
		return OwnerSelf
	}
	if dir == "" {
		return OwnerUnknown
	}
	switch probeLease(leasePathFor(dir, label)) {
	case leaseFree:
		return OwnerDead
	case leaseHeld:
		return OwnerAlive
	default:
		return OwnerUnknown
	}
}

// leaseState is the platform layer's answer about one lease file.
type leaseState int

const (
	// leaseIndeterminate is the zero value on purpose: a platform helper that
	// forgets a branch returns the state that refuses to reap.
	leaseIndeterminate leaseState = iota
	leaseFree
	leaseHeld
)
