// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// FINISH.md P0-1664, P3-1700, P3-1860.
//
// HOW THESE TESTS BEHAVE WHEN THEY CANNOT MEASURE. Every live arm exits 2
// (t.Skipf "COULD NOT CHECK") with a NAMED reason rather than passing, because
// P0-1633 is the record of what a skip that fires on the interesting case
// costs: the one container-creating test in this package skipped whenever
// Docker was AVAILABLE, so it never ran on a box where its subject existed.
//
// The discriminator for a non-answer is ReapNoAnswers(), not NoAnswer() and not
// ImageNoAnswers(). P0-1763: `docker ps` in SweepOrphans runs under its own
// deadline on its own path, and a test reading a neighbouring counter reports a
// defect that is not there. Three deadlines, three counters.
//
// NOTHING HERE REMOVES A CONTAINER IT DID NOT CREATE. Every cleanup names the
// exact container id this test started.

// reapTestManager builds a manager whose containers can be swept, or exits 2.
func reapTestManager(t *testing.T) *Manager {
	t.Helper()
	requireDockerCLI(t)
	m := NewManager(DefaultManagerConfig())
	if m.ContainerEngine() != EngineReachable {
		t.Skipf("COULD NOT CHECK (exit 2): no reachable container engine on this box, so no " +
			"container can be created and nothing about reaping one is measurable here.")
	}
	if st := m.InspectImage(); st != ImagePresent {
		t.Skipf("COULD NOT CHECK (exit 2): %s reports %v on this box. These tests create a real "+
			"container from the image the product ships; they do not substitute a different "+
			"artefact, because a suite naming a different image than the product is P0-1633.",
			DefaultImageName, st)
	}
	if m.InstanceID() == "" {
		t.Fatalf("the manager minted no instance id, so nothing it creates can ever be attributed")
	}
	return m
}

// createForReap creates one container and registers a cleanup that removes
// EXACTLY that container id.
func createForReap(t *testing.T, m *Manager) *Sandbox {
	t.Helper()
	sb, err := m.CreateSandbox("", "UNCLASSIFIED", DefaultSandboxConfig())
	if err != nil {
		t.Skipf("COULD NOT CHECK (exit 2): could not create a container to sweep: %v", err)
	}
	id := sb.ContainerID
	t.Cleanup(func() {
		// By container id, never by name pattern, and never by image.
		_ = exec.Command("docker", "rm", "-f", id).Run()
	})
	return sb
}

func containerExists(t *testing.T, containerID string) bool {
	t.Helper()
	out, err := exec.Command("docker", "ps", "-a", "-q", "--no-trunc",
		"--filter", "id="+containerID).Output()
	if err != nil {
		t.Fatalf("COULD NOT CHECK (exit 2): could not ask the engine whether %s exists: %v",
			truncateContainerID(containerID), err)
	}
	return strings.TrimSpace(string(out)) != ""
}

