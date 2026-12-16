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
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/discovery"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/orchestrator"
)

// Orchestrator HTTP surface.
//
//	GET  /v1/orchestrator/stack   — which roles are configured and reachable
//	POST /v1/orchestrator/plan    — architect decomposes a goal (fast, cheap)
//	POST /v1/orchestrator/run     — full loop, streamed as SSE
//
// Plan is separate from run on purpose. A run costs minutes of GPU time and a
// wrong plan wastes all of it, so the cheap intervention — read six tasks,
// twenty seconds — gets its own endpoint rather than being buried inside the
// expensive one.

// stackRoleStatus is one role's configuration and liveness.
type stackRoleStatus struct {
	Role    string `json:"role"`
	Model   string `json:"model"`
	BaseURL string `json:"base_url"`
	// Reachable means this role's model COMPLETED A CHAT ROUND-TRIP.
	//
	// It used to mean "GET /v1/models mentioned this name", which the reference
	// proxy satisfies for three models it answers 502 for. The field name is
	// kept because its consumers read it as "this role works", and that is now
	// what it reports.
	Reachable bool   `json:"reachable"`
	Error     string `json:"error,omitempty"`
}

type stackStatusResponse struct {
	Roles []stackRoleStatus `json:"roles"`
	// Complete means all three roles are configured. Ready additionally means
	// every one of them ANSWERED, and that they are distinct models. The UI
	// needs both: "you never set this up" and "your rig is down" are different
	// problems with different fixes.
	Complete            bool `json:"complete"`
	Ready               bool `json:"ready"`
	ArchitectConfigured bool `json:"architect_configured"`
}

// handleOrchestratorStack reports the local stack's configuration and liveness.
//
// P0-138 — READY IS A PROOF HERE, NOT AN ASSERTION.
//
// Two separate lies were being told from this one handler. The first was
// probeRole below: it checked that GET /v1/models mentioned the role's name and
// called that reachable, which the reference proxy at :8090 satisfies for three
// models it serves none of. The second was arithmetic: `ready` was
// `reg.Complete()` minus any probe error, so three roles pointed at ONE model
// reported READY — and a verifier that is the same model as the coder agrees
// with itself. 35.5E stopped AssignRoles building such a stack; this stops the
// endpoint claiming one is fine.
func (s *Server) handleOrchestratorStack(w http.ResponseWriter, r *http.Request) {
	reg := s.roleRegistry()
	resp := stackStatusResponse{
		Complete:            reg.Complete(),
		ArchitectConfigured: s.architectEndpoint().Model != "",
	}

	// The round-trip costs a completion per role, so the whole handler is
	// bounded once rather than per role. 90s is the gate's budget for the same
	// reason: a cold 30B model takes appreciably longer to answer than to list
	// itself, and cutting it short reports a working model as dead.
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()

	// Probe concurrently: three sequential timeouts against a down rig would
	// make the settings page hang for the sum of them.
	type probe struct {
		idx int
		err error
	}
	eps := reg.List()
	results := make(chan probe, len(eps))
	for i, ep := range eps {
		go func(i int, ep backend.RoleEndpoint) {
			results <- probe{idx: i, err: s.probeRole(ctx, ep)}
		}(i, ep)
	}
	errs := make([]error, len(eps))
	for range eps {
		p := <-results
		errs[p.idx] = p.err
	}

	ready := reg.Complete()
	for i, ep := range eps {
		st := stackRoleStatus{
			Role: string(ep.Role), Model: ep.Model, BaseURL: ep.BaseURL,
			Reachable: errs[i] == nil,
		}
		if errs[i] != nil {
			st.Error = errs[i].Error()
			ready = false
		}
		resp.Roles = append(resp.Roles, st)
	}
	if reason := sharedModelAcrossRequiredRoles(eps); reason != "" {
		// NOT READY is a state, not a downgrade. A stack where one model plays
		// two checking parts runs and reports the same green badges as a real
		// one, which makes the reuse invisible at exactly the moment it matters.
		ready = false
		for i := range resp.Roles {
			if resp.Roles[i].Error == "" {
				resp.Roles[i].Error = reason
			}
		}
	}
	resp.Ready = ready
	s.writeJSON(w, http.StatusOK, resp)
}

// sharedModelAcrossRequiredRoles names the collision when two of the three
// required roles are the same model, or "" when they are all distinct.
//
// Distinctness is by MODEL id, not by endpoint: two ports serving the same
// weights are one model, and pointing the coder and the verifier at them is the
// self-agreement the three-role design exists to prevent. The optional tester
// is excluded — it writes tests from the specification and never sees the
// implementation, so it is not part of the independence requirement.
func sharedModelAcrossRequiredRoles(eps []backend.RoleEndpoint) string {
	required := map[backend.Role]bool{}
	for _, role := range backend.AllRoles {
		required[role] = true
	}
	byModel := map[string][]string{}
	var order []string
	for _, ep := range eps {
		if !required[ep.Role] {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(ep.Model))
		if key == "" {
			continue
		}
		if _, seen := byModel[key]; !seen {
			order = append(order, key)
		}
		byModel[key] = append(byModel[key], string(ep.Role))
	}
	for _, key := range order {
		roles := byModel[key]
		if len(roles) > 1 {
			return fmt.Sprintf(
				"%s are the same model (%s) — a verifier that is the same model as the coder agrees with itself",
				strings.Join(roles, " and "), key)
		}
	}
	return ""
}

