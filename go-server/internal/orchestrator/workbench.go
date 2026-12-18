// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// The workbench: turn a finished build into something you can actually run.
//
// Every review in this system up to here is a model READING code. That is worth
// something, and it is not the same as the code working. Dogfooding proved the
// gap twice in one run: two tasks passed every criterion and the package did
// not compile, and a later build shipped an implementation whose own generated
// test failed. A compiler and a test runner find both of those in seconds and
// never flatter anyone.
//
// So the results view can materialise the files and run the project's real
// toolchain. That output — not a model's opinion — is the ground truth the
// review companion is then grounded in.

// ModulePath is the Go module path every generated project is built under.
//
// It has to be a single shared constant AND stated in the coder prompt. When
// the gate invented one privately, the model guessed import paths like
// "internal/todo" that could never resolve, every attempt failed the gate, and
// the escalation could not help because the architect did not know it either.
// A second copy of the name in the workbench would reintroduce the same class
// of bug: code that compiles in the gate and fails when actually run.
const ModulePath = "rigrun.local/app"

// ToolchainRun is the result of one command.
type ToolchainRun struct {
	Command  string        `json:"command"`
	ExitCode int           `json:"exit_code"`
	Output   string        `json:"output"`
	Duration time.Duration `json:"duration_ns"`
	// TimedOut distinguishes an infinite loop from a compile error, which
	// matters because the fixes are completely different.
	TimedOut bool `json:"timed_out"`
}

// Passed reports whether the command succeeded.
func (r ToolchainRun) Passed() bool { return r.ExitCode == 0 && !r.TimedOut }

// TestReport is everything the workbench learned by executing the build.
type TestReport struct {
	Dir       string         `json:"dir"`
	Toolchain string         `json:"toolchain"`
	Runs      []ToolchainRun `json:"runs"`
	// Skipped explains why nothing ran, when nothing ran.
	Skipped string `json:"skipped,omitempty"`
}

// Passed reports whether every command succeeded and at least one ran.
func (r TestReport) Passed() bool {
	if len(r.Runs) == 0 {
		return false
	}
	for _, run := range r.Runs {
		if !run.Passed() {
			return false
		}
	}
	return true
}

// Summary is a one-line verdict for the UI.
func (r TestReport) Summary() string {
	if r.Skipped != "" {
		return r.Skipped
	}
	for _, run := range r.Runs {
		if run.TimedOut {
			return fmt.Sprintf("%s timed out", run.Command)
		}
		if run.ExitCode != 0 {
			return fmt.Sprintf("%s failed (exit %d)", run.Command, run.ExitCode)
		}
	}
	return fmt.Sprintf("%d command%s passed", len(r.Runs), plural(len(r.Runs)))
}

func plural(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}

// SafeRelPath converts an untrusted generated path into one that is guaranteed
// to stay inside a build directory, preserving its structure.
//
// Structure has to survive: a real application is `cmd/server/main.go` and
// `internal/api/routes.go`, and flattening those to basenames both destroys the
// layout and silently collides `api/routes.go` with `web/routes.go`. So instead
// of discarding directories, each element is cleaned and any attempt to climb
// out is dropped.
//
// Returns "" when nothing usable remains.
func SafeRelPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	// Normalise separators; models emit both.
	p = strings.ReplaceAll(p, "\\", "/")
	// Strip a drive letter or leading slash so the path cannot be absolute.
	if len(p) >= 2 && p[1] == ':' {
		p = p[2:]
	}
	p = strings.TrimLeft(p, "/")

	var parts []string
	for _, seg := range strings.Split(p, "/") {
		seg = strings.TrimSpace(seg)
		switch seg {
		case "", ".":
			continue
		case "..":
			// Drop the climb rather than resolving it. Popping the previous
			// element would let "a/../../x" still escape by one level.
			continue
		}
		// Windows reserves these; a file named CON breaks the whole write.
		if isReservedName(seg) {
			seg = "_" + seg
		}
		parts = append(parts, seg)
	}
	if len(parts) == 0 {
		return ""
	}
	return path.Join(parts...)
}