// TestP0_2080_AContainerCarriesTheIdentityOfTheProcessThatStartedIt is the
// fixture the whole mechanism rests on.
//
// It fails when the two --label arguments are removed from buildDockerRunArgs,
// which is the HEAD behaviour: at HEAD a container carries only
// `dev.rigrun.sandbox-recipe`, inherited from the image, which names the
// recipe and can never name the owner.
func TestP0_2080_AContainerCarriesTheIdentityOfTheProcessThatStartedIt(t *testing.T) {
	m := reapTestManager(t)
	defer m.Cleanup()
	sb := createForReap(t, m)

	out, err := exec.Command("docker", "inspect", sb.ContainerID,
		"--format", "{{index .Config.Labels \""+OwnerLabel+"\"}}|{{index .Config.Labels \""+SandboxLabel+"\"}}").Output()
	if err != nil {
		t.Fatalf("COULD NOT CHECK (exit 2): inspect failed: %v", err)
	}
	parts := strings.Split(strings.TrimSpace(string(out)), "|")
	if len(parts) != 2 {
		t.Fatalf("inspect returned %q, which is not owner|scope", strings.TrimSpace(string(out)))
	}
	if parts[0] != m.InstanceID() {
		t.Errorf("container owner label = %q, want this process's instance id %q.\n"+
			"Without it nothing can distinguish a container whose owner died from one whose "+
			"owner is mid-execution, and P0-1664 has no safe fix.", parts[0], m.InstanceID())
	}
	if parts[1] != "1" {
		t.Errorf("container scope label = %q, want \"1\". The sweep filters on this label "+
			"server-side rather than on the `sb_` NAME prefix, which is a convention anything "+
			"on the box may adopt.", parts[1])
	}

	// And the label that was already there is NOT an owner. Asserted rather
	// than assumed, because "there is already a rigrun label" is the reason a
	// reader would skip adding this one.
	recipe, err := exec.Command("docker", "inspect", sb.ContainerID,
		"--format", "{{index .Config.Labels \""+RecipeLabel+"\"}}").Output()
	if err == nil && strings.TrimSpace(string(recipe)) == m.InstanceID() {
		t.Errorf("the recipe label equals the instance id, which would mean this test is "+
			"reading the wrong thing: %q", strings.TrimSpace(string(recipe)))
	}
}

// TestP0_2081_ALiveSERVERSCONTAINERSARENEVERREAPED is the falsification that
// matters most, and it is the reason this lane did not ship a sweep keyed on
// the `sb_` prefix.
//
// Two managers, two instance ids, one box -- which is a second RigRun running
// concurrently. The second one sweeps. The first one's container must survive,
// and it must be counted as ALIVE rather than as unknown, because "I could not
// tell" and "I established the owner is running" are different facts and only
// the second one is evidence the mechanism works.
func TestP0_2081_ALiveServersContainersAreNeverReaped(t *testing.T) {
	victim := reapTestManager(t)
	defer victim.Cleanup()
	sb := createForReap(t, victim)

	// A SECOND server. Its own instance id, its own lease, same box.
	sweeper := NewManager(DefaultManagerConfig())
	defer sweeper.Cleanup()
	if sweeper.InstanceID() == victim.InstanceID() {
		t.Fatalf("two managers minted the same instance id (%q); the ownership test is vacuous",
			sweeper.InstanceID())
	}

	res := sweeper.SweepOrphans()
	if !res.Answered {
		if sweeper.ReapNoAnswers() > 0 {
			t.Skipf("COULD NOT CHECK (exit 2): the engine did not answer the sweep listing "+
				"(reap_no_answers=%d). Nothing was measured; this is not a pass.",
				sweeper.ReapNoAnswers())
		}
		t.Fatalf("the sweep reported no answer but recorded no non-answer: %s", res)
	}

	if !containerExists(t, sb.ContainerID) {
		t.Fatalf("A SECOND RIGRUN REAPED A LIVE SERVER'S CONTAINER. %s was created by instance %q, "+
			"which is still running and still holding its lease, and instance %q removed it. "+
			"Sweep: %s", truncateContainerID(sb.ContainerID), victim.InstanceID(),
			sweeper.InstanceID(), res)
	}
	if res.Alive < 1 {
		t.Errorf("sweep counted alive=%d, want at least 1. The container survived, but not "+
			"because the sweeper established its owner was running -- which means it may have "+
			"survived for a reason that will not hold next time. Sweep: %s", res.Alive, res)
	}
}

