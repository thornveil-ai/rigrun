// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"fmt"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/discovery"
)

// The agentic gate — say what the feature needs, before offering it.
//
// ref-absent: _private_docs/INFERENCE-DISCOVERY-DESIGN.md — internal design note,
//   gitignored; cited for provenance. The requirement is stated in full below.
// _private_docs/INFERENCE-DISCOVERY-DESIGN.md §4. Agentic build needs THREE
// DISTINCT MODELS: a coder, a verifier that did not write the code, and a
// breaker that attacks it. Nothing in the product said so. A user with one
// local model met "Build (agentic)" as a checkbox that turned on, ran, and
// produced a stack where one model reviewed its own work — and no line
// anywhere told them why the checking was worthless.
//
// Meanwhile the machine this feature was BUILT FOR has three models serving on
// its own tailnet — qwen3.8-27b, muse-glimmer-30b, gemma4-26b-a4b, 96 GB of
// them — and RigRun had no path to any of them.
//
// This is P3-127's lesson applied before shipping instead of after. A/B testing
// rendered "Win Rate: 0.0%" for NO DATA and painted Model A green as the winner
// at zero requests; Wave 35B deleted it rather than let it keep asserting. The
// same shape was about to ship here: a feature rendering as available while the
// thing it requires does not exist. So:
//
//   - NEVER render the feature as available when it cannot run.
//   - When it cannot run, say what is missing AND name the remedies.
//   - NO FALLBACK. Two models is NOT READY. It is never three roles with one
//     model quietly playing two parts, because a verifier that is the same
//     model as the coder agrees with itself, and the resulting green badge is
//     worse than a refusal.
//
// Availability is a CONCLUSION drawn here from `answered: true`, never a field
// a producer asserts (§9). Nothing in this file trusts a model list.

// GateRequiredModels is how many DISTINCT models agentic build needs.
//
// Three, one per checking role: coder writes, verifier grades against criteria
// it was given before the code existed, breaker attacks the result. The tester
// role is optional and may share a model — it writes tests from the
// specification and never sees the implementation, so it is not part of the
// independence requirement.
const GateRequiredModels = 3

// ProbedModel is one model that COMPLETED a round-trip.
//
// ADAPTER SHAPE. This is §9's `serving.models[]` entry flattened with the
// endpoint identity that owns it, so the gate can be a pure function over a
// flat list instead of walking a nested document. It is a projection of
// discovery's ProbeResult, not a second contract: when 35.5A's
// internal/discovery package lands, RoundTripInventory below is the single
// place that changes.
//
// Every field here is something that HAPPENED. There is no "available".
type ProbedModel struct {
	// Endpoint is the base URL that served it, e.g. http://100.64.0.1:8087.
	Endpoint string `json:"endpoint"`
	// Source is where it was found: local | tailscale | lan | cloud | configured.
	Source string `json:"source"`
	// Peer is the hostname when known, else empty.
	Peer string `json:"peer,omitempty"`
	// ID is the model id exactly as the endpoint reports it.
	ID string `json:"id"`
	// Answered is true only when a completion round-trip returned usable text.
	Answered bool `json:"answered"`
	// ContentField records WHERE the text arrived: content | reasoning | none.
	//
	// Recorded because two of the three models on the machine this was built
	// for answer via `reasoning`. A consumer reading only `content` marks them
	// dead. See §9 and TestAgenticGateCountsReasoningModels.
	ContentField string `json:"content_field"`
	// ReasoningModel is true when the answer arrived via `reasoning`.
	ReasoningModel bool `json:"reasoning_model"`
	// CompletionMS is how long the round-trip took.
	CompletionMS int `json:"completion_ms"`
	// ProbeTokens is the budget the probe was given, so a later reader can tell
	// "the budget was too small" from "the model is broken". At max_tokens 16
	// both reasoning models above look completely dead.
	ProbeTokens int `json:"probe_tokens"`
	// Reason is why it is not usable, when Answered is false.
	Reason string `json:"reason,omitempty"`
	// Unchecked separates "was never asked" from "did not answer".
	//
	// Carried through from discovery.DeadModel rather than re-derived: the
	// prober is the only party that knows whether it ran out of budget, and
	// a second guess here (matching on the reason string) would disagree with
	// it the first time the transport worded the error differently.
	Unchecked bool `json:"unchecked,omitempty"`
}