var reservedNames = map[string]bool{
	"con": true, "prn": true, "aux": true, "nul": true,
	"com1": true, "com2": true, "com3": true, "com4": true,
	"lpt1": true, "lpt2": true, "lpt3": true, "lpt4": true,
}

func isReservedName(seg string) bool {
	base := strings.ToLower(seg)
	if i := strings.Index(base, "."); i > 0 {
		base = base[:i]
	}
	return reservedNames[base]
}

// Materialize writes a build's files into dir and returns the paths written.
//
// Directory structure from the model is preserved — that is what makes a real
// frontend/backend project layout possible — but every path is run through
// SafeRelPath first, so nothing can be written outside dir.
func Materialize(run *StoredRun, dir string) ([]string, error) {
	if run == nil {
		return nil, fmt.Errorf("no build")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create %s: %w", dir, err)
	}
	root, err := filepath.Abs(dir)
	if err != nil {
		return nil, fmt.Errorf("resolve %s: %w", dir, err)
	}

	var written []string
	for _, res := range run.Results {
		// Builds recorded before file extraction existed have only the raw
		// response. Parse on demand rather than treating them as empty — the
		// code is right there, and a stored build is supposed to stay usable
		// for as long as the user keeps it.
		files := res.Files
		if len(files) == 0 {
			files = ExtractFiles(res.Task.ID, res.Final)
		}
		for _, f := range files {
			rel := SafeRelPath(f.Path)
			if rel == "" {
				continue
			}
			target := filepath.Join(root, filepath.FromSlash(rel))

			// Belt and braces: confirm the resolved path is still under root
			// before writing. SafeRelPath should guarantee it; this catches any
			// future change to it that does not.
			if !strings.HasPrefix(target, root+string(os.PathSeparator)) && target != root {
				continue
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
				return written, fmt.Errorf("create dir for %s: %w", rel, err)
			}
			if err := os.WriteFile(target, []byte(f.Content), 0o600); err != nil {
				return written, fmt.Errorf("write %s: %w", rel, err)
			}
			written = append(written, rel)
		}
	}
	sort.Strings(written)
	return written, nil
}

// toolchain describes how to build and test one language.
type toolchain struct {
	name string
	// ext identifies the language by file extension.
	ext string
	// setup runs before the commands (e.g. writing go.mod).
	setup func(dir, module string) error
	// commands are run in order; the first failure stops the sequence, since
	// running tests against code that does not compile only produces noise.
	commands [][]string
}

