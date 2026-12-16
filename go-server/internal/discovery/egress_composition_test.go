// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package discovery

import (
	"net/http"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// P0-229 / P0-230: the prober set an explicit Transport for its dial timeout,
// so it too was invisible to the SC-7 enforcement point. It now composes the
// boundary above that transport, labelled UNBOUNDED -- a prober answers "what
// is at this address", and one that can only reach addresses already on an
// allow-list cannot answer it.
func TestProberComposesTheBoundaryAsAnUnboundedCaller(t *testing.T) {
	caller, base, ok := security.EgressComposed(defaultClient.Transport)
	if !ok {
		t.Fatalf("prober Transport is %T, not a composed egress transport; this client "+
			"is invisible to SC-7 enforcement (P0-229)", defaultClient.Transport)
	}
	if caller != security.EgressCallerDiscovery {
		t.Errorf("composed for caller %q, want %q", caller, security.EgressCallerDiscovery)
	}

	inner, ok := base.(*http.Transport)
	if !ok {
		t.Fatalf("the wrapped transport is %T, not *http.Transport; the dial timeout did "+
			"not survive composition", base)
	}
	if inner.DialContext == nil {
		t.Error("the bounded DialContext did not survive composition")
	}

	rule, known := security.EgressRuleFor(caller)
	if !known || !rule.Unbounded {
		t.Errorf("discovery must be an UNBOUNDED caller (P0-230); rule=%+v known=%v", rule, known)
	}
}
