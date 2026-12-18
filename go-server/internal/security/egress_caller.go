// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
)

// PER-CALLER EGRESS POLICY (FINISH.md P0-229, P0-230)
//
// Two measured facts shape this file, and neither is a design preference.
//
// P0-229 -- THE ENFORCEMENT POINT COVERS THE WRONG HALF. BoundaryProtection
// enforces by replacing http.DefaultTransport, and http.Client falls back to
// http.DefaultTransport only when its own Transport field is nil. internal/llm
// and internal/updater leave it nil, so they are seen. internal/cloud (four
// clients), internal/tools/web.go and internal/discovery/probe.go all set an
// explicit Transport -- for FIPS cipher suites and pinned PKI -- so they are
// structurally invisible to it. Turning enforcement on today would therefore
// fail CLOSED on the local, low-risk model server and stay fail-OPEN on the
// third-party cloud egress: the exact inversion of SC-7. No allow-list entry
// can fix that, because the request never reaches the list. EgressTransport is
// the fix: those clients compose it INTO their existing transport, so the
// boundary check happens above the TLS config rather than instead of it.
//
// P0-230 -- PART OF THE LEGITIMATE DESTINATION SET IS UNBOUNDED BY DESIGN.
// web_fetch reaches whatever URL the user or the model names, and the endpoint
// prober reaches whatever endpoint the user asked about. Those are the feature.
// A process-wide host list can therefore only ever be permanently incomplete or
// permanently permissive. So the policy is PER CALLER:
//
//	bounded caller   -> the full network policy applies (allow-list + port +
//	                    explicit blocklist). The model server and the cloud
//	                    provider are bounded: each has exactly one destination
//	                    the product is supposed to reach.
//	unbounded caller -> the allow-list does NOT apply, and saying so out loud is
//	                    the point. Only the explicit blocklist applies. The
//	                    destination is chosen by the user at the moment of the
//	                    request, so an allow-list would be a lie in one
//	                    direction or the other.
//	unknown caller   -> DENY. An outbound request whose subsystem is not
//	                    labelled is a gap in this table, and the fail-closed
//	                    direction is the one that shows up as a bug report
//	                    rather than as an unlogged egress.
//
// That asymmetry is now WRITTEN DOWN and auditable instead of being the
// accidental consequence of which client happens to bypass the transport.
//
// ENFORCEMENT IS STILL OFF, deliberately, and this file does not turn it on.
// Every composed transport is a pass-through until BoundaryTransport is
// installed on http.DefaultTransport (BoundaryProtection.IsEnforced), so one
// switch governs both halves and the two can never disagree. The measured
// blockers in P0-219 -- the shipped default policy refuses the tailnet model
// server, api.github.com, registry.ollama.ai, every search backend and anything
// on port 80 including loopback -- are allow-list work, and they are unchanged
// by this file.

// EgressCaller names the subsystem making an outbound request.
type EgressCaller string

const (
	// EgressCallerUnknown is the zero value: an unlabelled request. It is
	// DENIED when enforcement is on, on purpose.
	EgressCallerUnknown EgressCaller = ""

	// EgressCallerModel is internal/llm -- the model server, wherever
	// chat_backend.base_url points. Bounded: exactly one destination.
	EgressCallerModel EgressCaller = "model"

	// EgressCallerCloud is internal/cloud -- the third-party provider. Bounded.
	// This is the highest-risk egress in the product and the one the
	// enforcement point could not see at all.
	EgressCallerCloud EgressCaller = "cloud"

	// EgressCallerUpdater is internal/updater -- the GitHub releases check.
	EgressCallerUpdater EgressCaller = "updater"

	// EgressCallerWebFetch is the web_fetch tool. UNBOUNDED by design.
	EgressCallerWebFetch EgressCaller = "web_fetch"

	// EgressCallerSearch is a search backend (Brave, SearXNG, DuckDuckGo).
	// Bounded in principle -- there is a finite set of backends -- but a
	// self-hosted SearXNG is a host only the user knows.
	EgressCallerSearch EgressCaller = "search"

	// EgressCallerResearch is the research pipeline, which fetches whatever a
	// search backend returned. UNBOUNDED by design, for the same reason as
	// web_fetch: the destination set is the open web.
	EgressCallerResearch EgressCaller = "research"

	// EgressCallerDiscovery is internal/discovery -- probing an endpoint the
	// user named. UNBOUNDED: the whole point is to answer "what is at this
	// address", and a probe that can only reach pre-approved addresses cannot.
	EgressCallerDiscovery EgressCaller = "discovery"
)

