// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// P0-229 / P0-230.
//
// These pin the two claims the per-caller policy makes, in both directions:
//
//  1. Composition does not enforce anything until BoundaryTransport is
//     installed. If it did, SC-7 would apply to exactly the subsystems that
//     took the trouble to wire it and to nothing else -- P0-229's inversion,
//     one layer over.
//  2. Once enforcement is on, a BOUNDED caller gets the allow-list and an
//     UNBOUNDED caller does not, and an UNLABELLED caller is denied.

// enforcedFixture returns a BoundaryProtection with enforcement installed and a
// policy that allows exactly one host, plus the cleanup.
func enforcedFixture(t *testing.T, allowHost string) *BoundaryProtection {
	t.Helper()
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })

	b := NewBoundaryProtection()
	b.EnforceEgress(true)
	b.EnforceTransport() // what IsEnforced() reads
	if !b.IsEnforced() {
		t.Fatal("fixture did not install the boundary transport")
	}

	policy := DefaultNetworkPolicy()
	policy.AllowedHosts = []string{allowHost}
	policy.AllowedPorts = nil // any port, so the test is about HOSTS
	b.SetNetworkPolicy(policy)
	return b
}

func driveCaller(t *testing.T, b *BoundaryProtection, caller EgressCaller, url string) error {
	t.Helper()
	tr := &callerTransport{caller: caller, base: http.DefaultTransport, protector: b}
	// Base is the ORIGINAL transport for the fixture's lifetime; using
	// http.DefaultTransport here would route into the boundary transport the
	// fixture installed and measure that instead of this one.
	tr.base = &http.Transport{}
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := tr.RoundTrip(req)
	if resp != nil {
		_ = resp.Body.Close()
	}
	return err
}

// TestEgressTransportIsInertUntilEnforcementIsOn is the safety falsification.
// Remove the IsEnforced gate in callerTransport.RoundTrip and this fails: the
// composed clients would start refusing traffic while the rest of the product
// carried on, which is the state Waves 44 and 45 deliberately avoided.
func TestEgressTransportIsInertUntilEnforcementIsOn(t *testing.T) {
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("ok"))
	}))
	defer stub.Close()

	b := NewBoundaryProtection()
	b.EnforceEgress(true)
	// NOT enforced: no BoundaryTransport installed.
	if b.IsEnforced() {
		t.Fatal("fixture is wrong: enforcement must be off for this test")
	}

	// A caller with no rule at all -- the most refusable request there is.
	if err := driveCaller(t, b, EgressCaller("no-such-subsystem"), stub.URL); err != nil {
		t.Fatalf("composition blocked a request while enforcement was OFF: %v", err)
	}
}

func TestEgressTransportBoundedCallerGetsTheAllowList(t *testing.T) {
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("ok"))
	}))
	defer stub.Close()

	// Allow a host the stub is NOT on.
	b := enforcedFixture(t, "example.invalid")

	err := driveCaller(t, b, EgressCallerCloud, stub.URL)
	if err == nil {
		t.Fatal("a BOUNDED caller reached a host that is not on the allow-list; " +
			"the cloud path is the one P0-229 measured as fail-open")
	}
	if !strings.Contains(err.Error(), "SC-7") {
		t.Errorf("refusal does not name the control: %v", err)
	}
}

func TestEgressTransportUnboundedCallerSkipsTheAllowList(t *testing.T) {
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("ok"))
	}))
	defer stub.Close()

	b := enforcedFixture(t, "example.invalid")

	// P0-230: web_fetch reaches whatever URL was named. An allow-list cannot be
	// correct for it, so it must NOT be applied -- and that is a written rule,
	// not an accident of which client bypasses the transport.
	for _, caller := range []EgressCaller{
		EgressCallerWebFetch, EgressCallerResearch, EgressCallerDiscovery,
	} {
		if err := driveCaller(t, b, caller, stub.URL); err != nil {
			t.Errorf("%s is unbounded by policy but was refused: %v", caller, err)
		}
	}
}

func TestEgressTransportUnboundedCallerStillHonoursTheBlocklist(t *testing.T) {
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("ok"))
	}))
	defer stub.Close()

	b := enforcedFixture(t, "example.invalid")
	b.BlockHost("127.0.0.1", "test blocklist entry")

	err := driveCaller(t, b, EgressCallerWebFetch, stub.URL)
	if err == nil {
		t.Fatal("an explicitly BLOCKED host was reached by an unbounded caller; " +
			"'unbounded' means the allow-list does not apply, not that nothing does")
	}
	if !strings.Contains(err.Error(), "test blocklist entry") {
		t.Errorf("refusal does not name the blocklist reason: %v", err)
	}
}

