// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/cli"
	"github.com/thornveil-ai/rigrun/internal/discovery"
	"github.com/thornveil-ai/rigrun/internal/httputil"
)

// INFERENCE DISCOVERY ENDPOINTS
//
// The seam wave 35.5 was missing. The producer (internal/discovery), the CLI
// consumer (rigrun doctor) and the desktop ledger all existed and there was no
// route between them, so the ledger rendered "this backend cannot report
// discovery yet -- run `rigrun doctor` from a terminal" and the whole feature
// was terminal-only.
//
//	GET  /v1/discovery        the last report this server holds, or an explicit
//	                          "never run" report
//	POST /v1/discovery/probe  run a sweep over exactly the sources asked for
//
// ref-absent: _private_docs/INFERENCE-DISCOVERY-DESIGN.md — internal design note,
//   gitignored; cited for provenance. Both rules are stated in full below.
// TWO THINGS THIS FILE EXISTS TO GET RIGHT, both from
// _private_docs/INFERENCE-DISCOVERY-DESIGN.md:
//
//  1. NEVER-RUN IS NOT EMPTY. A GET before any sweep returns a report with
//     "swept": false and a reason, not 404 and not an empty results list. An
//     empty ledger reads as "swept and found nothing", which is the claim that
//     sent a user with 96 GB of loaded models to a 3.3 GB local default. The
//     desktop client distinguishes the two states and this endpoint has to feed
//     that distinction.
//
//  2. THE TAILNET SWEEP IS OPT-IN (section 9, decision 1). It probes machines
//     the user owns. A POST with no `sources` sweeps this machine only; the
//     tailnet is touched when, and only when, the caller names it. A default
//     that reached out would make the consent copy in the UI a decoration.
//
// It adds no probing of its own: internal/discovery is the one probe() and
// internal/discovery assembles the one report shape. This file is transport.
// FINISH.md P3-205: this used to reach through internal/cli, which put a CLI
// package on the transport layer's import path. The shape is neutral data and
// now lives beside ProbeResult, which it is built from.

// discoveryHistory holds the last report so a GET can answer without probing.
//
// Deliberately in-memory and deliberately process-wide rather than a field on
// Server: a discovery result is a fact about the machine, it is worthless after
// a restart (the whole point is that it is a moment in time, never a permanent
// truth), and persisting it would create exactly the stale-answer-presented-as-
// live failure section 2 corollary 4 forbids.
var discoveryHistory struct {
	mu   sync.RWMutex
	last *discovery.InferenceReport
}

func lastDiscoveryReport() *discovery.InferenceReport {
	discoveryHistory.mu.RLock()
	defer discoveryHistory.mu.RUnlock()
	return discoveryHistory.last
}

func setLastDiscoveryReport(r *discovery.InferenceReport) {
	discoveryHistory.mu.Lock()
	defer discoveryHistory.mu.Unlock()
	discoveryHistory.last = r
}

// resetDiscoveryHistoryForTest clears the cache between tests.
func resetDiscoveryHistoryForTest() {
	discoveryHistory.mu.Lock()
	defer discoveryHistory.mu.Unlock()
	discoveryHistory.last = nil
}

// discoveryProbeRequest is the POST body. `sources` names exactly what the
// caller consents to touching.
type discoveryProbeRequest struct {
	Sources []string `json:"sources"`
}

// discoverySweepTimeout bounds a probe request.
//
// Generous on purpose. Section 9 fixes the per-model timeout at 45s because a
// cold vLLM answering its first request in forty seconds is a WORKING model,
// and a short server-side deadline would turn that into "not offered" -- the
// original defect in a new place. The desktop client caps its own wait at
// three minutes and reports a timeout as a timeout.
const discoverySweepTimeout = 5 * time.Minute

// registerDiscoveryRoutes wires the discovery endpoints under /v1 and /api/v1.
func (s *Server) registerDiscoveryRoutes() {
	s.route("GET /v1/discovery", s.handleDiscoveryLatest)
	s.route("POST /v1/discovery/probe", s.handleDiscoveryProbe)
}