// Only these toolchains run, and only these exact argument vectors.
//
// This is an allowlist, not a shell. Generated code is untrusted, and the point
// of running it is to check the code — not to hand it a command line.
var toolchains = []toolchain{
	{
		name: "go",
		ext:  ".go",
		setup: func(dir, module string) error {
			// Always ours, overwriting anything the model wrote. A
			// model-authored go.mod declares a different module path, and then
			// every internal import in the project resolves against a name
			// nothing else in the tree uses.
			gomod := filepath.Join(dir, "go.mod")

			// An existing go.mod is kept ONLY when it already declares the
			// module this run is building under.
			//
			// Two cases, and the same test separates them. On a greenfield run
			// the module is ours and a go.mod in the tree was written by a
			// model: it declares some other path, every internal import then
			// resolves against a name nothing else uses, and it must go. On a
			// repository run the module is the repository's own, its go.mod
			// declares exactly that, and overwriting it would throw away every
			// require directive in the project — turning "add a rate limiter"
			// into a build where none of the dependencies resolve.
			if existing, err := os.ReadFile(gomod); err == nil {
				if declaredModule(string(existing)) == module {
					return nil
				}
			}
			content := fmt.Sprintf("module %s\n\ngo 1.22\n", module)
			return os.WriteFile(gomod, []byte(content), 0o600)
		},
		commands: [][]string{
			{"go", "vet", "./..."},
			// -race is NOT listed here on purpose: it is appended below by
			// raceDetectorAvailable, which checks cgo and a C compiler first.
			// Putting it in this list unconditionally makes every Go run fail
			// with "-race requires cgo" on a box without gcc, which is this one.
			{"go", "test", "./..."},
		},
	},
	{
		name: "python",
		ext:  ".py",
		commands: [][]string{
			{"python", "-m", "compileall", "-q", "."},
			{"python", "-m", "pytest", "-q"},
		},
	},
	{
		// TypeScript, so the builder can work on a front end at all.
		//
		// Without this a .tsx file matched no toolchain and the run reported
		// "no recognised toolchain — nothing was executed": every gate absent,
		// the task judged on two model opinions, and a green badge over code
		// that may not compile. That is a worse answer than refusing the task,
		// because it looks like success.
		//
		// `tsc --noEmit` rather than a bundler: the question is whether the code
		// TYPE-CHECKS, and a bundler answers a different and slower one. It is
		// also the check that caught a duplicate aria-label attribute that would
		// otherwise have shipped.
		name: "typescript",
		ext:  ".ts",
		setup: func(dir, module string) error {
			// tsc needs a tsconfig, or it does nothing and calls it a failure.
			//
			// With no config and no file arguments, `tsc --noEmit` prints its
			// version and exits 1. The chain stops at the first failure, so the
			// test step never ran and a greenfield TypeScript task failed on a
			// missing config file rather than on its code — while the output
			// said only "Version 5.9.3", which explains nothing to anybody.
			//
			// An existing config is never touched. On a repository build it is
			// the project's own, carrying its paths, JSX mode and strictness,
			// and overwriting it would type-check something other than the
			// project the user asked about.
			cfg := filepath.Join(dir, "tsconfig.json")
			if _, err := os.Stat(cfg); err == nil {
				return nil
			}
			// Deliberately strict: the point of the gate is to catch what a
			// looser setting would wave through. skipLibCheck because the
			// dependency .d.ts files are the repository's business, not this
			// task's.
			const minimal = `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "esModuleInterop": true,
    "jsx": "react-jsx",
    "types": []
  },
  "include": ["**/*.ts", "**/*.tsx"],
  "exclude": ["node_modules"]
}
`
			return os.WriteFile(cfg, []byte(minimal), 0o600)
		},
		commands: [][]string{
			{"npx", "--no-install", "tsc", "--noEmit"},
			{"npx", "--no-install", "vitest", "run", "--reporter=dot"},
		},
	},
	{
		// Same chain, reached by the other extension. The selector matches on a
		// single ext, and a React project's components are .tsx while its
		// helpers are .ts — a task touching only components would otherwise find
		// no toolchain.
		name: "typescript",
		ext:  ".tsx",
		setup: func(dir, module string) error {
			// tsc needs a tsconfig, or it does nothing and calls it a failure.
			//
			// With no config and no file arguments, `tsc --noEmit` prints its
			// version and exits 1. The chain stops at the first failure, so the
			// test step never ran and a greenfield TypeScript task failed on a
			// missing config file rather than on its code — while the output
			// said only "Version 5.9.3", which explains nothing to anybody.
			//
			// An existing config is never touched. On a repository build it is
			// the project's own, carrying its paths, JSX mode and strictness,
			// and overwriting it would type-check something other than the
			// project the user asked about.
			cfg := filepath.Join(dir, "tsconfig.json")
			if _, err := os.Stat(cfg); err == nil {
				return nil
			}
			// Deliberately strict: the point of the gate is to catch what a
			// looser setting would wave through. skipLibCheck because the
			// dependency .d.ts files are the repository's business, not this
			// task's.
			const minimal = `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "esModuleInterop": true,
    "jsx": "react-jsx",
    "types": []
  },
  "include": ["**/*.ts", "**/*.tsx"],
  "exclude": ["node_modules"]
}
`
			return os.WriteFile(cfg, []byte(minimal), 0o600)
		},
		commands: [][]string{
			{"npx", "--no-install", "tsc", "--noEmit"},
			{"npx", "--no-install", "vitest", "run", "--reporter=dot"},
		},
	},
}

// RunTests materialises nothing — it executes an already-materialised dir.
//
// The timeout is per command and non-negotiable: generated code hangs, and a
// build that spins forever must report "timed out" rather than pinning a core
// and never answering.
func RunTests(ctx context.Context, dir string, perCommandTimeout time.Duration) TestReport {
	return RunTestsIn(ctx, dir, perCommandTimeout, ModulePath)
}