// GateGroup is one place models were found, and how many answered there.
//
// Grouped because "3 on rigrun-elite" is the line the user needs and three
// bare URLs is not.
type GateGroup struct {
	// Label names the place: a peer hostname, "local", or a provider.
	Label string `json:"label"`
	// Source is local | tailscale | lan | cloud | configured.
	Source string `json:"source"`
	// Count is how many DISTINCT models answered here.
	Count int `json:"count"`
	// Models are their ids, sorted, so the line is stable between renders.
	Models []string `json:"models"`
}

// Remedy kinds. Each is a thing the user can DO, named so the UI can render it
// in the user's own language rather than echoing a server string.
const (
	// RemedyMultiModelServer — point RigRun at a machine already serving
	// several models. This is the local-first remedy and is listed first
	// (§6): a rig on your tailnet is your machine, your weights, your network.
	RemedyMultiModelServer = "multi_model_server"
	// RemedyCloudRoles — add an API key and give each role a different cloud
	// model. A first-class remedy, not a downgrade: three distinct cloud models
	// check each other exactly as well as three local ones.
	RemedyCloudRoles = "cloud_roles"
	// RemedyEnableCloudRoles — a key is already configured but cloud roles are
	// off. Naming this separately matters: turning cloud on is a decision the
	// user makes explicitly (P0-105 — a quality slider silently switched Cloud
	// on), so the gate offers the control, it does not operate it.
	RemedyEnableCloudRoles = "enable_cloud_roles"
	// RemedyConfigureArchitect — name a planning model and a key for the
	// architect. It is its own remedy and not a flavour of RemedyCloudRoles:
	// cloud BUILD ROLES send the user's code to a third party and are an
	// explicit opt-in (P0-105), while the architect only ever sees the goal
	// and the plan. Collapsing the two would make configuring a planner look
	// like consenting to upload an implementation.
	RemedyConfigureArchitect = "configure_architect"
)

// GateRemedy is one named way out of NOT READY.
type GateRemedy struct {
	Kind string `json:"kind"`
	// Detail carries any data the UI needs to fill its own sentence, such as
	// how many more distinct models are wanted.
	Detail string `json:"detail,omitempty"`
}

// ---------------------------------------------------------------------------
// FINISH.md P0-407 — A READINESS GATE CHECKS EVERY DEPENDENCY THE NEXT CLICK
// NEEDS, OR IT REPORTS THAT IT COULD NOT.
// ---------------------------------------------------------------------------
//
// Measured by 52A in a packaged build, and re-measured here before any of this
// was written: with three distinct models answering, this gate returned
// `ready=true` and the word "architect" appeared NOWHERE in the verdict --
// not in the summary, not in a remedy, not in a group label. The very next
// click then returned 412, because `newOrchestratorRunner` refuses without an
// architect model and six handlers construct the runner.
//
// That is worse than having no gate. A gate converts an unknown into a claim,
// and a claim about a dependency nobody looked at is the twelve-vacuous-gate
// shape: an answer shaped exactly like "nothing is wrong", produced by not
// asking.
//
// The repair is NOT "also check the architect" -- that fixes one instance and
// leaves the shape. It is that the verdict now CARRIES ITS OWN WORKING: every
// dependency the feature needs is listed with the state it was found in, and
// `Ready` is derived from that list rather than computed beside it. A
// dependency added later that nobody lists cannot be silently assumed
// satisfied, because it is not in the list at all -- and
// `internal/server/p0_560_*_test.go` reads the runner's source and fails if a
// precondition exists there with no dependency here.
//
// THREE STATES, NOT TWO. WAVES.md: 0 pass, 1 fail, **2 could not check**. A
// dependency whose configuration could not be read is UNKNOWN, and unknown is
// NOT READY -- never "probably fine". The real unknown is not hypothetical: an
// older backend answers this endpoint without a `dependencies` array at all,
// and a desktop that read its absence as "satisfied" would re-create the exact
// defect one layer up.

// Dependency names. Stable strings: the UI renders its own sentence per name
// through t(), and a test in internal/server matches the runner's preconditions
// against them.
const (
	// DepModels — three distinct models that each completed a round-trip.
	DepModels = "models"
	// DepArchitect — the planning model. Cloud-only today, and the sole
	// precondition `newOrchestratorRunner` refuses on.
	DepArchitect = "architect"
)

