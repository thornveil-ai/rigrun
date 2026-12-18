// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// doctor_inference_test.go - each test here is one line of the incident
// reconstructed in INFERENCE-DISCOVERY-DESIGN.md section 1, turned into
// something that fails.
//
// The reconstruction, and what pins each step:
//
//	:8090 advertised 3 models, served 0   TestLedgerSaysAProxyAdvertisedAndServedNothing
//	the same id appeared twice            TestDuplicateAdvertisedIDIsRenderedAsAnUpstreamDefect
//	5 guessed ports, then ss -ltnp        TestScopeNamesThePortsItDidNotProbe
//	a feature that mysteriously fails     TestAgenticGateNamesItsRemediesWhenNotReady
//	an empty ledger reading as "nothing"  TestReportThatDidNotSweepSaysSo
//	a phantom 8 GB display adapter        TestGPULineIsAttributedToTheBackendDetector
//
// The probe's own behaviour -- token budget, the `reasoning` field, dedup -- is
// internal/discovery's contract and is tested there. doctor is a CALLER; these
// tests are about what a caller does with the answer, which is where the
// reporting failures in section 1 actually lived.

package cli

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/discovery"
)

func strptr(s string) *string { return &s }

// deadProxySweep reproduces :8090: three ids advertised, one of them twice,
// every completion 502.
func deadProxySweep() discovery.SweepResult {
	peer := "rig-01"
	return discovery.SweepResult{
		Source:           discovery.SourceTailscale,
		EndpointsScanned: 18,
		Results: []discovery.ProbeResult{{
			Endpoint:  "http://100.64.0.1:8090",
			Source:    discovery.SourceTailscale,
			Peer:      &peer,
			LatencyMS: 4,
			ProbedAt:  time.Date(2026, 8, 26, 5, 41, 0, 0, time.UTC),
			Serving: &discovery.Serving{
				Models: []discovery.ModelProbe{},
				AdvertisedButDead: []discovery.DeadModel{
					{ID: "local", Reason: "502 Backend unavailable"},
					{ID: "llama4-maverick", Reason: "502 Backend unavailable"},
				},
				DuplicateIDs: []string{"llama4-maverick"},
			},
		}},
	}
}

func servingSweep(ids ...string) discovery.SweepResult {
	peer := "rig-01"
	s := discovery.SweepResult{
		Source:           discovery.SourceTailscale,
		EndpointsScanned: 18,
	}
	for i, id := range ids {
		s.Results = append(s.Results, discovery.ProbeResult{
			Endpoint:  "http://100.64.0.1:808" + string(rune('7'+i)),
			Source:    discovery.SourceTailscale,
			Peer:      &peer,
			LatencyMS: 4,
			Serving: &discovery.Serving{
				Models: []discovery.ModelProbe{{
					ID: id, Answered: true, CompletionMS: 1210,
					ContentField: discovery.FieldContent, ReasoningModel: true, ProbeTokens: 45,
				}},
				AdvertisedButDead: []discovery.DeadModel{},
				DuplicateIDs:      []string{},
			},
		})
	}
	return s
}

// TestLedgerSaysAProxyAdvertisedAndServedNothing is THE test.
//
// The requirement is not that the dead models are excluded -- any filter does
// that. It is that the report SAYS SO, in one line, with the reason. An hour
// of one session went to information that line already contained.
func TestLedgerSaysAProxyAdvertisedAndServedNothing(t *testing.T) {
	sweeps := []discovery.SweepResult{deadProxySweep()}
	out := RenderInferenceReport(&InferenceReport{
		Swept: true, GeneratedAt: "2026-08-26T05:41:00Z",
		Sweeps: sweeps, Features: featureGates(sweeps),
	})

	const want = "advertises 2 models, none answered (502 Backend unavailable). Not offered."

	// The line has to appear in BOTH halves of the ledger, and the halves are
	// asserted separately on purpose: a reader scanning the peer's rows and a
	// reader grepping the paste-into-a-bug-report block are different readers,
	// and satisfying one is not satisfying the other.
	idx := strings.Index(out, "Found but not usable")
	if idx < 0 {
		t.Fatalf("no 'found but not usable' block; design section 3.2 requires one, with "+
			"reasons:\n%s", out)
	}
	inLedger, inBlock := out[:idx], out[idx:]

	if !strings.Contains(inLedger, want) {
		t.Fatalf("the peer's own rows never say the proxy is dead. This is the exact class "+
			"of line that would have saved an hour, and it is missing.\nwant substring: %q\ngot:\n%s",
			want, inLedger)
	}
	if !strings.Contains(inBlock, want) {
		t.Fatalf("the 'found but not usable' block does not carry the reason:\n%s", inBlock)
	}
	// Fully qualified in that block, because it is what gets pasted and grepped.
	if !strings.Contains(inBlock, "100.64.0.1:8090") {
		t.Fatalf("the not-usable block does not carry host:port, so a pasted line means "+
			"nothing on its own:\n%s", inBlock)
	}
	// And it must never be offered as a capability. An offered model is the
	// only row that carries "via <field>, N tok"; a proxy that 502s every
	// completion must not produce one.
	if strings.Contains(out, " via ") {
		t.Fatalf("a proxy that 502s every completion produced an offered-model row. A "+
			"model list is a CLAIM, not a capability:\n%s", out)
	}
}

