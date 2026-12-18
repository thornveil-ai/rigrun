// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/orchestrator"
)

// Durable build runs.
//
//	POST   /v1/orchestrator/builds          — start; returns immediately with an id
//	GET    /v1/orchestrator/builds          — list every stored build
//	GET    /v1/orchestrator/builds/{id}     — full record incl. code
//	GET    /v1/orchestrator/builds/{id}/stream — attach or re-attach (SSE)
//	POST   /v1/orchestrator/builds/{id}/cancel
//	DELETE /v1/orchestrator/builds/{id}
//
// The run executes in a background goroutine owned by the server, NOT by the
// request that started it. Closing the tab, refreshing, or losing the stream
// no longer cancels the work or destroys the results — the build keeps going
// and the record survives until the user deletes it.

// planRequiredForExecution is the one refusal that makes plan review a property
// of the system rather than of whichever endpoint the UI happens to call.
//
// P0-80: handleStartBuild said this and POST /v1/orchestrator/run did not, so
// the same runner had a reviewed door and an unreviewed one. It is a constant,
// not two string literals, because the failure being guarded against is the two
// copies drifting — the moment one endpoint's wording softens, a caller has a
// reason to believe they are two different rules.
const planRequiredForExecution = "plan is required; call /orchestrator/plan first so the plan can be reviewed"

// BUILD OWNERSHIP (P0-79)

// ownedBuild loads a build and returns it only if the caller owns it.
//
// None of handleGetBuild, handleListBuilds, handleDeleteBuild,
// handleCancelBuild, handleStreamBuild, handleTestBuild or handleReviewBuild
// called getUserID at all, and none of the ten /v1/orchestrator/* routes
// carries scope middleware -- unlike /v1/tools/{name}/execute, registered
// three lines away. So any principal could read, resume, cancel or delete any
// build. What that reaches is not a preference blob: a build record holds
// every generated file AND the RepoRoot of the repository it was made against,
// which handleTestBuild will happily re-read and stage.
//
// A build the caller does not own is reported as NOT FOUND rather than
// forbidden, and the comparison is exact with no exemption for "anonymous" or
// for an empty owner. Both choices are copied deliberately from
// Server.ownedTemplate (P0-103):
//
//   - 403 confirms the id exists, and on an id space this small confirming
//     existence is itself the leak.
//   - a local desktop install resolves every request to "anonymous" and
//     therefore CREATES its builds owned by "anonymous", so the owner and the
//     caller match on their own. An exemption would make this function inert
//     in exactly the configuration the app ships in.
//
// Records written before StoredRun had a UserID have an empty one. They are
// refused rather than granted to everybody: a build whose owner is unknown is
// not a build we are entitled to hand out.
func (s *Server) ownedBuild(w http.ResponseWriter, r *http.Request, id string) (orchestrator.StoredRun, bool) {
	notFound := func() (orchestrator.StoredRun, bool) {
		s.writeError(w, http.StatusNotFound, httputil.Messagef("no such build %q", id))
		return orchestrator.StoredRun{}, false
	}
	if s.buildStore == nil {
		return notFound()
	}
	run, ok := s.buildStore.Get(id)
	if !ok {
		return notFound()
	}
	if run.UserID != getUserID(r) {
		log.Printf("BUILD_ACCESS_DENIED | build=%s owner=%q caller=%q path=%s",
			id, run.UserID, getUserID(r), r.URL.Path)
		return notFound()
	}
	return run, true
}

// activeRuns tracks cancel functions and goroutine lifetimes for in-flight builds.
type activeRuns struct {
	mu      sync.Mutex
	cancels map[string]context.CancelFunc
	wg      sync.WaitGroup
}

func newActiveRuns() *activeRuns {
	return &activeRuns{cancels: make(map[string]context.CancelFunc)}
}

func (a *activeRuns) add(id string, cancel context.CancelFunc) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.cancels[id] = cancel
}

