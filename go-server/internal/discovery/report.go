// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// report.go - the inference-capability REPORT: its shape, and how observations
// become it.
//
// FINISH.md P3-205. Every line below used to live in internal/cli, and
// internal/server imported internal/cli to reach it -- a transport layer
// importing a command-line package, which is backwards. There was no cycle and
// 35.5B flagged it rather than leaving it quiet, but the next person needing a
// shared type would have followed the precedent.
//
// The report is neutral data. It is the SweepResult / ProbeResult shape of this
// package plus a verdict over it, so this package is where it belongs, and both
// consumers now reach it without reaching through each other:
//
//	internal/cli/doctor_inference.go   renders it for a terminal
//	internal/server/discovery_handlers.go   serves it over HTTP
//
// Neither imports the other. What stayed in internal/cli is exactly the part
// that is about a command line: flag parsing (doctorInferenceReport) and the
// ledger rendering (RenderInferenceReport and its helpers). What moved here is
// the part any consumer needs.
//
// ref-absent: _private_docs/INFERENCE-DISCOVERY-DESIGN.md — internal design note,
//   gitignored; cited for provenance. The rule itself is restated in full below,
//   so nothing here depends on having read it.
// The DESIGN rule this file inherits, from
// _private_docs/INFERENCE-DISCOVERY-DESIGN.md section 2, is unchanged by the
// move and is the reason none of it may be duplicated:
//
//	A capability is proven by a completed round-trip, or it is not offered.

package discovery

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/detect"
)

// GPUObservation is what the backend detector saw, attributed to the component
// that saw it.
//
// Design section 2 corollary 5, "ask the component that knows": the backend
// detected "AMD Radeon RX 9070 XT (16 GB VRAM)" correctly while the desktop
// renderer enumerated display adapters and reported a phantom "Virtual Display
// Driver with 8 GB VRAM" (P0-134). Detection lives in exactly one place.
// `doctor` adds no second detector; it reports what the backend's detector
// said, and Source names it, so a future mismatch is attributable rather than
// mysterious.
//
// P0-163: THIS STRUCT IS WHY THE LEDGER LIED. The desktop's discovery ledger
// branches on `vram_gb === null` to render "VRAM unknown", and this struct
// declared VRAMGB as a plain uint32 — which serialises 0 as `0`, never as
// null. So GET /v1/discovery fed the ledger a number for every machine,
// including the ones where detection had produced nothing, and stamped it
// `source: "backend detector (internal/detect)"`. The renderer was never wrong:
// it was never sent a knownness to read. The null branch existed here too, and
// nothing could reach it.
//
// The fix is the same one HardwareReport already made: VRAMGB is a POINTER, so
// an unknown machine has no number for a client to render.
type GPUObservation struct {
	Name string `json:"name"`
	// VRAMGB is null when VRAMKnown is false. Never render a null as a number.
	VRAMGB *uint32 `json:"vram_gb"`
	// VRAMKnown is false when no probe produced the figure.
	VRAMKnown bool `json:"vram_known"`
	// VRAMSource names the probe that produced VRAMGB, or the one that came
	// back empty. THE PROVENANCE, not the component.
	//
	// Source used to carry "backend detector (internal/detect)" for every
	// observation including the fabricated ones — a label that reads like
	// evidence stamped on a constant. Which PROCESS reported it is fixed and
	// uninteresting; which PROBE produced the number is the attributable fact.
	VRAMSource string `json:"vram_source"`
	Type       string `json:"type"`
	Driver     string `json:"driver,omitempty"`
	Source     string `json:"source"`
	Error      string `json:"error,omitempty"`
}

// FeatureGate turns observations into an availability verdict, and names the
// remedies when the answer is no.
//
// Design section 4: agentic build needs three distinct models. Today the
// feature is presented without saying so, and a single-model user meets it as
// a thing that mysteriously does not work. Never render a feature as available
// when it cannot run -- P3-127's lesson (A/B testing declared a winner at zero
// requests) applied before shipping instead of after.
type FeatureGate struct {
	Feature string `json:"feature"`

	// Determined is false when no sweep ran. Ready is then meaningless and
	// MUST NOT be read as "no".
	//
	// This distinction is the whole point of the file. "NOT READY, you have 0
	// models" printed after `--no-probe` is the original failure wearing a
	// different hat: a confident negative derived from never having looked.
	// Not-determined is a third state and it is rendered as one.
	Determined bool `json:"determined"`

	Ready    bool     `json:"ready"`
	Requires string   `json:"requires"`
	Observed string   `json:"observed"`
	Remedies []string `json:"remedies"`
}