// TestP0_2082_ADeadServersContainersAreReaped is the other direction.
//
// The victim's process "dies": its lease handle is released the way the kernel
// releases it on SIGKILL, WITHOUT removing the lease file and WITHOUT stopping
// any container -- which is exactly the state a taskkill leaves behind.
func TestP0_2082_ADeadServersContainersAreReaped(t *testing.T) {
	victim := reapTestManager(t)
	sb := createForReap(t, victim)
	if victim.owner == nil || victim.owner.handle == nil {
		t.Skipf("COULD NOT CHECK (exit 2): this process took no lease (see SANDBOX_OWNER_NO_LEASE), "+
			"so there is nothing for a later process to find released. instance=%q",
			victim.InstanceID())
	}

	// THE KILL. The handle goes, the file stays, the container keeps running.
	// Manager.Cleanup is deliberately NOT called: a crash runs none of it, and
	// calling it here would stop the container and test nothing.
	victim.owner.mu.Lock()
	victim.owner.handle.release()
	victim.owner.handle = nil
	victim.owner.mu.Unlock()

	if !containerExists(t, sb.ContainerID) {
		t.Fatalf("COULD NOT CHECK (exit 2): the container vanished before the sweep ran")
	}

	sweeper := NewManager(DefaultManagerConfig())
	defer sweeper.Cleanup()
	res := sweeper.SweepOrphans()
	if !res.Answered {
		t.Skipf("COULD NOT CHECK (exit 2): the engine did not answer the sweep listing "+
			"(reap_no_answers=%d).", sweeper.ReapNoAnswers())
	}
	if res.ReapNoAnswer > 0 {
		t.Skipf("COULD NOT CHECK (exit 2): %d removal(s) went unanswered during the sweep, so "+
			"a surviving container would not distinguish a broken reaper from a busy engine.",
			res.ReapNoAnswer)
	}

	if containerExists(t, sb.ContainerID) {
		t.Errorf("P0-1664 REPRODUCES: %s was created by instance %q, that process is gone, its "+
			"lease is free, and the sweep left the container running. Sweep: %s",
			truncateContainerID(sb.ContainerID), victim.InstanceID(), res)
	}
	if res.Reaped < 1 {
		t.Errorf("sweep counted reaped=%d, want at least 1. Sweep: %s", res.Reaped, res)
	}
}

// TestP0_2083_AContainerWithNoOwnerLabelIsNeverReaped holds the boundary of
// what this mechanism promises.
//
// Every container already stranded on a machine -- 41 of them on the owner's
// box when this was written -- carries no owner label, and so can never be
// proven orphaned. P0-1340's rule says that must read as UNKNOWN and not as
// "not mine, therefore reap": the same unlabelled container could belong to an
// older RigRun that is running right now.
func TestP0_2083_AContainerWithNoOwnerLabelIsNeverReaped(t *testing.T) {
	m := reapTestManager(t)
	defer m.Cleanup()

	// A container in the sweep's SCOPE but with no owner. Created directly,
	// because the product can no longer produce one.
	name := "rigrun-reap-unowned-probe-64e"
	_ = exec.Command("docker", "rm", "-f", name).Run()
	out, err := exec.Command("docker", "run", "-d", "--name", name,
		"--label", SandboxLabel+"=1",
		DefaultImageName, "sleep", "120").Output()
	if err != nil {
		t.Skipf("COULD NOT CHECK (exit 2): could not start the unowned probe container: %v", err)
	}
	id := strings.TrimSpace(string(out))
	t.Cleanup(func() { _ = exec.Command("docker", "rm", "-f", id).Run() })

	res := m.SweepOrphans()
	if !res.Answered {
		t.Skipf("COULD NOT CHECK (exit 2): the engine did not answer the sweep listing "+
			"(reap_no_answers=%d).", m.ReapNoAnswers())
	}
	if !containerExists(t, id) {
		t.Errorf("THE SWEEP REAPED A CONTAINER IT COULD NOT ATTRIBUTE. %s carries the sandbox "+
			"scope label and NO owner label, which is what every pre-fix container on every "+
			"existing install looks like -- and what a concurrently running older RigRun's "+
			"containers look like. Sweep: %s", truncateContainerID(id), res)
	}
	if res.Unknown < 1 {
		t.Errorf("sweep counted unknown=%d, want at least 1. The unattributable container must "+
			"be COUNTED, not merely skipped: the number is how an operator learns this sweep is "+
			"not a guarantee. Sweep: %s", res.Unknown, res)
	}
}

