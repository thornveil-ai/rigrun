// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// Run the frontend QA pass from the app, rather than from a terminal.
//
// The pass itself already worked and nobody could reach it: `npm run qa`, in a
// checkout, with Playwright browsers installed. That is not a feature a user
// has, it is a feature a maintainer has — and the most valuable thing built all
// day was invisible unless you knew the script name.
//
// It is deliberately shaped like a build: start it, get an id, watch it, read
// the result. A QA pass takes minutes, so anything that blocks a request or a
// window is the wrong shape, and the app already knows how to display a
// long-running job.
//
// The commands are an allowlist, not a shell. This runs npm scripts in a
// directory the user named, and handing that a command line would turn a text
// box into remote execution.

// QAPhase is one step of the pass, and what it produced.
type QAPhase struct {
	Name string `json:"name"`
	// What a person would say this step does, since "qa:capture" means nothing
	// to somebody who did not write it.
	Explains string    `json:"explains"`
	Started  time.Time `json:"started"`
	Ended    time.Time `json:"ended"`
	OK       bool      `json:"ok"`
	Done     bool      `json:"done"`
	// Output is trimmed: the interesting part of a Playwright run is the last
	// few lines, and the rest is progress dots.
	Output string `json:"output,omitempty"`
}

// QARun is one pass over the interface.
type QARun struct {
	ID       string    `json:"id"`
	RepoRoot string    `json:"repo_root"`
	State    string    `json:"state"` // running | completed | failed | cancelled
	Started  time.Time `json:"started"`
	Ended    time.Time `json:"ended"`
	Phases   []QAPhase `json:"phases"`
	// Report is the finished markdown, once there is one.
	Report string `json:"report,omitempty"`
	// Skipped says why nothing ran, when nothing did. Never confused with a
	// pass that ran and found nothing.
	Skipped string `json:"skipped,omitempty"`
}

type qaStore struct {
	mu   sync.RWMutex
	runs map[string]*QARun
}

func newQAStore() *qaStore { return &qaStore{runs: map[string]*QARun{}} }

func (s *qaStore) put(r *QARun) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.runs[r.ID] = r
}

func (s *qaStore) get(id string) (QARun, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	r, ok := s.runs[id]
	if !ok {
		return QARun{}, false
	}
	return *r, true
}

func (s *qaStore) update(id string, fn func(*QARun)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r, ok := s.runs[id]; ok {
		fn(r)
	}
}

// The pass, in order. Each step's output feeds the next.
var qaPhases = []struct {
	name     string
	script   string
	explains string
}{
	// No "npm run build" step.
	//
	// There was one, on the reasoning that QA must measure what you have now
	// rather than an old copy. The reasoning is right; the step was the wrong
	// way to get it. "npm run build" emits over out/, which is what
	// electron-builder packages and the only copy of the last shipped export on
	// disk — so running QA quietly replaced the app somebody was about to
	// package, and two people could not use the tree at once.
	//
	// Both crawls below already run "qa:build" first, into out-qa/, which is
	// QA's alone. That is what makes a pass safe to start while the desktop app
	// is running, and it is the whole reason a build can now end with one
	// (FINISH.md P4-1).
	{
		name:   "capture",
		script: "qa:capture",
		explains: "Photographs every screen in light and dark, at two widths, and measures contrast, " +
			"labels, tap targets and console errors",
	},
	{
		name:     "controls",
		script:   "qa:dead-controls",
		explains: "Clicks every control in every state and reports the ones that do nothing",
	},
	{
		name:     "review",
		script:   "qa:review",
		explains: "Your local models read the screenshots and the measurements, and write the report",
	},
}

// qaPreflight reports why a QA pass cannot run against this folder, or nil.
//
// Separate from starting one because the answer is needed in two places that
// must not disagree: the user pressing the button, and a build that has just
// finished. Two copies of "is this a web project" would drift, and the copy
// that drifted would be the one that silently decided there was nothing to
// check.
//
// Every return here is a sentence a person can act on. "QA unavailable" tells
// somebody nothing and invites them to assume the interface is fine.
func qaPreflight(repoRoot string) error {
	if strings.TrimSpace(repoRoot) == "" {
		return fmt.Errorf("a project folder is required — QA runs against a built app")
	}
	pkgPath := filepath.Join(repoRoot, "package.json")
	pkg, err := os.ReadFile(pkgPath)
	if err != nil {
		return fmt.Errorf("no package.json in %s — this does not look like a web project", repoRoot)
	}
	// The scripts have to exist. Without this check, a build in any Node
	// project at all would start a pass, npm would exit 1 on the first missing
	// script, and the record would say the QA pass FAILED — which reads as a
	// finding about the project and is a fact about this repository not having
	// a QA pass. Different problem, different fix, and only one of them is the
	// user's.
	var parsed struct {
		Scripts map[string]string `json:"scripts"`
	}
	if err := json.Unmarshal(pkg, &parsed); err != nil {
		return fmt.Errorf("package.json in %s could not be read: %v", repoRoot, err)
	}
	for _, p := range qaPhases {
		if _, ok := parsed.Scripts[p.script]; !ok {
			return fmt.Errorf("this project has no %q script, so its interface cannot be checked", p.script)
		}
	}
	if _, err := exec.LookPath("npm"); err != nil {
		return fmt.Errorf("npm is not installed, so the interface cannot be checked")
	}
	return nil
}