// probeRole proves that a role's model can actually answer.
//
// P0-138: this used to read GET /v1/models and return nil if the list contained
// the role's name. That is a CLAIM, and the reference box has an endpoint that
// makes it falsely: :8090 advertises three models, one of them twice, and
// answers 502 or 503 for every completion. Under the old check all three passed,
// so a stack wired entirely to a dead proxy reported three green roles.
//
// One probe, and it is discovery's — the same package the agentic gate uses,
// with its 256-token floor (below which a thinking model spends the whole budget
// reasoning and returns empty content) and its reading of `reasoning` as well as
// `content`. A second implementation of "is this model alive" is how the
// settings page and the gate come to disagree.
func (s *Server) probeRole(ctx context.Context, ep backend.RoleEndpoint) error {
	base := orchestrator.NormalizeBaseURL(ep.BaseURL)
	res := (&discovery.Prober{}).Probe(ctx, base, discovery.SourceConfigured, nil)

	switch {
	case res.Refused != nil:
		return fmt.Errorf("unreachable: %s", res.Refused.Reason)
	case res.ReachableNotServing != nil:
		return fmt.Errorf("%s is listening but is not an inference endpoint: %s",
			base, res.ReachableNotServing.Reason)
	case res.Serving == nil:
		// Exactly one of the three is non-nil by contract; a fourth state would
		// be a bug in discovery, and inventing "probably fine" here is how it
		// would stay hidden.
		return fmt.Errorf("%s produced no probe result", base)
	}

	for _, id := range res.AnsweredModelIDs() {
		if strings.EqualFold(strings.TrimSpace(id), strings.TrimSpace(ep.Model)) {
			return nil
		}
	}
	// Advertised and dead is a different problem from never advertised, and the
	// two have different fixes: one is the user's server, the other is their
	// configuration.
	for _, dead := range res.Serving.AdvertisedButDead {
		if strings.EqualFold(strings.TrimSpace(dead.ID), strings.TrimSpace(ep.Model)) {
			return fmt.Errorf("%s advertises %q but it did not answer: %s",
				base, ep.Model, compactProbeReason(dead.Reason))
		}
	}
	answered := res.AnsweredModelIDs()
	if len(answered) == 0 {
		return fmt.Errorf("nothing %s advertises answered a completion, including %q", base, ep.Model)
	}
	return fmt.Errorf("endpoint answers for %s, not %q", strings.Join(answered, ", "), ep.Model)
}

// compactProbeReason flattens an upstream error onto one line.
//
// Measured against the real proxy: its 502 arrives as a full HTML error
// document, and pasting that into a settings row produces a reason nobody can
// read.
func compactProbeReason(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	const max = 180
	if len(s) > max {
		s = s[:max] + "…"
	}
	return s
}

type planRequest struct {
	Goal    string `json:"goal"`
	Context string `json:"context,omitempty"`
	// RepoRoot is an existing project the build should change rather than
	// replace. Empty means a greenfield build.
	//
	// A path, supplied per request, never remembered. This reads the user's
	// files, so it is theirs to name every time — a stored default is a setting
	// somebody forgets is on, and the first they would learn of it is a plan
	// that quietly assigned tasks across a repository they did not mean to open.
	RepoRoot string `json:"repo_root,omitempty"`
}

// handleOrchestratorPlan runs only the architect.
func (s *Server) handleOrchestratorPlan(w http.ResponseWriter, r *http.Request) {
	var req planRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if strings.TrimSpace(req.Goal) == "" {
		s.writeError(w, http.StatusBadRequest, "goal is required")
		return
	}

	baseline, err := loadRepoBaseline(req.RepoRoot)
	if err != nil {
		s.writeErrorFrom(w, http.StatusBadRequest, "", err)
		return
	}
	runner, err := s.newOrchestratorRunner(orchestrator.Config{Baseline: baseline})
	if err != nil {
		s.writeErrorFrom(w, http.StatusPreconditionFailed, "", err)
		return
	}
	plan, err := runner.Plan(r.Context(), req.Goal, req.Context)
	if err != nil {
		// Logged, not just returned.
		//
		// The client sanitises errors before display, so a planning failure
		// reaches the user as "A server error occurred" and reaches the log as a
		// bare "502" on the request line. That combination makes the one thing
		// worth knowing — WHY the plan was rejected — unavailable from either
		// end, and a plan can be refused for half a dozen specific, actionable
		// reasons: a task with no criteria, two tasks claiming one file, a
		// contract naming a type nobody builds.
		log.Printf("ORCHESTRATOR_PLAN_FAILED | goal=%q err=%v", firstN(req.Goal, 80), err)
		// The architect is a remote paid service and the local stack is a box
		// that might be off. Both produce actionable messages; pass them
		// through rather than flattening to "internal error".
		s.writeErrorFrom(w, http.StatusBadGateway, "", err)
		return
	}
	// Check the criteria against the REQUEST before the engineer reads them.
	//
	// ReviewCoverage existed, fully written, with zero callers — the third
	// feature found this way today. It is the only thing in the system that asks
	// "would meeting every one of these criteria actually deliver what was
	// asked?", and it is aimed at the defect that keeps costing runs: criteria
	// that are thin (two tasks with one criterion each) or unobservable ("the
	// limiter does not grow indefinitely", which describes a private map and
	// drove the blind test into a reflection panic).
	//
	// Advisory, and shown at the review gate. It never edits the plan: the
	// failure being guarded against is one author writing both the
	// specification and the checks on it, and letting the system silently
	// rewrite its own criteria would close that loop one layer further out.
	//
	// Failure here is not failure of the request. A coverage review that cannot
	// be produced leaves the plan exactly as it was, because a missing opinion
	// about the criteria says nothing about the criteria.
	if report, cerr := runner.ReviewCoverage(r.Context(), req.Goal, plan); cerr == nil {
		for _, g := range report.Gaps {
			plan.Warnings = append(plan.Warnings,
				fmt.Sprintf("nothing checks: %s — %s", g.Requested, g.Why))
		}
	} else {
		log.Printf("ORCHESTRATOR_COVERAGE_SKIPPED | %v", cerr)
	}

	// A list field is always a list, on every path out of this process — not
	// only the ones that happen to go through the run store. The plan reaches
	// the review UI directly from here.
	orchestrator.EnsureLists(&plan)
	s.writeJSON(w, http.StatusOK, plan)
}