// TestDuplicateAdvertisedIDIsRenderedAsAnUpstreamDefect - /v1/models returned
// llama4-maverick twice. discovery reports it; doctor must not swallow it on
// the way to the screen.
func TestDuplicateAdvertisedIDIsRenderedAsAnUpstreamDefect(t *testing.T) {
	sweeps := []discovery.SweepResult{deadProxySweep()}
	out := RenderInferenceReport(&InferenceReport{
		Swept: true, GeneratedAt: "t", Sweeps: sweeps, Features: featureGates(sweeps),
	})
	if !strings.Contains(out, "upstream defect") || !strings.Contains(out, "llama4-maverick") {
		t.Fatalf("duplicate_ids reached doctor and died there. Silently collapsing a "+
			"repeated id hides a defect in the user's own proxy:\n%s", out)
	}
}

// TestReachableButNotServingIsItsOwnLine - :8788 on the reference box is an
// HTML control page. "Something is listening and it is not an inference
// server" is a different problem from "nothing is listening", with a different
// fix, and the ledger has to be able to tell them apart.
func TestReachableButNotServingIsItsOwnLine(t *testing.T) {
	sweeps := []discovery.SweepResult{{
		Source: discovery.SourceTailscale,
		Results: []discovery.ProbeResult{
			{
				Endpoint: "http://100.64.0.1:8788", Source: discovery.SourceTailscale,
				Peer: strptr("rig-01"), LatencyMS: 5,
				ReachableNotServing: &discovery.Reason{Reason: "GET /v1/models returned 404"},
			},
			{
				Endpoint: "http://127.0.0.1:1234", Source: discovery.SourceConfigured,
				Refused: &discovery.Reason{Reason: "connect: connection refused"},
			},
		},
	}}
	out := RenderInferenceReport(&InferenceReport{
		Swept: true, GeneratedAt: "t", Sweeps: sweeps, Features: featureGates(sweeps),
	})
	if !strings.Contains(out, "reachable in 5ms, GET /v1/models returned 404") {
		t.Fatalf("a reachable non-serving endpoint did not render with what happened:\n%s", out)
	}
	if !strings.Contains(out, "connect: connection refused") {
		t.Fatalf("a refusal rendered without its reason:\n%s", out)
	}
}

// TestSourceThatCouldNotBeSweptSaysWhy - "tailscale is not installed" is an
// answer. An empty Tailscale section is not.
func TestSourceThatCouldNotBeSweptSaysWhy(t *testing.T) {
	sweeps := []discovery.SweepResult{{
		Source:  discovery.SourceTailscale,
		Refused: &discovery.Reason{Reason: "tailscale CLI not found on PATH"},
		Notes:   []string{"not probed, reported offline by tailscale: [mdm-host]"},
	}}
	out := RenderInferenceReport(&InferenceReport{
		Swept: true, GeneratedAt: "t", Sweeps: sweeps, Features: featureGates(sweeps),
	})
	if !strings.Contains(out, "tailscale CLI not found on PATH") {
		t.Fatalf("a source that refused to be swept rendered as empty:\n%s", out)
	}
	if !strings.Contains(out, "reported offline by tailscale") {
		t.Fatalf("a note about what was skipped was dropped:\n%s", out)
	}
}

