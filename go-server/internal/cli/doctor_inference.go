// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// doctor_inference.go - the inference-capability half of `rigrun doctor`.
//
// WHY THIS EXISTS, in one paragraph, because the reason IS the specification.
// An agent with full filesystem access, SSH to the box and a stored note
// describing the setup could not find three loaded models. It read a note
// naming the wrong ports, probed a proxy that advertised three models and
// served none, guessed five more ports, and finally SSH-ed in to run
// `ss -ltnp`. Ninety-six gigabytes of models were loaded and serving the whole
// time. `rigrun doctor` is the one command that replaces all of that.
//
// THE RULE, from INFERENCE-DISCOVERY-DESIGN.md section 2:
//
//	A capability is proven by a completed round-trip, or it is not offered.
//
// WHAT THIS FILE OWNS, AND WHAT IT DOES NOT. It owns the report: which sources
// to ask for, how to render the ledger, and how observations become a READY /
// NOT READY verdict. It owns no probing at all. internal/discovery is the one
// probe() for the whole product (design section 3.2, "one function, no
// exceptions"), and doctor is a caller. Two probes drift, and a drifted probe
// is how one session got two different answers about the same three models.
//
// Consequences visible below:
//
//   - Nothing rendered here is a capability that was not observed. There is no
//     "supported", no "should work". Every line is something that happened,
//     with how long it took. TestLedgerNeverClaimsUnobservedCapability keeps
//     that honest with a vocabulary check.
//   - The UNAVAILABLE lines are the most valuable output. The line that would
//     have saved that session an hour is
//     "rig-01:8090  advertises 3 models, none answered (502 ...). Not offered."
//     and renderNotUsable exists to guarantee it gets printed, fully qualified,
//     in a block a user can paste into a bug report.
//   - Availability is a conclusion, never a producer's claim. featureGates is
//     the only place observations become a verdict, and it counts only models
//     with Answered == true.
//   - If discovery did not run, the report SAYS SO. An empty ledger that reads
//     like "nothing found" is the same lie in a different costume.

package cli

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/discovery"
)

// THE REPORT ITSELF LIVES IN internal/discovery (FINISH.md P3-205).
//
// It used to live here, and internal/server imported internal/cli to reach it:
// a transport layer importing a command-line package. There was no cycle, but
// the next person needing a shared type would have followed the precedent. The
// report is neutral data -- this package's share of it is the RENDERING below
// and the flag parsing just above -- so it moved to the package that already
// owns ProbeResult and SweepResult.
//
// Aliases, not wrappers. A type alias IS the same type, so every existing
// reference in this package and its tests still compiles and every value is
// interchangeable with the one internal/server serves. A wrapper struct would
// have been a second declaration of the shape, which is the defect this move
// exists to reduce.
type (
	InferenceReport = discovery.InferenceReport
	GPUObservation  = discovery.GPUObservation
	FeatureGate     = discovery.FeatureGate
	SkippedSource   = discovery.SkippedSource
)

// notSweptReport and featureGates are the two report-assembly helpers this
// package's own tests drive directly (doctor_inference_test.go). They forward
// to internal/discovery rather than reimplementing anything.
func notSweptReport(reason string) *InferenceReport { return discovery.NotRunReport(reason) }

func featureGates(sweeps []discovery.SweepResult) []FeatureGate {
	return discovery.FeatureGatesFor(sweeps)
}

const sweepDeadline = 5 * time.Minute

// doctorInferenceReport turns the parsed flags into a sweep, or into an
// explicit statement that no sweep happened.
//
// Local is on by default: it costs four connect attempts to loopback and it
// answers the most common question this command is asked. Tailscale and LAN
// are opt-in because they touch machines other than this one (section 9,
// decision 1).
func doctorInferenceReport(args Args) *InferenceReport {
	if args.Options["no-probe"] == "true" {
		return notSweptReport("--no-probe was passed")
	}
	if args.NoNetwork {
		return notSweptReport("--no-network is set, so no endpoint was contacted")
	}

	opts := discovery.SweepOptions{
		Local:     true,
		Tailscale: args.Options["tailscale"] == "true",
		LAN:       args.Options["lan"] == "true",
	}

	// The endpoint the user configured is asked about by name, and its refusal
	// is kept -- "why isn't it working" is nearly always about this one.
	if cfg, err := LoadConfig(); err == nil && cfg != nil {
		if u := strings.TrimSpace(cfg.Local.OllamaURL); u != "" {
			opts.Configured = []string{u}
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), sweepDeadline)
	defer cancel()
	return discovery.BuildInferenceReport(ctx, opts)
}

