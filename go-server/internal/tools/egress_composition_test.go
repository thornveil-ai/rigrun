// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"net/http"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// P0-229 / P0-230: web_fetch set an explicit Transport for its SSRF-checking
// dialer and pinned roots, which is exactly what made it invisible to the SC-7
// enforcement point. It now composes the boundary ABOVE that transport, labelled
// as an UNBOUNDED caller because it reaches whatever URL the user or the model
// named.
//
// This fails if the composition is removed, if it is done by replacement rather
// than by wrapping (which would drop the SSRF dialer and the TLS config), or if
// web_fetch is relabelled as a bounded caller -- which would make the tool
// refuse every site not on a process-wide allow-list the moment SC-7 is
// switched on.
func TestWebFetchComposesTheBoundaryAsAnUnboundedCaller(t *testing.T) {
	e := &WebFetchExecutor{}
	client, err := e.createSecureClient()
	if err != nil {
		t.Fatalf("createSecureClient: %v", err)
	}

	caller, base, ok := security.EgressComposed(client.Transport)
	if !ok {
		t.Fatalf("web_fetch Transport is %T, not a composed egress transport; this "+
			"client is invisible to SC-7 enforcement (P0-229)", client.Transport)
	}
	if caller != security.EgressCallerWebFetch {
		t.Errorf("composed for caller %q, want %q", caller, security.EgressCallerWebFetch)
	}

	inner, ok := base.(*http.Transport)
	if !ok {
		t.Fatalf("the wrapped transport is %T, not *http.Transport; the SSRF dialer and "+
			"the pinned TLS config did not survive composition", base)
	}
	if inner.DialContext == nil {
		t.Error("the SSRF-checking DialContext did not survive composition")
	}
	if inner.TLSClientConfig == nil {
		t.Error("the TLS config did not survive composition")
	} else if inner.TLSClientConfig.InsecureSkipVerify {
		t.Error("InsecureSkipVerify is set on the wrapped transport")
	}

	rule, known := security.EgressRuleFor(caller)
	if !known || !rule.Unbounded {
		t.Errorf("web_fetch must be an UNBOUNDED caller: it reaches the URL the user or "+
			"the model named, so a host allow-list can only block the feature or permit "+
			"everything (P0-230). rule=%+v known=%v", rule, known)
	}
}