// THE AGENTIC GATE - design section 4

// TestAgenticGateNamesItsRemediesWhenNotReady - "not available" without a
// remedy is how a feature becomes a thing that mysteriously does not work.
func TestAgenticGateNamesItsRemediesWhenNotReady(t *testing.T) {
	gate := findGate(t, featureGates([]discovery.SweepResult{servingSweep("gemma4:e4b")}), "Agentic build")

	if gate.Ready {
		t.Fatal("agentic build declared READY with one model. Three roles sharing one " +
			"model means the verifier agrees with itself (design section 4)")
	}
	joined := strings.ToLower(strings.Join(gate.Remedies, " | "))
	if !strings.Contains(joined, "multi-model server") {
		t.Fatalf("remedy 1 (point at a multi-model server) missing: %v", gate.Remedies)
	}
	if !strings.Contains(joined, "api key") {
		t.Fatalf("remedy 2 (an API key per role) missing: %v", gate.Remedies)
	}

	out := renderFeatures([]FeatureGate{gate})
	if !strings.Contains(out, "NOT READY") {
		t.Fatalf("the gate rendered without its verdict:\n%s", out)
	}
	if !strings.Contains(out, "Either:") || !strings.Contains(out, "or:") {
		t.Fatalf("the remedies rendered without the choice they present:\n%s", out)
	}
}

// TestAgenticGateIsReadyOnThreeDistinctModels keeps the fix from degenerating
// into "always NOT READY".
func TestAgenticGateIsReadyOnThreeDistinctModels(t *testing.T) {
	sweeps := []discovery.SweepResult{servingSweep("qwen3.8-27b", "muse-glimmer-30b", "gemma4-26b-a4b")}
	gate := findGate(t, featureGates(sweeps), "Agentic build")
	if !gate.Ready {
		t.Fatalf("three distinct models that all answered is READY, got %+v", gate)
	}
	if !strings.Contains(gate.Observed, "rig-01") {
		t.Fatalf("the gate should say WHERE the models are, got %q", gate.Observed)
	}
}

// TestGateCountsDistinctModelsNotEndpoints - the same model served from three
// ports is one model. Three roles on one model is a verifier agreeing with
// itself, which is the failure the gate exists to prevent.
func TestGateCountsDistinctModelsNotEndpoints(t *testing.T) {
	sweeps := []discovery.SweepResult{servingSweep("same", "same", "same")}
	if gate := findGate(t, featureGates(sweeps), "Agentic build"); gate.Ready {
		t.Fatal("one model on three ports satisfied a gate that requires three DISTINCT models")
	}
}

// TestGateCountsOnlyModelsThatAnswered - availability is a conclusion drawn
// from a completed round-trip, never from a model list.
func TestGateCountsOnlyModelsThatAnswered(t *testing.T) {
	sweeps := []discovery.SweepResult{deadProxySweep()}
	if gate := findGate(t, featureGates(sweeps), "Agentic build"); gate.Ready {
		t.Fatal("advertised models satisfied the agentic gate. That is the pyros failure " +
			"under a different name: a model list is not a capability")
	}
	if gate := findGate(t, featureGates(sweeps), "Chat"); gate.Ready {
		t.Fatal("chat declared READY with zero completed round-trips")
	}
}

// THE LEDGER

// TestReportThatDidNotSweepSaysSo - an empty ledger reads like "nothing
// found", which is a different sentence from "we did not look".
func TestReportThatDidNotSweepSaysSo(t *testing.T) {
	out := RenderInferenceReport(notSweptReport("--no-probe was passed"))
	if !strings.Contains(out, "Discovery did not run") {
		t.Fatalf("a report with no sweep rendered as if it had looked and found nothing:\n%s", out)
	}
	if !strings.Contains(out, "--no-probe was passed") {
		t.Fatalf("the reason discovery did not run is missing:\n%s", out)
	}
}