// DepState is the three-valued answer to "is this dependency satisfied?".
//
// `unknown` is the whole reason this is not a bool. A gate that cannot
// determine a dependency must say so; collapsing unknown into either satisfied
// or missing invents a measurement.
type DepState string

const (
	DepSatisfied DepState = "satisfied"
	DepMissing   DepState = "missing"
	DepUnknown   DepState = "unknown"
)

// GateDependency is one thing the feature needs, and how it was found.
type GateDependency struct {
	Name  string   `json:"name"`
	State DepState `json:"state"`
	// Detail is data for the UI's own sentence -- a count, a model id -- never
	// a pre-rendered English phrase.
	Detail string `json:"detail,omitempty"`
	// Remedy names the control that fixes this dependency, when it is not
	// satisfied. Empty when satisfied.
	Remedy string `json:"remedy,omitempty"`
}

// ArchitectPosture is what is known about the planning model.
//
// `Determined` is separate from `Model != ""` deliberately. "No architect is
// configured" and "we could not read the architect configuration" are different
// facts with different remedies, and only one of them is the user's to fix.
type ArchitectPosture struct {
	// Determined is whether the configuration could be READ at all. False
	// makes the dependency UNKNOWN, which is not ready and is not a failure.
	Determined bool `json:"determined"`
	// Model is the planning model id, empty when none is configured.
	Model string `json:"model,omitempty"`
	// BaseURL is where it would be asked. Carried so the UI can say which
	// provider a plan would be sent to before one is.
	BaseURL string `json:"base_url,omitempty"`
	// BlockedReason is non-empty when policy (such as Air-gapped posture)
	// forbids the configured architect or build role endpoints.
	BlockedReason string `json:"blocked_reason,omitempty"`
}

// CloudPosture is what the machine may do with cloud models, and what it has.
//
// Two booleans rather than one because they are different facts with different
// remedies: "you have no key" and "you have a key but have not turned this on"
// send the user to different places.
type CloudPosture struct {
	// KeyConfigured is whether any cloud credential exists.
	KeyConfigured bool `json:"key_configured"`
	// RolesEnabled is whether the user has EXPLICITLY allowed cloud models to
	// take build roles.
	//
	// Load-bearing. P0-105: a quality slider silently switched Cloud on, which
	// is how a local-first product ships a control that sends your code to a
	// third party without saying the word. Cloud models count toward the gate
	// ONLY when this is true. Never inferred from the presence of a key.
	RolesEnabled bool `json:"roles_enabled"`
}

// AgenticGate is the verdict: can agentic build run, and if not, what next.
//
// Deliberately structured rather than pre-rendered English. The UI writes the
// sentence through t() so it can be translated; the CLI writes it through
// Summary. One producer, two renderings, no drift.
type AgenticGate struct {
	// Required is GateRequiredModels, carried so a reader needs no constant.
	Required int `json:"required"`
	// Distinct is how many DISTINCT models completed a round-trip and are
	// eligible under the current cloud posture.
	Distinct int `json:"distinct"`
	// Ready is the conclusion, and the only thing the UI may gate on.
	//
	// DERIVED FROM Dependencies, never computed beside it. P0-407: this used
	// to mean "three distinct models answered", which is one of the feature's
	// two dependencies, and the product rendered it as though it were both.
	Ready bool `json:"ready"`
	// Dependencies is every dependency the feature needs, with the state it
	// was found in. The verdict's working, carried with the verdict.
	//
	// A consumer that wants to know WHY may read this; a consumer that finds a
	// dependency it does not recognise must treat the verdict as not ready
	// rather than ignore it.
	Dependencies []GateDependency `json:"dependencies"`
	// Unknown is true when at least one dependency could not be determined.
	//
	// Distinct from `!Ready`: "you are missing a second model" is the user's
	// to fix, "we could not find out" is ours, and a UI that shows the first
	// sentence for the second case sends someone to configure something that
	// may already be correct.
	Unknown bool `json:"unknown"`
	// Have is where those models are, grouped for rendering.
	Have []GateGroup `json:"have"`
	// Roles is the automatic assignment, present ONLY when Ready. An empty
	// Roles on a not-ready gate is the point: there is no partial stack.
	Roles []RoleAssignment `json:"roles,omitempty"`
	// Remedies are the named ways forward when not Ready. Empty when Ready.
	Remedies []GateRemedy `json:"remedies,omitempty"`
	// NotOffered lists what was found and could not be used, with the reason.
	// §3.2: the line "advertises 3 models, none answered (502)" is the whole
	// value, and a shape with nowhere to say it produces a UI that cannot.
	NotOffered []ProbedModel `json:"not_offered,omitempty"`
	// Cloud is the posture this verdict was reached under.
	Cloud CloudPosture `json:"cloud"`
	// ProbedAt is when the round-trips happened. §2 rule 4: a stale answer is
	// never presented as a live one, so the timestamp travels with the verdict.
	ProbedAt time.Time `json:"probed_at"`
}