// TestP3_1700_AContainerThisServerFORGOTIsReaped.
//
// stopSandboxLocked drops the map entry after an unanswered `docker rm -f`, so
// the container keeps running with nothing tracking it. That state is
// reproduced here by deleting the map entry directly -- the same end state,
// without needing to make a real engine hang.
//
// (It used to log SANDBOX_STOPPED at that point, claiming a stop nobody had
// observed. FINISH.md P3-2084 split that summary: the unconfirmed path now
// reads SANDBOX_FORGOTTEN. The reaping behaviour this test measures is
// unchanged -- the log line was never what made the container reapable.)
//
// This is the SELF-owned arm and it is why the sweep runs every tick rather
// than once at boot.
func TestP3_1700_AContainerThisServerForgotIsReaped(t *testing.T) {
	m := reapTestManager(t)
	defer m.Cleanup()
	sb := createForReap(t, m)

	// The engine never answered the rm; RigRun forgot the sandbox anyway.
	m.mu.Lock()
	delete(m.sandboxes, sb.ID)
	if sb.ConversationID != "" {
		delete(m.conversationMap, sb.ConversationID)
	}
	m.mu.Unlock()

	if !containerExists(t, sb.ContainerID) {
		t.Fatalf("COULD NOT CHECK (exit 2): the container vanished before the sweep ran")
	}

	res := m.SweepOrphans()
	if !res.Answered {
		t.Skipf("COULD NOT CHECK (exit 2): the engine did not answer the sweep listing "+
			"(reap_no_answers=%d).", m.ReapNoAnswers())
	}
	if res.ReapNoAnswer > 0 {
		t.Skipf("COULD NOT CHECK (exit 2): %d removal(s) went unanswered during the sweep.",
			res.ReapNoAnswer)
	}
	if containerExists(t, sb.ContainerID) {
		t.Errorf("P3-1700 REPRODUCES: %s was created by THIS server, this server's map no longer "+
			"holds it, and it is still running. Sweep: %s",
			truncateContainerID(sb.ContainerID), res)
	}
}

// TestP3_1700_ASelfOwnedContainerSTILLINTHEMAPIsNeverReaped is the inverse of
// the test above, and without it that one is satisfiable by a sweep that
// removes every container this process owns -- which would kill the warm pool
// on its own first tick.
func TestP3_1700_ASelfOwnedContainerStillInTheMapIsNeverReaped(t *testing.T) {
	m := reapTestManager(t)
	defer m.Cleanup()
	sb := createForReap(t, m)

	res := m.SweepOrphans()
	if !res.Answered {
		t.Skipf("COULD NOT CHECK (exit 2): the engine did not answer the sweep listing "+
			"(reap_no_answers=%d).", m.ReapNoAnswers())
	}
	if !containerExists(t, sb.ContainerID) {
		t.Fatalf("THE SWEEP KILLED ITS OWN LIVE CONTAINER. %s is in this manager's map and was "+
			"removed anyway; on a real server this is the warm pool being destroyed 2 seconds "+
			"after boot, every boot. Sweep: %s", truncateContainerID(sb.ContainerID), res)
	}
	if res.SelfLive < 1 {
		t.Errorf("sweep counted self_live=%d, want at least 1. Sweep: %s", res.SelfLive, res)
	}
}

// OWNERSHIP, WITHOUT AN ENGINE
//
// These arms need no Docker at all. They are the ones that hold the decision
// table itself, including on platforms this lane could not drive: the Unix
// lease half is compiled for linux and darwin but was not executed on the
// Windows box that wrote it, and ownerOf is where its verdicts are consumed.

