// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// What the machine can actually check, and what it costs when it cannot.
//
// Configuration here fails QUIETLY, which is the worst way for it to fail. Every
// example below was found by running the thing rather than reading it:
//
//   - python is not on PATH, so a Python build ran with no compile gate, no test
//     gate and no acceptance gate. It reported "2/4 tasks, 14/14 criteria" —
//     numbers produced entirely by model opinion, with nothing executed.
//   - gcc was absent, so the race detector never ran. A bounded worker pool goal
//     asked in as many words for race-detector tests, passed, and was never
//     checked for a data race.
//   - node_modules is excluded from a repository baseline, so TypeScript could
//     not be type-checked at all.
//
// In every case the run looked fine. This exists so the user is TOLD, before
// they trust a green badge, which gates their machine can actually run — and
// what each missing one would have caught.
//
// The rule this follows is the same one the run loop follows: never report an
// absent check as a passed one.

// Capability is one thing the machine can or cannot do.
type Capability struct {
	// Name is what a person would call it.
	Name string `json:"name"`
	// Available is whether it works on this machine, right now.
	Available bool `json:"available"`
	// Detail is what was found — the version, or why it is missing.
	Detail string `json:"detail,omitempty"`
	// Cost states, in plain language, what goes unchecked without it. This is
	// the field that matters: "python not found" means nothing to most people,
	// and "Python projects will not be tested at all" means everything.
	Cost string `json:"cost,omitempty"`
	// Fix is one line the user can act on.
	Fix string `json:"fix,omitempty"`
	// Blocking is true when its absence stops work entirely rather than
	// silently weakening a check. Both matter; they are not the same urgency.
	Blocking bool `json:"blocking"`
	// Known is whether Available is a MEASUREMENT. When false, Available is
	// not "no" -- it is "nobody has looked yet", and the two must not render
	// the same way.
	//
	// FINISH.md P0-142. This field exists because `Available bool` cannot say
	// "unknown", and the alternative on the table was to keep asserting a
	// green from a 2s GET /v1/models -- which returns 200 from endpoints that
	// serve no chat at all, and did exactly that against :8090.
	//
	// NO `omitempty`. A bool with omitempty vanishes from the JSON when false,
	// which is precisely the state this field exists to report, and P0-244
	// catalogues 34 places where an omitted key met a non-optional client type
	// and produced a crash or a wrong branch. This one always ships.
	Known bool `json:"known"`
}

// Readiness is everything the machine can do, and everything it cannot.
type Readiness struct {
	Capabilities []Capability `json:"capabilities"`
	// Languages this machine can actually build AND check end to end.
	Languages []string `json:"languages"`
	// Silent is the count of capabilities whose absence weakens a gate without
	// stopping the run — the ones that produce green badges over unchecked code.
	Silent int `json:"silently_degraded"`
}

// WithEmptySlices replaces nil slices with empty ones before a Readiness is
// serialised.
//
// A NIL SLICE MARSHALS AS `null`, AND `null.length` THROWS. Observed in the
// packaged build, Settings -> Agentic:
//
//	"Something went wrong. The Agentic section could not be displayed.
//	 Cannot read properties of null (reading 'length')"
//
// `langs` stays nil until some language can be built AND checked end to end,
// which is the ordinary state with no project folder selected -- and exactly
// the state this panel exists to report. The renderer's Readiness type
// declares `languages: string[]`, so it read `.length` off null and the whole
// section rendered its error boundary. The panel whose job is saying which
// gates cannot run, crashed when the answer was "none of them".
//
// Same family as P0-244, cited in the Readiness struct's own comment: an
// absent or null key meeting a non-optional client type. `omitempty` is one
// way to produce it and a nil slice is the other; only the first was guarded.
//
// A NAMED RULE rather than two lines at the return. The first fix was inline,
// and its test called CheckReadiness and read the JSON -- which on a machine
// where any language IS checkable never produces the nil, so deleting the
// guard left the test green. The rule is now reachable with a nil-sliced
// value on any machine, and every future construction site inherits it.
func WithEmptySlices(r Readiness) Readiness {
	if r.Languages == nil {
		r.Languages = []string{}
	}
	if r.Capabilities == nil {
		r.Capabilities = []Capability{}
	}
	return r
}