// TestGatesAreUnknownNotNotReadyWhenNothingWasProbed - the third state.
//
// After --no-probe, "NOT READY, you have 0 models answered" is a confident
// negative derived from never having looked. It is the empty ledger wearing a
// different hat, and it would send a user off to install a second model they
// already have.
func TestGatesAreUnknownNotNotReadyWhenNothingWasProbed(t *testing.T) {
	report := notSweptReport("--no-probe was passed")

	for _, g := range report.Features {
		if g.Determined {
			t.Fatalf("gate %q claims a determined verdict after no sweep ran", g.Feature)
		}
		if len(g.Remedies) != 0 {
			t.Fatalf("gate %q prescribed remedies for a problem it never observed: %v",
				g.Feature, g.Remedies)
		}
	}

	out := RenderInferenceReport(report)
	if strings.Contains(out, "NOT READY") {
		t.Fatalf("a gate rendered NOT READY after nothing was probed. Not-determined is "+
			"a third state, not a softer no:\n%s", out)
	}
	if !strings.Contains(out, "UNKNOWN") || !strings.Contains(out, "no sweep ran") {
		t.Fatalf("the undetermined gates do not say they were never measured:\n%s", out)
	}
	// And the requirement is still stated -- a user is owed the bar even when
	// this run cannot say whether they clear it.
	if !strings.Contains(out, "3 distinct models") {
		t.Fatalf("the agentic requirement vanished along with the verdict:\n%s", out)
	}
}

// TestScopeNamesThePortsItDidNotProbe - the original session guessed
// 8080/8086/11434/1234/5000 and concluded the machine was empty. A user whose
// server is on an unlisted port must be able to see the gap.
func TestScopeNamesThePortsItDidNotProbe(t *testing.T) {
	r := &InferenceReport{
		Swept:       true,
		GeneratedAt: "2026-08-26T00:00:00Z",
		PortsProbed: []int{8000, 11434},
		SourcesSkipped: []SkippedSource{
			{Source: "tailscale", Reason: "opt-in, not run. `rigrun doctor --tailscale` probes the machines on your tailnet"},
		},
		Features: featureGates(nil),
	}
	out := RenderInferenceReport(r)
	if !strings.Contains(out, "8000 11434") {
		t.Fatalf("the ledger does not state which ports it probed:\n%s", out)
	}
	if !strings.Contains(out, "NOT looked for") {
		t.Fatalf("the ledger does not admit the ports it did not try:\n%s", out)
	}
	if !strings.Contains(out, "tailscale") || !strings.Contains(out, "--tailscale") {
		t.Fatalf("a skipped source must be named, with the flag that turns it on:\n%s", out)
	}
	// The probe parameters are part of the scope: at max_tokens 16 two healthy
	// models looked dead, and a reader has to be able to see the budget used.
	if !strings.Contains(out, "max_tokens 256") {
		t.Fatalf("the ledger does not state the token budget the probe used:\n%s", out)
	}
}

// TestLedgerIsTimestamped - every claim is a moment in time, never an
// assertion of permanent truth (design section 2 corollary 4).
func TestLedgerIsTimestamped(t *testing.T) {
	r := &InferenceReport{Swept: true, GeneratedAt: "2026-08-26T05:41:00Z", Features: featureGates(nil)}
	if !strings.Contains(RenderInferenceReport(r), "2026-08-26T05:41:00Z") {
		t.Fatal("the ledger carries no timestamp, so a stale paste is indistinguishable " +
			"from a live run")
	}
}

// TestLedgerNeverClaimsUnobservedCapability - a blunt vocabulary check. The
// output is a record of what happened; words that promise future behaviour do
// not belong in it.
func TestLedgerNeverClaimsUnobservedCapability(t *testing.T) {
	sweeps := []discovery.SweepResult{servingSweep("qwen3.8-27b"), deadProxySweep()}
	out := strings.ToLower(RenderInferenceReport(&InferenceReport{
		Swept: true, GeneratedAt: "t", Sweeps: sweeps, Features: featureGates(sweeps),
	}))
	for _, banned := range []string{"should work", "supported", "probably", "may be available"} {
		if strings.Contains(out, banned) {
			t.Fatalf("the ledger says %q. Every line must be something that happened:\n%s",
				banned, out)
		}
	}
}

