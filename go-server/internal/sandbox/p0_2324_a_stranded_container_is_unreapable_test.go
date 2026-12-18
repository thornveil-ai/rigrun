// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"sort"
	"strings"
	"testing"
	"time"
)

// FINISH.md P0-2324 -- A CONTAINER STRANDED BY A TEST IS UNREAPABLE FOREVER, BY
// CONSTRUCTION, WHATEVER THE PRODUCTION MECHANISM DOES.
//
// `testhome.Isolate()` redirects HOME per test binary AND per PID, so the
// observed lease path is
//
//	...\Temp\rigrun-test-home\internal_server_sandboxapi-80d72a5f\64896\.rigrun\sandbox\owners\<id>.lease
//
// `ownersDir()` resolves under that. The lease file therefore dies with the
// temp directory, taking THE ONLY EVIDENCE OF OWNERSHIP with it. Any later
// process -- test or production -- resolves a different ownersDir(), finds no
// lease, and must answer OwnerUnknown, which correctly refuses to reap. That
// is not a defect in P0-2080..P0-2083; it is what those rows are FOR. It does
// mean the debris a test leaves can never be swept, by anything, ever.
//
// Production is unaffected and is proven so elsewhere: a real server uses the
// persistent ~/.rigrun, and TestP0_2082_ADeadServersContainersAreReaped passes
// against the real engine.
//
// So the rule this file enforces is the row's acceptance, in the only place it
// can be enforced: A TEST THAT CREATES A REAL CONTAINER REMOVES IT IN THE SAME
// TEST, BECAUSE NOTHING DOWNSTREAM CAN. The check brackets the whole package's
// run rather than any one test, because a leak is a property of the package's
// exit state.
//
// THE THREE ANSWERS, AND WHY THE THIRD EXISTS.
//   - clean            exit code unchanged.
//   - leaked           exit 1, with every container id, name and creation time
//                      printed. Fixing it means adding the removal to the test
//                      that made it; nothing else will ever get the chance.
//   - could not check  printed, exit code unchanged. No engine, no verdict.
//     Silently passing here would be the vacuous pass this repository keeps
//     filing under other names.
//
// WHAT IT USED TO BE UNABLE TO SEE, and FINISH.md P3-3007 is the row that
// measured the cost: it could not tell OUR leak from a container created by a
// CONCURRENT run of another package or another agent in the same seconds. The
// filter was RecipeLabel, which is on the IMAGE and is inherited by every
// container started from it, so it identifies the ARTEFACT and can never
// identify an owner -- the same misattribution wave 64 rejected the `sb_` name
// prefix for, arriving through a different label. Measured: a `-p 2` run of
// this package beside `internal/server/sandboxapi` failed on
// `sb_abf7cf2630ae9c26`, whose owner instance appeared zero times in that run's
// own output, while each package alone was green.
//
// The attribution is now OwnerLabel against `instanceMintedHere`, the set of
// instance ids THIS PROCESS minted. Three answers, not two:
//
//   - owner minted here      -> OURS. A leak, and the test that made it fixes it.
//   - owner minted elsewhere -> A PEER'S. Named and counted, never a failure,
//     because destroying or accusing another run's live container manufactures
//     a false finding in their lane.
//   - owner absent           -> UNATTRIBUTABLE, and counted AS A LEAK. Fail-safe:
//     a container this process created with no id minted (newOwnerLease's
//     SANDBOX_OWNER_NO_ID branch) carries no label, and silently forgiving that
//     would exempt exactly the case with no other evidence.
//
// Creation times are still printed for every id, because a misattribution is
// meant to be recognisable in one look rather than argued about.

// sweepSnapshotEntry is one container as the leak check sees it: a human
// description for the report, and the owner instance for the attribution.
type sweepSnapshotEntry struct {
	desc  string
	owner string
}

// containerSnapshot is the set of container ids carrying the RigRun sandbox
// recipe label. ok is false when the engine could not be asked at all.
func containerSnapshot() (map[string]sweepSnapshotEntry, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "docker", "ps", "-a",
		"--filter", "label="+RecipeLabel,
		"--format", "{{.ID}}\t{{.Names}}\t{{.CreatedAt}}\t{{.Status}}\t{{.Label \""+OwnerLabel+"\"}}")
	out, err := cmd.Output()
	if err != nil {
		return nil, false
	}
	found := map[string]sweepSnapshotEntry{}
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		// id, names, createdAt, status, owner. The owner is LAST so a docker
		// version that does not emit it leaves a short record rather than a
		// shifted one.
		parts := strings.Split(line, "\t")
		if len(parts) < 2 {
			continue
		}
		owner := ""
		if len(parts) >= 5 {
			owner = strings.TrimSpace(parts[4])
		}
		found[parts[0]] = sweepSnapshotEntry{
			desc:  strings.Join(parts[1:], "\t"),
			owner: owner,
		}
	}
	return found, true
}