// EvaluateAgenticGate decides whether agentic build can run, from probe results.
//
// Pure: same input, same verdict, no clock and no network. Everything expensive
// happened before it was called.
//
// `architect` is a REQUIRED argument rather than an option with a zero value
// that means "fine". Its zero value is `Determined: false`, which is UNKNOWN,
// which is not ready -- so a caller that forgets to supply it gets a refusal to
// investigate, not a green badge. That is the one design decision in this
// function: the failure mode of forgetting must be conservative.
func EvaluateAgenticGate(models []ProbedModel, cloud CloudPosture, architect ArchitectPosture, probedAt time.Time) AgenticGate {
	g := AgenticGate{
		Required: GateRequiredModels,
		Cloud:    cloud,
		ProbedAt: probedAt,
	}

	// Eligible = answered AND allowed by the cloud posture.
	//
	// A cloud model that answered is still not counted while cloud roles are
	// off. Counting it would let the gate flip to READY — and then a build to
	// send the user's code to a third party — off a control that never said
	// the word "cloud" (P0-105).
	var eligible []ProbedModel
	seen := map[string]bool{}
	for _, m := range models {
		if !m.Answered {
			// Found and not usable. Kept, with its reason, rather than dropped:
			// "0 models" and "3 models, none answered" are different problems
			// with different fixes, and only one of them is the user's.
			g.NotOffered = append(g.NotOffered, m)
			continue
		}
		if m.Source == sourceCloud && !cloud.RolesEnabled {
			continue
		}
		key := distinctKey(m.ID)
		if key == "" || seen[key] {
			// Distinctness is by MODEL, not by endpoint. Two servers on two
			// ports serving the same weights are one model, and pointing the
			// coder and the verifier at them is the self-agreement this whole
			// design exists to prevent.
			continue
		}
		seen[key] = true
		eligible = append(eligible, m)
	}

	g.Distinct = len(eligible)
	g.Have = groupForDisplay(eligible)

	// --- Dependency 1: three distinct models that answered. ---
	modelsDep := GateDependency{
		Name:   DepModels,
		State:  DepSatisfied,
		Detail: fmt.Sprintf("%d/%d", g.Distinct, GateRequiredModels),
	}
	roles := assignDistinctRoles(eligible)
	if g.Distinct < GateRequiredModels || len(roles) == 0 {
		// Belt and braces, kept from the count-only version: if the assigner
		// cannot produce an independent stack the dependency is NOT met,
		// whatever the count said — a READY verdict with no roles behind it is
		// precisely the assertion this file exists to stop.
		modelsDep.State = DepMissing
		modelsDep.Remedy = RemedyMultiModelServer
		roles = nil
	}

	// --- Dependency 2: the architect. ---
	//
	// P0-407. This dependency existed from the day the feature shipped and was
	// never checked, so the gate reported READY and the next click returned
	// 412. It is listed here whether or not it is satisfied, because a
	// dependency only mentioned when it fails is a dependency the user learns
	// about from an error.
	architectDep := architectDependency(architect)

	g.Dependencies = []GateDependency{modelsDep, architectDep}

	// --- The conclusion, derived from the list and from nothing else. ---
	g.Ready, g.Unknown = concludeFromDependencies(g.Dependencies)

	if g.Ready {
		g.Roles = roles
	} else {
		g.Roles = nil
		g.Remedies = remediesForDependencies(g.Dependencies, g.Distinct, cloud)
	}
	return g
}