// RENDERING - design section 3.3. A ledger, not a spinner.

// RenderInferenceReport returns the human ledger. It is a pure function of the
// report, so the tests compare text rather than drive a screen.
func RenderInferenceReport(r *InferenceReport) string {
	var b strings.Builder

	fmt.Fprintf(&b, "Inference discovery              probed at %s\n", r.GeneratedAt)
	b.WriteString(strings.Repeat("-", 78) + "\n\n")

	b.WriteString(renderGPUs(r.GPUs))

	if !r.Swept {
		// Never print an empty ledger that reads like "nothing found".
		fmt.Fprintf(&b, "\n  Discovery did not run in this invocation: %s\n", r.NotSweptReason)
		b.WriteString("  Nothing here is a statement about what is or is not reachable.\n\n")
		b.WriteString(renderFeatures(r.Features))
		return b.String()
	}

	for _, s := range r.Sweeps {
		b.WriteString("\n" + renderSweep(s))
	}

	b.WriteString(renderNotUsable(r.Sweeps))
	b.WriteString("\n")
	b.WriteString(renderFeatures(r.Features))
	b.WriteString("\n")
	b.WriteString(renderScope(r))
	return b.String()
}

func renderGPUs(gpus []GPUObservation) string {
	var b strings.Builder
	b.WriteString("Hardware\n")
	if len(gpus) == 0 {
		b.WriteString("  GPU       no detector reported\n")
		return b.String()
	}
	for _, g := range gpus {
		if g.Error != "" {
			fmt.Fprintf(&b, "  %-9s %-44s (%s)\n", "GPU", "detection failed: "+g.Error, g.Source)
			continue
		}
		// P0-163: a number only when one exists. This line used to print
		// "%d GB VRAM" off a plain uint32, so a machine whose detection
		// produced nothing read as "CPU Only, 0 GB VRAM" — and before the
		// fabricated defaults were deleted, as "CPU Only, 4 GB VRAM".
		desc := g.Name + ", VRAM unknown"
		if g.VRAMKnown && g.VRAMGB != nil {
			desc = fmt.Sprintf("%s, %d GB VRAM", g.Name, *g.VRAMGB)
		} else if g.VRAMSource != "" {
			desc = fmt.Sprintf("%s, VRAM unknown (%s)", g.Name, g.VRAMSource)
		}
		if g.Driver != "" {
			desc += ", driver " + g.Driver
		}
		// The PROBE, then the component. "detected by backend detector" on a
		// hardcoded constant converts a guess into evidence; naming the probe
		// that produced (or failed to produce) the figure does not.
		attribution := g.Source
		if g.VRAMSource != "" {
			attribution = g.VRAMSource + " via " + g.Source
		}
		fmt.Fprintf(&b, "  %-9s %-44s (%s)\n", "GPU", desc, attribution)
	}
	return b.String()
}

// renderSweep prints one source, grouped by peer so a reader looks for a
// machine and finds it.
func renderSweep(s discovery.SweepResult) string {
	var b strings.Builder

	if s.Refused != nil {
		fmt.Fprintf(&b, "%s\n  %s\n", sweepTitle(s, ""), s.Refused.Reason)
		for _, n := range s.Notes {
			fmt.Fprintf(&b, "  %s\n", n)
		}
		return b.String()
	}

	// Group by peer, in first-seen order.
	var order []string
	buckets := map[string][]discovery.ProbeResult{}
	for _, r := range s.Results {
		peer := ""
		if r.Peer != nil {
			peer = *r.Peer
		}
		if _, ok := buckets[peer]; !ok {
			order = append(order, peer)
		}
		buckets[peer] = append(buckets[peer], r)
	}

	if len(order) == 0 {
		fmt.Fprintf(&b, "%s\n", sweepTitle(s, ""))
		fmt.Fprintf(&b, "  nothing answered on %d probed address(es)\n", s.EndpointsScanned)
		for _, n := range s.Notes {
			fmt.Fprintf(&b, "  %s\n", n)
		}
		return b.String()
	}

	for i, peer := range order {
		rs := buckets[peer]
		if i > 0 {
			b.WriteString("\n")
		}
		fmt.Fprintf(&b, "%s\n", sweepTitle(s, peer))
		for _, line := range renderRows(rs) {
			b.WriteString(line + "\n")
		}
	}
	for _, n := range s.Notes {
		fmt.Fprintf(&b, "  %s\n", n)
	}
	return b.String()
}

