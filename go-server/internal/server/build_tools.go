// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/orchestrator"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// Build tools: how the chat assistant reaches into the build workspace.
//
// The build area is a workspace pinned above the conversation, and the
// conversation is how you act on it. Rather than teaching the composer to route
// certain messages somewhere else — a mode with its own rules, its own chip,
// and its own ways to disagree with itself — the ordinary assistant simply gets
// tools. "Run the tests" is then a normal turn that happens to call BuildTest,
// and the answer arrives in the transcript like any other.
//
// That also removes a whole class of bug: there is no second predicate deciding
// where a message goes, so the UI cannot promise one destination and deliver
// another.

// buildToolDeps is what every build tool needs from the server.
type buildToolDeps struct {
	store  *orchestrator.RunStore
	server *Server
}

// currentBuild resolves the build a tool call refers to.
//
// Tools take an optional build_id and otherwise act on the most recent build.
// The assistant is talking about what is on screen; making it pass an opaque id
// it would have to be told first is friction for no safety gain.
func (d buildToolDeps) currentBuild(params map[string]interface{}) (orchestrator.StoredRun, error) {
	if d.store == nil {
		return orchestrator.StoredRun{}, fmt.Errorf("builds are not available on this server")
	}
	if raw, ok := params["build_id"].(string); ok && strings.TrimSpace(raw) != "" {
		run, found := d.store.Get(strings.TrimSpace(raw))
		if !found {
			return orchestrator.StoredRun{}, fmt.Errorf("no build with id %q", raw)
		}
		return run, nil
	}
	all := d.store.List()
	if len(all) == 0 {
		return orchestrator.StoredRun{}, fmt.Errorf("there are no builds yet")
	}
	return all[0], nil
}

// ---------------------------------------------------------------------------

type buildStatusExecutor struct{ deps buildToolDeps }

func (e buildStatusExecutor) Execute(_ context.Context, params map[string]interface{}) (tools.Result, error) {
	run, err := e.deps.currentBuild(params)
	if err != nil {
		return tools.Result{Success: false, Error: err.Error()}, nil
	}

	// A compact, factual summary. The assistant does not need every attempt's
	// code to answer "how did it go" — and handing it megabytes of source on a
	// status question wastes the context it needs for the actual conversation.
	type taskView struct {
		ID       string   `json:"id"`
		Title    string   `json:"title"`
		Status   string   `json:"status"`
		Compiled *bool    `json:"compiled,omitempty"`
		Files    []string `json:"files,omitempty"`
		Error    string   `json:"error,omitempty"`
		Unmet    []string `json:"unmet_criteria,omitempty"`
	}
	view := struct {
		ID     string     `json:"build_id"`
		Goal   string     `json:"goal"`
		State  string     `json:"state"`
		Tasks  []taskView `json:"tasks"`
		Error  string     `json:"error,omitempty"`
		Tested bool       `json:"has_test_output"`
	}{ID: run.ID, Goal: run.Goal, State: string(run.State), Error: run.Error}

	view.Tested = e.deps.server != nil && e.deps.server.lookupTestReport(run.ID) != nil

	for _, r := range run.Results {
		t := taskView{ID: r.Task.ID, Title: r.Task.Title, Status: string(r.Status), Compiled: r.Compiled, Error: r.Err}
		for _, f := range r.Files {
			t.Files = append(t.Files, f.Path)
		}
		if len(r.Attempts) > 0 {
			if v := r.Attempts[len(r.Attempts)-1].Verdict; v != nil {
				for _, c := range v.Unmet() {
					t.Unmet = append(t.Unmet, c.ID+": "+c.Why)
				}
			}
		}
		view.Tasks = append(view.Tasks, t)
	}

	out, _ := json.MarshalIndent(view, "", "  ")
	return tools.Result{Success: true, Output: string(out)}, nil
}

// ---------------------------------------------------------------------------

type buildReadFileExecutor struct{ deps buildToolDeps }

func (e buildReadFileExecutor) Execute(_ context.Context, params map[string]interface{}) (tools.Result, error) {
	run, err := e.deps.currentBuild(params)
	if err != nil {
		return tools.Result{Success: false, Error: err.Error()}, nil
	}
	want, _ := params["path"].(string)
	want = strings.TrimSpace(want)

	var names []string
	for _, r := range run.Results {
		files := r.Files
		if len(files) == 0 {
			files = orchestrator.ExtractFiles(r.Task.ID, r.Final)
		}
		for _, f := range files {
			names = append(names, f.Path)
			// Suffix match so the assistant can say "store.go" without knowing
			// the full path it was written to.
			if want != "" && (f.Path == want || strings.HasSuffix(f.Path, "/"+want)) {
				return tools.Result{Success: true, Output: "// " + f.Path + "\n" + f.Content}, nil
			}
		}
	}
	if want == "" {
		return tools.Result{Success: true, Output: "Files in this build:\n" + strings.Join(names, "\n")}, nil
	}
	return tools.Result{
		Success: false,
		Error:   fmt.Sprintf("no file %q in this build. It contains: %s", want, strings.Join(names, ", ")),
	}, nil
}

// ---------------------------------------------------------------------------

type buildTestExecutor struct{ deps buildToolDeps }