func TestEgressTransportDeniesUnlabelledCallers(t *testing.T) {
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("ok"))
	}))
	defer stub.Close()

	b := enforcedFixture(t, "127.0.0.1") // the host IS allowed

	err := driveCaller(t, b, EgressCallerUnknown, stub.URL)
	if err == nil {
		t.Fatal("an unlabelled request was allowed. A caller with no rule is a GAP " +
			"in the policy table, and the fail-closed direction is the one that " +
			"surfaces as a bug report rather than as unlogged egress")
	}
	if !strings.Contains(err.Error(), "not labelled") {
		t.Errorf("refusal does not say what is missing: %v", err)
	}
}

// TestEgressContextLabelOverridesTheTransportLabel pins the half of P0-230 that
// the transport cannot infer: http.DefaultTransport is shared by internal/llm,
// internal/updater and every search backend, so for those the caller can only
// come from the request context.
func TestEgressContextLabelOverridesTheTransportLabel(t *testing.T) {
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("ok"))
	}))
	defer stub.Close()

	b := enforcedFixture(t, "example.invalid")

	tr := &callerTransport{caller: EgressCallerUnknown, base: &http.Transport{}, protector: b}
	ctx := WithEgressCaller(context.Background(), EgressCallerWebFetch)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, stub.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := tr.RoundTrip(req)
	if resp != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("a context-labelled unbounded caller was refused: %v", err)
	}
}

// TestEveryEgressCallerConstantHasARule fails if a caller constant is added
// without a rule. Without it the new caller would be silently denied at
// enforcement time, which is safe but invisible until someone turns SC-7 on.
func TestEveryEgressCallerConstantHasARule(t *testing.T) {
	declared := []EgressCaller{
		EgressCallerModel, EgressCallerCloud, EgressCallerUpdater,
		EgressCallerWebFetch, EgressCallerSearch, EgressCallerResearch,
		EgressCallerDiscovery,
	}
	for _, c := range declared {
		rule, ok := EgressRuleFor(c)
		if !ok {
			t.Errorf("caller %q has no rule in egressPolicy", c)
			continue
		}
		if strings.TrimSpace(rule.Why) == "" {
			t.Errorf("caller %q has a rule with no stated reason; the reason is the "+
				"part an assessor reads", c)
		}
	}
	if len(EgressCallers()) != len(declared) {
		t.Errorf("egressPolicy has %d rows but %d callers are declared; a row without a "+
			"constant is a rule nothing can select", len(EgressCallers()), len(declared))
	}
	if _, ok := EgressRuleFor(EgressCallerUnknown); ok {
		t.Error("the unknown caller has a rule; it must not, or an unlabelled request " +
			"gets whatever that rule says instead of being refused")
	}
}

// TestBoundaryTransportHonoursTheSamePerCallerPolicy pins that the two
// installation points -- http.DefaultTransport and a composed
// EgressTransport -- cannot disagree. Before P0-230 the DefaultTransport half
// applied a flat host allow-list to everything, so an unbounded caller that
// happened to use it would have been refused while the identical request
// through a composed transport was allowed.
func TestBoundaryTransportHonoursTheSamePerCallerPolicy(t *testing.T) {
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("ok"))
	}))
	defer stub.Close()

	b := NewBoundaryProtection()
	b.EnforceEgress(true)
	policy := DefaultNetworkPolicy()
	policy.AllowedHosts = []string{"example.invalid"}
	policy.AllowedPorts = nil
	b.SetNetworkPolicy(policy)

	bt := &BoundaryTransport{Base: &http.Transport{}, Protector: b}

	// Unlabelled: the flat allow-list applies, as it always has.
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, stub.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := bt.RoundTrip(req); err == nil {
		t.Error("an unlabelled request reached a host outside the allow-list")
	}

	// Labelled unbounded: the allow-list does not apply.
	ctx := WithEgressCaller(context.Background(), EgressCallerWebFetch)
	req2, err := http.NewRequestWithContext(ctx, http.MethodGet, stub.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := bt.RoundTrip(req2)
	if resp != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("an unbounded caller was refused by the DefaultTransport half while the "+
			"composed half allows it; the two installation points disagree: %v", err)
	}

	// ...but an explicit block still applies to it.
	b.BlockHost("127.0.0.1", "test blocklist entry")
	req3, err := http.NewRequestWithContext(ctx, http.MethodGet, stub.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := bt.RoundTrip(req3); err == nil {
		t.Error("an explicitly blocked host was reached by an unbounded caller")
	}
}