// sweepTitle names the group. A tailnet peer is titled with the hostname the
// MACHINE reports, never an aspirational name from a note: the note that
// started this incident said "rigrun-elite"; the machine calls itself
// rig-01, and only one of those two can be dialled.
func sweepTitle(s discovery.SweepResult, peer string) string {
	switch s.Source {
	case discovery.SourceTailscale:
		if peer == "" {
			return "Tailscale"
		}
		return fmt.Sprintf("Tailscale - %s", peer)
	case discovery.SourceConfigured:
		return "Configured endpoint"
	case discovery.SourceLAN:
		if peer == "" {
			return "LAN"
		}
		return "LAN - " + peer
	case discovery.SourceCloud:
		return "Cloud"
	default:
		return "Local"
	}
}

func renderRows(rs []discovery.ProbeResult) []string {
	var lines []string
	for _, r := range rs {
		label := hostPortLabel(r.Endpoint)

		switch {
		case r.Refused != nil:
			lines = append(lines, fmt.Sprintf("  %-21s %-24s %s", label, "", r.Refused.Reason))

		case r.ReachableNotServing != nil:
			lines = append(lines, fmt.Sprintf("  %-21s %-24s reachable in %dms, %s",
				label, "", r.LatencyMS, r.ReachableNotServing.Reason))

		case r.Serving != nil:
			for _, m := range r.Serving.Models {
				lines = append(lines, fmt.Sprintf("  %-21s %-24s answered  %s  via %s, %d tok%s",
					label, m.ID, seconds(m.CompletionMS), m.ContentField, m.ProbeTokens,
					reasoningSuffix(m)))
			}
			if len(r.Serving.Models) == 0 && len(r.Serving.AdvertisedButDead) > 0 {
				// THE LINE. This class of output is what would have saved the
				// session at the top of the design document an hour.
				lines = append(lines, fmt.Sprintf("  %-21s %-24s advertises %s, none answered (%s). Not offered.",
					label, "",
					discovery.PluralModels(len(r.Serving.AdvertisedButDead)),
					r.Serving.AdvertisedButDead[0].Reason))
			} else {
				for _, d := range r.Serving.AdvertisedButDead {
					lines = append(lines, fmt.Sprintf("  %-21s %-24s advertised, did not answer (%s). Not offered.",
						label, d.ID, d.Reason))
				}
			}
			for _, dup := range r.Serving.DuplicateIDs {
				lines = append(lines, fmt.Sprintf("  %-21s %-24s upstream defect: /v1/models listed this id more than once",
					label, dup))
			}

		default:
			// A ProbeResult with no arm populated violates the section 9
			// invariant. Say so rather than render a blank row.
			lines = append(lines, fmt.Sprintf("  %-21s %-24s malformed probe result: no outcome recorded",
				label, ""))
		}
	}
	return lines
}

func reasoningSuffix(m discovery.ModelProbe) string {
	if m.ReasoningModel {
		return "   reasoning model"
	}
	return ""
}

// renderNotUsable is the fully-qualified "found but not usable" block from
// design section 3.2.
//
// It repeats information already in the ledger ON PURPOSE. This is the block a
// user pastes into a bug report and an agent greps, so every line carries
// host:port rather than a bare port that only means something under a header
// three lines up.
func renderNotUsable(sweeps []discovery.SweepResult) string {
	var lines []string
	for _, r := range discovery.AllResults(sweeps) {
		if r.Serving == nil || len(r.Serving.AdvertisedButDead) == 0 {
			continue
		}
		label := hostPortLabel(r.Endpoint)
		if len(r.Serving.Models) == 0 {
			lines = append(lines, fmt.Sprintf("  %-26s  advertises %s, none answered (%s). Not offered.",
				label, discovery.PluralModels(len(r.Serving.AdvertisedButDead)),
				r.Serving.AdvertisedButDead[0].Reason))
			continue
		}
		for _, d := range r.Serving.AdvertisedButDead {
			lines = append(lines, fmt.Sprintf("  %-26s  %s advertised, did not answer (%s). Not offered.",
				label, d.ID, d.Reason))
		}
	}
	if len(lines) == 0 {
		return ""
	}
	return "\nFound but not usable\n" + strings.Join(lines, "\n") + "\n"
}