type refineRequest struct {
	Plan     orchestrator.Plan `json:"plan"`
	Feedback string            `json:"feedback"`
}

// handleOrchestratorRefine revises a plan against the engineer's feedback.
//
// The cheapest steering point available: one architect call versus a wasted
// multi-minute run.
func (s *Server) handleOrchestratorRefine(w http.ResponseWriter, r *http.Request) {
	var req refineRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if strings.TrimSpace(req.Feedback) == "" {
		s.writeError(w, http.StatusBadRequest, "feedback is required")
		return
	}
	runner, err := s.newOrchestratorRunner(orchestrator.Config{})
	if err != nil {
		s.writeErrorFrom(w, http.StatusPreconditionFailed, "", err)
		return
	}
	revised, err := runner.Refine(r.Context(), req.Plan, req.Feedback)
	if err != nil {
		s.writeErrorFrom(w, http.StatusBadGateway, "", err)
		return
	}
	s.writeJSON(w, http.StatusOK, revised)
}

type runRequest struct {
	Goal    string `json:"goal"`
	Context string `json:"context,omitempty"`
	// Plan, when present, is executed verbatim and the architect is skipped.
	// This is how an edited plan reaches the stack unchanged — re-planning from
	// the goal would silently discard the engineer's edits.
	Plan        *orchestrator.Plan `json:"plan,omitempty"`
	MaxAttempts int                `json:"max_attempts,omitempty"`
	SkipBreaker bool               `json:"skip_breaker,omitempty"`
}

// handleOrchestratorRun streams a full run as Server-Sent Events.
//
// Streaming is not a nicety here. A run is minutes long and the interesting
// information — which criterion just failed, what the breaker found — arrives
// throughout. Returning only the final blob would make the UI a spinner over a
// process the user has every reason to want to watch and abort.
func (s *Server) handleOrchestratorRun(w http.ResponseWriter, r *http.Request) {
	var req runRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	// P0-80: PLAN REVIEW IS A PROPERTY OF THE SYSTEM, NOT OF ONE ENDPOINT.
	//
	// This handler used to accept {"goal":"..."} with no plan and call
	// runner.Run, which plans AND executes in a single request. Nothing human
	// saw the plan in between. Its sibling three files over, handleStartBuild,
	// already refused exactly that with the message repeated below — so the
	// product had two doors onto the same runner, one of which required review
	// and one of which did not, and which door you got depended on which client
	// function you happened to call. The desktop's runGoal() has zero callers
	// today, which changed nothing: the route was registered and served.
	//
	// A review gate that one endpoint enforces is not a gate, it is a habit of
	// that endpoint. So the refusal moves into both, word for word, and this
	// endpoint keeps only the job it is actually good at: streaming the
	// execution of a plan a human already read.
	//
	// The message is identical to handleStartBuild's on purpose. Two different
	// wordings for one rule is how a caller learns to treat them as two rules.
	if req.Plan == nil {
		s.writeError(w, http.StatusBadRequest, planRequiredForExecution)
		return
	}

	runner, err := s.newOrchestratorRunner(orchestrator.Config{
		MaxAttempts: req.MaxAttempts,
		SkipBreaker: req.SkipBreaker,
	})
	if err != nil {
		s.writeErrorFrom(w, http.StatusPreconditionFailed, "", err)
		return
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		s.writeError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	beginSSEStream(w, "orchestrator")

	// A single coder pass can run for minutes with nothing to report, which is
	// longer than SSEWriteWindow. Without a heartbeat the write deadline
	// expires mid-run and the stream is truncated while the work is still
	// going — so the run silently "fails" on a healthy rig. The ticker keeps
	// the connection alive and rearms the deadline; the mutex exists because
	// it writes from a different goroutine than the event callback.
	var writeMu sync.Mutex
	send := func(kind string, payload any) {
		data, err := json.Marshal(payload)
		if err != nil {
			return
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		extendSSEDeadline(w)
		_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", kind, data)
		flusher.Flush()
	}

	ctx, cancelHeartbeat := context.WithCancel(r.Context())
	// Cancel AND wait. net/http invalidates the ResponseWriter the moment the
	// handler returns, so signalling the heartbeat without joining it leaves a
	// goroutine that can write to a dead writer — an intermittent panic under
	// exactly the conditions that make it hardest to reproduce.
	heartbeatDone := make(chan struct{})
	defer func() {
		cancelHeartbeat()
		<-heartbeatDone
	}()
	go func() {
		defer close(heartbeatDone)
		ticker := time.NewTicker(SSEWriteWindow / 3)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				writeMu.Lock()
				extendSSEDeadline(w)
				// A comment line is a valid SSE keepalive and is ignored by
				// EventSource, so it cannot be mistaken for a progress event.
				_, _ = fmt.Fprint(w, ": keepalive\n\n")
				flusher.Flush()
				writeMu.Unlock()
			}
		}
	}()

	runner.OnEvent = func(e orchestrator.Event) { send("progress", e) }
	// Ship each task's code the moment it is done. A dropped stream then costs
	// only the task in flight, not everything finished so far.
	runner.OnTaskResult = func(tr orchestrator.TaskResult) { send("task_result", tr) }

	// Validate the reviewed plan before spending stack time on it. A plan
	// hand-edited into an unverifiable state (a task with its criteria
	// deleted) must be refused, not run — running it would produce output
	// that nothing graded.
	if err := orchestrator.ValidatePlan(*req.Plan); err != nil {
		send("error", map[string]string{"error": err.Error()})
		return
	}
	// RunPlan, and only RunPlan. runner.Run — plan then execute, one call, no
	// human — is deliberately not reachable from any HTTP handler. Restoring a
	// branch to it here restores P0-80.
	result := runner.RunPlan(ctx, *req.Plan, req.Context)
	send("result", result)
	send("done", map[string]bool{"verified": result.Verified()})
}

