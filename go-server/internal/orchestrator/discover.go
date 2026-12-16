// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"fmt"
	"net/url"
	"sort"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/discovery"
)

// Find the models already running, so nobody has to type eleven fields.
//
// Setting this up by hand means four roles times a URL and a model name, plus
// three more for the architect. Every one is a chance to typo a port, and a
// wrong port does not announce itself — the run simply reports the endpoint
// unreachable, and a new user has no way to tell a typo from a model server
// that is not running.
//
// P0-135 — WHAT THIS FILE USED TO DO, AND WHY IT DOES NOT ANY MORE.
//
// It had its own scanner: eighteen hard-coded ports, GET /v1/models, a 1500ms
// client timeout, and whatever the endpoint listed was offered to the user as a
// model they could use. Two consequences, both measured against the reference
// box:
//
//   - `:8090` advertises `local` and `llama4-maverick` (twice) and serves NONE
//     of them — every id answers 502 or 503. This file would have offered all
//     three, and auto-setup would have wired the coder to one.
//   - `:8090` takes about SIXTEEN SECONDS to return that 502. A 1.5s budget
//     cannot outlast it, so a broken endpoint read as an ABSENT one — the one
//     classification that stops the user looking.
//
// The sharpest part is that its port list already covered 8080-8091, so it
// WOULD have found the rig's three models at 8087-8089. The capability was one
// round-trip away the whole time.
//
// So the scanner is gone and `internal/discovery` is the only implementation.
// It round-trips every advertised id with a 256-token budget, reads `reasoning`
// as well as `content`, gives each model 45 seconds, and reports what was
// advertised and could not deliver. Everything below is a PROJECTION of what
// that package proved — this file no longer asks an endpoint anything itself.
//
// Two discovery implementations, one that proves and one that asserts, with
// callers picking whichever they import, is the two-halves-that-disagree shape
// this project keeps finding. There is one.

// Discovered is one endpoint that answered, and what it PROVED it serves.
//
// The wire shape of GET /v1/orchestrator/discover, kept stable for its
// consumers. It is a projection of discovery.ProbeResult, not a second
// contract: Models holds only ids that completed a chat round-trip, and
// AdvertisedButDead carries the ones that were listed and failed, with the
// reason. A shape with nowhere to say "advertises 3, serves 0" produces a UI
// that cannot say it.
type Discovered struct {
	BaseURL string `json:"base_url"`
	// Models is everything this endpoint PROVED it serves, by answering.
	// Never a model list: a list is a claim.
	Models []string `json:"models"`
	// Kind names the software that usually listens on this port, as a hint
	// only — nothing depends on it being right.
	Kind string `json:"kind,omitempty"`
	// Host distinguishes "on this machine" from "somewhere else on the network",
	// which is the difference between a laptop and a rig.
	Host string `json:"host"`
	// AdvertisedButDead is every id GET /v1/models listed here that failed the
	// round-trip, each with the reason it failed. Present so "found nothing"
	// and "found three that do not work" stay different answers.
	AdvertisedButDead []DeadEndpointModel `json:"advertised_but_dead,omitempty"`
}

// DeadEndpointModel is an id an endpoint advertised and could not deliver.
type DeadEndpointModel struct {
	ID     string `json:"id"`
	Reason string `json:"reason"`
}

// DiscoverModels asks every likely address what it is serving, and makes it
// prove the answer.
//
// hosts are addresses the user has already configured. They are probed AT THE
// ADDRESS THEY GAVE — P3-204: this used to take the HOST out of a configured
// URL and then sweep a canned port list, so a model server on :9001 that every
// role was already wired to was invisible to `/discover` and to Settings'
// "Detect my models". discovery.SweepConfigured asks the exact address, and its
// port is additionally added to the local sweep, because someone running one
// server on an unusual port often runs its neighbours nearby.
//
// This machine is always swept. Extra hosts exist because the rig is often not
// the laptop: the models answer on a Tailscale address, and no amount of
// scanning localhost will find them.
func DiscoverModels(ctx context.Context, hosts []string) []Discovered {
	configured, extraPorts := configuredTargets(hosts)
	results, _ := discovery.Sweep(ctx, discovery.SweepOptions{
		Local:      true,
		Configured: configured,
		ExtraPorts: extraPorts,
	})
	return projectDiscovered(results)
}