func commandVersion(name string, args ...string) (string, bool) {
	path, err := exec.LookPath(name)
	if err != nil {
		return "", false
	}
	// Bounded, and bounded ENFORCEABLY. FINISH.md P0-68(2). This was a bare
	// exec.Command with no deadline of any kind, asking launchers like `npx`
	// and `py` for a version string during capability detection — so one wedged
	// toolchain hung the readiness probe forever, before any gate ran at all.
	// The context supplies the deadline; WaitDelay is what makes that deadline
	// reachable once the launcher has started a grandchild holding the output
	// pipe. See toolchainWaitDelay in workbench.go.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	probe := exec.CommandContext(ctx, path, args...)
	probe.WaitDelay = toolchainWaitDelay
	out, err := probe.CombinedOutput()
	if err != nil {
		// Present but unhappy still counts as present: the path exists, and
		// reporting "not installed" would send the user to fix the wrong thing.
		return path, true
	}
	line := strings.TrimSpace(string(out))
	if i := strings.IndexByte(line, '\n'); i >= 0 {
		line = line[:i]
	}
	return line, true
}

// CheckReadiness inspects the machine. repoRoot may be empty.
// CheckReadiness inspects the machine. repoRoot and chatBackend may be empty.
func CheckReadinessWith(repoRoot, chatBackend string) Readiness {
	r := CheckReadiness(repoRoot)
	r.Capabilities = append(r.Capabilities, chatCapability(chatBackend))
	silent := 0
	for _, c := range r.Capabilities {
		if !c.Available && !c.Blocking {
			silent++
		}
	}
	r.Silent = silent
	return r
}

// chatCapability reports whether ORDINARY CHAT can answer at all.
//
// Chat and the build stack are configured separately, and that catches people
// out badly. Observed on a fully working machine: four model endpoints
// configured and reachable for builds, an OpenRouter key set for the architect,
// and clicking a suggestion chip returned "request failed" — because chat
// resolves neither of those. It falls back to a local backend at a fixed
// address, and when nothing answers there the user is told nothing useful:
//
//	ROUTE_CLOUD_FALLBACK | auto-routed to Cloud but cloud not configured
//	STREAM_ERROR | llamacpp: dial tcp 127.0.0.1:8000: connection refused
//
// The app has four models it already knows about and says it has none. Until
// those configurations are unified, the least this can do is say so out loud
// instead of letting the first message a new user sends fail silently.
// chatProbe caches what a REAL round-trip discovered, per base address.
//
// FINISH.md P0-142. The old body did a 2s `GET /v1/models` and treated 200 as
// "is answering", with Blocking: true. Against :8090 that rendered a green
// BLOCKING capability for an endpoint that serves nothing -- a model list is a
// catalogue, not an answer, and the two are different questions.
//
// The honest check is a completion round-trip, and it is SLOW: the reference
// proxy takes ~16s to return its 502. So the endpoint that backs
// GET /v1/orchestrator/readiness would go from 2s to tens of seconds, which is
// why the previous wave recorded the trade-off rather than picking. The
// decision (owner, 2026-09-13): round-trip ASYNCHRONOUSLY and report UNKNOWN
// until the first result lands. Fast answer, no invented green.
type chatProbe struct {
	mu       sync.Mutex
	byBase   map[string]chatProbeResult
	inFlight map[string]bool
}

type chatProbeResult struct {
	answered bool
	detail   string
	at       time.Time
}

// chatProbeTTL is how long a measurement stands before it is re-taken. A model
// server is started and stopped by hand often enough that a stale green is its
// own defect; long enough that opening the panel does not restart the probe.
const chatProbeTTL = 60 * time.Second