// concludeFromDependencies derives the verdict from the dependency list and
// from nothing else.
//
// FINISH.md P3-1282. Extracted for the same reason `architectDependency` below
// was, and by the same argument: EvaluateAgenticGateArchitectOnly used to state
// its verdict as two literals — `g.Ready = false; g.Unknown = true` — under a
// comment reading "Same conclusion rule as EvaluateAgenticGate". A comment
// asserting agreement is not a check, and wave 56's whole finding is that one
// capability with two implementations passes every gate we own. There is now
// one conclusion rule and two callers of it, instead of two rules that happen
// to agree today.
//
// The SATISFIED/UNKNOWN/default shape is preserved exactly: any state that is
// not explicitly SATISFIED blocks, written as a `default` rather than as
// `case DepMissing` on purpose, so a state added later that nobody taught this
// switch about blocks rather than passes.
func concludeFromDependencies(deps []GateDependency) (ready, unknown bool) {
	ready = true
	for _, d := range deps {
		switch d.State {
		case DepSatisfied:
			// nothing to do
		case DepUnknown:
			unknown = true
			ready = false
		default:
			ready = false
		}
	}
	return ready, unknown
}

// architectDependency reads the architect posture into its dependency row.
//
// Extracted from EvaluateAgenticGate so that EvaluateAgenticGateArchitectOnly
// below answers the architect question with the SAME three-way switch rather
// than a second copy of it. Two spellings of "is the architect configured" is
// how a gate and a runner come to disagree, which is the defect P0-407 was.
func architectDependency(architect ArchitectPosture) GateDependency {
	dep := GateDependency{Name: DepArchitect}
	switch {
	case !architect.Determined:
		dep.State = DepUnknown
		// No remedy: we do not know what is wrong, so we must not name a fix.
		// Inventing one here is the "correct diagnosis, wrong homework" shape
		// with the diagnosis missing too.
	case strings.TrimSpace(architect.Model) == "":
		dep.State = DepMissing
		dep.Remedy = RemedyConfigureArchitect
	case strings.TrimSpace(architect.BlockedReason) != "":
		dep.State = DepMissing
		dep.Remedy = RemedyConfigureArchitect
		dep.Detail = strings.TrimSpace(architect.BlockedReason)
	default:
		dep.State = DepSatisfied
		dep.Detail = strings.TrimSpace(architect.Model)
	}
	return dep
}

// ModelsNotChecked is the models dependency's detail when the probe was
// deliberately skipped. It is not "0 models"; see
// EvaluateAgenticGateArchitectOnly.
const ModelsNotChecked = "not checked"

// EvaluateAgenticGateArchitectOnly answers the gate from the architect alone,
// WITHOUT a model probe, for the case where that answer is already determinate.
//
// P0-1047. `handleOrchestratorAgenticGate` ran `discovery.Sweep` first and read
// the architect last. The sweep issues a real completion against every model it
// can find -- 90 seconds on a cold local stack, by design and correctly -- and
// `s.architectEndpoint()` is an in-memory configuration read with no I/O at
// all. So on a machine with no architect the verdict was knowable in
// microseconds and was delivered in a minute and a half, inside a dropdown
// menu: the 2026-09-15 audit timed the row at t+0s "Checking which models can
// be reached…" and t+90s "Needs a planning model for the architect. Settings →
// Agentic → Architect, and RigRun sets it up from there." The verdict is
// excellent and essentially nobody reads it, because the wait is far longer
// than the interaction it lives inside.
//
// A missing architect blocks the gate whatever the models say, so nothing about
// the answer changes -- only how long it takes.
//
// THE MODELS DEPENDENCY IS REPORTED UNKNOWN, NOT ZERO. "We did not look" and
// "there is nothing out there" are different facts and this file exists to keep
// them apart; claiming 0/3 from a probe that never ran would be exactly the
// fabricated measurement the rest of this package refuses to make.
func EvaluateAgenticGateArchitectOnly(cloud CloudPosture, architect ArchitectPosture, probedAt time.Time) AgenticGate {
	g := AgenticGate{
		Required: GateRequiredModels,
		Cloud:    cloud,
		ProbedAt: probedAt,
		Have:     []GateGroup{},
		Dependencies: []GateDependency{
			{Name: DepModels, State: DepUnknown, Detail: ModelsNotChecked},
			architectDependency(architect),
		},
	}
	// P3-1282. The conclusion is DERIVED here, by the same function
	// EvaluateAgenticGate calls, rather than written out as two literals under
	// a comment claiming they agree. With a models dependency of UNKNOWN the
	// answer is not-ready-and-unknown whatever the architect turns out to be,
	// so the values do not change — only the number of places that decide them.
	g.Ready, g.Unknown = concludeFromDependencies(g.Dependencies)
	g.Remedies = remediesForDependencies(g.Dependencies, 0, cloud)
	return g
}