func TestP0_2084_OwnershipIsUnknownWhenItCannotBeEstablished(t *testing.T) {
	dir := t.TempDir()

	cases := []struct {
		name    string
		label   string
		self    string
		dir     string
		want    OwnerState
		because string
	}{
		{
			name:  "no owner label at all",
			label: "", self: "abc", dir: dir, want: OwnerUnknown,
			because: "every container stranded by a pre-fix build looks like this, and so does " +
				"one belonging to an older RigRun running right now",
		},
		{
			name:  "a lease file that does not exist",
			label: "deadbeefdeadbeef", self: "abc", dir: dir, want: OwnerUnknown,
			because: "a missing lease is the state of an owner whose data directory this process " +
				"cannot see -- a different user, a different RIGRUN_DATA_DIR -- and that owner " +
				"may be running",
		},
		{
			name:  "no resolvable owners directory",
			label: "deadbeefdeadbeef", self: "abc", dir: "", want: OwnerUnknown,
			because: "when this process cannot find where leases live it has measured nothing",
		},
		{
			name:  "this process's own id",
			label: "abc", self: "abc", dir: dir, want: OwnerSelf,
			because: "self-owned containers are judged against the map, not against a lease",
		},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := ownerOf(c.label, c.self, c.dir); got != c.want {
				t.Errorf("ownerOf(%q, %q, dir=%q) = %v, want %v -- %s",
					c.label, c.self, c.dir, got, c.want, c.because)
			}
		})
	}
}

// TestP0_2085_TheZeroOwnerStateRefuses holds the choice of iota ordering.
//
// A caller that forgets a branch, or a platform helper that returns its zero
// value, must land on the state that does NOT remove a container. This is the
// same reasoning as EngineUnknown being EngineStatus's zero value.
func TestP0_2085_TheZeroOwnerStateRefuses(t *testing.T) {
	var zero OwnerState
	if zero != OwnerUnknown {
		t.Fatalf("the zero OwnerState is %v; it must be OwnerUnknown so that a forgotten branch "+
			"declines to reap rather than reaping something live", zero)
	}
	var zeroLease leaseState
	if zeroLease != leaseIndeterminate {
		t.Fatalf("the zero leaseState is %v; it must be leaseIndeterminate", zeroLease)
	}
}

// TestP0_2086_ALeaseIsHeldWhileTheOwnerLivesAndFreeAfterItDies drives the
// platform lease directly, both directions, with no Docker involved.
//
// The property under test is the one that made an OS lock the choice over a
// pid: the hold is released by the operating system, so a probe cannot be
// fooled by a recycled identifier and cannot be stale.
func TestP0_2086_ALeaseIsHeldWhileTheOwnerLivesAndFreeAfterItDies(t *testing.T) {
	path := filepath.Join(t.TempDir(), "probe.lease")

	if got := probeLease(path); got != leaseIndeterminate {
		t.Fatalf("probeLease on a file that does not exist = %v, want leaseIndeterminate. "+
			"Manufacturing a free lease here would make the first sweep on a fresh machine "+
			"declare every foreign owner dead.", got)
	}

	h, err := acquireLease(path)
	if err != nil {
		t.Fatalf("COULD NOT CHECK (exit 2): could not acquire a lease at %s: %v", path, err)
	}
	if got := probeLease(path); got != leaseHeld {
		h.release()
		t.Fatalf("probeLease while the lease IS held = %v, want leaseHeld. A lease that reads "+
			"free while its owner lives is a reaper that kills running containers.", got)
	}

	h.release()
	if got := probeLease(path); got != leaseFree {
		t.Fatalf("probeLease after release = %v, want leaseFree. A lease that never reads free "+
			"is a reaper that reaps nothing, which is HEAD.", got)
	}
}