// NOTE (P3-205): this file USED to declare its own SkippedSource --
// { Source string; Reason string } -- while internal/discovery/sweeper.go has
// declared { Source Source; Reason string } the whole time. Two structs, one
// name, one concept, identical on the wire, in packages that sit next to each
// other; nothing could see it because they were in different packages and only
// one of them was ever imported at a time. Moving the report here made them
// collide and the compiler said so. The sweeper's is the one that survives,
// because its Source field is the Source type rather than a bare string, so a
// value that is not a real source cannot be built.

// InferenceReport is the whole capability answer, at one moment in time.
type InferenceReport struct {
	// Swept is false when no sweep ran in this invocation. When it is false,
	// Sweeps is empty and NotSweptReason says why -- so no consumer can read
	// an empty ledger as "nothing is out there".
	Swept          bool   `json:"swept"`
	NotSweptReason string `json:"not_swept_reason,omitempty"`

	// NotSweptCode is the STABLE half of NotSweptReason.
	//
	// FINISH.md P3-510. P0-303 removed a raw HTTP verb from the onboarding
	// Ready step, and the only way the renderer could tell "never probed" from
	// any other not-swept state was to match the ENGLISH SENTENCE. A
	// cross-module text match is a real technique and 50G pinned it properly
	// (a test reads discovery_handlers.go and fails when the string moves),
	// but it is a compromise: rewording a sentence, or translating it, silently
	// changes a renderer's behaviour in another repository tree.
	//
	// EMIT A REASON, NOT A SENTENCE — the same rule httputil's problem URNs
	// follow. NotSweptCode is what a consumer branches on; NotSweptReason is
	// the English fallback for a consumer that does not recognise the code.
	// Absent on a report that was actually swept, and absent on an uncoded
	// not-swept state rather than carrying a made-up code.
	NotSweptCode string `json:"not_swept_code,omitempty"`

	// GeneratedAt timestamps the report. Every claim below is a moment in
	// time, never an assertion of permanent truth (section 2 corollary 4).
	GeneratedAt string `json:"generated_at"`

	GPUs []GPUObservation `json:"gpus"`

	// Sweeps carries the section 9 ProbeResult shape verbatim, straight from
	// internal/discovery. doctor does not restate it in a second struct.
	Sweeps []SweepResult `json:"sweeps"`

	SourcesSkipped []SkippedSource `json:"sources_skipped"`

	// PortsProbed is printed so a user whose rig is on an unlisted port sees
	// the gap instead of concluding the machine is empty. The original session
	// guessed five ports and concluded exactly that.
	PortsProbed []int `json:"ports_probed"`

	Features []FeatureGate `json:"features"`

	// Partial is true when this report's BUDGET EXPIRED before the sweep
	// finished, so what follows is what was learned rather than everything
	// there was to learn.
	//
	// FINISH.md P3-2707. Against an instance whose configured engine was a
	// closed port, POST /v1/discovery/probe returned ZERO BYTES after 120 s
	// and the client gave up with a TimeoutError. The budget was not missing
	// -- the handler has had one -- but nothing reported its expiry, so a
	// truncated sweep and a hung server were the same observation from
	// outside, and the partial results the sweep had already collected were
	// thrown away with the request.
	//
	// `Swept` stays TRUE here on purpose: a sweep did run, and folding a
	// truncation into the not-swept state would make a partial answer
	// indistinguishable from "nobody has looked" -- which is the exact
	// confusion NotSweptReason exists to prevent, in the other direction.
	// `omitempty`, so the field's PRESENCE is the signal.
	Partial bool `json:"partial,omitempty"`

	// PartialReason says what ran out, in the words of someone using this.
	PartialReason string `json:"partial_reason,omitempty"`
}

// SEAMS

// gpuObserver is the seam for wave 35.5C's server-side single source. Until
// that lands it calls the backend's own detector in-process -- the same code
// path whose log line was right when the renderer's was wrong.
var gpuObserver = observeGPUsFromBackend

// discoverFn is the seam onto internal/discovery. Tests replace it; production
// never does.
var discoverFn = Discover

// SetDiscoverFnForTest swaps the sweep for a fake and returns a restore func.
//
// EXPORTED BECAUSE THE HTTP HANDLER TESTS LIVE IN ANOTHER PACKAGE. Without it,
// internal/server's tests for GET/POST /v1/discovery would have to either
// probe the real network -- making a unit test depend on whatever the machine
// happens to be serving -- or assert nothing about which sources were swept,
// which is precisely the assertion that keeps the tailnet opt-in honest.
//
// Not safe for concurrent use. Callers must not t.Parallel().
func SetDiscoverFnForTest(fn func(context.Context, SweepOptions) []SweepResult) (restore func()) {
	previous := discoverFn
	discoverFn = fn
	return func() { discoverFn = previous }
}