func (a *activeRuns) remove(id string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.cancels, id)
}

func (a *activeRuns) cancel(id string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	cancel, ok := a.cancels[id]
	if ok {
		cancel()
		delete(a.cancels, id)
	}
	return ok
}

func (a *activeRuns) waitAll() {
	a.wg.Wait()
}

type startBuildRequest struct {
	ConversationID string             `json:"conversation_id,omitempty"`
	Goal           string             `json:"goal"`
	Context        string             `json:"context,omitempty"`
	Plan           *orchestrator.Plan `json:"plan,omitempty"`
	MaxAttempts    int                `json:"max_attempts,omitempty"`
	SkipBreaker    bool               `json:"skip_breaker,omitempty"`
	// RepoRoot is the existing project this build changes. It must match the
	// one the plan was made against — the plan assigns real paths from it.
	RepoRoot string `json:"repo_root,omitempty"`
	// ResumeFrom continues an earlier build instead of starting over: its
	// verified tasks are kept and only the rest are attempted.
	//
	// Just an id, on purpose. Everything else — the plan, the repository, the
	// work already finished — is read from that build, so continuing is one
	// field and one button rather than a thing the user has to understand.
	// Nobody should need the words "carried results" to press Continue.
	ResumeFrom string `json:"resume_from,omitempty"`
}