// RunTestsIn is RunTests under an explicit module path.
//
// Separate rather than a parameter on RunTests because the module is a fact
// about the PROJECT, and every caller outside a repository run is building the
// generated one. Making them all pass a constant would be noise; letting the
// repository run pass nothing would silently rewrite the user's go.mod.
func RunTestsIn(ctx context.Context, dir string, perCommandTimeout time.Duration, module string) TestReport {
	if strings.TrimSpace(module) == "" {
		module = ModulePath
	}
	if perCommandTimeout <= 0 {
		perCommandTimeout = 60 * time.Second
	}
	report := TestReport{Dir: dir}

	// P0-78: THE ORCHESTRATOR ASKS THE GATE TOO.
	//
	// `grep -rn AuthorizeHostExecution internal/orchestrator` returned nothing
	// while this package spawned `go test`, `npx vitest` and `python -m pytest`
	// over a directory of model-generated files. That is the same class of hole
	// P0-25 and P0-37 closed twice already: a control enforced by whichever
	// caller remembered it, and this whole package remembered nothing.
	//
	// It is asked HERE, once, rather than in the four handlers that reach this
	// package, for the reason internal/sandbox/hostexec_gate.go gives: a
	// control every caller must remember to invoke is not a control. runCommand
	// asks again immediately below, because this check can be skipped by a
	// future caller that spawns a process without coming through RunTestsIn and
	// that one cannot.
	//
	// The marking comes from the context, so an operator who set
	// sandbox.host_execution = never gets never here as well, and a build
	// started under a CUI marking is refused rather than compiled.
	if err := sandbox.AuthorizeHostExecutionInContext(ctx); err != nil {
		report.Skipped = "refused: " + err.Error()
		return report
	}

	// Walk, not ReadDir: a real project keeps its sources in cmd/, internal/,
	// src/ — a top-level-only scan finds nothing and reports "no toolchain" on
	// a perfectly good application.
	exts := make(map[string]bool)
	walkErr := filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			// Never descend into dependency trees; they are enormous and none
			// of their extensions tell us anything about this project.
			switch d.Name() {
			case "node_modules", ".git", "vendor", "dist", "build", "__pycache__":
				return filepath.SkipDir
			}
			return nil
		}
		exts[strings.ToLower(filepath.Ext(d.Name()))] = true
		return nil
	})
	if walkErr != nil {
		report.Skipped = fmt.Sprintf("cannot read build directory: %v", walkErr)
		return report
	}

	var chain *toolchain
	for i := range toolchains {
		if exts[toolchains[i].ext] {
			chain = &toolchains[i]
			break
		}
	}
	if chain == nil {
		report.Skipped = "no recognised toolchain for these files — nothing was executed"
		return report
	}
	report.Toolchain = chain.name

	// The toolchain's argv is a SPELLING, not a path. Resolve it to whatever
	// actually runs here before deciding the language is unavailable — the
	// python entry says "python" and this machine only has "py".
	if _, runnable := resolveInterpreter(chain.commands[0]); !runnable {
		report.Skipped = fmt.Sprintf("no %s interpreter could be found or executed on this machine, so the build could not be executed", chain.name)
		return report
	}
	if argv, _ := resolveInterpreter(chain.commands[0]); !commandAvailable(argv[0]) {
		report.Skipped = fmt.Sprintf("%s is not installed on this machine, so the build could not be executed", argv[0])
		return report
	}
	if chain.setup != nil {
		if err := chain.setup(dir, module); err != nil {
			report.Skipped = fmt.Sprintf("could not prepare the project: %v", err)
			return report
		}
	}

	commands := chain.commands
	// The race detector is the only way to judge a "safe for concurrent use"
	// criterion — reading the code just shows a mutex and proves nothing. It
	// needs cgo and a C compiler, so it is added only when actually usable
	// rather than failing the run on a box without gcc.
	if chain.name == "go" && raceDetectorAvailable() {
		commands = append([][]string{}, commands...)
		commands = append(commands, []string{"go", "test", "-race", "./..."})
	}
	// Drop pytest when there is nothing for it to collect. See pythonTestFiles:
	// an empty collection exits 5, and 5 is indistinguishable from a real
	// failure to everything downstream.
	if chain.name == "python" && !pythonTestFiles(dir) {
		var kept [][]string
		for _, argv := range commands {
			if len(argv) >= 3 && argv[1] == "-m" && argv[2] == "pytest" {
				continue
			}
			kept = append(kept, argv)
		}
		commands = kept
	}

	for _, spelled := range commands {
		argv, runnable := resolveInterpreter(spelled)
		if !runnable {
			// Unreachable in practice — the same question was asked above — but
			// a silent skip here is exactly the failure mode P2-5 records, so it
			// is stated rather than assumed.
			report.Skipped = fmt.Sprintf("no %s interpreter could be found or executed on this machine", chain.name)
			return report
		}
		run := runCommand(ctx, dir, argv, perCommandTimeout)
		report.Runs = append(report.Runs, run)

		// Stop at the first failure: test output from code that does not
		// compile is noise on top of the real error.
		if !run.Passed() {
			break
		}
	}
	return report
}