// TestJSONCarriesTheContractShape - the consumers of --json are scripts and
// other agents, and a renamed or dropped field is silent breakage for both.
func TestJSONCarriesTheContractShape(t *testing.T) {
	sweeps := []discovery.SweepResult{servingSweep("qwen3.8-27b"), deadProxySweep()}
	raw, err := json.Marshal(&InferenceReport{
		Swept: true, GeneratedAt: "2026-08-26T05:41:00Z",
		GPUs:     []discovery.GPUObservation{{Name: "AMD Radeon RX 9070 XT", VRAMGB: vramPtr(16), VRAMKnown: true, VRAMSource: "windows-registry-qwMemorySize", Source: "backend detector"}},
		Sweeps:   sweeps,
		Features: featureGates(sweeps),
	})
	if err != nil {
		t.Fatalf("marshalling the report: %v", err)
	}
	body := string(raw)

	for _, field := range []string{
		// Section 9's ProbeResult, straight through from internal/discovery.
		`"endpoint"`, `"source"`, `"peer"`, `"latency_ms"`, `"probed_at"`,
		`"serving"`, `"reachable_not_serving"`, `"refused"`,
		`"models"`, `"advertised_but_dead"`, `"duplicate_ids"`,
		`"answered"`, `"completion_ms"`, `"content_field"`, `"reasoning_model"`,
		`"probe_tokens"`,
		// doctor's own additions: the timestamp, the GPU attribution, the
		// verdicts, and the flag that says whether anything was looked at.
		`"generated_at"`, `"swept"`, `"gpus"`, `"features"`, `"ready"`, `"remedies"`,
	} {
		if !strings.Contains(body, field) {
			t.Fatalf("field %s is missing from doctor --json:\n%s", field, body)
		}
	}

	// advertised_but_dead is REQUIRED, never omitted or null. An endpoint with
	// nowhere to say "advertised 3, served 0" produces a UI that cannot say it.
	if strings.Contains(body, `"advertised_but_dead":null`) {
		t.Fatal("advertised_but_dead serialised as null; it is a required array")
	}
	// Nothing in the shape asserts availability at the endpoint level.
	if strings.Contains(body, `"available"`) {
		t.Fatal(`the report grew an "available" field. Availability is a CONCLUSION a ` +
			`caller draws from answered:true, never a claim a producer makes`)
	}
}