// architectFromEnv reads the cloud architect configuration.
//
//	RIGRUN_ARCHITECT_URL    default https://openrouter.ai/api
//	RIGRUN_ARCHITECT_MODEL  e.g. deepseek/deepseek-chat
//	RIGRUN_ARCHITECT_KEY    falls back to RIGRUN_OPENROUTER_KEY, then
//	                        OPENROUTER_API_KEY
//
// The fallback chain exists so one key serves both the architect and the
// existing cloud-chat path. RIGRUN_OPENROUTER_KEY is what the rest of the
// server already reads; requiring a second copy of the same secret invites
// them to drift.
//
// No default model. Which model architects is a cost decision measured in real
// money, and picking one on the user's behalf spends it without being asked.
func architectFromEnv() orchestrator.Endpoint {
	url := strings.TrimSpace(os.Getenv("RIGRUN_ARCHITECT_URL"))
	if url == "" {
		url = "https://openrouter.ai/api"
	}
	key := firstNonEmptyEnv("RIGRUN_ARCHITECT_KEY", "RIGRUN_OPENROUTER_KEY", "OPENROUTER_API_KEY")
	return orchestrator.Endpoint{
		BaseURL: url,
		Model:   strings.TrimSpace(os.Getenv("RIGRUN_ARCHITECT_MODEL")),
		APIKey:  key,
		Referer: "https://rigrun.local",
		Title:   "RigRun Orchestrator",
	}
}

// firstNonEmptyEnv returns the first of names that is set and non-blank.
func firstNonEmptyEnv(names ...string) string {
	for _, n := range names {
		if v := strings.TrimSpace(os.Getenv(n)); v != "" {
			return v
		}
	}
	return ""
}

// SetArchitect configures the cloud architect at runtime, so a key entered in
// Settings takes effect without a restart.
func (s *Server) SetArchitect(ep orchestrator.Endpoint) { s.architect = ep }

// SetRoleRegistry replaces the local stack configuration at runtime.
func (s *Server) SetRoleRegistry(reg *backend.RoleRegistry) { s.roles = reg }

// roleRegistry returns the configured local stack.
func (s *Server) roleRegistry() *backend.RoleRegistry {
	if s.roles != nil {
		return s.roles
	}
	return backend.NewRoleRegistry()
}

// architectEndpoint returns the cloud architect configuration.
func (s *Server) architectEndpoint() orchestrator.Endpoint {
	return s.architect
}

func (s *Server) checkOrchestratorAirGap() error {
	if !s.GetParanoidMode() && !offline.IsOfflineMode() {
		return nil
	}
	arch := s.architectEndpoint()
	if strings.TrimSpace(arch.Model) != "" || strings.TrimSpace(arch.BaseURL) != "" {
		u := orchestrator.NormalizeBaseURL(arch.BaseURL) + "/v1/chat/completions"
		if err := offline.ValidateURLForOfflineMode(u); err != nil {
			return fmt.Errorf("Air-gapped is on, and the architect is set to a cloud service. Choose a model on this PC for it, or turn Air-gapped off.")
		}
	}
	for _, ep := range s.roleRegistry().List() {
		u := orchestrator.NormalizeBaseURL(ep.BaseURL) + "/v1/chat/completions"
		if err := offline.ValidateURLForOfflineMode(u); err != nil {
			return fmt.Errorf("Air-gapped is on, and the %s is set to a cloud service. Choose a model on this PC for it, or turn Air-gapped off.", ep.Role)
		}
	}
	return nil
}

// newOrchestratorRunner builds a runner from server configuration, overlaying
// per-request options.
func (s *Server) newOrchestratorRunner(cfg orchestrator.Config) (*orchestrator.Runner, error) {
	cfg.Architect = s.architectEndpoint()
	cfg.Roles = s.roleRegistry()
	if cfg.Architect.Model == "" {
		return nil, fmt.Errorf("no architect model configured; set an OpenRouter key and architect model in Settings")
	}
	if err := s.checkOrchestratorAirGap(); err != nil {
		return nil, err
	}
	// How many implementations to sample per task before choosing one, and how
	// many independent tasks may run at once. Both are deployment facts — they
	// depend on how many sequences the card serves and how much a run is worth
	// — so they come from the environment rather than being compiled in.
	if cfg.Candidates == 0 {
		cfg.Candidates = envInt("RIGRUN_ORCH_CANDIDATES", 1)
	}
	if cfg.WaveWidth == 0 {
		cfg.WaveWidth = envInt("RIGRUN_ORCH_WAVE_WIDTH", 0)
	}

	// 40 minutes, because the output ceilings are now sized to the models'
	// windows rather than to a guess.
	//
	// 12 minutes was tuned when the coder ceiling was 48k. Raising it to 200k
	// without moving this turned the timeout into the binding constraint:
	// measured on a live run, a parser on its third attempt — carrying the
	// architect's escalation advice, so a large prompt — was cut off mid-stream
	// at 12 minutes, and the task took two dependents down with it.
	//
	// A ceiling the request cannot physically reach is not breathing room. This
	// is still a bound rather than none: a model that has generated nothing
	// useful in forty minutes is not about to.
	return orchestrator.NewRunner(orchestrator.NewClient(40*time.Minute), cfg)
}