// handleStartBuild kicks off a build and returns its id immediately.
func (s *Server) handleStartBuild(w http.ResponseWriter, r *http.Request) {
	var req startBuildRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	// Continuing an earlier build fills in everything that build already knew.
	//
	// The plan especially: re-planning would produce different task ids, and
	// finished work would no longer match anything, so the resume would quietly
	// become a fresh run that merely looked like a continuation.
	userID := getUserID(r)

	var completed []orchestrator.TaskResult
	if req.ResumeFrom != "" {
		// P0-79: through the ownership gate. Resuming somebody else's build
		// copies their plan, their repository root and their finished work
		// into a record of your own -- the widest read of the five, and the
		// one that looked least like a read.
		prior, ok := s.ownedBuild(w, r, req.ResumeFrom)
		if !ok {
			return
		}
		if prior.State == "running" {
			s.writeError(w, http.StatusConflict, "that build is still running — stop it first, or wait for it to finish")
			return
		}
		if req.Plan == nil {
			p := prior.Plan
			req.Plan = &p
		}
		if req.Goal == "" {
			req.Goal = prior.Goal
		}
		if req.RepoRoot == "" {
			req.RepoRoot = prior.RepoRoot
		}
		if req.ConversationID == "" {
			req.ConversationID = prior.ConversationID
		}
		completed = prior.Results
	}

	if req.Plan == nil {
		s.writeError(w, http.StatusBadRequest, planRequiredForExecution)
		return
	}
	if err := orchestrator.ValidatePlan(*req.Plan); err != nil {
		s.writeErrorFrom(w, http.StatusBadRequest, "", err)
		return
	}
	if s.buildStore == nil {
		s.writeError(w, http.StatusInternalServerError, "build store unavailable")
		return
	}
	if err := s.checkOrchestratorAirGap(); err != nil {
		s.writeErrorFrom(w, http.StatusPreconditionFailed, "", err)
		return
	}

	// P0-79: what leaves the machine is confined before it is read.
	//
	// repo_root was an unrestricted absolute path. LoadBaseline walked it with
	// a skip-list of build directories -- no allowlist, no confinement -- and
	// the result was sent to RIGRUN_ARCHITECT_URL, which DEFAULTS TO
	// https://openrouter.ai/api. The composer exposes it as a free-text
	// "Existing project path (optional)" box. Pointing it at ~/.rigrun would
	// have read config.toml and uploaded it.
	if err := authorizeRepoRoot(req.RepoRoot); err != nil {
		s.writeErrorFrom(w, http.StatusForbidden, "", err)
		return
	}

	baseline, err := loadRepoBaseline(req.RepoRoot)
	if err != nil {
		s.writeErrorFrom(w, http.StatusBadRequest, "", err)
		return
	}
	// P0-140: the plan-shape checks above cannot see the repository, and this is
	// the door a HAND-EDITED plan comes through. A path typed into the review box
	// that does not exist is the same phantom as one the architect guessed, and
	// it arrives here having skipped the architect's correction pass entirely.
	if err := orchestrator.ValidatePlanForRepo(*req.Plan, baseline); err != nil {
		s.writeErrorFrom(w, http.StatusBadRequest, "", err)
		return
	}
	runner, err := s.newOrchestratorRunner(orchestrator.Config{
		MaxAttempts: req.MaxAttempts,
		SkipBreaker: req.SkipBreaker,
		Baseline:    baseline,
		Completed:   completed,
	})
	if err != nil {
		s.writeErrorFrom(w, http.StatusPreconditionFailed, "", err)
		return
	}

	// P0-260: a build id that cannot be minted is not a build. The store used
	// to substitute time.Now().UnixNano(), which on Windows advances in 0.5 ms
	// steps -- two builds started in the same window would have shared one id
	// and one on-disk record.
	run, err := s.buildStore.Create(userID, req.ConversationID, req.Goal, req.Context, req.RepoRoot, *req.Plan)
	if err != nil {
		log.Printf("BUILD_CREATE_FAILED | user=%q | %v", sanitizeLogValue(userID), err)
		s.writeError(w, http.StatusServiceUnavailable,
			"the system entropy source failed, so no build identifier could be minted; the build was not started")
		return
	}

	// Detached from the request's LIFETIME, not from its VALUES.
	//
	// The run must outlive this request — using r.Context() directly is what
	// made a closed tab kill the build. It was context.Background(), which
	// detaches both, and the second half was a hole: the classification the
	// middleware put on r.Context() (see ClassificationMiddleware) never
	// reached the goroutine that runs the toolchain, so every agentic build
	// executed as UNCLASSIFIED by construction regardless of the marking the
	// desktop sent. context.WithoutCancel keeps the values and drops only the
	// cancellation, which is the same pattern internal/server/elite already
	// uses and that elite/detached_context_test.go enforces.
	ctx, cancel := context.WithCancel(context.WithoutCancel(r.Context()))
	s.activeBuilds.add(run.ID, cancel)

	runner.OnEvent = func(e orchestrator.Event) { s.buildStore.AppendEvent(run.ID, e) }
	runner.OnTaskResult = func(tr orchestrator.TaskResult) {
		s.buildStore.AppendResult(run.ID, tr)
		// Persist the cost alongside the work, so an interrupted run still
		// reports what it spent.
		s.buildStore.SetUsage(run.ID, runner.Usage())
	}

	// Stamp the record while the work runs, so another process reading this
	// build store can tell a live run from an abandoned one. Cancelled with the
	// run — including on a panic, where the stamp stopping is exactly what makes
	// the record go stale instead of claiming to be alive forever.
	s.buildStore.KeepAlive(ctx, run.ID)

	s.activeBuilds.wg.Add(1)
	go func() {
		defer s.activeBuilds.wg.Done()
		defer cancel()
		defer s.activeBuilds.remove(run.ID)

		result := runner.RunPlan(ctx, *req.Plan, req.Context)

		state := orchestrator.RunCompleted
		errMsg := ""
		if ctx.Err() != nil {
			state = orchestrator.RunCancelled
			errMsg = "cancelled"
		} else {
			for _, tr := range result.Results {
				if tr.Status == orchestrator.StatusFailed {
					state = orchestrator.RunFailed
					errMsg = tr.Err
					break
				}
			}
		}
		s.buildStore.Finish(run.ID, state, errMsg, result.Usage, result.Suite, result.Acceptance)

		// FINISH.md P4-1: end every build by looking at the interface.
		//
		// After Finish, not before. The code is what the engineer is waiting
		// for, and a QA pass is minutes of browser crawl and vision calls;
		// putting it in front of completion would mean waiting twenty minutes
		// to see work that was ready in three. This marks the record
		// immediately — pending, or the reason there will be no pass — and the
		// report lands on the same record when it arrives. Nobody has to ask.
		if finished, ok := s.buildStore.Get(run.ID); ok {
			s.qaAfterBuild(finished)
		}
	}()

	s.writeJSON(w, http.StatusAccepted, map[string]string{"id": run.ID})
}