// chatProbeTimeout bounds ONE round-trip. It is deliberately longer than the
// 2s the old synchronous check used -- nothing waits on it now, and a budget
// shorter than the reference proxy's own failure time would report "not
// answering" for a server that was merely slow, which is the invented answer
// this row exists to remove.
const chatProbeTimeout = 30 * time.Second

var theChatProbe = &chatProbe{
	byBase:   map[string]chatProbeResult{},
	inFlight: map[string]bool{},
}

// lookup returns the cached measurement, and starts one in the background when
// there is none or it has expired. It never blocks.
func (p *chatProbe) lookup(base string) (chatProbeResult, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	res, ok := p.byBase[base]
	fresh := ok && time.Since(res.at) < chatProbeTTL
	if !fresh && !p.inFlight[base] {
		p.inFlight[base] = true
		go p.measure(base)
	}
	return res, fresh
}

// measure performs the real round-trip: a one-token completion. A catalogue
// endpoint that lists models and cannot answer fails this, which is the whole
// point.
func (p *chatProbe) measure(base string) {
	answered, detail := chatRoundTrip(base)
	p.mu.Lock()
	p.byBase[base] = chatProbeResult{answered: answered, detail: detail, at: time.Now()}
	p.inFlight[base] = false
	p.mu.Unlock()
}

// chatRoundTrip asks the backend to produce one token and reports whether it
// did. Split out so a test can drive it against a stub without the cache.
func chatRoundTrip(base string) (bool, string) {
	body := strings.NewReader(`{"model":"","messages":[{"role":"user","content":"ping"}],"max_tokens":1,"stream":false}`)
	req, err := http.NewRequest(http.MethodPost, strings.TrimSuffix(base, "/")+"/v1/chat/completions", body)
	if err != nil {
		return false, "could not address " + base + ": " + err.Error()
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: chatProbeTimeout}
	resp, err := client.Do(req)
	if err != nil {
		return false, "nothing answered at " + base + ": " + err.Error()
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return false, base + " refused a completion with HTTP " + resp.Status
	}
	return true, base + " answered a completion"
}

// chatCapability reports whether ORDINARY CHAT can answer at all.
//
// Chat and the build stack are configured separately, and that catches people
// out badly. Observed on a fully working machine: four model endpoints
// configured and reachable for builds, an OpenRouter key set for the architect,
// and clicking a suggestion chip returned "request failed" -- because chat
// resolves neither of those. It falls back to a local backend at a fixed
// address, and when nothing answers there the user is told nothing useful:
//
//	ROUTE_CLOUD_FALLBACK | auto-routed to Cloud but cloud not configured
//	STREAM_ERROR | llamacpp: dial tcp 127.0.0.1:8000: connection refused
//
// The app has four models it already knows about and says it has none. Until
// those configurations are unified, the least this can do is say so out loud
// instead of letting the first message a new user sends fail silently.
func chatCapability(base string) Capability {
	base = strings.TrimSpace(base)
	if base == "" {
		base = "http://127.0.0.1:8000"
	}

	res, known := theChatProbe.lookup(base)

	if !known {
		return Capability{
			Name:      "Chat model",
			Available: false,
			Known:     false,
			// Detail is EMPTY, and that is the fix the i18n gate asks for:
			// "emit a reason, not a sentence". `Known: false` IS the reason,
			// and it is structured, so the client renders it in the reader's
			// own language instead of receiving untranslatable English from a
			// surface no locale file can reach. The address the probe is
			// running against is already the one the caller passed in.
			Detail: "",
			// Cost and Fix are deliberately EMPTY here, and both are `omitempty`.
			//
			// There is nothing to say and nothing to do. Writing a Cost would
			// describe a consequence that may not exist, and writing a Fix
			// would hand the reader a RIGRUN_BACKEND_URL instruction before
			// anything has gone wrong -- the homework shape P0-194 removed
			// from nine other strings. An unmeasured capability states that it
			// is unmeasured and stops.
			//
			// This also keeps the file at its existing i18n-gate count instead
			// of buying a ceiling raise with text that should not exist.
			// NOT blocking. Reporting a blocking failure nobody has measured is
			// the same invented answer as the green it replaced, pointing the
			// other way.
			Blocking: false,
		}
	}

	return Capability{
		Name:      "Chat model",
		Available: res.answered,
		Known:     true,
		Detail:    res.detail,
		Cost: "Ordinary chat cannot answer. Sending a message — or clicking a suggestion — fails, " +
			"even when models are configured for builds: the two use separate settings.",
		// P0-444. Was "Point RIGRUN_BACKEND_URL at a model server you are
		// already running, or start one at http://127.0.0.1:11434." -- an
		// environment variable and a live URL, in the ONE field the panel
		// renders under the label "Fix:". This capability is the exception in
		// this function: it is the only one RigRun genuinely has a control
		// for, so it is the only one that keeps a Fix, and the Fix names an
		// IN-APP DESTINATION. Settings -> Backend is configuration, not
		// homework; the owner's rule draws that line explicitly and
		// httputil.ProblemVirtualModelCannotSeeImages already cites it.
		Fix: "Settings -> Backend points RigRun at a model server, or starts one on this machine.",
		// Blocking: chat is the front door, and a front door that does not open
		// is not a degraded check, it is a broken product. Only claimed once a
		// real round-trip has failed.
		Blocking: !res.answered,
	}
}