// SetGPUObserverForTest swaps GPU detection for a fake and returns a restore func.
//
// The counterpart to SetDiscoverFnForTest, and exported for the same reason: the
// tests that matter here assert what happens when detection FAILS, and a failed
// detection must render as a failure rather than as an absence. P0-134 shipped
// because a guess was indistinguishable from a measurement, so the test that
// pins the difference has to be able to force the failing branch.
//
// Not safe for concurrent use. Callers must not t.Parallel().
func SetGPUObserverForTest(fn func() []GPUObservation) (restore func()) {
	previous := gpuObserver
	gpuObserver = fn
	return func() { gpuObserver = previous }
}

func observeGPUsFromBackend() []GPUObservation {
	gpu, err := detect.DetectGPU()
	if err != nil {
		return []GPUObservation{{
			Source: "backend detector (internal/detect)",
			Error:  err.Error(),
		}}
	}
	if gpu == nil {
		return []GPUObservation{{
			Source: "backend detector (internal/detect)",
			Error:  "detector returned no GPU and no error",
		}}
	}
	obs := GPUObservation{
		Name:       gpu.Name,
		VRAMKnown:  gpu.VramKnown(),
		VRAMSource: string(gpu.VramSource),
		Type:       gpu.Type.String(),
		Driver:     gpu.Driver,
		Source:     "backend detector (internal/detect)",
	}
	if obs.VRAMKnown {
		v := gpu.VramGB
		obs.VRAMGB = &v
	}
	return []GPUObservation{obs}
}

// RUNNING THE REPORT

// sweepDeadline bounds the whole command. Generous, because a cold vLLM
// answering its first request in forty seconds is a WORKING model, and a tight
// deadline would report it as broken -- the original defect in a new place.
// BuildInferenceReport performs the sweep and assembles the report.
//
// EXPORTED FOR THE HTTP LAYER. internal/server's GET/POST /v1/discovery return
// exactly this struct, and the desktop ledger parses it field for field. There
// is deliberately no second assembler: the CLI report, the HTTP report and the
// rendered ledger are one object, so a screen and a terminal cannot come to
// disagree about whether a model answered.
func BuildInferenceReport(ctx context.Context, opts SweepOptions) *InferenceReport {
	return runInferenceReport(ctx, opts)
}

// NotRunReport is the "discovery has never run" state, as a report.
//
// EXPORTED FOR THE HTTP LAYER, and it is the more important of the two. A
// server that has never swept must answer GET /v1/discovery with THIS, never
// with an empty report and never with a 404-shaped absence: an empty ledger
// reads as "swept and found nothing", which is the claim that sent a user with
// 96 GB of loaded models to a 3.3 GB local default.
func NotRunReport(reason string) *InferenceReport {
	return notSweptReport(reason)
}

// NotSweptNeverProbed is the code for "this server has not swept since it
// started". P3-510: the desktop's onboarding Ready step branches on this state
// and, until now, could only recognise it by matching the English sentence.
const NotSweptNeverProbed = "urn:rigrun:discovery:never_probed"

// NotRunCoded is NotRunReport with the stable code attached.
//
// Separate from NotRunReport rather than replacing it because the four CLI
// not-swept states (--no-probe, --no-network, and doctor's two) are printed to
// a terminal and have no consumer that branches on them. Giving them invented
// codes would be a table of identifiers nothing reads; leaving the field empty
// says truthfully that this state has no code yet.
func NotRunCoded(code, reason string) *InferenceReport {
	r := notSweptReport(reason)
	r.NotSweptCode = code
	return r
}

// runInferenceReport performs the sweep and assembles the report.
func runInferenceReport(ctx context.Context, opts SweepOptions) *InferenceReport {
	sweeps := discoverFn(ctx, opts)

	report := &InferenceReport{
		Swept:          true,
		GeneratedAt:    time.Now().UTC().Format(time.RFC3339),
		GPUs:           observeGPUsWithin(ctx),
		Sweeps:         sweeps,
		SourcesSkipped: skippedSources(opts),
		PortsProbed:    portsProbedFor(opts),
		Features:       featureGates(sweeps),
	}

	// P3-2707. The budget is checked AFTER the sweep and the report is
	// returned either way, carrying whatever was collected. A deadline that
	// abandons the work it interrupted is a hang with extra steps.
	if err := ctx.Err(); err != nil {
		report.Partial = true
		report.PartialReason = "this sweep ran out of time before it finished, so what is below is " +
			"what it had learned by then and not everything there is to find. Probe again, or name " +
			"fewer sources."
	}
	return report
}