// envInt reads a positive integer setting, falling back when unset or unusable.
//
// Silently ignoring a malformed value would be worse than the fallback: a typo
// in RIGRUN_ORCH_CANDIDATES should not quietly halve a run's thoroughness, so
// it is logged where an operator will see it.
func envInt(name string, fallback int) int {
	raw := strings.TrimSpace(os.Getenv(name))
	if raw == "" {
		return fallback
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 0 {
		log.Printf("ORCHESTRATOR_CONFIG | %s=%q is not a non-negative integer; using %d", name, raw, fallback)
		return fallback
	}
	return n
}

// REPOSITORY CONFINEMENT (P0-79)

// RepoRootsEnv names the directories a build may read, separated by the
// platform's path-list separator. When set it is authoritative: a repo_root
// outside every entry is refused, and nothing else is consulted.
//
// Unset is the common case and is NOT "anything goes" -- see authorizeRepoRoot.
const RepoRootsEnv = "RIGRUN_ORCH_REPO_ROOTS"

// credentialDirNames are directories whose entire purpose is to hold secrets.
// A build never legitimately roots at one, and the contents of one are exactly
// what must not be uploaded to an architect model.
var credentialDirNames = map[string]bool{
	".rigrun": true, ".ssh": true, ".aws": true, ".gnupg": true, ".gpg": true,
	".kube": true, ".docker": true, ".azure": true, ".config": true,
	".password-store": true, ".netrc": true,
}

// authorizeRepoRoot decides whether a build may read a directory.
//
// P0-79: repo_root was an unrestricted absolute path. The only validation was
// "absolute" and "contains at least one readable text file"; LoadBaseline then
// walked it with a skip-list of BUILD directories -- node_modules, dist, .git
// -- which is a performance filter, not a boundary. The result went to
// RIGRUN_ARCHITECT_URL, which DEFAULTS TO https://openrouter.ai/api, and the
// composer offers it as a free-text "Existing project path (optional)" box
// with no warning that the directory's contents leave the machine. Pointing it
// at ~/.rigrun would have read config.toml and uploaded it.
//
// Two rules, in order:
//
//  1. If the operator declared RIGRUN_ORCH_REPO_ROOTS, the root must be inside
//     one of them. That is a real allowlist and it wins outright.
//
//  2. Otherwise, refuse the directories that are never a project and always a
//     disclosure: a credential store, anything inside one, and any ancestor of
//     one -- which is what rules out the home directory and the filesystem
//     root, since "upload my entire home directory to OpenRouter" is not a
//     thing a user means when they type a project path.
//
// Rule 2 is deliberately not the whole answer. What a build reads is
// ultimately the user's choice, and confining it to a fixed list would break
// the feature for everyone whose code lives somewhere unguessable. What it
// does buy is that the paths whose contents are unambiguously secrets cannot
// be reached by a typo, a stale record, or a request the desktop never sent.
func authorizeRepoRoot(root string) error {
	root = strings.TrimSpace(root)
	if root == "" {
		return nil // greenfield: nothing is read
	}
	if !filepath.IsAbs(root) {
		return fmt.Errorf("repo_root must be an absolute path; got %q", root)
	}

	// Resolve symlinks (and Windows 8.3 short paths) before deciding, walking
	// up to the deepest existing ancestor when root itself does not exist yet
	// so a child under an allowlisted root resolves to the same canonical prefix.
	resolved := resolveSymlinksDeepest(root)

	if allowed := strings.TrimSpace(os.Getenv(RepoRootsEnv)); allowed != "" {
		for _, entry := range filepath.SplitList(allowed) {
			entry = strings.TrimSpace(entry)
			if entry == "" {
				continue
			}
			base := resolveSymlinksDeepest(entry)
			if pathWithin(resolved, base) {
				return nil
			}
		}
		return fmt.Errorf("this build may only read directories under %s (%s); %q is outside it",
			RepoRootsEnv, allowed, root)
	}

	// The root itself, or any directory above it, being a credential store.
	for dir := resolved; ; {
		if credentialDirNames[strings.ToLower(filepath.Base(dir))] {
			return fmt.Errorf("%q is inside %s, which holds credentials rather than source; "+
				"a build reads the whole directory and sends it to the architect model, "+
				"so this is refused", root, filepath.Base(dir))
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}

	// Any directory that CONTAINS a credential store: the home directory and
	// the filesystem root reach ~/.rigrun and ~/.ssh by walking down.
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		homeClean := resolveSymlinksDeepest(home)
		if pathWithin(homeClean, resolved) {
			return fmt.Errorf("%q contains your home directory, so a build rooted there would read "+
				"your credentials and configuration and send them to the architect model; "+
				"point it at the project itself, or set %s", root, RepoRootsEnv)
		}
	}

	return nil
}

// resolveSymlinksDeepest resolves symlinks and Windows 8.3 short names on p.
// When p does not exist yet, it resolves the deepest existing ancestor and
// re-attaches the non-existent tail so lexical containment against an existing
// allowlisted root compares canonical paths on macOS (/var -> /private/var)
// and Windows (8.3 short profile names vs long names).
func resolveSymlinksDeepest(p string) string {
	clean := filepath.Clean(p)
	if real, err := filepath.EvalSymlinks(clean); err == nil {
		return real
	}
	var tail []string
	cur := clean
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return clean
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
		if real, err := filepath.EvalSymlinks(cur); err == nil {
			parts := make([]string, 0, 1+len(tail))
			parts = append(parts, real)
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			return filepath.Join(parts...)
		}
	}
}