// EgressRule is one row of the per-caller policy.
type EgressRule struct {
	// Unbounded records that no host allow-list can be correct for this caller
	// because the destination is chosen per request. Only the explicit
	// blocklist applies.
	Unbounded bool

	// Why states, in one sentence, the product reason for the rule. It is
	// rendered by the boundary CLI and is the thing an assessor reads.
	Why string
}

// egressPolicy is the table. It is deliberately small and deliberately
// complete: a caller that is not in it is denied rather than defaulted.
var egressPolicy = map[EgressCaller]EgressRule{
	EgressCallerModel: {
		Unbounded: false,
		Why:       "the model server is one configured endpoint; anything else is not a model call",
	},
	EgressCallerCloud: {
		Unbounded: false,
		Why:       "the cloud provider is one configured endpoint and carries the user's prompts off this machine",
	},
	EgressCallerUpdater: {
		Unbounded: false,
		Why:       "the update channel is one release host",
	},
	EgressCallerSearch: {
		Unbounded: false,
		Why:       "a search backend is a configured endpoint, even when self-hosted",
	},
	EgressCallerWebFetch: {
		Unbounded: true,
		Why:       "web_fetch reaches the URL the user or the model named; an allow-list would either block the feature or permit everything",
	},
	EgressCallerResearch: {
		Unbounded: true,
		Why:       "the research pipeline fetches what a search backend returned; the destination set is the open web",
	},
	EgressCallerDiscovery: {
		Unbounded: true,
		Why:       "a prober answers 'what is at this address'; it cannot be restricted to addresses already known",
	},
}

// EgressRuleFor returns the rule for a caller and whether one exists.
func EgressRuleFor(caller EgressCaller) (EgressRule, bool) {
	r, ok := egressPolicy[caller]
	return r, ok
}