// TestP0_2091_AHeldLeaseDoesNotMakeItsDIRECTORYUNDELETABLE.
//
// FOUND BY BREAKING SOMETHING ELSE. The first version of the Windows lease
// opened its file with dwShareMode=0, which is correct as a lock and makes the
// containing directory undeletable: `internal/server`'s in-process boot tests
// point the data directory at t.TempDir(), the lease outlived the server
// object, and TempDir's RemoveAll failed with "the process cannot access the
// file because it is being used by another process" -- failing
// TestInProcessBootConfigCoversEveryFieldCmdServeSets, a test with nothing to
// do with sandboxes. A lock that makes a neighbour's cleanup fail is a lock
// that will be removed by whoever debugs that neighbour.
//
// Both properties are asserted together, because fixing the second by widening
// the share mask too far would silently destroy the first.
func TestP0_2091_AHeldLeaseDoesNotMakeItsDirectoryUndeletable(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "sandbox", "owners")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("COULD NOT CHECK (exit 2): %v", err)
	}
	path := leasePathFor(dir, "0123456789abcdef")

	h, err := acquireLease(path)
	if err != nil {
		t.Fatalf("COULD NOT CHECK (exit 2): could not acquire a lease: %v", err)
	}
	defer h.release()

	// STILL A LEASE. Asserted first, so a share mask widened until RemoveAll
	// worked cannot pass this test by stopping being a lock.
	if got := probeLease(path); got != leaseHeld {
		t.Fatalf("probeLease = %v while the lease is held, want leaseHeld. The share mask has "+
			"been widened past the point where this is a lock at all.", got)
	}

	if err := os.RemoveAll(root); err != nil {
		t.Errorf("the data directory could not be removed while a lease was held: %v\n"+
			"This is what failed TestInProcessBootConfigCoversEveryFieldCmdServeSets in "+
			"internal/server -- a sandbox lease breaking an unrelated package's t.TempDir() "+
			"cleanup.", err)
	}

	// And a lease that has been deleted out from under its owner is UNKNOWN,
	// never DEAD. Someone else's cleanup must not become permission to reap.
	if got := ownerOf("0123456789abcdef", "someone-else", dir); got != OwnerUnknown {
		t.Errorf("ownerOf after the lease file was deleted = %v, want OwnerUnknown. A deleted "+
			"lease means nothing was measured; treating it as DEAD would let a temp cleaner "+
			"authorise reaping a live server's containers.", got)
	}
}

// TestP0_2087_TheReapCounterIsNotTheProbeCounter.
//
// P0-1763 in the abstract: three deadlines are three non-answers. This holds
// the counters apart structurally so the next reader cannot collapse them, the
// way P0-1725's fix collapsed two and failed a wave later.
func TestP0_2087_TheReapCounterIsNotTheProbeCounter(t *testing.T) {
	m := &Manager{
		sandboxes:       map[string]*Sandbox{},
		conversationMap: map[string]string{},
		config:          DefaultManagerConfig(),
		stopCleanup:     make(chan struct{}),
		owner:           &ownerLease{},
	}

	m.availMu.Lock()
	m.reapNoAnswers = 3
	m.availMu.Unlock()

	if got := m.ReapNoAnswers(); got != 3 {
		t.Fatalf("ReapNoAnswers() = %d, want 3", got)
	}
	if _, n := m.NoAnswer(); n != 0 {
		t.Errorf("a sweep non-answer moved probeDocker's counter to %d. It must not: a test "+
			"reading NoAnswer() to tell 'wrong' from 'unmeasurable' about a PROBE would then "+
			"skip because a `docker ps` was slow (P0-1763).", n)
	}
	if got := m.ImageNoAnswers(); got != 0 {
		t.Errorf("a sweep non-answer moved InspectImage's counter to %d; same reason", got)
	}
}