func (e buildTestExecutor) Execute(ctx context.Context, params map[string]interface{}) (tools.Result, error) {
	run, err := e.deps.currentBuild(params)
	if err != nil {
		return tools.Result{Success: false, Error: err.Error()}, nil
	}
	if e.deps.server == nil {
		return tools.Result{Success: false, Error: "build execution is unavailable"}, nil
	}
	dir, err := e.deps.server.buildWorkDir(run.ID)
	if err != nil {
		return tools.Result{Success: false, Error: err.Error()}, nil
	}
	written, err := orchestrator.Materialize(&run, dir)
	if err != nil {
		return tools.Result{Success: false, Error: err.Error()}, nil
	}
	if len(written) == 0 {
		return tools.Result{Success: false, Error: "this build produced no files to run"}, nil
	}

	// Bounded independently of the chat turn: a hung toolchain must not hold a
	// conversation open, and the user can ask again.
	runCtx, cancel := context.WithTimeout(ctx, 4*time.Minute)
	defer cancel()

	report := orchestrator.RunTests(runCtx, dir, 90*time.Second)
	e.deps.server.cacheTestReport(run.ID, report)

	var b strings.Builder
	if report.Skipped != "" {
		fmt.Fprintf(&b, "Not executed: %s\n", report.Skipped)
	}
	for _, r := range report.Runs {
		fmt.Fprintf(&b, "$ %s\nexit %d%s\n%s\n\n", r.Command, r.ExitCode,
			map[bool]string{true: " (TIMED OUT)"}[r.TimedOut], r.Output)
	}
	// Success reports whether the TOOL ran, not whether the tests passed — a
	// failing test is a correct, useful result, and flagging it as a tool
	// failure would make the assistant apologise for working.
	return tools.Result{Success: true, Output: strings.TrimSpace(b.String()) + "\n\n" + report.Summary()}, nil
}

// ---------------------------------------------------------------------------

// registerBuildTools adds the build tools to the registry.
//
// Read-only tools are Safe. BuildTest EXECUTES generated code, so it is marked
// high-risk and goes through the same confirmation path as Bash rather than
// running silently because a model decided to.
func (s *Server) registerBuildTools() {
	if s.toolRegistry == nil {
		return
	}
	deps := buildToolDeps{store: s.buildStore, server: s}

	buildIDParam := tools.Parameter{
		Name:        "build_id",
		Type:        "string",
		Description: "Which build to act on. Omit to use the most recent one, which is what the user is looking at.",
		Required:    false,
	}

	s.toolRegistry.Register(&tools.Tool{
		Name:             "BuildStatus",
		ShortDescription: "Summarise the agentic build: tasks, verdicts, whether it compiled, files produced.",
		Description: "Summarise the agentic build shown above the conversation: each task's status, " +
			"whether a compiler accepted it, which acceptance criteria were not met, and the files it produced. " +
			"Use this before answering any question about the build — do not guess from the conversation.",
		Schema:     tools.Schema{Parameters: []tools.Parameter{buildIDParam}},
		RiskLevel:  tools.RiskLow,
		Permission: tools.PermissionAuto,
		Executor:   buildStatusExecutor{deps: deps},
	})

	s.toolRegistry.Register(&tools.Tool{
		Name:             "BuildReadFile",
		ShortDescription: "Read one generated file from the build, or list them all.",
		Description: "Read the full contents of a file the build generated. Omit `path` to list every file. " +
			"Read the file before commenting on its correctness.",
		Schema: tools.Schema{Parameters: []tools.Parameter{
			{
				Name:        "path",
				Type:        "string",
				Description: "File path, or just the file name. Omit to list all files in the build.",
				Required:    false,
			},
			buildIDParam,
		}},
		RiskLevel:  tools.RiskLow,
		Permission: tools.PermissionAuto,
		Executor:   buildReadFileExecutor{deps: deps},
	})

	s.toolRegistry.Register(&tools.Tool{
		Name:             "BuildTest",
		ShortDescription: "Compile and test the generated code for real, and return the compiler output.",
		Description: "Write the build's files to disk and run its real toolchain (for Go: go vet and go test). " +
			"This EXECUTES model-generated code DIRECTLY ON THIS MACHINE, as the server's own user, with no " +
			"container and no sandbox — running `go test` runs the generated tests' own code. Use it when " +
			"correctness actually matters — the compiler is ground truth and disagrees with review verdicts " +
			"more often than you would expect.",
		Schema:     tools.Schema{Parameters: []tools.Parameter{buildIDParam}},
		RiskLevel:  tools.RiskHigh,
		Permission: tools.PermissionAsk,
		Executor:   buildTestExecutor{deps: deps},
		// P0-78: the flag, not the prose. The description already said "This
		// EXECUTES model-generated code on this machine" and the flag that
		// turns that sentence into a gate was never set, so
		// tools.Executor.execute — the one function every tool call goes
		// through — skipped sandbox.AuthorizeHostExecutionInContext for this
		// tool. internal/sandbox/hostexec_gate.go states the doctrine this
		// violated: "a new tool marked RunsCodeOnHost is gated the moment it
		// is registered, with nobody having to notice." Nobody noticed.
		RunsCodeOnHost: true,
		// And what contains it: nothing. buildTestExecutor materialises the
		// files under buildWorkDir and hands them to orchestrator.RunTests,
		// which spawns `go vet` / `go test` (or npx, or python) on this host.
		Isolation: tools.IsolationNone,
	})
}