// handleListBuilds returns every stored build, newest first.
func (s *Server) handleListBuilds(w http.ResponseWriter, r *http.Request) {
	if s.buildStore == nil {
		s.writeJSON(w, http.StatusOK, map[string]any{"builds": []any{}})
		return
	}
	// Summaries only. The full record carries every attempt's code, which makes
	// a list of fifty builds megabytes for no reason.
	type summary struct {
		ID             string                `json:"id"`
		ConversationID string                `json:"conversation_id,omitempty"`
		Goal           string                `json:"goal"`
		State          orchestrator.RunState `json:"state"`
		StartedAt      time.Time             `json:"started_at"`
		// P0-982: nil, rendered null, while the build is still running. See
		// orchestrator.StoredRun.EndedAt.
		EndedAt  *time.Time `json:"ended_at"`
		Tasks    int        `json:"tasks"`
		Verified int        `json:"verified"`
		Error    string     `json:"error,omitempty"`
	}
	// P0-79: the caller's builds, not the box's. This handler took `_
	// *http.Request` -- it could not have scoped anything, because it had
	// thrown away the only thing that says who is asking.
	runs := s.buildStore.ListFor(getUserID(r))
	out := make([]summary, 0, len(runs))
	for _, r := range runs {
		verified := 0
		for _, t := range r.Results {
			if t.Status == orchestrator.StatusVerified {
				verified++
			}
		}
		out = append(out, summary{
			ID: r.ID, ConversationID: r.ConversationID, Goal: r.Goal, State: r.State, StartedAt: r.StartedAt,
			EndedAt: r.EndedAt, Tasks: len(r.Plan.Tasks), Verified: verified, Error: r.Error,
		})
	}
	s.writeJSON(w, http.StatusOK, map[string]any{"builds": out})
}

// handleGetBuild returns one build in full, including generated code.
func (s *Server) handleGetBuild(w http.ResponseWriter, r *http.Request) {
	// P0-79: this returns the FULL record -- every generated file, the plan,
	// and the repository root the build read.
	run, ok := s.ownedBuild(w, r, r.PathValue("id"))
	if !ok {
		return
	}
	s.writeJSON(w, http.StatusOK, run)
}

// handleDeleteBuild removes a build permanently.
func (s *Server) handleDeleteBuild(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, ok := s.ownedBuild(w, r, id); !ok {
		return
	}
	// Cancel first: deleting the record of a running build would otherwise
	// leave an orphan burning GPU with nowhere to report.
	s.activeBuilds.cancel(id)
	if err := s.buildStore.Delete(id); err != nil {
		s.writeErrorFrom(w, http.StatusNotFound, "", err)
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]bool{"deleted": true})
}

// handleCancelBuild stops a running build but keeps everything it produced.
func (s *Server) handleCancelBuild(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	// "No such build" and "already finished" are different problems with
	// different fixes, and answering 409 for both sends the caller looking for
	// a race that never happened.
	if _, ok := s.ownedBuild(w, r, id); !ok {
		return
	}
	if !s.activeBuilds.cancel(id) {
		s.writeError(w, http.StatusConflict, "this build has already finished")
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]bool{"cancelled": true})
}