// toolchainWaitDelay bounds the gap between "the deadline fired" and "Wait
// returned". FINISH.md P0-68(2).
//
// exec.CommandContext kills only the process it started, and every toolchain
// this package runs is a launcher rather than the tool: on Windows `npx` is a
// .cmd shim that starts node, `py` starts python, `go test` starts a compiled
// test binary. The grandchild inherits the pipe CombinedOutput reads from, so
// killing the launcher closes nothing — and cmd.Wait() blocks until every
// writer releases that pipe. Without WaitDelay that wait is UNBOUNDED, which
// makes the `timeout` argument below a suggestion rather than a limit.
//
// That is the mechanism behind `panic: test timed out after 10m0s` in this
// package. A wedged toolchain child outlives its 180s budget, CombinedOutput
// never returns, and the run continues to Go's package-level wall. The test
// named in the panic was simply whichever one held the wedge at the ten-minute
// mark — TestEval68TypeScriptRepoIsChecked finishes in 1.3s on an idle box, so
// the package is not "slow", it is occasionally unbounded. Raising the package
// timeout cannot fix an unbounded wait; it only moves the wall.
//
// Five seconds is generous for draining a pipe we have already decided to
// abandon, and it is only ever spent on a path that is already failing.
const toolchainWaitDelay = 5 * time.Second

// runCommand executes one allowlisted argument vector in dir.
func runCommand(ctx context.Context, dir string, argv []string, timeout time.Duration) ToolchainRun {
	// The backstop, at the exact line that spawns the process. RunTestsIn asks
	// the same question first and gives a better message; this one exists so
	// that a future caller reaching runCommand directly cannot be the one who
	// forgot. Two asks of the same pure function cost nothing and remove the
	// "somebody must remember" step entirely.
	if err := sandbox.AuthorizeHostExecutionInContext(ctx); err != nil {
		return ToolchainRun{
			Command:  strings.Join(argv, " "),
			ExitCode: -1,
			Output:   "refused: " + err.Error(),
		}
	}

	cmdCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	start := time.Now()
	cmd := exec.CommandContext(cmdCtx, argv[0], argv[1:]...)
	cmd.WaitDelay = toolchainWaitDelay
	cmd.Dir = dir
	// A minimal environment: enough to run the toolchain, without handing
	// generated code the user's whole environment.
	cmd.Env = append(os.Environ(),
		"GOFLAGS=-mod=mod", "GO111MODULE=on",
		// A package the project failed to create cannot be downloaded, so
		// reaching for the network only turns a clear "no such package" into a
		// slow, confusing "finding module for package …".
		"GOPROXY=off")
	out, err := cmd.CombinedOutput()

	run := ToolchainRun{
		Command:  strings.Join(argv, " "),
		Output:   strings.TrimSpace(string(out)),
		Duration: time.Since(start),
		TimedOut: cmdCtx.Err() == context.DeadlineExceeded,
	}
	if exitErr, ok := err.(*exec.ExitError); ok {
		run.ExitCode = exitErr.ExitCode()
	} else if err != nil && !run.TimedOut {
		run.ExitCode = -1
		if run.Output == "" {
			run.Output = err.Error()
		}
	}
	return run
}