// observeGPUsWithin runs the GPU detector under the sweep's own budget.
//
// FINISH.md P3-2707. gpuObserver shells out to the platform detector and takes
// no context, so it sat OUTSIDE the deadline the rest of the report honours:
// a detector that hung held the whole response open past any budget, and the
// endpoint that was supposed to be bounded was bounded only in its network
// half. "A probe with no deadline is a hang" is the row, and this was the
// second one in the same handler.
//
// The goroutine is deliberately left to finish on its own rather than being
// killed: there is no way to interrupt an exec.Command the detector owns, and
// pretending otherwise would be worse than saying the answer did not arrive.
// It writes to a buffered channel nobody reads, so it cannot leak a blocked
// sender.
func observeGPUsWithin(ctx context.Context) []GPUObservation {
	done := make(chan []GPUObservation, 1)
	go func() { done <- gpuObserver() }()

	select {
	case obs := <-done:
		return obs
	case <-ctx.Done():
		// A non-answer is reported as a non-answer. P0-1340's rule: an absent
		// measurement is never recorded as a measurement of absence, so this
		// is an Error rather than an empty list.
		return []GPUObservation{{
			Source: "backend detector (internal/detect)",
			Error: "the GPU detector did not answer within this sweep's budget, so this report " +
				"says nothing about the GPUs on this machine either way",
		}}
	}
}

// notSweptReport is what `doctor` renders when no sweep was performed.
func notSweptReport(reason string) *InferenceReport {
	return &InferenceReport{
		Swept:          false,
		NotSweptReason: reason,
		GeneratedAt:    time.Now().UTC().Format(time.RFC3339),
		GPUs:           gpuObserver(),
		Sweeps:         []SweepResult{},
		SourcesSkipped: []SkippedSource{},
		PortsProbed:    []int{},
		Features:       undeterminedGates(),
	}
}

// undeterminedGates states the requirement without pretending to a verdict.
//
// A gate that says NOT READY after nothing was probed is a confident negative
// derived from never having looked -- the same defect as the empty ledger, and
// it would send a user off to install a second model they already have.
func undeterminedGates() []FeatureGate {
	var out []FeatureGate
	for _, g := range featureGates(nil) {
		out = append(out, FeatureGate{
			Feature:    g.Feature,
			Determined: false,
			Ready:      false,
			Requires:   g.Requires,
			Observed:   "not determined - no sweep ran",
			Remedies:   []string{},
		})
	}
	return out
}

// skippedSources names the sources this run did not touch. A source that was
// not looked at must be visible, or its absence reads as an answer.
func skippedSources(opts SweepOptions) []SkippedSource {
	out := []SkippedSource{}
	if !opts.Tailscale {
		out = append(out, SkippedSource{
			Source: SourceTailscale,
			// FINISH.md P0-446. Was "opt-in, not run. `rigrun doctor
			// --tailscale` probes the machines on your tailnet". [[P0-243]]
			// filed this and did NOT fix it, on the grounds that the string is
			// shared with the CLI and that is a two-consumer design call. It
			// is -- and the answer to a two-consumer string is not a second
			// copy of the sentence, it is to say what was NOT DONE and let
			// each consumer offer its own control. The CLI already prints its
			// own flags in its own help; the desktop has a sweep control.
			Reason: "opt-in, not run. Sweeping a tailnet probes other machines, so RigRun does not do it unasked",
		})
	}
	if !opts.LAN {
		out = append(out, SkippedSource{
			Source: SourceLAN,
			// P0-446, same shape as Tailscale above.
			Reason: "opt-in, not run. Sweeping the local network is a scan of other people's machines, so RigRun does not do it unasked",
		})
	}
	if len(opts.Configured) == 0 {
		out = append(out, SkippedSource{
			Source: SourceConfigured,
			Reason: "no endpoint is configured, so there was none to ask about",
		})
	}
	out = append(out, SkippedSource{
		Source: SourceCloud,
		Reason: "not probed by doctor; a cloud key is checked by the OpenRouter health check above",
	})
	return out
}

func portsProbedFor(opts SweepOptions) []int {
	seen := map[int]bool{}
	var out []int
	add := func(ports []Port) {
		for _, p := range ports {
			if !seen[p.Number] {
				seen[p.Number] = true
				out = append(out, p.Number)
			}
		}
	}
	if opts.Local {
		add(LocalPorts)
	}
	if opts.Tailscale || opts.LAN {
		add(RemotePorts)
	}
	sort.Ints(out)
	return out
}