// TestP0_2090_ASweepThatCouldNotLISTReapsNothingAndSaysSo drives the real
// listing against a REAL engine that never answers.
//
// Two things are under test and the second is the one P0-1763 is about:
//
//  1. A sweep that could not enumerate must report Answered=false and remove
//     NOTHING. "The listing came back empty" and "the listing did not come
//     back" are different facts, and acting on the first when you have the
//     second is how a sweep decides a live container is absent.
//
//  2. The non-answer must move THIS path's counter and no other. If it bumped
//     probeDocker's, a probe test using NoAnswer() to tell "wrong" from
//     "unmeasurable" would skip because a `docker ps` somewhere else was slow.
//     That is P0-1725's failure exactly, one counter over.
//
// hangingEngine completes the TCP connect and never answers, so the CLI can
// only end at the deadline. No budget is lowered to make this quick: ReapBudget
// is the product's value and this test pays it (P0-1627).
func TestP0_2090_ASweepThatCouldNotListReapsNothingAndSaysSo(t *testing.T) {
	requireDockerCLI(t)
	t.Setenv("DOCKER_HOST", hangingEngine(t))

	m := NewManager(DefaultManagerConfig())
	defer m.Cleanup()

	probeBefore, probeCountBefore := m.NoAnswer()
	imageBefore := m.ImageNoAnswers()
	reapBefore := m.ReapNoAnswers()

	start := time.Now()
	res := m.SweepOrphans()
	elapsed := time.Since(start)

	if res.Answered {
		t.Skipf("COULD NOT CHECK (exit 2): the silent endpoint ANSWERED the listing in %v, so "+
			"nothing about a non-answer was measured here.", elapsed)
	}
	if res.Reaped != 0 || res.ReapNoAnswer != 0 || res.Listed != 0 {
		t.Errorf("a sweep that could not enumerate reported %s. It must report nothing, because "+
			"it saw nothing.", res)
	}
	if got := m.ReapNoAnswers(); got != reapBefore+1 {
		t.Errorf("ReapNoAnswers() = %d, want %d. The non-answer HAPPENED and must leave a trace "+
			"on its own path, or an operator cannot tell a silent engine from a clean box.",
			got, reapBefore+1)
	}
	if _, got := m.NoAnswer(); got != probeCountBefore {
		t.Errorf("a sweep non-answer moved probeDocker's counter from %d to %d (last at %v). "+
			"Three deadlines are three non-answers (P0-1763); a discriminator must read the "+
			"counter that the path it guards can actually move.",
			probeCountBefore, got, probeBefore)
	}
	if got := m.ImageNoAnswers(); got != imageBefore {
		t.Errorf("a sweep non-answer moved InspectImage's counter from %d to %d; same reason",
			imageBefore, got)
	}
}

// TestP0_2088_AManagerWithNoInstanceIdLabelsNothing.
//
// The fail-closed direction of the labelling decision. A process that could not
// mint an id must not stamp an empty owner label, because `--label owner=` on a
// container produces one that reads as UNKNOWN -- indistinguishable from a
// pre-fix container, and permanently unreapable -- while looking like the
// mechanism ran.
func TestP0_2088_AManagerWithNoInstanceIdLabelsNothing(t *testing.T) {
	m := &Manager{
		sandboxes:       map[string]*Sandbox{},
		conversationMap: map[string]string{},
		config:          DefaultManagerConfig(),
		stopCleanup:     make(chan struct{}),
		owner:           &ownerLease{}, // no instance
	}
	args := strings.Join(m.buildDockerRunArgs("sb_test", DefaultSandboxConfig(), nil), " ")
	if strings.Contains(args, OwnerLabel) {
		t.Errorf("a manager with no instance id still stamped %s. Args: %s", OwnerLabel, args)
	}

	m.owner.instance = "0123456789abcdef"
	args = strings.Join(m.buildDockerRunArgs("sb_test", DefaultSandboxConfig(), nil), " ")
	if !strings.Contains(args, OwnerLabel+"=0123456789abcdef") {
		t.Errorf("a manager WITH an instance id did not stamp it. Args: %s", args)
	}
	if !strings.Contains(args, SandboxLabel+"=1") {
		t.Errorf("the scope label is missing, so the sweep would have to fall back to the `sb_` "+
			"name prefix. Args: %s", args)
	}
}