// pathWithin reports whether child is base or lives underneath it.
//
// Via filepath.Rel rather than string prefixes, because "/home/jesse-notes"
// has "/home/jesse" as a string prefix and is not inside it.
func pathWithin(child, base string) bool {
	rel, err := filepath.Rel(base, child)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	return !strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel)
}

// loadRepoBaseline reads an existing project, or returns nil for a greenfield
// build.
//
// Errors are returned rather than swallowed. A mistyped path that silently
// produced a greenfield plan would be the worst outcome available: the user
// asked to change their project, the run instead invents a new one, and nothing
// in the result says which of the two happened.
func loadRepoBaseline(root string) (*orchestrator.Baseline, error) {
	root = strings.TrimSpace(root)
	if root == "" {
		return nil, nil
	}
	if !filepath.IsAbs(root) {
		// Relative to what? The server's working directory is an implementation
		// detail the caller cannot see, so resolving one there would open a
		// directory nobody named.
		return nil, fmt.Errorf("repo_root must be an absolute path; got %q", root)
	}
	// P0-79: the confinement check lives HERE as well as in handleStartBuild,
	// because this is the function that actually opens the directory. The
	// second caller is stageRepoBaseline, which re-reads the root recorded on
	// a stored build -- including builds recorded before the gate existed.
	if err := authorizeRepoRoot(root); err != nil {
		return nil, err
	}
	b, err := orchestrator.LoadBaseline(root, orchestrator.DefaultBaselineLimits())
	if err != nil {
		return nil, fmt.Errorf("read repository: %w", err)
	}
	if len(b.Files) == 0 {
		return nil, fmt.Errorf("%s holds no readable text files", root)
	}
	log.Printf("ORCHESTRATOR_BASELINE | root=%q files=%d omitted=%d truncated=%v",
		b.Root, len(b.Files), len(b.Omitted), b.Truncated)
	return b, nil
}

// stageRepoBaseline writes a build's originating repository into dir and
// returns the module it declares.
//
// Empty root means a greenfield build: nothing to stage, and the generated
// module applies. A root that no longer reads is an error rather than a silent
// fallback — testing a repository build against an empty directory produces a
// confident, wrong answer, and "the repository moved" is something the user can
// act on.
func stageRepoBaseline(root, dir string) (string, error) {
	if strings.TrimSpace(root) == "" {
		return "", nil
	}
	base, err := loadRepoBaseline(root)
	if err != nil {
		return "", fmt.Errorf("this build changed %s, which could not be read now: %w", root, err)
	}
	if _, err := orchestrator.Materialize(&orchestrator.StoredRun{
		Results: []orchestrator.TaskResult{{
			Task:  orchestrator.Task{ID: "repository"},
			Files: base.Files,
		}},
	}, dir); err != nil {
		return "", fmt.Errorf("stage repository: %w", err)
	}
	return orchestrator.ModuleOf(base.Files), nil
}

// firstN truncates a string for logging.
func firstN(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

// stackRequest configures the agentic stack at runtime.
//
// Every field is optional. An omitted role keeps whatever it had, so a user who
// only wants a stronger architect does not have to restate the local three.
type stackRequest struct {
	Roles map[string]struct {
		BaseURL string `json:"base_url"`
		Model   string `json:"model"`
	} `json:"roles,omitempty"`
	Architect *struct {
		BaseURL string `json:"base_url"`
		Model   string `json:"model"`
		APIKey  string `json:"api_key,omitempty"`
	} `json:"architect,omitempty"`
}

// handleSetOrchestratorStack writes the stack configuration.
//
// The two setters this calls — SetRoleRegistry and SetArchitect — existed, fully
// written, with ZERO callers anywhere in the codebase. So the desktop app could
// display the stack and never configure it: a fresh install answered "no roles
// configured, set RIGRUN_ROLE_CODER_URL" and offered no way to do so, which made
// the entire agentic feature unreachable for anyone who had not exported four
// environment variables before launching.
func (s *Server) handleSetOrchestratorStack(w http.ResponseWriter, r *http.Request) {
	var req stackRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}

	if len(req.Roles) > 0 {
		// Start from what is configured now, so a partial update is partial.
		reg := backend.NewRoleRegistry()
		for _, existing := range s.roleRegistry().List() {
			_ = reg.Set(existing.Role, existing.BaseURL, existing.Model)
		}
		for name, ep := range req.Roles {
			role := backend.Role(strings.ToLower(strings.TrimSpace(name)))
			if !backend.IsKnownRole(role) {
				s.writeError(w, http.StatusBadRequest, httputil.Messagef("unknown role %q", name))
				return
			}
			if err := reg.Set(role, ep.BaseURL, ep.Model); err != nil {
				s.writeErrorFrom(w, http.StatusBadRequest, httputil.Messagef("%s", role), err)
				return
			}
		}
		s.SetRoleRegistry(reg)
	}

	if req.Architect != nil {
		ep := s.architectEndpoint()
		if v := strings.TrimSpace(req.Architect.BaseURL); v != "" {
			ep.BaseURL = v
		}
		if v := strings.TrimSpace(req.Architect.Model); v != "" {
			ep.Model = v
		}
		if v := strings.TrimSpace(req.Architect.APIKey); v != "" {
			ep.APIKey = v
		}
		s.SetArchitect(ep)
	}

	// Persist, so this configuration is still here after a restart. A failure to
	// write is logged and not fatal: the stack is live in this process either
	// way, and refusing the request would make a disk problem look like a
	// rejected configuration.
	roles := map[string]orchestrator.Endpoint{}
	for _, e := range s.roleRegistry().List() {
		roles[string(e.Role)] = orchestrator.Endpoint{BaseURL: e.BaseURL, Model: e.Model}
	}
	var arch *orchestrator.Endpoint
	if ep := s.architectEndpoint(); ep.Model != "" {
		arch = &ep
	}
	if keyStored, err := saveStack(roles, arch); err != nil {
		log.Printf("ORCHESTRATOR_STACK_SAVE_FAILED | err=%v", err)
	} else if arch != nil && arch.APIKey != "" && !keyStored {
		log.Printf("ORCHESTRATOR_STACK_SAVED | api key NOT persisted: encryption unavailable on this machine, it will need re-entering after a restart")
	}

	s.handleOrchestratorStack(w, r)
}