// THE AGENTIC GATE - design section 4

// agenticRoleCount is the number of DISTINCT models agentic build needs:
// coder, verifier, breaker. A verifier that is the same model as the coder
// agrees with itself, which is why the requirement is distinctness and not
// three sessions of one model.
const agenticRoleCount = 3

// FeatureGatesFor is featureGates under an exported name.
//
// EXPORTED FOR internal/cli. Its doctor tests drive the gate logic directly --
// thirteen call sites -- and after the P3-205 move that is a cross-package
// call. Exporting the function beats duplicating the logic or making the tests
// assert less.
func FeatureGatesFor(sweeps []SweepResult) []FeatureGate { return featureGates(sweeps) }

func featureGates(sweeps []SweepResult) []FeatureGate {
	distinct := map[string]bool{}
	byPlace := map[string]int{}
	for _, r := range allResults(sweeps) {
		for _, id := range r.AnsweredModelIDs() {
			if distinct[id] {
				continue
			}
			distinct[id] = true
			place := "local"
			if r.Peer != nil && *r.Peer != "" {
				place = *r.Peer
			}
			byPlace[place]++
		}
	}
	return []FeatureGate{chatGate(distinct), agenticGate(distinct, byPlace)}
}

func allResults(sweeps []SweepResult) []ProbeResult {
	var out []ProbeResult
	for _, s := range sweeps {
		out = append(out, s.Results...)
	}
	return out
}

func chatGate(distinct map[string]bool) FeatureGate {
	g := FeatureGate{
		Feature:    "Chat",
		Determined: true,
		Requires:   "1 model that completed a round-trip",
		Remedies:   []string{},
	}
	if len(distinct) == 0 {
		g.Observed = "0 models answered"
		// P0-446. These three were literally called `Remedies` and two of them
		// were shell commands -- `ollama serve`, `ollama pull gemma4:e4b`,
		// `rigrun doctor --tailscale` -- shipped over HTTP to a desktop that
		// has buttons for all three. Every one of them is something RigRun
		// does itself: setup:install-ollama, setup:start-ollama,
		// setup:pull-model, the discovery sweep, and Settings -> Backend.
		//
		// A remedy is now stated as an OUTCOME rather than an invocation, so a
		// renderer can attach whichever control it owns and the CLI can
		// attach its own.
		g.Remedies = []string{
			"run a model on this machine — RigRun can install the engine and download a model itself",
			"point RigRun at a model server you already run, in Settings -> Backend",
			"add an API key for a cloud provider",
		}
		return g
	}
	g.Ready = true
	g.Observed = pluralModels(len(distinct)) + " answered"
	return g
}

func agenticGate(distinct map[string]bool, byPlace map[string]int) FeatureGate {
	g := FeatureGate{
		Feature:    "Agentic build",
		Determined: true,
		Requires:   fmt.Sprintf("%d distinct models it can reach (coder, verifier, breaker)", agenticRoleCount),
		Observed:   pluralModels(len(distinct)) + " answered" + whereClause(byPlace),
		Remedies:   []string{},
	}
	if len(distinct) >= agenticRoleCount {
		g.Ready = true
		return g
	}
	// The remedies are NAMED, per section 4. "Not available" without a remedy
	// is exactly how a feature becomes a thing that mysteriously does not work.
	g.Remedies = []string{
		"point RigRun at a multi-model server on your tailnet or LAN (one process per model)",
		"add an API key - each role can use a different cloud model",
	}
	return g
}

// PluralModels and AllResults are exported for internal/cli's renderer, which
// stayed behind when the report moved (P3-205). Two one-line helpers shared is
// better than two copies that can disagree about a word.
func PluralModels(n int) string { return pluralModels(n) }

func AllResults(sweeps []SweepResult) []ProbeResult { return allResults(sweeps) }

func pluralModels(n int) string {
	if n == 1 {
		return "1 model"
	}
	return fmt.Sprintf("%d models", n)
}

func whereClause(byPlace map[string]int) string {
	if len(byPlace) == 0 {
		return ""
	}
	places := make([]string, 0, len(byPlace))
	for p := range byPlace {
		places = append(places, p)
	}
	sort.Strings(places)
	parts := make([]string, 0, len(places))
	for _, p := range places {
		parts = append(parts, fmt.Sprintf("%d on %s", byPlace[p], p))
	}
	return " (" + strings.Join(parts, ", ") + ")"
}