func renderFeatures(gates []FeatureGate) string {
	var b strings.Builder
	b.WriteString("Features\n")
	for _, g := range gates {
		// Three states, not two. UNKNOWN is not a softer NO -- it is the
		// absence of a look, and collapsing it into NO would send a user off
		// to install a second model they already have.
		verdict := "NOT READY"
		switch {
		case !g.Determined:
			verdict = "UNKNOWN"
		case g.Ready:
			verdict = "READY"
		}
		fmt.Fprintf(&b, "  %-16s needs %s\n", g.Feature, g.Requires)
		// Verdict first, then the evidence for it. Trailing the verdict behind
		// a padded observation puts the one word the reader is looking for at
		// a column that moves whenever a hostname is long.
		if g.Determined {
			fmt.Fprintf(&b, "  %-16s %-10s you have %s\n", "", verdict, g.Observed)
		} else {
			fmt.Fprintf(&b, "  %-16s %-10s %s\n", "", verdict, g.Observed)
		}
		for i, remedy := range g.Remedies {
			prefix := "    or:"
			if i == 0 {
				prefix = "Either:"
			}
			fmt.Fprintf(&b, "  %-16s %s %s\n", "", prefix, remedy)
		}
	}
	return b.String()
}

// renderScope states the boundary of the guarantee. Everything a run did NOT
// do goes here, because the failure this command exists to end was a reader
// mistaking a narrow look for a complete answer.
func renderScope(r *InferenceReport) string {
	var b strings.Builder
	b.WriteString("Scope of this run\n")
	for _, s := range r.Sweeps {
		fmt.Fprintf(&b, "  %-22s %d address(es) probed in %dms\n",
			string(s.Source), s.EndpointsScanned, s.DurationMS)
	}
	if len(r.PortsProbed) > 0 {
		ports := make([]string, 0, len(r.PortsProbed))
		for _, p := range r.PortsProbed {
			ports = append(ports, fmt.Sprint(p))
		}
		fmt.Fprintf(&b, "  %-22s %s\n", "ports probed", strings.Join(ports, " "))
		fmt.Fprintf(&b, "  %-22s a server on any other port was NOT looked for\n", "")
	}
	for _, s := range r.SourcesSkipped {
		fmt.Fprintf(&b, "  %-22s not swept: %s%s\n", s.Source, s.Reason, enableFlagFor(s.Source))
	}
	fmt.Fprintf(&b, "  %-22s %q, max_tokens %d, timeout %s per model\n",
		"probe", discovery.ProbePrompt, discovery.ProbeMaxTokens, discovery.ProbeTimeout)
	return b.String()
}

// enableFlagFor returns the flag that turns a skipped sweep on, or "" for
// a source that no flag controls.
//
// P0-446 removed the flag names from discovery.SkippedSource.Reason, and it
// was right to: that string is served over HTTP as well as printed here, and
// a desktop user reading "run with --tailscale" has been handed a terminal
// errand for a control the app already has. The reasoning recorded in
// report.go is that the shared string says what was NOT DONE and each
// consumer attaches its own control.
//
// This is the CLI half of that, and it was missing. Until it landed, a doctor
// run said only that a sweep had been skipped: the flag was gone from the
// shared string and nothing here put it back, so a fix for one consumer
// removed a real affordance from the other. In a command-line tool the flag
// IS the control, which is the same reason homework-gate excludes
// internal/cli entirely.
//
// A source with no flag returns "" rather than a placeholder: cloud is not
// opt-in, it is checked elsewhere, and inventing a flag name for it would be
// a worse defect than saying nothing.
func enableFlagFor(src discovery.Source) string {
	switch src {
	case discovery.SourceTailscale:
		return " (enable with --tailscale)"
	case discovery.SourceLAN:
		return " (enable with --lan)"
	default:
		return ""
	}
}

// hostPortLabel reduces "http://100.64.0.1:8087" to "100.64.0.1:8087".
func hostPortLabel(endpoint string) string {
	trimmed := endpoint
	for _, scheme := range []string{"http://", "https://"} {
		trimmed = strings.TrimPrefix(trimmed, scheme)
	}
	if i := strings.IndexAny(trimmed, "/?"); i >= 0 {
		trimmed = trimmed[:i]
	}
	return trimmed
}

func seconds(ms int64) string {
	return fmt.Sprintf("%5.1fs", float64(ms)/1000.0)
}