func commandAvailable(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}

// pythonLaunch is the argv prefix that actually starts Python on this machine,
// or nil when nothing here can.
//
// P2-5. "python" is not the answer, and assuming it was cost this system a whole
// language. Measured on the box this was written on: `python` is absent from
// PATH entirely, while `py` — the PEP 397 launcher, shipped with every official
// Windows installer and living in C:\Windows — runs Python 3.12.8. Every gate
// looked for "python", did not find it, and reported "not installed, so the code
// was not compiled". A Python build therefore ran with no compile gate, no test
// gate and no acceptance gate, and still reported its criteria met. That is the
// exact shape of failure this package exists to remove, and it was reached by
// spelling an executable's name wrong.
//
// LookPath alone is not enough to confirm a candidate either. Windows ships an
// App Execution Alias at ...\WindowsApps\python.exe which resolves, runs,
// advertises the Store and exits without executing any Python at all — so a
// candidate is confirmed by asking it to EXECUTE something and checking what
// came back, never by finding a file with the right name.
//
// Nil is a refusal, not a skip: see CompileWorkspace.
var pythonLaunchOnce struct {
	sync.Once
	argv []string
}

func pythonLaunch() []string {
	pythonLaunchOnce.Do(func() {
		// `py -3` last rather than first: where a real `python` is on PATH it is
		// the interpreter the project's own virtualenv put there, and the
		// launcher would pick the system one instead.
		for _, cand := range [][]string{{"python"}, {"python3"}, {"py", "-3"}} {
			if _, err := exec.LookPath(cand[0]); err != nil {
				continue
			}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			argv := append(append([]string{}, cand...), "-c", "print(1)")
			probe := exec.CommandContext(ctx, argv[0], argv[1:]...)
			// `py` is a launcher that starts a separate python.exe — exactly the
			// shape toolchainWaitDelay exists for. A wedged interpreter here
			// would hang capability detection before any gate even runs.
			probe.WaitDelay = toolchainWaitDelay
			out, err := probe.CombinedOutput()
			cancel()
			if err == nil && strings.TrimSpace(string(out)) == "1" {
				pythonLaunchOnce.argv = cand
				return
			}
		}
	})
	return pythonLaunchOnce.argv
}

// resolveInterpreter rewrites an allowlisted argv whose first element names an
// interpreter into the one this machine actually has.
//
// Only "python" is rewritten today. The second return is false when the argv
// cannot be run here at all, which is a REFUSAL — the caller must not treat it
// as a check that merely did not happen.
func resolveInterpreter(argv []string) ([]string, bool) {
	if len(argv) == 0 || argv[0] != "python" {
		return argv, true
	}
	launch := pythonLaunch()
	if len(launch) == 0 {
		return nil, false
	}
	return append(append([]string{}, launch...), argv[1:]...), true
}

// pythonTestFiles reports whether dir holds anything pytest would collect.
//
// pytest exits 5 when it collects nothing, and 5 is a failure to
// ToolchainRun.Passed. Wiring a working interpreter in without this turns a
// language that was silently never checked into a language that always fails,
// which is a different lie and no better. Go already behaves this way — `go test
// ./...` over a package with no _test.go files prints "no test files" and exits
// 0 — so dropping the step is parity, not leniency: nothing is reported as
// passing, there is simply one fewer run in the report.
func pythonTestFiles(dir string) bool {
	found := false
	_ = filepath.WalkDir(dir, func(_ string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			switch d.Name() {
			case "__pycache__", ".venv", "venv", ".git", "node_modules":
				return filepath.SkipDir
			}
			return nil
		}
		name := strings.ToLower(d.Name())
		if strings.HasPrefix(name, "test_") && strings.HasSuffix(name, ".py") ||
			strings.HasSuffix(name, "_test.py") {
			found = true
			return filepath.SkipAll
		}
		return nil
	})
	return found
}