// handleStreamBuild attaches to a build, replaying history first.
//
// Replay is what makes reattachment work: a client that refreshes mid-run gets
// everything that already happened, then continues live, instead of joining
// blind or being told the build is gone.
func (s *Server) handleStreamBuild(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	// P0-79: before Subscribe, which replays the whole history -- every event
	// and every task result, including the generated code.
	if _, owned := s.ownedBuild(w, r, id); !owned {
		return
	}
	history, events, unsubscribe, ok := s.buildStore.Subscribe(id)
	if !ok {
		s.writeError(w, http.StatusNotFound, httputil.Messagef("no such build %q", id))
		return
	}
	defer unsubscribe()

	flusher, isFlusher := w.(http.Flusher)
	if !isFlusher {
		s.writeError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	beginSSEStream(w, "build")

	var writeMu sync.Mutex
	send := func(kind string, payload any) bool {
		data, err := json.Marshal(payload)
		if err != nil {
			return true
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		extendSSEDeadline(w)
		if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", kind, data); err != nil {
			return false
		}
		flusher.Flush()
		return true
	}

	// Snapshot first: state, plan, and every task already finished.
	send("snapshot", history)

	if history.State.Terminal() {
		send("done", map[string]any{"state": history.State})
		return
	}

	heartbeat := time.NewTicker(SSEWriteWindow / 3)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			// The client left. The build keeps running; only this view ends.
			return
		case e, open := <-events:
			if !open {
				if run, found := s.buildStore.Get(id); found {
					send("snapshot", run)
					send("done", map[string]any{"state": run.State})
				}
				return
			}
			if !send("progress", e) {
				return
			}
		case <-heartbeat.C:
			writeMu.Lock()
			extendSSEDeadline(w)
			_, err := fmt.Fprint(w, ": keepalive\n\n")
			flusher.Flush()
			writeMu.Unlock()
			if err != nil {
				return
			}
		}
	}
}

// initBuildStore opens the durable build store.
//
// A failure here is logged, not fatal: chat must still work on a box where the
// build directory cannot be created. The orchestrator endpoints report the
// store as unavailable rather than pretending builds are being saved.
func (s *Server) initBuildStore() {
	store, err := orchestrator.NewRunStore(strings.TrimSpace(os.Getenv("RIGRUN_BUILD_DIR")))
	if err != nil {
		log.Printf("BUILD_STORE_UNAVAILABLE | err=%v | agentic builds will not be saved", err)
		return
	}
	s.buildStore = store
}

// ---------------------------------------------------------------------------
// Workbench: run what was built, and talk to a model about it.
// ---------------------------------------------------------------------------

// buildWorkDir is where a build's files are materialised for execution.
func (s *Server) buildWorkDir(id string) (string, error) {
	// RIGRUN_BUILD_DIR wins when set, and when it points outside the data
	// directory these workspaces are NOT covered by the data wipe -- which
	// wipe_manifest.go's builds/ entry says out loud rather than leaving to be
	// discovered. The default resolves through envutil.DataPath (P5-26) so that
	// with the variable unset, the wipe and the writer agree.
	base := strings.TrimSpace(os.Getenv("RIGRUN_BUILD_DIR"))
	if base == "" {
		d, err := envutil.DataPath("builds")
		if err != nil {
			return "", err
		}
		base = d
	}
	// filepath.Base on the id keeps a crafted id from escaping the directory.
	return filepath.Join(base, "workspace", filepath.Base(id)), nil
}