// newQARun creates the record without starting the work.
func newQARun(repoRoot string) *QARun {
	run := &QARun{
		ID:       fmt.Sprintf("qa_%d", time.Now().UnixNano()),
		RepoRoot: repoRoot,
		State:    "running",
		Started:  time.Now(),
	}
	for _, p := range qaPhases {
		run.Phases = append(run.Phases, QAPhase{Name: p.name, Explains: p.explains})
	}
	return run
}

func (s *Server) startQARun(repoRoot string) (*QARun, error) {
	return s.startQARunWithContext(context.Background(), repoRoot)
}

func (s *Server) startQARunWithContext(ctx context.Context, repoRoot string) (*QARun, error) {
	if err := sandbox.AuthorizeHostExecutionInContext(ctx); err != nil {
		return nil, err
	}
	if err := qaPreflight(repoRoot); err != nil {
		return nil, err
	}

	run := newQARun(repoRoot)
	s.qaRuns.put(run)

	// context.Background: the pass must outlive the request that started it,
	// exactly as a build does. Using the request context is what made closing a
	// tab kill a running job.
	go s.executeQARun(context.Background(), run.ID, repoRoot)
	return run, nil
}

func (s *Server) executeQARun(ctx context.Context, id, repoRoot string) {
	for i, phase := range qaPhases {
		s.qaRuns.update(id, func(r *QARun) { r.Phases[i].Started = time.Now() })

		// Twenty minutes per step. The capture pass drives a browser through
		// sixteen screens and the review makes sixteen vision calls to a local
		// model; a tighter limit turns a slow rig into a failed run.
		stepCtx, cancel := context.WithTimeout(ctx, 20*time.Minute)
		cmd := exec.CommandContext(stepCtx, "npm", "run", phase.script)
		cmd.Dir = repoRoot
		out, err := cmd.CombinedOutput()
		cancel()

		ok := err == nil
		s.qaRuns.update(id, func(r *QARun) {
			r.Phases[i].Ended = time.Now()
			r.Phases[i].Done = true
			r.Phases[i].OK = ok
			r.Phases[i].Output = tailLines(string(out), 25)
		})

		if !ok {
			// Stop at the first failure. Reviewing screenshots that were never
			// captured produces a confident report about nothing.
			s.qaRuns.update(id, func(r *QARun) {
				r.State = "failed"
				r.Ended = time.Now()
			})
			return
		}
	}

	report := ""
	if b, err := os.ReadFile(filepath.Join(repoRoot, "qa-reports", "frontend-qa.md")); err == nil {
		report = string(b)
	}
	s.qaRuns.update(id, func(r *QARun) {
		r.State = "completed"
		r.Ended = time.Now()
		r.Report = report
		if report == "" {
			// Every step passed and nothing was written: say so rather than
			// showing an empty page that reads like a clean bill of health.
			r.Skipped = "every step finished but no report file was produced"
		}
	})
}

// tailLines keeps the end of a command's output, where the answer is.
func tailLines(s string, n int) string {
	sc := bufio.NewScanner(strings.NewReader(s))
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	var lines []string
	for sc.Scan() {
		if t := strings.TrimRight(sc.Text(), " \t\r"); strings.TrimSpace(t) != "" {
			lines = append(lines, t)
		}
	}
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

func (s *Server) handleStartQARun(w http.ResponseWriter, r *http.Request) {
	var req struct {
		RepoRoot string `json:"repo_root"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	run, err := s.startQARunWithContext(r.Context(), strings.TrimSpace(req.RepoRoot))
	if err != nil {
		var refusal *sandbox.ExecutionRefusal
		if errors.As(err, &refusal) {
			s.writeErrorFrom(w, http.StatusForbidden, "", err)
			return
		}
		s.writeErrorFrom(w, http.StatusBadRequest, "", err)
		return
	}
	s.writeJSON(w, http.StatusAccepted, run)
}

func (s *Server) handleGetQARun(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	run, ok := s.qaRuns.get(id)
	if !ok {
		s.writeError(w, http.StatusNotFound, httputil.Messagef("no QA run with id %s", id))
		return
	}
	s.writeJSON(w, http.StatusOK, run)
}