// handleDiscoveryLatest handles GET /v1/discovery.
//
// Always 200. "Nothing has been swept yet" is a described state in the body,
// not a status code -- the same rule GET /v1/system/hardware follows for a
// failed GPU detection.
func (s *Server) handleDiscoveryLatest(w http.ResponseWriter, _ *http.Request) {
	if last := lastDiscoveryReport(); last != nil {
		s.writeJSON(w, http.StatusOK, last)
		return
	}
	// P3-510. The sentence is unchanged on purpose — 50G's onboarding test
	// reads this literal off disk and the renderer still matches it — but the
	// CODE is now what a consumer should branch on. When the ledger switches
	// to not_swept_code, that match and its gate can both be deleted.
	s.writeJSON(w, http.StatusOK, discovery.NotRunCoded(
		discovery.NotSweptNeverProbed,
		"discovery has not run on this server since it started; "+
			"POST /v1/discovery/probe to sweep"))
}

// handleDiscoveryProbe handles POST /v1/discovery/probe.
func (s *Server) handleDiscoveryProbe(w http.ResponseWriter, r *http.Request) {
	req := discoveryProbeRequest{}
	if r.Body != nil {
		// An absent or empty body is a valid request meaning "sweep the
		// default sources". Only a body that is present and malformed is an
		// error, because guessing at a garbled consent list is how a tailnet
		// gets probed by accident.
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil && err.Error() != "EOF" {
			s.writeErrorFrom(w, http.StatusBadRequest,
				"discovery probe body must be {\"sources\": [\"local\", ...]}", err)
			return
		}
	}

	opts, wantConfigured, unknown := sweepOptionsFor(req.Sources)
	if len(unknown) > 0 {
		// Refuse rather than silently ignore. A caller that asked for a source
		// this server does not know about must not receive a report that looks
		// like the source was swept and found nothing.
		s.writeError(w, http.StatusBadRequest,
			httputil.Messagef("unknown discovery source(s): %s. Valid: local, configured, tailscale, lan",
				joinQuoted(unknown)))
		return
	}

	// The endpoint the user configured is asked about by name, and its refusal
	// is KEPT rather than filtered out like a speculative port: "why isn't it
	// working" is nearly always about that one address.
	if wantConfigured {
		if cfg, err := cli.LoadConfig(); err == nil && cfg != nil && cfg.Local.OllamaURL != "" {
			opts.Configured = []string{cfg.Local.OllamaURL}
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), discoverySweepTimeout)
	defer cancel()

	report := discovery.BuildInferenceReport(ctx, opts)
	setLastDiscoveryReport(report)

	log.Printf("DISCOVERY_SWEEP | local=%t tailscale=%t lan=%t sweeps=%d",
		opts.Local, opts.Tailscale, opts.LAN, len(report.Sweeps))

	s.writeJSON(w, http.StatusOK, report)
}

// sweepOptionsFor maps the requested source names onto SweepOptions.
//
// The default -- an empty list -- is THIS MACHINE ONLY. Tailscale and LAN are
// reached only when named, because both touch machines beyond the one the user
// is sitting at, and a default that reached out would make the consent sentence
// in the UI a decoration rather than a gate.
func sweepOptionsFor(sources []string) (opts discovery.SweepOptions, wantConfigured bool, unknown []string) {
	if len(sources) == 0 {
		return discovery.SweepOptions{Local: true}, true, nil
	}

	for _, raw := range sources {
		switch discovery.Source(raw) {
		case discovery.SourceLocal:
			opts.Local = true
		case discovery.SourceConfigured:
			wantConfigured = true
		case discovery.SourceTailscale:
			opts.Tailscale = true
		case discovery.SourceLAN:
			opts.LAN = true
		case discovery.SourceCloud:
			// Named and accepted so a caller listing every source is not
			// rejected, but nothing is probed: a cloud probe spends the user's
			// money, and key presence is reported by the health checks.
		default:
			unknown = append(unknown, raw)
		}
	}
	return opts, wantConfigured, unknown
}

func joinQuoted(items []string) string {
	out := ""
	for i, s := range items {
		if i > 0 {
			out += ", "
		}
		out += "\"" + s + "\""
	}
	return out
}