// configuredTargets normalises the addresses a user has already configured, and
// collects their ports for the local sweep.
//
// Exported behaviour worth stating: NormalizeBaseURL runs FIRST. A user pastes
// the URL their provider documents, which ends in /v1, and probing that
// unchanged asks for /v1/v1/models — which answers 404 and classifies a healthy
// server as "reachable, not serving".
func configuredTargets(hosts []string) (configured []string, extraPorts []int) {
	seen := map[string]bool{}
	for _, h := range hosts {
		base := NormalizeBaseURL(h)
		if base == "" || seen[base] {
			continue
		}
		seen[base] = true
		configured = append(configured, base)
		if p := portOf(base); p > 0 {
			extraPorts = append(extraPorts, p)
		}
	}
	return configured, extraPorts
}

// projectDiscovered turns proven probe results into the /discover wire shape.
//
// One entry per endpoint that was serving, deduplicated: a configured address
// on this machine is swept twice — once because the user named it and once
// because it is local — and reporting it twice reads as two rigs.
func projectDiscovered(results []discovery.ProbeResult) []Discovered {
	byEndpoint := map[string]*Discovered{}
	var order []string
	for _, r := range results {
		if r.Serving == nil {
			continue
		}
		d, ok := byEndpoint[r.Endpoint]
		if !ok {
			d = &Discovered{
				BaseURL: r.Endpoint,
				Kind:    portLabel(portOf(r.Endpoint)),
				Host:    hostOf(r.Endpoint),
				Models:  []string{},
			}
			byEndpoint[r.Endpoint] = d
			order = append(order, r.Endpoint)
		}
		for _, m := range r.AnsweringModels() {
			// isEmbeddingModel is belt to the round-trip's braces. An embedding
			// server answers /v1/models exactly like a chat server, and the
			// first run of this assigned nomic-embed-text as the BREAKER — a
			// model that returns vectors, asked to find bugs. Most such servers
			// now fail the completion and land in AdvertisedButDead on their
			// own; the name check costs nothing and covers the ones that do not.
			if isEmbeddingModel(m.ID) || contains(d.Models, m.ID) {
				continue
			}
			d.Models = append(d.Models, m.ID)
		}
		for _, dead := range r.Serving.AdvertisedButDead {
			d.AdvertisedButDead = append(d.AdvertisedButDead, DeadEndpointModel{
				ID:     dead.ID,
				Reason: compactReason(dead.Reason),
			})
		}
	}

	found := make([]Discovered, 0, len(order))
	for _, ep := range order {
		d := byEndpoint[ep]
		if len(d.Models) == 0 && len(d.AdvertisedButDead) == 0 {
			continue
		}
		found = append(found, *d)
	}
	sort.SliceStable(found, func(i, j int) bool {
		// Endpoints that proved something come first: an endpoint reported only
		// for what it could NOT do is a diagnosis, not an offer.
		if (len(found[i].Models) > 0) != (len(found[j].Models) > 0) {
			return len(found[i].Models) > 0
		}
		if found[i].Host != found[j].Host {
			// This machine first: it is the one the user can definitely reach.
			return isLoopbackHost(found[i].Host)
		}
		return found[i].BaseURL < found[j].BaseURL
	})
	return found
}

func hostOf(endpoint string) string {
	if u, err := url.Parse(endpoint); err == nil && u.Hostname() != "" {
		return u.Hostname()
	}
	return endpoint
}

func portOf(endpoint string) int {
	raw := strings.TrimSpace(endpoint)
	if raw == "" {
		return 0
	}
	if !strings.Contains(raw, "://") {
		raw = "http://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil {
		return 0
	}
	var p int
	if _, err := fmt.Sscanf(u.Port(), "%d", &p); err != nil {
		return 0
	}
	return p
}

func isLoopbackHost(h string) bool {
	switch h {
	case "127.0.0.1", "localhost", "::1", "[::1]":
		return true
	}
	return false
}

// portLabel names the software that usually listens on a port.
//
// Read from discovery's own catalogue rather than a second copy of it, so the
// hint cannot drift from the ports actually swept.
func portLabel(port int) string {
	for _, p := range discovery.RemotePorts {
		if p.Number == port {
			return p.Serves
		}
	}
	return ""
}

// IsEmbeddingModel reports whether a model tag names an embedding or reranker
// model rather than a chat model.
func IsEmbeddingModel(id string) bool {
	return isEmbeddingModel(id)
}