// TestP0_2092_ASTEADYUNKNOWNCOUNTISREPORTEDONCEANDACHANGEALWAYS.
//
// The sweep runs every 30 s and on the owner's box will find 41 containers it
// can never attribute (P0-2082 / P3-2082). An unconditional log line writes the
// same sentence 2,880 times a day, which is how a reader learns to filter
// SANDBOX_REAP -- and the thing worth seeing is a count that is GROWING.
//
// So: publish the first result whatever it is, publish anything that acted, and
// publish any CHANGE in both directions. Repeat nothing else.
func TestP0_2092_ASteadyUnknownCountIsReportedOnceAndAChangeAlways(t *testing.T) {
	p := &Pool{stopCh: make(chan struct{})}

	steps := []struct {
		res     SweepResult
		want    bool
		because string
	}{
		{SweepResult{Answered: true}, true,
			"the FIRST result is published even when it is a clean zero: a server that swept " +
				"and found nothing must not look like one that never swept"},
		{SweepResult{Answered: true}, false,
			"the same clean result again is not news"},
		{SweepResult{Answered: true, Listed: 41, Unknown: 41}, true,
			"41 unattributable containers appearing is a change"},
		{SweepResult{Answered: true, Listed: 41, Unknown: 41}, false,
			"the SAME 41 on the next tick is the steady state this exists to quieten"},
		{SweepResult{Answered: true, Listed: 43, Unknown: 43}, true,
			"the leak GROWING is the signal the quietening must never swallow"},
		{SweepResult{Answered: true, Listed: 20, Unknown: 20}, true,
			"and it falling is reported too -- somebody cleaned up by hand, which an " +
				"operator is entitled to see"},
		{SweepResult{Answered: true, Listed: 21, Unknown: 20, Reaped: 1}, true,
			"a removal is always published, even with the unknown count unchanged"},
		{SweepResult{Answered: true, Listed: 20, Unknown: 20}, false,
			"back to the steady state, quiet again"},
		{SweepResult{Answered: true, Listed: 21, Unknown: 20, ReapNoAnswer: 1}, true,
			"an unanswered removal leaves a container unaccounted for and is always said"},
		{SweepResult{Answered: true, Listed: 21, Unknown: 20, ReapFailed: 1}, true,
			"so is a removal the engine refused"},
	}

	for i, st := range steps {
		if got := p.shouldPublishSweep(st.res); got != st.want {
			t.Errorf("step %d: shouldPublishSweep(%s) = %v, want %v -- %s",
				i, st.res, got, st.want, st.because)
		}
	}
}

// TestP0_2089_TheLeaseLivesUnderTheDataDirectory.
//
// Not the OS temp directory, and the reason is asymmetric: a temp cleaner
// deleting a live owner's lease turns ALIVE into UNKNOWN, which is safe, but
// deleting a dead owner's lease turns DEAD into UNKNOWN, which leaks that
// owner's containers forever.
func TestP0_2089_TheLeaseLivesUnderTheDataDirectory(t *testing.T) {
	dir, err := ownersDir()
	if err != nil {
		t.Skipf("COULD NOT CHECK (exit 2): no resolvable data directory in this environment: %v", err)
	}
	tmp := os.TempDir()
	if tmp != "" && strings.HasPrefix(strings.ToLower(filepath.Clean(dir)), strings.ToLower(filepath.Clean(tmp))+string(filepath.Separator)) {
		// testhome.Isolate() points the data dir into a temp tree, so this can
		// only be asserted about the SHAPE, not the location.
		t.Logf("data directory is inside the temp tree in this test environment (%s); "+
			"asserting the shape only", dir)
	}
	if !strings.HasSuffix(filepath.Clean(dir), filepath.Join("sandbox", "owners")) {
		t.Errorf("ownersDir() = %q, want it to end in sandbox%cowners under the data directory",
			dir, filepath.Separator)
	}
	if got := leasePathFor(dir, "abc"); filepath.Base(got) != "abc.lease" {
		t.Errorf("leasePathFor(..., %q) = %q", "abc", got)
	}
}