// remediesForDependencies names the ways out, one dependency at a time.
//
// Ordering is the local-first commitment made concrete (§6) and then the
// architect, because a user short of models has a bigger problem than a user
// short of a planner. Every unsatisfied dependency contributes; an UNKNOWN one
// contributes nothing, because there is no honest fix to name for a state we
// could not read.
func remediesForDependencies(deps []GateDependency, distinct int, cloud CloudPosture) []GateRemedy {
	var out []GateRemedy
	for _, d := range deps {
		if d.State != DepMissing {
			continue
		}
		switch d.Name {
		case DepModels:
			out = append(out, remediesFor(distinct, cloud)...)
		case DepArchitect:
			out = append(out, GateRemedy{Kind: RemedyConfigureArchitect})
		}
	}
	return out
}

// sourceCloud is the one source value that carries a privacy consequence.
const sourceCloud = "cloud"

// distinctKey normalises a model id for identity comparison.
//
// Case and surrounding space only. Nothing clever: "qwen3.8-27b" and
// "Qwen3.8-27B" are one model, while "gemma4-26b-a4b" and "gemma4:12b" are two,
// and no heuristic here is allowed to decide otherwise. Guessing that two
// differently-named ids are "really" the same model would collapse a legitimate
// stack; guessing the reverse would manufacture independence that is not there.
func distinctKey(id string) string { return strings.ToLower(strings.TrimSpace(id)) }

// groupForDisplay collapses models into one line per place they were found.
func groupForDisplay(models []ProbedModel) []GateGroup {
	var order []string
	byLabel := map[string]*GateGroup{}
	for _, m := range models {
		label := placeOf(m)
		g, ok := byLabel[label]
		if !ok {
			g = &GateGroup{Label: label, Source: m.Source}
			byLabel[label] = g
			order = append(order, label)
		}
		g.Count++
		g.Models = append(g.Models, m.ID)
	}
	out := make([]GateGroup, 0, len(order))
	for _, label := range order {
		g := byLabel[label]
		sort.Strings(g.Models)
		out = append(out, *g)
	}
	return out
}

// placeOf names WHERE a model lives, in words a person would use.
//
// The ledger line is "You have 3 on X", and X has to be somewhere. Three
// fallbacks, in decreasing order of how much the user would recognise it:
//
//	the peer hostname   "rigrun-elite"   — a tailnet peer has one
//	the endpoint host   "100.64.0.1" — a typed-in address does not
//	the source          "local"          — last resort
//
// Loopback becomes "this machine" because "You have 2 on 127.0.0.1" is a
// sentence about an IP address rather than about the user's laptop, and
// falling all the way through to the source produced "You have 3 on
// configured", which names a category instead of a place.
func placeOf(m ProbedModel) string {
	if p := strings.TrimSpace(m.Peer); p != "" {
		return localName(p)
	}
	if u, err := url.Parse(m.Endpoint); err == nil && u.Hostname() != "" {
		return localName(u.Hostname())
	}
	return m.Source
}

func localName(host string) string {
	switch host {
	case "127.0.0.1", "localhost", "::1", "[::1]":
		return "this machine"
	}
	return host
}

// remediesFor names the ways out, local first.
//
// Ordering is the local-first commitment made concrete (§6): your own hardware,
// wherever it is, before anyone else's. Cloud is never omitted — with a key,
// each role can be a different cloud model, and that is a real answer, not a
// consolation — but it is never first either.
func remediesFor(distinct int, cloud CloudPosture) []GateRemedy {
	short := GateRequiredModels - distinct
	if short < 0 {
		short = 0
	}
	out := []GateRemedy{{
		Kind:   RemedyMultiModelServer,
		Detail: fmt.Sprintf("%d", short),
	}}
	if cloud.KeyConfigured && !cloud.RolesEnabled {
		out = append(out, GateRemedy{Kind: RemedyEnableCloudRoles})
	} else if !cloud.KeyConfigured {
		out = append(out, GateRemedy{Kind: RemedyCloudRoles})
	}
	return out
}

