// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"sort"
	"sync"
)

// Dependency-wave scheduling.
//
// The plan is a graph, not a list. Running it as a list means a task waits for
// everything printed above it whether or not it needed to, which on a real
// decomposition is most of the wall-clock: seven tasks at three minutes each
// run for twenty-one minutes when four of them could have run at once.

// DefaultWaveWidth is how many tasks run concurrently by default.
//
// Three, not "as many as are ready". The models are served from one card with a
// small number of concurrent sequences; queueing eight tasks against four slots
// does not make them finish sooner, it makes every one of them slower and each
// role's latency less predictable. Three keeps the card busy while leaving room
// for the second and third role of a task already in flight.
const DefaultWaveWidth = 3

// PlanDeclaresDependencies reports whether the plan carries a dependency graph.
//
// When no task declares one, the plan is run strictly sequentially with every
// task seeing everything built before it — the original behaviour, exactly.
// That fallback is deliberate and load-bearing: absent edges are indisitinguishable
// from "this architect does not know about edges", and guessing that a task is
// independent when it is not would hand the coder a package that does not exist
// yet. Parallelism is opt-in, correctness is the default.
func PlanDeclaresDependencies(p Plan) bool {
	for _, t := range p.Tasks {
		if len(t.Needs) > 0 {
			return true
		}
	}
	return false
}

// splitReadyTasks partitions tasks into those whose dependencies are all
// satisfied and those still waiting.
//
// A dependency counts as satisfied only if it produced usable code. A task
// whose dependency FAILED must not run: it would be written against a package
// that does not exist and fail for a reason that looks like its own mistake.
// Unverified is good enough — the code compiled and exists, it simply did not
// clear review, and downstream work can legitimately build on it.
func splitReadyTasks(tasks []Task, done map[string]TaskResult) (ready, waiting []Task) {
	for _, t := range tasks {
		if len(missingDeps(t, done)) == 0 {
			ready = append(ready, t)
			continue
		}
		waiting = append(waiting, t)
	}
	return ready, waiting
}

// missingDeps lists the dependencies of t that have not usably completed.
//
// "Usable" means the code exists AND builds. Unverified is fine — it compiled,
// it simply did not clear review, and downstream work can legitimately build on
// it. Code that does not compile is not.
//
// That second condition was missing and it cost an entire run. T3's parser
// failed to compile; T4 through T7 were started anyway, each inherited a
// project that could not build, each tried to repair the upstream file, each
// was correctly blocked from doing so, and each then burned three attempts
// failing at something it was never allowed to fix. Five tasks, forty minutes
// and a quarter of a million completion tokens, all decided the moment T3 went
// red. The system knew — it printed "this task's files are clean; the project
// does not build because of earlier work" nine times — and scheduled the work
// regardless.
func missingDeps(t Task, done map[string]TaskResult) []string {
	var missing []string
	for _, need := range t.Needs {
		res, ok := done[need]
		if !ok || res.Status == StatusFailed {
			missing = append(missing, need)
			continue
		}
		if res.Compiled != nil && !*res.Compiled {
			missing = append(missing, need)
		}
	}
	return missing
}

// dependencyClosure returns the results a task is allowed to see: its declared
// dependencies and, transitively, theirs.
//
// Deliberately not "everything finished so far". A task compiled against
// unrelated siblings would succeed or fail depending on which of them happened
// to finish first, which makes a run's outcome depend on scheduling — the exact
// non-determinism that makes a parallel system untrustworthy. Restricting each
// task to its own subgraph makes the result identical whatever the ordering.
func dependencyClosure(t Task, done map[string]TaskResult, byID map[string]Task) []TaskResult {
	seen := map[string]bool{}
	var order []string

	var visit func(id string)
	visit = func(id string) {
		if seen[id] {
			return
		}
		seen[id] = true
		if dep, ok := byID[id]; ok {
			for _, next := range dep.Needs {
				visit(next)
			}
		}
		order = append(order, id)
	}
	for _, need := range t.Needs {
		visit(need)
	}

	out := make([]TaskResult, 0, len(order))
	for _, id := range order {
		if res, ok := done[id]; ok && res.Status != StatusFailed {
			out = append(out, res)
		}
	}
	return out
}

// runWave executes a set of independent tasks concurrently.
func (r *Runner) runWave(ctx context.Context, wave []Task, repoContext string, done map[string]TaskResult) []TaskResult {
	byID := make(map[string]Task, len(wave))
	for id, res := range done {
		byID[id] = res.Task
	}
	for _, t := range wave {
		byID[t.ID] = t
	}

	width := r.cfg.WaveWidth
	if width <= 0 {
		width = DefaultWaveWidth
	}

	// Snapshot each task's inputs BEFORE starting any of them. Reading `done`
	// from inside a goroutine would race with the writes this wave produces.
	type job struct {
		task  Task
		prior []TaskResult
	}
	jobs := make([]job, len(wave))
	for i, t := range wave {
		jobs[i] = job{task: t, prior: dependencyClosure(t, done, byID)}
	}

	results := make([]TaskResult, len(jobs))
	sem := make(chan struct{}, width)
	var wg sync.WaitGroup

	for i := range jobs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				results[i] = TaskResult{Task: jobs[i].task, Status: StatusFailed, Err: ctx.Err().Error()}
				return
			}
			res := r.runTask(ctx, jobs[i].task, repoContext, jobs[i].prior)
			results[i] = res
			// Delivered the moment it finishes, not when the wave does.
			//
			// The caller used to publish every result together after wg.Wait,
			// which meant a task that finished in two minutes stayed invisible
			// until its slowest sibling finished forty minutes later. Observed
			// live: T6 emitted task_done, the panel went on reporting "0/8
			// verified", and the completed work simply was not there to show.
			//
			// Safe to do from here: the store and the emitter are both
			// mutex-guarded, and results interleaving by completion time is
			// more truthful than a batch that pretends they landed at once.
			r.emitTaskResult(res)
		}(i)
	}
	wg.Wait()

	// Stable order regardless of who finished first, so a run's FINAL record
	// reads the same way twice. The live stream above is deliberately in
	// completion order — that is what "live" means.
	sort.SliceStable(results, func(a, b int) bool {
		return results[a].Task.ID < results[b].Task.ID
	})
	return results
}