// handleTestBuild materialises a build and runs its real toolchain.
//
// This EXECUTES model-generated code. It is deliberately explicit and never
// automatic: the user asks for it per build. Execution is confined to the
// build's own directory, uses an allowlisted argument vector rather than a
// shell, and every command has a hard timeout.
func (s *Server) handleTestBuild(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	// P0-79: this one RE-READS the owner's repository from disk (via
	// stageRepoBaseline) and then runs a toolchain over it. Ungated, it was a
	// way to make the server read a directory named by somebody else.
	run, ok := s.ownedBuild(w, r, id)
	if !ok {
		return
	}

	dir, err := s.buildWorkDir(id)
	if err != nil {
		s.writeErrorFrom(w, http.StatusInternalServerError, "", err)
		return
	}
	// The repository goes down first, then the run's changes on top.
	//
	// Without this the workbench tests a directory holding only what changed.
	// For a repository build that is a handful of edited files with nothing
	// around them: imports resolve to nothing, every package is missing, and the
	// report says the build is broken when the build is fine. The failure would
	// look exactly like a real one, which is what makes it worth the extra read.
	module, err := stageRepoBaseline(run.RepoRoot, dir)
	if err != nil {
		s.writeErrorFrom(w, http.StatusBadRequest, "", err)
		return
	}
	written, err := orchestrator.Materialize(&run, dir)
	if err != nil {
		s.writeErrorFrom(w, http.StatusInternalServerError, "", err)
		return
	}
	if len(written) == 0 {
		s.writeJSON(w, http.StatusOK, orchestrator.TestReport{
			Dir: dir, Skipped: "this build produced no files to run",
		})
		return
	}

	// Bounded independently of the request so a client that gives up does not
	// leave a compiler running, and a hung toolchain cannot pin the box.
	//
	// WithoutCancel rather than Background for the same reason as handleStartBuild:
	// this handler spawns `go test` over model-generated files, and the marking
	// the request carried has to travel to the gate that decides whether that is
	// allowed. Background() silently answered UNCLASSIFIED.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 4*time.Minute)
	defer cancel()

	report := orchestrator.RunTestsIn(ctx, dir, 90*time.Second, module)
	s.cacheTestReport(id, report)
	s.writeJSON(w, http.StatusOK, report)
}

// handleReviewBuild answers a question about a build, grounded in its files,
// its verdicts, and any real test output.
func (s *Server) handleReviewBuild(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req struct {
		Question string                 `json:"question"`
		History  []orchestrator.Message `json:"history,omitempty"`
		// UseArchitect routes to the cloud model instead of the local coder.
		UseArchitect bool `json:"use_architect,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if strings.TrimSpace(req.Question) == "" {
		s.writeError(w, http.StatusBadRequest, "question is required")
		return
	}
	// P0-79: the answer is grounded in the build's files, so this reads them.
	run, ok := s.ownedBuild(w, r, id)
	if !ok {
		return
	}

	runner, err := s.newOrchestratorRunner(orchestrator.Config{})
	if err != nil {
		s.writeErrorFrom(w, http.StatusPreconditionFailed, "", err)
		return
	}

	ep := runner.ArchitectEndpoint()
	if !req.UseArchitect {
		local, lerr := runner.RoleEndpointFor(backend.RoleCoder)
		if lerr != nil {
			s.writeErrorFrom(w, http.StatusPreconditionFailed, "", lerr)
			return
		}
		ep = local
	}

	answer, err := runner.Review(r.Context(), ep, orchestrator.ReviewContext{
		Goal:    run.Goal,
		Results: run.Results,
		Report:  s.lookupTestReport(id),
	}, req.Question, req.History)
	if err != nil {
		s.writeErrorFrom(w, http.StatusBadGateway, "", err)
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]string{"answer": answer})
}

// Test reports are cached in memory so the review companion can be grounded in
// the last run without re-executing the code on every question.
func (s *Server) cacheTestReport(id string, report orchestrator.TestReport) {
	s.testReportMu.Lock()
	defer s.testReportMu.Unlock()
	if s.testReports == nil {
		s.testReports = make(map[string]orchestrator.TestReport)
	}
	s.testReports[id] = report
}

func (s *Server) lookupTestReport(id string) *orchestrator.TestReport {
	s.testReportMu.RLock()
	defer s.testReportMu.RUnlock()
	if report, ok := s.testReports[id]; ok {
		return &report
	}
	return nil
}