// TestDoctorJSONWithoutASweepStillSaysSwept - the no-discovery caller must not
// emit a silently absent inference block.
func TestDoctorJSONWithoutASweepStillSaysSwept(t *testing.T) {
	raw, err := json.Marshal(DoctorData{
		Inference: notSweptReport("this caller did not request an inference sweep"),
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	body := string(raw)
	if !strings.Contains(body, `"swept":false`) && !strings.Contains(body, `"swept": false`) {
		t.Fatalf("doctor --json without a sweep must say swept:false, got:\n%s", body)
	}
	if !strings.Contains(body, "not_swept_reason") {
		t.Fatalf("swept:false with no reason is the empty ledger again:\n%s", body)
	}
}

// WIRING

// TestDoctorIsARegisteredSubcommand - P3-196: `rigrun <unknown>` silently
// starts an interactive chat instead of erroring, which is how `rigrun serve`,
// a command that does not exist, survived in the docs for months. A command
// that only APPEARS to work is worse than one that is missing, so `doctor`
// asserts its own registration and its flags.
func TestDoctorIsARegisteredSubcommand(t *testing.T) {
	original := os.Args
	t.Cleanup(func() { os.Args = original })

	os.Args = []string{"rigrun", "doctor"}
	cmd, args := Parse()
	if cmd != CmdDoctor {
		t.Fatalf("`rigrun doctor` dispatched to %v, not CmdDoctor. Under P3-196 an "+
			"unregistered subcommand falls through to the TUI and looks like it worked", cmd)
	}
	if args.JSON {
		t.Fatal("--json defaulted on")
	}

	os.Args = []string{"rigrun", "doctor", "--json", "--tailscale", "--lan", "--no-probe"}
	cmd, args = Parse()
	if cmd != CmdDoctor {
		t.Fatalf("`rigrun doctor` with flags dispatched to %v", cmd)
	}
	if !args.JSON {
		t.Fatal("--json was not parsed")
	}
	for _, flag := range []string{"tailscale", "lan", "no-probe"} {
		if args.Options[flag] != "true" {
			t.Fatalf("--%s was not parsed, got Options=%v", flag, args.Options)
		}
	}

	// The control: an unknown subcommand does NOT reach CmdDoctor, so this
	// test cannot pass by accident on a fall-through.
	os.Args = []string{"rigrun", "doktor"}
	if cmd, _ = Parse(); cmd == CmdDoctor {
		t.Fatal("a misspelled subcommand reached CmdDoctor; the dispatch is not exact")
	}
}

// TestTailscaleAndLANAreOptIn - design section 9 decision 1. Both touch
// machines other than this one; that is a sentence the user reads, not an
// assumption the tool makes.
func TestTailscaleAndLANAreOptIn(t *testing.T) {
	// FINISH.md P3-205 moved the report builder — and the `discoverFn` seam with
	// it — into internal/discovery, which is where ProbeResult already lived.
	// SetDiscoverFnForTest returns its own restore func, so the save/restore
	// pair these tests used to carry is gone.
	var seen discovery.SweepOptions
	t.Cleanup(discovery.SetDiscoverFnForTest(
		func(_ context.Context, opts discovery.SweepOptions) []discovery.SweepResult {
			seen = opts
			return nil
		}))

	report := doctorInferenceReport(Args{Options: map[string]string{}})
	if seen.Tailscale {
		t.Fatal("the Tailscale sweep ran without --tailscale. It probes machines the user owns")
	}
	if seen.LAN {
		t.Fatal("the LAN sweep ran without --lan. It is a subnet scan")
	}
	if !seen.Local {
		t.Fatal("the local sweep did not run; it is four connects to loopback and it is " +
			"the answer to the question this command is most often asked")
	}

	// And the skipped sources are NAMED, with the flag that enables them.
	//
	// RETARGETED, not relaxed. This asserted the flag name inside
	// discovery.SkippedSource.Reason. P0-446 took it out of there deliberately:
	// that string is ALSO served over HTTP, and a desktop user reading "run
	// with --tailscale" has been handed a terminal errand for a control the app
	// already owns. The shared string now says only what was NOT DONE, and each
	// consumer attaches its own control.
	//
	// So the property is unchanged and its home moved: the CLI must still tell
	// its user how to turn a skipped sweep on. Asserting it on renderScope is
	// what makes that true of the thing a person actually reads, rather than of
	// a struct field two consumers disagree about.
	//
	// Checked against the RENDERED output for that reason -- a fix that satisfied
	// the struct and never reached the screen is the defect this wave is about.
	rendered := renderScope(report)
	if !strings.Contains(rendered, "--tailscale") || !strings.Contains(rendered, "--lan") {
		t.Fatalf("a source that was not swept must be rendered with the flag that "+
			"turns it on, got:\n%s", rendered)
	}

	// The shared string must NOT carry the flag, or P0-446 has regressed and a
	// desktop reader is being handed a command again. This half is what stops
	// the assertion above from being satisfied by putting it back.
	for _, s := range report.SourcesSkipped {
		if strings.Contains(s.Reason, "--") {
			t.Fatalf("the shared reason for %q names a flag (%q). That string is "+
				"served over HTTP too; the control belongs to each consumer.",
				s.Source, s.Reason)
		}
	}

	// Opting in must actually reach discovery.
	t.Cleanup(discovery.SetDiscoverFnForTest(
		func(_ context.Context, opts discovery.SweepOptions) []discovery.SweepResult {
			seen = opts
			return nil
		}))
	doctorInferenceReport(Args{Options: map[string]string{"tailscale": "true", "lan": "true"}})
	if !seen.Tailscale || !seen.LAN {
		t.Fatalf("--tailscale/--lan did not reach discovery.SweepOptions, got %+v", seen)
	}
}

// TestNoNetworkDoesNotProbe - IL5 SC-7. `--no-network` must mean no endpoint
// was contacted, and the report must say that rather than imply emptiness.
func TestNoNetworkDoesNotProbe(t *testing.T) {
	t.Cleanup(discovery.SetDiscoverFnForTest(
		func(context.Context, discovery.SweepOptions) []discovery.SweepResult {
			t.Fatal("doctor probed the network with --no-network set")
			return nil
		}))

	report := doctorInferenceReport(Args{NoNetwork: true, Options: map[string]string{}})
	if report.Swept {
		t.Fatal("swept=true with --no-network")
	}
	if !strings.Contains(report.NotSweptReason, "no-network") {
		t.Fatalf("the reason does not name --no-network: %q", report.NotSweptReason)
	}
}

// TestGPULineIsAttributedToTheBackendDetector - design section 2 corollary 5.
// The backend read "AMD Radeon RX 9070 XT (16 GB VRAM)" while the desktop
// renderer reported a phantom "Virtual Display Driver with 8 GB VRAM"
// (P0-134). Unattributed, a phantom adapter is indistinguishable from a real
// one, so the line names the component that produced it.
func TestGPULineIsAttributedToTheBackendDetector(t *testing.T) {
	t.Cleanup(discovery.SetGPUObserverForTest(func() []discovery.GPUObservation {
		return []discovery.GPUObservation{{
			Name: "AMD Radeon RX 9070 XT", VRAMGB: vramPtr(16), VRAMKnown: true,
			VRAMSource: "windows-registry-qwMemorySize", Type: "AMD",
			Source: "backend detector (internal/detect)",
		}}
	}))

	out := RenderInferenceReport(notSweptReport("test"))
	if !strings.Contains(out, "AMD Radeon RX 9070 XT, 16 GB VRAM") {
		t.Fatalf("the GPU line does not carry what the detector reported:\n%s", out)
	}
	if !strings.Contains(out, "backend detector") {
		t.Fatalf("the GPU line does not attribute itself to the component that knows:\n%s", out)
	}
}

// TestGPUDetectionFailureIsReportedNotHidden - a detector that errors must not
// produce a blank line that reads like "no GPU".
func TestGPUDetectionFailureIsReportedNotHidden(t *testing.T) {
	t.Cleanup(discovery.SetGPUObserverForTest(func() []discovery.GPUObservation {
		return []discovery.GPUObservation{{Source: "backend detector", Error: "nvidia-smi not on PATH"}}
	}))
	out := RenderInferenceReport(notSweptReport("test"))
	if !strings.Contains(out, "detection failed: nvidia-smi not on PATH") {
		t.Fatalf("a failed GPU detection rendered as absence rather than as a failure:\n%s", out)
	}
}

func findGate(t *testing.T, gates []FeatureGate, name string) FeatureGate {
	t.Helper()
	for _, g := range gates {
		if g.Feature == name {
			return g
		}
	}
	t.Fatalf("no feature gate named %q in %+v", name, gates)
	return FeatureGate{}
}

// vramPtr is the shape a KNOWN VRAM figure travels in. P0-163 made
// GPUObservation.VRAMGB a pointer so an unmeasured machine has no number for a
// client to render; a test that still passed a bare 16 would not compile, which
// is the point.
func vramPtr(v uint32) *uint32 { return &v }

// TestGPULineSaysUnknownRatherThanZero - P0-163.
//
// The ledger and `rigrun doctor` print the same observation. Before this row,
// GPUObservation carried a plain uint32 and the backend's CPU fallback returned
// a hardcoded 4, so a machine with an unreadable GPU printed "CPU Only, 4 GB
// VRAM (backend detector (internal/detect))" - a fabricated number wearing a
// provenance label.
//
// REVERT CHECK: change the VRAMKnown branch in renderGPUs back to
// `fmt.Sprintf("%s, %d GB VRAM", g.Name, g.VRAMGB)` and this fails.
func TestGPULineSaysUnknownRatherThanZero(t *testing.T) {
	t.Cleanup(discovery.SetGPUObserverForTest(func() []discovery.GPUObservation {
		return []discovery.GPUObservation{{
			Name: "CPU Only", VRAMGB: nil, VRAMKnown: false,
			VRAMSource: "probe-failed", Type: "CPU",
			Source: "backend detector (internal/detect)",
		}}
	}))

	out := RenderInferenceReport(notSweptReport("test"))
	if !strings.Contains(out, "CPU Only, VRAM unknown (probe-failed)") {
		t.Fatalf("an unmeasured GPU did not render as unknown:\n%s", out)
	}
	for _, banned := range []string{"0 GB VRAM", "4 GB VRAM", "8 GB VRAM"} {
		if strings.Contains(out, banned) {
			t.Fatalf("the GPU line printed %q for a VRAM nobody measured:\n%s", banned, out)
		}
	}
	// The PROBE is named, not only the process. "detected by backend detector"
	// on a hardcoded constant converts a guess into evidence.
	if !strings.Contains(out, "probe-failed via backend detector") {
		t.Fatalf("the GPU line does not name the probe that came back empty:\n%s", out)
	}
}