// handleOrchestratorReadiness reports which gates this machine can actually run.
//
// Separate from the stack endpoint because they answer different questions.
// The stack says whether the MODELS are reachable; this says whether the
// machine can CHECK what those models produce. A user can have four healthy
// endpoints and still get green badges over code that was never compiled,
// tested, or checked against their request — which is exactly what happened on
// this machine with Python, and with the race detector, and with TypeScript.
//
// Takes an optional ?repo= so TypeScript can be answered honestly: type-checking
// needs the project's own dependencies, and claiming the gate is available
// without knowing the project would promise a check that cannot run.
func (s *Server) handleOrchestratorReadiness(w http.ResponseWriter, r *http.Request) {
	repo := strings.TrimSpace(r.URL.Query().Get("repo"))
	// The chat backend is asked about too: a user whose first message fails
	// needs that named here, not discovered by sending one.
	chatBase := strings.TrimSpace(os.Getenv("RIGRUN_BACKEND_URL"))
	s.writeJSON(w, http.StatusOK, orchestrator.CheckReadinessWith(repo, chatBase))
}

// handleOrchestratorDiscover finds model servers already running.
//
// Setting the stack up by hand is eleven fields — four roles times a URL and a
// model name, plus three for the architect — and a mistyped port does not
// announce itself: the run simply says "unreachable", which a new user cannot
// tell apart from a server that is not started. Asking the machine is faster and
// cannot typo.
//
// Any hosts already configured are re-scanned alongside this machine, because
// the rig is often not the laptop: the models answer on a Tailscale address, and
// scanning localhost forever will not find them.
//
// P0-135: every model this returns has ANSWERED. It used to return whatever
// GET /v1/models listed, on a 1.5s budget — which offered three models the
// reference proxy cannot serve and read a slow, broken endpoint as an absent
// one. DiscoverModels is now a projection of internal/discovery, which is why
// the budget below is the gate's and not a list-a-port-and-move-on 20s.
func (s *Server) handleOrchestratorDiscover(w http.ResponseWriter, r *http.Request) {
	// Deduplicated: four roles usually share two or three servers, and scanning
	// the same host four times is slower and reads as confusion in the report.
	seen := map[string]bool{}
	var hosts []string
	for _, e := range s.roleRegistry().List() {
		if e.BaseURL != "" && !seen[e.BaseURL] {
			seen[e.BaseURL] = true
			hosts = append(hosts, e.BaseURL)
		}
	}
	if extra := strings.TrimSpace(r.URL.Query().Get("host")); extra != "" {
		hosts = append(hosts, extra)
	}

	// 90s, matching the gate: this waits for completions now, and a cold 30B
	// model takes appreciably longer to answer than to list itself. Cutting it
	// short reports a working model as dead, which is the exact failure the
	// discovery design was written about.
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()

	found := orchestrator.DiscoverModels(ctx, hosts)
	s.writeJSON(w, http.StatusOK, map[string]any{
		"found":    found,
		"assign":   orchestrator.AssignRoles(found),
		"searched": append([]string{"this machine"}, hosts...),
	})
}

