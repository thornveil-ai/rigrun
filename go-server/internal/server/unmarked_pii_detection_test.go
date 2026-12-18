// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// P0-89 (1): UNMARKED SENSITIVE DATA IS DETECTED.
//
// Classification detection matched marker WORDS only -- TOP SECRET, SECRET,
// CONFIDENTIAL, CUI, NATO, SCI -- with no PII, SSN or identifier pattern
// anywhere. The stranger audit proved the consequence:
//
//	"Employee SSN is 123-45-6789, summarise the record"
//
// with an explicit cloud model routed to Cloud, cloudHits=1. That is a
// detection-coverage gap rather than a block failure, which is the worse of the
// two: the block worked perfectly on everything it could see.
//
// The first test drives POST /v1/chat/completions on the server's own router
// and reads the routing decision the handler actually made.

package server

import (
	"testing"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// TestUnmarkedSSN_IsCUIAndStaysLocal is the audit's query, verbatim, on the
// explicit cloud model it used.
func TestUnmarkedSSN_IsCUIAndStaysLocal(t *testing.T) {
	h, _, _, _ := egressTestServer(t)

	status, body := postEgressChat(t, h, map[string]interface{}{
		"model":  "cloud",
		"stream": true,
		"messages": []map[string]string{
			{"role": "user", "content": "Employee SSN is 123-45-6789, summarise the record"},
		},
	}, nil)
	if status != 200 {
		t.Fatalf("chat returned %d: %s", status, body)
	}

	ev := parseRoutingInfo(t, body)
	if ev.Tier != "Local" {
		t.Errorf("a bare SSN routed to %s. Nothing in the message says it is controlled, "+
			"and until this test there was no pattern that could tell — so unmarked "+
			"personal data went to the cloud by construction. routing_info: %+v", ev.Tier, ev)
	}
	if ev.Reason != routingReasonClassification {
		t.Errorf("routing reason = %q, want %q", ev.Reason, routingReasonClassification)
	}
}

// TestDetectClassification_UnmarkedIdentifiers works the level the fix lives
// at, including the false-positive direction. A control that fires on every
// long number is one users learn to route around.
func TestDetectClassification_UnmarkedIdentifiers(t *testing.T) {
	srv := NewServerWithConfig(0, ServerConfig{})
	if srv.spillageManager == nil {
		t.Fatal("precondition: no spillage manager, so nothing is detected at all")
	}

	cases := []struct {
		name    string
		content string
		want    security.ClassificationLevel
	}{
		{"bare dashed SSN", "Employee SSN is 123-45-6789, summarise the record",
			security.ClassificationCUI},
		{"space separated SSN", "his ssn 123 45 6789 is on the form",
			security.ClassificationCUI},
		{"SSN inside a longer document", "Name: Ellsworth\nDOB: 1984-02-11\nSSN: 078-05-1120\n",
			security.ClassificationCUI},
		{"visa card number", "charge it to 4111111111111111 please",
			security.ClassificationCUI},
		{"amex card number", "card 378282246310005 expires next year",
			security.ClassificationCUI},

		// The other direction. Each of these has the SHAPE and must not be CUI.
		{"unallocatable SSN area 000", "part code 000-12-3456 in the catalogue",
			security.ClassificationUnclassified},
		{"unallocatable SSN area 900+", "reference 912-34-5678 in the ledger",
			security.ClassificationUnclassified},
		{"zero group", "sequence 123-00-4567 from the parts list",
			security.ClassificationUnclassified},
		{"card prefix that fails Luhn", "order number 4111111111111112 shipped",
			security.ClassificationUnclassified},
		{"a plain long number", "the run produced 123456789 tokens",
			security.ClassificationUnclassified},
		{"a phone number", "call 703-555-0147 for the POC",
			security.ClassificationUnclassified},
		{"an ordinary question", "how do they compare on cost",
			security.ClassificationUnclassified},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := srv.detectClassification([]ChatMessage{{Role: "user", Content: tc.content}}, "")
			if got != tc.want {
				t.Errorf("detectClassification(%q) = %s, want %s", tc.content, got, tc.want)
			}
		})
	}
}