// isEmbeddingModel reports whether a served model cannot hold a conversation.
//
// Matched by name because that is all /v1/models offers. Conservative on
// purpose: a chat model wrongly excluded is a missing option the user can still
// enter by hand, while an embedding model wrongly included breaks the run.
func isEmbeddingModel(id string) bool {
	l := strings.ToLower(id)
	for _, marker := range []string{
		"embed", "embedding", "bge-", "gte-", "e5-", "all-minilm",
		"nomic-", "instructor-", "sentence-transformers", "rerank",
	} {
		if strings.Contains(l, marker) {
			return true
		}
	}
	return false
}

// RoleAssignment is one role pointed at one model.
type RoleAssignment struct {
	Role    string `json:"role"`
	BaseURL string `json:"base_url"`
	Model   string `json:"model"`
	// Why explains the choice, because a user who disagrees needs to know what
	// the assignment was for before overriding it.
	Why string `json:"why"`
}

// AssignRoles spreads the discovered models across the four roles.
//
// Spreading matters more than which model lands where. The premise of the whole
// loop is that different models check each other: the tester writes tests
// without seeing the implementation, and the breaker attacks it. Point all four
// at one endpoint and a model reviews its own work, which is the failure mode
// this design exists to avoid — so the models are deliberately kept apart.
//
// FEWER THAN THREE DISTINCT MODELS RETURNS NOTHING.
//
// This used to hand one model every role and record "the checks are weaker
// because a model is reviewing its own work" in Why. That was wrong in the way
// that costs the most: the resulting stack RAN, and reported the same green
// criteria-met badges as a genuine three-model stack, so the weakness was
// invisible at exactly the moment it mattered. A verifier that is the same
// model as the coder agrees with itself; grading your own work is not a weaker
// check, it is not a check.
//
// The honest answer is a gate that states the requirement and names the
// remedies — EvaluateAgenticGate, INFERENCE-DISCOVERY-DESIGN.md §4 — not a
// stack assembled anyway. Callers must read nil as NOT READY and say so.
//
// Distinctness is by model id, not by endpoint: two ports serving the same
// weights are one model.
func AssignRoles(found []Discovered) []RoleAssignment {
	// One model from each endpoint first, then second models, and so on.
	//
	// Taking models in listing order put all four roles on a single Ollama
	// server that happened to list four, while three dedicated vLLM servers sat
	// unused. Someone running a model server per model has already expressed
	// which models they mean; honour that before doubling up on one host.
	var pool []ProbedModel
	seen := map[string]bool{}
	for depth := 0; ; depth++ {
		added := false
		for _, d := range found {
			if depth >= len(d.Models) {
				continue
			}
			added = true
			id := d.Models[depth]
			if key := distinctKey(id); key != "" && !seen[key] {
				seen[key] = true
				pool = append(pool, ProbedModel{
					Endpoint: d.BaseURL, Peer: d.Host, ID: id, Answered: true,
				})
			}
		}
		if !added {
			break
		}
	}

	// Biggest model codes, and every required role gets its own. Both rules
	// live in assignDistinctRoles so this path and the gate cannot drift into
	// assigning roles two different ways.
	return assignDistinctRoles(pool)
}

// modelSizeHint reads a parameter count out of a model name.
//
// Names are the only signal available — /v1/models reports an id and nothing
// about capability — and by convention they carry the size: qwen3.8-27b,
// gemma4:12b, llama-3.1-8b-instruct. Returns 0 when nothing can be read, which
// sorts such a model last for the coder role rather than excluding it: an
// unnamed size is a reason to prefer a known-large model, not a reason to
// refuse a working one.
//
// Deliberately crude. This picks between models the user already chose to run;
// it is not trying to rank them, only to avoid the obvious mistake of handing
// the writing job to the smallest thing on the network.
func modelSizeHint(name string) float64 {
	l := strings.ToLower(name)
	best := 0.0
	for i := 0; i < len(l); i++ {
		if l[i] != 'b' {
			continue
		}
		// Walk back over digits and at most one decimal point.
		j := i
		dot := false
		for j > 0 {
			c := l[j-1]
			if c >= '0' && c <= '9' {
				j--
				continue
			}
			if c == '.' && !dot {
				dot = true
				j--
				continue
			}
			break
		}
		if j == i {
			continue
		}
		// A digit immediately after the b means this was not a size ("b4").
		if i+1 < len(l) && l[i+1] >= '0' && l[i+1] <= '9' {
			continue
		}
		var v float64
		if _, err := fmt.Sscanf(l[j:i], "%g", &v); err != nil {
			continue
		}
		// Guard against version numbers: nothing served is 500B+ locally, and
		// "gemma4" must not read as 4 billion parameters.
		if v > 0 && v < 500 && v > best {
			best = v
		}
	}
	return best
}