// assignDistinctRoles gives every required role its own model, largest to coder.
//
// Two rules, both paid for:
//
//   - LARGEST TO CODER. Spreading across endpoints alone once put a 4B model
//     on the coder while a 27B checked its work, which is backwards: the coder
//     writes every line and the checkers only judge what it produced.
//   - NEVER THE SAME MODEL TWICE among the three required roles. This returns
//     nil rather than reuse one. A stack that reuses a model reports the same
//     green badges as one that does not, which makes the reuse invisible at
//     exactly the moment it matters.
//
// The optional tester is the one place a model may repeat, and only after all
// three required roles have their own: it writes tests from the specification
// and never sees the implementation, so it is not part of the independence
// requirement. Its reuse is stated in Why rather than left to be discovered.
func assignDistinctRoles(eligible []ProbedModel) []RoleAssignment {
	if len(eligible) < GateRequiredModels {
		return nil
	}
	pool := append([]ProbedModel(nil), eligible...)
	sort.SliceStable(pool, func(i, j int) bool {
		return modelSizeHint(pool[i].ID) > modelSizeHint(pool[j].ID)
	})

	out := []RoleAssignment{
		{Role: "coder", BaseURL: pool[0].Endpoint, Model: pool[0].ID,
			Why: "the largest model found, because the coder writes every line"},
		{Role: "verifier", BaseURL: pool[1].Endpoint, Model: pool[1].ID,
			Why: "a different model from the coder — a verifier that is the same model as the coder agrees with itself"},
		{Role: "breaker", BaseURL: pool[2].Endpoint, Model: pool[2].ID,
			Why: "a third model, so the attack is written by neither the author nor its judge"},
	}

	tester := pool[1]
	why := "shares the verifier's model — the tester writes tests from the specification and never sees the implementation, so it is not part of the independence requirement"
	if len(pool) > GateRequiredModels {
		tester = pool[GateRequiredModels]
		why = "a fourth model was free, so the tests are written independently too"
	}
	return append(out, RoleAssignment{Role: "tester", BaseURL: tester.Endpoint, Model: tester.ID, Why: why})
}

// Summary renders the gate as the plain lines §4 specifies.
//
// For `rigrun doctor` and for logs. The UI does NOT use this — it renders the
// same struct through t() so the sentence can be translated — but both come
// from one verdict, so they cannot disagree about whether the feature works.
//
// DELIBERATE ZERO-CALLER in production code: 35.5B's `rigrun doctor` is the
// consumer and is being built concurrently. Exercised by
// TestAgenticGateSummaryStatesRequirementAndRemedies, which is what stops it
// rotting before doctor arrives.
func (g AgenticGate) Summary() string {
	var b strings.Builder
	fmt.Fprintf(&b, "Agentic build needs %d models it can reach.\n", g.Required)

	state := "NOT READY"
	if g.Ready {
		state = "READY"
	} else if g.Unknown {
		// Three exit codes, in prose. A reader must be able to tell "you are
		// short of something" from "we could not find out".
		state = "COULD NOT CHECK"
	}
	switch len(g.Have) {
	case 0:
		fmt.Fprintf(&b, "  %-32s %s\n", "You have 0", state)
	case 1:
		fmt.Fprintf(&b, "  %-32s %s\n", "You have "+describeGroup(g.Have[0]), state)
	default:
		// The verdict goes on its own line once, not on every group.
		//
		// Found live: two groups each printed "READY" beside a count of 2 and
		// 3, which reads as "two on this machine is READY" — a claim about a
		// group that is false on its own. Readiness is a property of the total.
		for _, grp := range g.Have {
			fmt.Fprintf(&b, "  You have %s\n", describeGroup(grp))
		}
		fmt.Fprintf(&b, "  %-32s %s\n", fmt.Sprintf("%d distinct models in total", g.Distinct), state)
	}
	// Every dependency, in the state it was found in — not only the failing
	// one. P0-407: the architect was a dependency this summary never
	// mentioned, so a reader could not tell it had not been checked from a
	// reader who could not tell it had passed.
	for _, d := range g.Dependencies {
		switch d.Name {
		case DepModels:
			continue // already reported, in models' own words, above.
		case DepArchitect:
			switch d.State {
			case DepSatisfied:
				fmt.Fprintf(&b, "  %-32s %s\n", "Architect "+d.Detail, "CONFIGURED")
			case DepUnknown:
				fmt.Fprintf(&b, "  %-32s %s\n", "Architect", "COULD NOT CHECK")
			default:
				fmt.Fprintf(&b, "  %-32s %s\n", "Architect", "NOT CONFIGURED")
			}
		}
	}
	for i, r := range g.Remedies {
		lead := "  Either:"
		if i > 0 {
			lead = "      or:"
		}
		switch r.Kind {
		case RemedyMultiModelServer:
			fmt.Fprintf(&b, "%s point RigRun at a multi-model server (Tailscale / LAN)\n", lead)
		case RemedyCloudRoles:
			fmt.Fprintf(&b, "%s add an API key — each role can use a different cloud model\n", lead)
		case RemedyEnableCloudRoles:
			fmt.Fprintf(&b, "%s turn on cloud build roles — you already have a key, and each role can use a different cloud model\n", lead)
		case RemedyConfigureArchitect:
			fmt.Fprintf(&b, "%s name a planning model for the architect in Settings → Agentic\n", lead)
		}
	}
	for _, m := range g.NotOffered {
		fmt.Fprintf(&b, "  %s %s — %s. Not offered.\n", m.Endpoint, m.ID, m.Reason)
	}
	return b.String()
}