// raceDetectorAvailable reports whether `go test -race` can actually run here.
//
// It needs cgo and a working C compiler. On this Windows box there is no gcc,
// so the honest answer is no — and claiming a concurrency criterion was checked
// when the detector never ran would be exactly the kind of hollow verification
// this system exists to avoid.
func raceDetectorAvailable() bool {
	if !commandAvailable("go") {
		return false
	}
	// Ask the toolchain, do not infer it.
	//
	// This used to read os.Getenv("CGO_ENABLED") and look for gcc on PATH, and
	// both are the wrong question. Go keeps CGO_ENABLED and CC in its own
	// persisted config, which the environment does not reflect: this machine has
	// CC pinned to a MinGW gcc that is NOT on PATH, where the old check answered
	// "unavailable" and quietly skipped the detector. The mirror-image case is
	// worse — gcc on PATH with `go env CGO_ENABLED=0` answered "available", and
	// then every Go run in the system fails with "-race requires cgo".
	//
	// `go env` is the authority for both, so ask it.
	if strings.TrimSpace(goEnv("CGO_ENABLED")) != "1" {
		return false
	}
	cc := strings.TrimSpace(goEnv("CC"))
	if cc == "" {
		cc = "gcc"
	}
	// An absolute CC needs no PATH lookup; a bare name does.
	if filepath.IsAbs(cc) {
		if _, err := os.Stat(cc); err == nil {
			return true
		}
		return false
	}
	for _, candidate := range []string{cc, "gcc", "clang", "cc"} {
		if commandAvailable(candidate) {
			return true
		}
	}
	return false
}

// goEnv reads one value from the Go toolchain's own configuration.
func goEnv(key string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "go", "env", key).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// declaredModule returns the module path a go.mod declares, or "".
func declaredModule(gomod string) string {
	for _, line := range strings.Split(gomod, "\n") {
		line = strings.TrimSpace(line)
		if rest, ok := strings.CutPrefix(line, "module "); ok {
			return strings.TrimSpace(rest)
		}
	}
	return ""
}

// ModuleOf returns the module path a file set declares, or "" when it has no
// go.mod. Used to build a repository under its own identity rather than ours.
func ModuleOf(files []GeneratedFile) string {
	for _, f := range files {
		if SafeRelPath(f.Path) == "go.mod" {
			return declaredModule(f.Content)
		}
	}
	return ""
}

// LinkNodeModules makes a repository's installed dependencies visible to a
// scratch workspace, without copying them.
//
// Type-checking a React project needs its node_modules: @types/react, the
// tsconfig's `types` entries, and every dependency's own .d.ts files. The
// baseline loader excludes node_modules — correctly, since it is often hundreds
// of thousands of files — so a scratch workspace has the source and none of the
// types, and `tsc --noEmit` there either cannot start or reports thousands of
// phantom errors about missing modules. Either way the gate says nothing true.
//
// A directory junction costs nothing and is read-only in the direction that
// matters: the workspace can READ the repository's dependencies, and nothing the
// build writes lands in the repository, because the build only ever writes
// source files under the scratch root.
//
// Falls back to a symlink, then gives up quietly — a missing link produces a
// skipped gate, which is the honest outcome, rather than a wrong one.
func LinkNodeModules(scratchDir, repoRoot string) error {
	if strings.TrimSpace(repoRoot) == "" {
		return nil
	}
	src := filepath.Join(repoRoot, "node_modules")
	if info, err := os.Stat(src); err != nil || !info.IsDir() {
		return nil // nothing to link; not an error
	}
	dst := filepath.Join(scratchDir, "node_modules")
	if _, err := os.Lstat(dst); err == nil {
		return nil // already there
	}

	if runtime.GOOS == "windows" {
		// A junction needs no privilege; a symlink to a directory does.
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "cmd", "/c", "mklink", "/J", dst, src)
		cmd.WaitDelay = toolchainWaitDelay
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("junction failed: %s", strings.TrimSpace(string(out)))
		}
		return nil
	}
	return os.Symlink(src, dst)
}