func CheckReadiness(repoRoot string) Readiness {
	var caps []Capability
	var langs []string

	// --- Go ---------------------------------------------------------------
	goVer, hasGo := commandVersion("go", "version")
	if !hasGo {
		goVer = "no Go toolchain answered on this machine"
	}
	caps = append(caps, Capability{
		Name:      "Go toolchain",
		Available: hasGo,
		Detail:    goVer,
		Cost:      "Go projects cannot be compiled or tested — every Go task would be judged on model opinion alone.",
		// FIX IS EMPTY, DELIBERATELY, and the same reasoning runs through the
		// four capabilities below (P0-444).
		//
		// This used to read "Install Go from go.dev/dl and reopen the app." --
		// a third-party product and a website, rendered under the word "Fix:"
		// by OrchestratorPanel. RigRun does not install developer toolchains
		// and should not: a compiler is a development prerequisite, not a
		// runtime dependency of a chat application, and fetching one silently
		// onto somebody's PATH is a decision an app does not get to make.
		//
		// So the honest answer is the third of the three: state the limit and
		// let what still works do the talking. `Cost` already says exactly
		// what stops, `Detail` below says what was looked for, and the panel
		// renders Fix only when it is non-empty -- so an absent toolchain now
		// reports a measured absence and stops, instead of issuing an errand.
		// This file already reached that conclusion once, for the chat probe:
		// "an unmeasured capability states that it is unmeasured and stops".
		//
		// WHAT IT COSTS, stated rather than hidden: a user whose machine has
		// no Go gets no instructions from RigRun. That is the correct trade.
		// The languages that ARE present are listed beside this row, so the
		// screen still says what this machine CAN build.
		Blocking: false,
	})
	if hasGo {
		langs = append(langs, "Go")
	}

	// --- race detector ----------------------------------------------------
	race := raceDetectorAvailable()
	detail := "cgo and a C compiler are both present"
	if !race {
		switch {
		case strings.TrimSpace(goEnv("CGO_ENABLED")) != "1":
			// P0-444: was "cgo is off (go env CGO_ENABLED is not 1)". The
			// parenthesis is a command, and a command in a DETAIL field is
			// still a command.
			detail = "cgo is switched off for this machine's Go toolchain"
		default:
			detail = "no C compiler found (gcc, clang or cc)"
		}
	}
	caps = append(caps, Capability{
		Name:      "Race detector",
		Available: race,
		Detail:    detail,
		Cost: "Concurrent Go code passes without ever being checked for data races — the one check that can actually judge \"safe for concurrent use\".",
		// P0-444. Was "Install a C compiler (MinGW-w64 on Windows), then run:
		// go env -w CGO_ENABLED=1" -- a product to install AND a command to
		// type, in one sentence. See the Go toolchain row above for why this
		// field is now empty.
	})

	// --- Python -----------------------------------------------------------
	// Asked of the resolver the gates actually use, not of the name "python".
	//
	// This used to run commandVersion("python") and so reported "not installed"
	// on a machine with Python 3.12 sitting in C:\Windows under the `py`
	// launcher — sending the user to install something they already had, to fix
	// a gate that would have worked. It also stated the opposite of the truth in
	// Fix: `py` alone is now enough.
	pyLaunch := pythonLaunch()
	hasPy := len(pyLaunch) > 0
	pyVer := "no interpreter answered to python, python3 or py -3"
	if hasPy {
		// Copied, not appended in place: pythonLaunch hands back its cached
		// slice, and growing it here would rewrite what every later caller gets.
		args := append(append([]string{}, pyLaunch[1:]...), "--version")
		if v, ok := commandVersion(pyLaunch[0], args...); ok {
			pyVer = strings.Join(pyLaunch, " ") + " — " + v
		} else {
			pyVer = strings.Join(pyLaunch, " ")
		}
	}
	caps = append(caps, Capability{
		Name:      "Python toolchain",
		Available: hasPy,
		Detail:    pyVer,
		Cost: "Python tasks are REFUSED rather than guessed at: without an interpreter nothing can be compiled, tested or checked against your request, and the run says so instead of reporting criteria met.",
		// P0-444. Was "Install Python from python.org. …" -- a website. The
		// supported way to run Python here is the CONTAINER SANDBOX, which
		// needs no host interpreter at all; a host Python is a fallback an
		// operator authorises through sandbox.host_execution, never something
		// RigRun puts on a machine. Detail already names all three launchers
		// it looked for, which is the part that was worth keeping.
	})
	if hasPy {
		langs = append(langs, "Python")
	}

	// --- Node / TypeScript ------------------------------------------------
	nodeVer, hasNode := commandVersion("node", "--version")
	caps = append(caps, Capability{
		Name:      "Node.js",
		Available: hasNode,
		Detail:    nodeVer,
		Cost: "TypeScript and JavaScript projects cannot be type-checked or tested.",
		// P0-444. Was "Install Node.js from nodejs.org." -- a website.
	})

	// TypeScript needs the PROJECT's dependencies, not a global install, so it
	// is only genuinely available when a repository with node_modules is in
	// play. Saying otherwise would promise a gate that cannot run.
	tsReady := false
	tsDetail := "no project selected, so there are no dependencies to type-check against"
	if strings.TrimSpace(repoRoot) != "" {
		nm := filepath.Join(repoRoot, "node_modules")
		if _, err := os.Stat(nm); err == nil {
			if _, err := os.Stat(filepath.Join(nm, "typescript")); err == nil {
				tsReady = hasNode
				tsDetail = "the project's own TypeScript will be used"
			} else {
				tsDetail = "the project has node_modules but no typescript in it"
			}
		} else {
			// P0-444: was "… — run npm install in it first".
			tsDetail = "this project's dependencies have not been installed, so there is nothing to type-check against"
		}
	}
	caps = append(caps, Capability{
		Name:      "TypeScript checking",
		Available: tsReady,
		Detail:    tsDetail,
		Cost: "A TypeScript task would compile nothing and run nothing, while still showing a result.",
		// P0-444. HALF of this one survived and half did not, which is the
		// distinction the whole row turns on. "Point the build at a project
		// folder" is an IN-APP action -- the folder picker is right there --
		// so it stays. "and run `npm install` inside it" is a shell command,
		// so it goes.
		Fix: "Point the build at a project folder whose dependencies are already installed.",
	})
	if tsReady {
		langs = append(langs, "TypeScript")
	}

	silent := 0
	for _, c := range caps {
		if !c.Available && !c.Blocking {
			silent++
		}
	}
	return WithEmptySlices(Readiness{Capabilities: caps, Languages: langs, Silent: silent})
}
