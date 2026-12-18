// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// boundary_enforcement_test.go - FINISH.md P0-219.
//
// 44D closed the CLAIM half of P0-219: `rigrun boundary status` no longer
// reports SC-7 compliance while the enforcing transport is absent. It left the
// enforcement itself off, on the stated grounds that the allow-list does not
// yet cover the product's real destinations.
//
// This file establishes something the row did not know: the enforcement path
// was not merely unstarted, it was NON-FUNCTIONAL. ValidateDestination took a
// read lock and then called logConnection, which takes the write lock on the
// same non-reentrant sync.RWMutex, so the first call deadlocked -- for good, no
// timeout, no error. Every branch reached it except the egress-disabled early
// return, and egress is enabled by default. BoundaryTransport.RoundTrip calls
// ValidateDestination on every outbound request, so installing the transport
// would have hung the first HTTP call the process made.
//
// No test in the tree had ever called ValidateDestination; its only production
// caller sat behind MonitorConnections, which has no callers. That is how a
// guaranteed deadlock lived in the SC-7 enforcement point.

package security

import (
	"net/http"
	"testing"
	"time"
)

// runWithDeadline runs fn and reports whether it returned within d. A deadlock
// cannot be caught with a normal assertion, so the shape of the test is the
// assertion.
func runWithDeadline(t *testing.T, d time.Duration, fn func()) bool {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn()
	}()
	select {
	case <-done:
		return true
	case <-time.After(d):
		return false
	}
}

// TestValidateDestinationDoesNotDeadlock is the falsification. Restore the
// deferred RUnlock in ValidateDestination and this test hangs for 10s and
// fails; it cannot pass against the old code.
func TestValidateDestinationDoesNotDeadlock(t *testing.T) {
	b := NewBoundaryProtection()

	if !b.IsEgressEnforced() {
		t.Fatal("egress filtering is off by default in this build, so this test would " +
			"take the early return and prove nothing")
	}

	if !runWithDeadline(t, 10*time.Second, func() {
		b.ValidateDestination("localhost", PortOllama)
	}) {
		t.Fatal("ValidateDestination did not return within 10s. It holds b.mu.RLock and " +
			"calls logConnection, which takes b.mu.Lock; sync.RWMutex is not reentrant. " +
			"With this defect present, installing BoundaryTransport hangs the first " +
			"outbound HTTP request the process makes.")
	}

	if !runWithDeadline(t, 10*time.Second, func() {
		b.ValidateDestination("evil.example.com", 443)
	}) {
		t.Fatal("ValidateDestination deadlocked on the DENY path")
	}
}

// TestBoundaryTransportBlocksAndAllows is the round trip for the enforcement
// mechanism itself: with the transport installed, a denied host is refused and
// an allowed one is not. This is what "SC-7 can enforce" means, and until this
// session nothing in the tree had executed it.
func TestBoundaryTransportBlocksAndAllows(t *testing.T) {
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })

	b := NewBoundaryProtection()
	b.EnforceTransport()

	if !b.IsEnforced() {
		t.Fatal("EnforceTransport did not install BoundaryTransport on http.DefaultTransport")
	}

	transport, ok := http.DefaultTransport.(*BoundaryTransport)
	if !ok {
		t.Fatalf("http.DefaultTransport is %T", http.DefaultTransport)
	}

	// DENY: a host that is not on the default allow-list.
	denied, _ := http.NewRequest(http.MethodGet, "https://not-on-the-allow-list.example.com/x", nil)
	var denyErr error
	if !runWithDeadline(t, 10*time.Second, func() {
		_, denyErr = transport.RoundTrip(denied)
	}) {
		t.Fatal("the enforcing transport deadlocked on a denied request")
	}
	if denyErr == nil {
		t.Fatal("the enforcing transport allowed a host that is not on the allow-list, " +
			"with the policy in its hardcoded default-deny mode")
	}

	// ALLOW: the verdict, not the connection. The request below is expected to
	// fail at the socket -- nothing is listening -- and what this asserts is
	// that it was not refused BY THE POLICY.
	allowed, reason := b.ValidateDestination("127.0.0.1", PortOllama)
	if !allowed {
		t.Fatalf("the default policy denies the local model server on port %d (%q), so "+
			"enforcement would break chat on a stock install", PortOllama, reason)
	}
}

// TestDefaultAllowListCannotCoverTheProductsRealEgress is the measurement that
// decides P0-219's remaining half, and it is written as an assertion so it
// cannot rot into a claim.
//
// Each destination below is one this product legitimately reaches. The test
// asserts the MEASURED verdict of the shipped default policy. Every `false`
// here is a thing that breaks the moment enforcement is switched on, which is
// why it stays off.
func TestDefaultAllowListCannotCoverTheProductsRealEgress(t *testing.T) {
	b := NewBoundaryProtection()

	cases := []struct {
		what        string
		host        string
		port        int
		wantAllowed bool
	}{
		{"local Ollama over loopback", "127.0.0.1", PortOllama, true},
		{"OpenRouter", "openrouter.ai", PortHTTPS, true},

		// P0-213: the engine follows chat_backend.base_url, which on the
		// owner's own setup is an RTX PRO 6000 box over Tailscale.
		{"a remote model server on the tailnet", "192.0.2.64", PortOllama, false},
		{"a model server on the LAN", "192.168.1.100", PortOllama, false},

		// The update channel.
		{"the GitHub releases API", "api.github.com", PortHTTPS, false},
		// The model registry the in-app pull reaches.
		{"the Ollama model registry", "registry.ollama.ai", PortHTTPS, false},
		// Search back ends.
		{"Brave search", "api.search.brave.com", PortHTTPS, false},
		{"DuckDuckGo", "html.duckduckgo.com", PortHTTPS, false},
		// A self-hosted SearxNG, the documented local default.
		{"a local SearxNG on 8888", "127.0.0.1", 8888, false},
		// Plain HTTP is not an allowed PORT at all, so even loopback fails.
		{"any plain-HTTP service on port 80", "localhost", PortHTTP, false},

		// The web_fetch tool reaches whatever the user or the model names, and
		// the research pipeline reaches whatever a search engine returns. This
		// set is unbounded BY DESIGN, which is the part no allow-list fixes.
		{"a page the web_fetch tool was asked for", "en.wikipedia.org", PortHTTPS, false},
	}

	for _, c := range cases {
		allowed, reason := b.ValidateDestination(c.host, c.port)
		if allowed != c.wantAllowed {
			t.Errorf("%s (%s:%d): policy says allowed=%v (%q), census records allowed=%v.\n"+
				"If this changed because the allow-list grew, update the census and "+
				"re-answer whether SC-7 enforcement can be enabled.",
				c.what, c.host, c.port, allowed, reason, c.wantAllowed)
		}
	}
}