// describeGroup renders one place as "3 on rigrun-elite (tailscale)".
func describeGroup(grp GateGroup) string {
	where := grp.Label
	if grp.Source != "" && grp.Source != grp.Label {
		where = fmt.Sprintf("%s (%s)", grp.Label, grp.Source)
	}
	return fmt.Sprintf("%d on %s", grp.Count, where)
}

// ---------------------------------------------------------------------------
// Filling the gate from discovery.
// ---------------------------------------------------------------------------

// ModelsFromProbeResults flattens discovery's per-endpoint results for the gate.
//
// THE ONE ADAPTER. `internal/discovery` owns the probe — the sweep, the
// round-trip, the 256-token floor, reading `reasoning` as well as `content`.
// Nothing here re-implements any of it, because a second probe is how the two
// come to disagree about whether a model works, and the whole failure this wave
// exists for was two sources of truth about what was running.
//
// What this does is a projection: one flat list of models the gate can count,
// plus every advertised id that failed, carrying its reason. Both halves
// matter. An endpoint that advertises three models and serves none must arrive
// as three refusals with reasons, not as silence — silence renders as "nothing
// found", which is the sentence that cost an hour.
//
// Endpoints that were reachable-but-not-serving, or refused outright, are NOT
// turned into per-model rows: there is no model to name. They belong in the
// discovery ledger, which renders ProbeResult directly.
func ModelsFromProbeResults(results []discovery.ProbeResult) []ProbedModel {
	var out []ProbedModel
	for _, r := range results {
		if r.Serving == nil {
			continue
		}
		peer := ""
		if r.Peer != nil {
			peer = *r.Peer
		}
		for _, m := range r.Serving.Models {
			out = append(out, ProbedModel{
				Endpoint:       r.Endpoint,
				Source:         string(r.Source),
				Peer:           peer,
				ID:             m.ID,
				Answered:       m.Answered,
				ContentField:   string(m.ContentField),
				ReasoningModel: m.ReasoningModel,
				CompletionMS:   int(m.CompletionMS),
				ProbeTokens:    m.ProbeTokens,
			})
		}
		for _, d := range r.Serving.AdvertisedButDead {
			out = append(out, ProbedModel{
				Endpoint:     r.Endpoint,
				Source:       string(r.Source),
				Peer:         peer,
				ID:           d.ID,
				Answered:     false,
				ContentField: string(discovery.FieldNone),
				Reason:       compactReason(d.Reason),
				Unchecked:    d.Unchecked,
			})
		}
	}
	return out
}

// compactReason flattens an upstream error into one readable line.
//
// Measured against the real proxy: its 502 arrives as a full HTML error
// document — DOCTYPE, head, body — and pasting that into a menu note or a
// ledger row produces a reason nobody can read. The reason is the entire value
// of a "not offered" line (§3.2), so it has to survive being rendered.
func compactReason(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	const max = 180
	if len(s) > max {
		s = s[:max] + "…"
	}
	return s
}
