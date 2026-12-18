// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// P0-90: EVERY DOWNGRADE IS VISIBLE, ON EVERY ROUTING MODE.
//
// The AC-4 control fired correctly on model="auto" -- CUI never reached the
// cloud -- and reported nothing: the auto branch of routeRequest returned an
// empty override reason, so X-Routing-Override was absent, routing_info carried
// override:false, and the desktop toast (gated on `override`) stayed silent. On
// model="cloud" the identical decision reported override=true. "auto" is the
// model every new chat starts on, so the path virtually every user is on was
// also the only path that downgraded them in silence.
//
// These drive the real entry point: POST /v1/chat/completions on the server's
// own router, reading the response headers and the routing_info SSE event the
// desktop actually parses.

package server

import (
	"encoding/json"
	"strings"
	"testing"
)

// routingInfoEvent is the routing_info SSE payload the desktop parses.
type routingInfoEvent struct {
	Tier           string `json:"tier"`
	Reason         string `json:"reason"`
	Override       bool   `json:"override"`
	RequestedModel string `json:"requested_model"`
}

// parseRoutingInfo pulls the routing_info event out of an SSE body.
func parseRoutingInfo(t *testing.T, body string) routingInfoEvent {
	t.Helper()
	for _, frame := range strings.Split(body, "\n\n") {
		if !strings.Contains(frame, "event: routing_info") {
			continue
		}
		for _, line := range strings.Split(frame, "\n") {
			if !strings.HasPrefix(line, "data:") {
				continue
			}
			var ev routingInfoEvent
			if err := json.Unmarshal([]byte(strings.TrimSpace(strings.TrimPrefix(line, "data:"))), &ev); err != nil {
				t.Fatalf("routing_info payload not JSON: %v", err)
			}
			return ev
		}
	}
	t.Fatalf("no routing_info event in stream:\n%s", body)
	return routingInfoEvent{}
}

// TestRoutingOverride_AutoPathDeclaresClassificationDowngrade is the defect
// itself: CUI content on the DEFAULT model.
func TestRoutingOverride_AutoPathDeclaresClassificationDowngrade(t *testing.T) {
	h, _, _, _ := egressTestServer(t)

	status, body := postEgressChat(t, h, map[string]interface{}{
		"model":  "auto",
		"stream": true,
		"messages": []map[string]string{
			{"role": "user", "content": "CUI // This procurement memo is controlled. Summarise it."},
		},
	}, nil)
	if status != 200 {
		t.Fatalf("chat returned %d: %s", status, body)
	}

	ev := parseRoutingInfo(t, body)
	if !ev.Override {
		t.Errorf("routing_info override = false on model=auto with CUI content; "+
			"the request was downgraded to %s and the user is told nothing "+
			"(the desktop toast is gated on this field). full event: %+v", ev.Tier, ev)
	}
	if ev.Reason != routingReasonClassification {
		t.Errorf("routing_info reason = %q, want %q", ev.Reason, routingReasonClassification)
	}
	if ev.Tier != "Local" {
		t.Errorf("tier = %q, want Local -- AC-4 must still keep CUI off the cloud", ev.Tier)
	}
}

// TestRoutingOverride_AutoAndCloudAgreeOnTheSameDecision is the asymmetry the
// row is about: one decision, two models, two different stories.
func TestRoutingOverride_AutoAndCloudAgreeOnTheSameDecision(t *testing.T) {
	const cui = "CUI // Controlled procurement data follows. Summarise it."

	var reasons []string
	for _, model := range []string{"auto", "cloud"} {
		h, _, _, _ := egressTestServer(t)
		status, body := postEgressChat(t, h, map[string]interface{}{
			"model":  model,
			"stream": true,
			"messages": []map[string]string{
				{"role": "user", "content": cui},
			},
		}, nil)
		if status != 200 {
			t.Fatalf("model=%s returned %d: %s", model, status, body)
		}
		ev := parseRoutingInfo(t, body)
		if !ev.Override {
			t.Errorf("model=%s: override=false for CUI content", model)
		}
		reasons = append(reasons, ev.Reason)
	}
	if reasons[0] != reasons[1] {
		t.Errorf("the same AC-4 decision was reported as %q on model=auto and %q on model=cloud",
			reasons[0], reasons[1])
	}
}

// TestRoutingOverride_ParanoidModeIsDeclaredOnAuto covers the other security
// short-circuit inside the engine.
func TestRoutingOverride_ParanoidModeIsDeclaredOnAuto(t *testing.T) {
	h, _, _, srv := egressTestServer(t)
	srv.SetParanoidMode(true)
	t.Cleanup(func() { srv.SetParanoidMode(false) })

	status, body := postEgressChat(t, h, map[string]interface{}{
		"model":  "auto",
		"stream": true,
		"messages": []map[string]string{
			{"role": "user", "content": "Draft a detailed comparison of two supply chain strategies."},
		},
	}, nil)
	if status != 200 {
		t.Fatalf("chat returned %d: %s", status, body)
	}

	ev := parseRoutingInfo(t, body)
	if !ev.Override || ev.Reason != routingReasonParanoidMode {
		t.Errorf("routing_info = %+v; want override=true reason=%q", ev, routingReasonParanoidMode)
	}
}

// TestRoutingOverride_UnconstrainedAutoDeclaresNoOverride is the other
// direction: a request that got what it asked for must NOT claim a downgrade,
// or the toast becomes noise and stops meaning anything.
func TestRoutingOverride_UnconstrainedAutoDeclaresNoOverride(t *testing.T) {
	h, _, _, _ := egressTestServer(t)

	status, body := postEgressChat(t, h, map[string]interface{}{
		"model":  "auto",
		"stream": true,
		"messages": []map[string]string{
			{"role": "user", "content": "what is 2 + 2"},
		},
	}, nil)
	if status != 200 {
		t.Fatalf("chat returned %d: %s", status, body)
	}
	ev := parseRoutingInfo(t, body)
	if ev.Override {
		t.Errorf("unconstrained auto request claimed an override: %+v", ev)
	}
}