// EgressCallers lists every labelled caller, sorted, for rendering the policy.
func EgressCallers() []EgressCaller {
	out := make([]EgressCaller, 0, len(egressPolicy))
	for c := range egressPolicy {
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

// CONTEXT LABELLING

type egressCallerKey struct{}

// WithEgressCaller labels a context with the subsystem making the request.
//
// This is the half of the labelling that the transport cannot infer. A client
// that composes EgressTransport carries its caller in the transport itself,
// which is exact. But internal/llm, internal/updater and the search backends
// all use http.DefaultTransport, which is SHARED -- there the transport cannot
// tell who is calling, and the caller must come from the request context.
func WithEgressCaller(ctx context.Context, caller EgressCaller) context.Context {
	return context.WithValue(ctx, egressCallerKey{}, caller)
}

// EgressCallerFrom reads the caller label from a context.
func EgressCallerFrom(ctx context.Context) EgressCaller {
	if ctx == nil {
		return EgressCallerUnknown
	}
	c, _ := ctx.Value(egressCallerKey{}).(EgressCaller)
	return c
}

// COMPOSABLE TRANSPORT

// callerTransport applies the per-caller policy above whatever transport the
// subsystem already built. It NEVER replaces the base transport, so the FIPS
// cipher suites and the pinned PKI TLS config that made these clients bypass
// the enforcement point in the first place are untouched -- the check simply
// happens one layer up.
type callerTransport struct {
	caller EgressCaller
	base   http.RoundTripper

	// protector overrides GlobalBoundaryProtection. It exists so a test can
	// drive this transport against its own BoundaryProtection instead of
	// mutating the process-wide one, which several packages read concurrently.
	// Production composition never sets it: the global must be resolved at
	// REQUEST time, because these transports are built at package init and the
	// policy is loaded later.
	protector *BoundaryProtection
}

// EgressTransport wraps base so that requests through it are subject to the
// per-caller egress policy.
//
// base may be nil, in which case http.DefaultTransport is used at request time
// -- the same rule net/http itself applies, so wrapping never changes which
// transport actually dials.
//
// The wrapper is INERT until BoundaryTransport is installed on
// http.DefaultTransport. That is the single switch: with enforcement off this
// returns base's answer unchanged, and with it on both the DefaultTransport
// half and the composed half enforce together.
func EgressTransport(caller EgressCaller, base http.RoundTripper) http.RoundTripper {
	return &callerTransport{caller: caller, base: base}
}

// Caller reports the subsystem this transport was built for.
func (t *callerTransport) Caller() EgressCaller { return t.caller }

// Base reports the transport this one wraps.
func (t *callerTransport) Base() http.RoundTripper { return t.base }

// EgressComposed reports whether rt is a composed egress transport, which
// caller it was built for, and the transport it wraps.
//
// This is the auditable accessor. "internal/cloud is behind the boundary" is a
// claim that should be checkable by looking at the client rather than by
// reading a comment, and P0-229 exists because exactly that claim was made and
// was false. The wrapped transport is returned so a caller can also verify that
// its own TLS configuration -- FIPS cipher suites, pinned roots -- survived the
// composition unchanged.
func EgressComposed(rt http.RoundTripper) (EgressCaller, http.RoundTripper, bool) {
	ct, ok := rt.(*callerTransport)
	if !ok {
		return EgressCallerUnknown, nil, false
	}
	return ct.caller, ct.base, true
}

func (t *callerTransport) roundTripBase(req *http.Request) (*http.Response, error) {
	if t.base != nil {
		return t.base.RoundTrip(req)
	}
	return http.DefaultTransport.RoundTrip(req)
}

func (t *callerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	b := t.protector
	if b == nil {
		b = GlobalBoundaryProtection()
	}
	if b == nil || !b.IsEnforced() {
		// Enforcement is off. Not a fallback: with the boundary transport
		// absent, the DefaultTransport half is not enforcing either, and a
		// composed transport that blocked anyway would enforce SC-7 on exactly
		// the subsystems that took the trouble to wire it -- the same inversion
		// P0-229 is about, one layer over.
		return t.roundTripBase(req)
	}

	// A context label wins over the construction-time one: a shared transport
	// (http.DefaultTransport) has no caller of its own, and a request that has
	// been labelled explicitly is the more specific statement.
	caller := t.caller
	if c := EgressCallerFrom(req.Context()); c != EgressCallerUnknown {
		caller = c
	}

	host := normalizeBoundaryHost(req.URL.Hostname())
	port := egressPortOf(req.URL)

	rule, known := EgressRuleFor(caller)
	if !known {
		b.logEvent("BOUNDARY_EGRESS_UNLABELLED", false, map[string]string{
			"host":   host,
			"port":   fmt.Sprintf("%d", port),
			"url":    req.URL.String(),
			"method": req.Method,
		})
		return nil, fmt.Errorf("boundary protection blocked a request to %s:%d: the calling "+
			"subsystem is not labelled, so no egress rule applies to it (SC-7). Label it with "+
			"security.WithEgressCaller or build its transport with security.EgressTransport",
			host, port)
	}

	if rule.Unbounded {
		// Only an explicit deny applies. Still audited: "unbounded" describes
		// the allow-list, not the record.
		if reason, blocked := b.IsHostExplicitlyBlocked(host); blocked {
			b.logEvent("BOUNDARY_ENFORCEMENT_BLOCKED", false, map[string]string{
				"caller": string(caller),
				"host":   host,
				"port":   fmt.Sprintf("%d", port),
				"reason": reason,
				"url":    req.URL.String(),
			})
			return nil, fmt.Errorf("boundary protection blocked request to %s:%d: %s (SC-7 violation)",
				host, port, reason)
		}
		b.logEvent("BOUNDARY_EGRESS_UNBOUNDED_ALLOWED", true, map[string]string{
			"caller": string(caller),
			"host":   host,
			"port":   fmt.Sprintf("%d", port),
			"why":    rule.Why,
		})
		return t.roundTripBase(req)
	}

	allowed, reason := b.ValidateDestination(host, port)
	if !allowed {
		b.logEvent("BOUNDARY_ENFORCEMENT_BLOCKED", false, map[string]string{
			"caller": string(caller),
			"host":   host,
			"port":   fmt.Sprintf("%d", port),
			"reason": reason,
			"url":    req.URL.String(),
			"method": req.Method,
		})
		return nil, fmt.Errorf("boundary protection blocked request to %s:%d: %s (SC-7 violation)",
			host, port, reason)
	}

	return t.roundTripBase(req)
}

// egressPortOf resolves the destination port of a URL the same way
// BoundaryTransport.RoundTrip does, so the two halves cannot disagree about
// what port a request is for.
func egressPortOf(u *url.URL) int {
	if p := u.Port(); p != "" {
		if n, err := strconv.Atoi(p); err == nil {
			return n
		}
	}
	switch u.Scheme {
	case "http":
		return PortHTTP
	case "https":
		return PortHTTPS
	default:
		return PortHTTPS
	}
}

// IsHostExplicitlyBlocked reports whether a host is on the explicit blocklist,
// with the recorded reason.
//
// This is the ONLY check that applies to an unbounded caller, so it needs to be
// reachable without going through the allow-list. It was previously only
// readable through ValidateDestination, which conflates the two.
func (b *BoundaryProtection) IsHostExplicitlyBlocked(host string) (string, bool) {
	host = normalizeBoundaryHost(host)

	b.mu.RLock()
	defer b.mu.RUnlock()

	if entry := b.blockedHosts[host]; entry != nil {
		reason := entry.Reason
		if strings.TrimSpace(reason) == "" {
			reason = "host_explicitly_blocked"
		}
		return reason, true
	}
	return "", false
}