func TestMain(m *testing.M) {
	before, canCheck := containerSnapshot()
	code := m.Run()

	if !canCheck {
		fmt.Fprintln(os.Stderr,
			"[P0-2324] COULD NOT CHECK: no container engine answered, so this run's "+
				"container debris was not measured. This is not a pass.")
		os.Exit(code)
	}

	after, stillCanCheck := containerSnapshot()
	if !stillCanCheck {
		fmt.Fprintln(os.Stderr,
			"[P0-2324] COULD NOT CHECK: the container engine answered before this "+
				"package's tests and not after. Debris unmeasured.")
		os.Exit(code)
	}

	// P3-3007. New-since-the-run is necessary and NOT sufficient: the
	// attribution below is what separates our debris from a peer's.
	var leaked, foreign []string
	for id, e := range after {
		if _, existed := before[id]; existed {
			continue
		}
		if e.owner != "" && !instanceMintedHere(e.owner) {
			foreign = append(foreign, id+"\t"+e.desc)
			continue
		}
		note := ""
		if e.owner == "" {
			note = "\t(NO OWNER LABEL -- unattributable, counted as ours, NOT removed)"
		} else {
			// FINISH.md P3-2081 -- THE SWEEP OPTION, TAKEN, AND IT IS THE ONLY
			// PLACE IT CAN BE TAKEN.
			//
			// P0-1664 names three stranding paths and P0-2080 closed two: a
			// crash and a kill of the real server both leave a lease the OS
			// releases, so a later process reads OwnerDead and reaps. THE THIRD
			// -- a `go test` binary exiting -- cannot be closed that way and the
			// row says so: testhome.Isolate() gives each test PROCESS its own
			// data directory, so the lease lives in a tree the next test binary
			// cannot see, every container reads OwnerUnknown, and OwnerUnknown
			// is never reaped. Correct by the ownership rule and useless here.
			//
			// The row offered three answers. This is its first: a package-level
			// sweep keyed on THIS PROCESS's own instance ids, run before exit,
			// while the only process that can prove ownership is still alive.
			// It became implementable when P3-3007 recorded the minted set --
			// before that there was nothing to key on.
			//
			// IT DOES NOT SOFTEN THE VERDICT. The leak is still printed and
			// still exits 1: a test that creates a container removes it in the
			// test that made it, and a TestMain that cleaned up silently would
			// be the vacuous pass this file was written against. What changes is
			// that the debris does not survive to pollute the next run, which is
			// the half nothing else could ever do.
			//
			// NOT CLOSED, named rather than discovered later: only THIS package
			// has a TestMain. `internal/server/sandboxapi` creates real
			// containers and has none, so its debris is still on the box until
			// someone gives it one -- which is why P3-2080's fix is a t.Cleanup
			// in the test rather than a reliance on this.
			if out, err := exec.Command("docker", "rm", "-f", id).CombinedOutput(); err != nil {
				note = "\t(REMOVAL FAILED: " + strings.TrimSpace(string(out)) + ")"
			} else {
				note = "\t(removed by this TestMain -- P3-2081)"
			}
		}
		leaked = append(leaked, id+"\t"+e.desc+note)
	}
	sort.Strings(foreign)
	if len(foreign) > 0 {
		fmt.Fprintf(os.Stderr,
			"\n[P0-2324/P3-3007] %d container(s) appeared during this run and belong to ANOTHER "+
				"process (their dev.rigrun.sandbox-owner is an instance this binary never minted). "+
				"Named, not accused, and not removed -- destroying another run's live container "+
				"manufactures a false finding in their lane.\n", len(foreign))
		for _, f := range foreign {
			fmt.Fprintf(os.Stderr, "    %s\n", f)
		}
	}
	if len(leaked) == 0 {
		os.Exit(code)
	}
	sort.Strings(leaked)

	fmt.Fprintf(os.Stderr,
		"\n[P0-2324] THIS PACKAGE LEAKED %d CONTAINER(S).\n"+
			"  testhome.Isolate() redirects HOME per test binary AND per PID, so the ownership\n"+
			"  lease these were created under is already gone with the temp directory. Every\n"+
			"  LATER reader resolves a different ownersDir(), finds no lease, and correctly\n"+
			"  refuses to reap. The removal has to happen in the test that created it.\n"+
			"  P3-2081: this process removed the ones it can PROVE are its own before exiting,\n"+
			"  because it is the last thing that can prove it -- that is cleanup, not absolution.\n\n",
		len(leaked))
	for _, l := range leaked {
		fmt.Fprintf(os.Stderr, "    %s\n", l)
	}
	fmt.Fprintf(os.Stderr,
		"\n  P3-3007: every id above is either owned by an instance THIS binary minted or\n"+
			"  carries no owner label at all. A concurrent suite's containers are listed\n"+
			"  separately above and are not counted here. An entry marked NO OWNER LABEL is\n"+
			"  the fail-safe arm: unattributable, so counted as ours rather than forgiven.\n")
	if code == 0 {
		code = 1
	}
	os.Exit(code)
}