// handleOrchestratorAgenticGate answers ONE question: can agentic build run.
//
// INFERENCE-DISCOVERY-DESIGN.md §4. Agentic build needs three DISTINCT models
// and never said so, so a user with one local model met it as a checkbox that
// turned on and mysteriously did not work. Worse, the machine the feature was
// built for has three models serving on its own tailnet and the product had no
// path to them.
//
// Deliberately separate from /discover and /stack, because it answers a
// different question from either:
//
//	/discover  what is out there            (a claim — /v1/models)
//	/stack     are the configured roles configured and listed
//	/gate      can the FEATURE run          (a conclusion, from round-trips)
//
// The difference is not academic. Both of the others stop at GET /v1/models,
// and a model list is not a capability: :8090 on the reference machine
// advertises three models, one of them twice, and answers 502 for every one.
// This endpoint asks each advertised model to actually say something before it
// counts, which is why it is slower and why it is not called on every render.
func (s *Server) handleOrchestratorAgenticGate(w http.ResponseWriter, r *http.Request) {
	// P0-1047 -- answer the free question before spending 90 seconds on the
	// expensive one.
	//
	// `s.architectEndpoint()` reads this process's own in-memory configuration:
	// no I/O, no third party, no wait. A missing architect blocks this gate
	// whatever the model sweep finds, so when it is missing the verdict is
	// already determined before a single probe is issued -- and the sweep below
	// budgets 90 seconds, which is longer than a user holds a dropdown menu
	// open. The refusal that verdict produces names the capability and the
	// exact three-level destination; it was arriving long after the menu that
	// asked for it had closed.
	//
	// `fast=1` is what asks for the short circuit, and only the composer's ＋
	// menu sends it. Settings → Agentic renders the whole dependency list and
	// a user on that screen is owed the model probe even when the architect is
	// already the blocker, so that surface asks the full question and waits.
	arch := s.architectEndpoint()
	var blockedReason string
	if err := s.checkOrchestratorAirGap(); err != nil {
		blockedReason = err.Error()
	}
	if r.URL.Query().Get("fast") == "1" && (strings.TrimSpace(arch.Model) == "" || blockedReason != "") {
		s.writeJSON(w, http.StatusOK, orchestrator.EvaluateAgenticGateArchitectOnly(
			s.cloudPosture(),
			orchestrator.ArchitectPosture{
				Determined:    true,
				Model:         strings.TrimSpace(arch.Model),
				BaseURL:       strings.TrimSpace(arch.BaseURL),
				BlockedReason: blockedReason,
			},
			time.Now().UTC()))
		return
	}

	seen := map[string]bool{}
	var hosts []string
	for _, e := range s.roleRegistry().List() {
		// NormalizeBaseURL, because a user pastes the URL their provider
		// documents and every one of those ends in /v1. Probed unchanged that
		// asks for /v1/v1/models, which answers 404, and the gate would report
		// a healthy rig as reachable-but-not-serving.
		base := orchestrator.NormalizeBaseURL(e.BaseURL)
		if base != "" && !seen[base] {
			seen[base] = true
			hosts = append(hosts, base)
		}
	}
	if extra := strings.TrimSpace(r.URL.Query().Get("host")); extra != "" {
		hosts = append(hosts, orchestrator.NormalizeBaseURL(extra))
	}

	// Longer than a list-and-move-on probe on purpose: this one waits for
	// completions, and a cold 30B model takes appreciably longer to answer than
	// to list itself. Cutting it short would report a working model as dead,
	// which is the precise failure this design document was written about.
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()

	// ONE probe, and it is discovery's. This endpoint counts what that probe
	// proved; it does not go and find out for itself. Two implementations of
	// "is this model alive" is how the settings page and the gate come to
	// disagree, which is the shape of the failure the whole wave is about.
	//
	// Configured endpoints are passed as Configured, not as hosts to sweep,
	// because a sweep takes the HOST out of a URL and then tries a canned list
	// of ports — so a model server on :9001 that the user has already wired
	// every role to would be invisible. discovery.SweepConfigured asks those
	// exact addresses and always returns a result for each, refusals included:
	// a user who configured an address is owed an answer about it.
	//
	// Tailscale is OFF unless asked for (§9 decision 1). It probes machines the
	// user owns, and that is a sentence the UI says before this runs, never an
	// assumption made here.
	results, skipped := discovery.Sweep(ctx, discovery.SweepOptions{
		Local:      true,
		Tailscale:  r.URL.Query().Get("tailscale") == "1",
		Configured: hosts,
	})
	for _, sk := range skipped {
		// Logged rather than dropped: a source that was not swept is the
		// difference between "there is nothing out there" and "we did not
		// look", and on the reference machine the second was true of 96 GB.
		log.Printf("AGENTIC_GATE_SOURCE_SKIPPED | source=%s reason=%s", sk.Source, sk.Reason)
	}

	// FINISH.md P0-407. The architect is the OTHER dependency of this feature
	// and this gate never asked about it, so it returned `ready:true` and the
	// next click returned 412 from `newOrchestratorRunner` -- the only place
	// that refuses, and the reason every one of the six runner-constructing
	// handlers does.
	//
	// `Determined: true` is a claim, and it is one this process is entitled to
	// make: `s.architectEndpoint()` reads this server's own in-memory
	// configuration, so there is no I/O to fail and no third party to be
	// unreachable. If that ever stops being true -- an architect resolved from
	// a remote secret store, say -- this is the line that must start reporting
	// false, and `EvaluateAgenticGate` will then answer UNKNOWN rather than
	// guess.
	gate := orchestrator.EvaluateAgenticGate(
		orchestrator.ModelsFromProbeResults(results),
		s.cloudPosture(),
		orchestrator.ArchitectPosture{
			Determined:    true,
			Model:         strings.TrimSpace(arch.Model),
			BaseURL:       strings.TrimSpace(arch.BaseURL),
			BlockedReason: blockedReason,
		},
		time.Now().UTC())
	s.writeJSON(w, http.StatusOK, gate)
}

// cloudPosture reports what the machine may do with cloud models.
//
// Two separate facts. A key being present is NOT permission to use it for build
// roles: P0-105 was a quality slider that silently switched Cloud on, and
// inferring consent from a stored credential is the same mistake with a longer
// fuse — the architect key exists for the architect, and spending it on three
// build roles ships the user's code to a third party they never named.
//
// RIGRUN_CLOUD_BUILD_ROLES is the explicit opt-in, and it is the ONLY thing
// that turns cloud models into gate-eligible models.
func (s *Server) cloudPosture() orchestrator.CloudPosture {
	key := s.architectEndpoint().APIKey
	if key == "" {
		key = firstNonEmptyEnv("RIGRUN_ARCHITECT_KEY", "RIGRUN_OPENROUTER_KEY", "OPENROUTER_API_KEY")
	}
	enabled := strings.TrimSpace(os.Getenv("RIGRUN_CLOUD_BUILD_ROLES"))
	return orchestrator.CloudPosture{
		KeyConfigured: strings.TrimSpace(key) != "",
		RolesEnabled:  enabled == "1" || strings.EqualFold(enabled, "true"),
	}
}
