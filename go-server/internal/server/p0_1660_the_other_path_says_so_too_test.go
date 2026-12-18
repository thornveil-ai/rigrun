// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// FINISH.md P0-1660. THE NON-STREAMING CHAT PATH FAILED A WEB SEARCH SILENTLY.
//
// P0-1642 gave both handlers one policy (`runTurnWebSearch`) and put the
// outcome on the STREAM. `handleChatCompletions` has no stream, so its call
// site was `_ = s.runTurnWebSearch(...)` under a NOT-CHECKED comment: the
// search failed, the model answered out of training data, and the response
// carried no trace of it. The desktop always streams, so no shipped surface
// was affected -- and any other client got exactly the defect P0-1642 closed.
//
// The row said the fix was "a schema change plus npm run generate:api, not
// wiring." Both halves are asserted here: the RENDERER (one function, shared
// with the SSE event) and the CONTRACT (the member exists in openapi.yaml, so
// the generated client types carry it).

func TestP0_1660_TheOutcomeRendersForABodyAndForAStream(t *testing.T) {
	outcomes := []webSearchTurnStatus{
		{Status: webSearchStatusError, Reason: webSearchReasonSearchFailed, Detail: "every provider refused"},
		{Status: webSearchStatusEmpty, Reason: webSearchReasonNoResults, Searched: true},
		{Status: webSearchStatusOK, Reason: webSearchReasonResults, Searched: true, ResultsInjected: true},
		{Status: webSearchStatusBlocked, Reason: webSearchReasonPolicy, Detail: "classification"},
	}
	for _, o := range outcomes {
		fromBody := webSearchStatusPayload(&o)
		fromStream := o.payload()
		b1, _ := json.Marshal(fromBody)
		b2, _ := json.Marshal(fromStream)
		if string(b1) != string(b2) {
			t.Errorf("the two paths render one outcome differently:\n  body   %s\n  stream %s", b1, b2)
		}
		if fromBody["status"] != string(o.Status) && fromBody["status"] != o.Status {
			t.Errorf("status did not survive: %v", fromBody["status"])
		}
	}
}

// Absent is a real third state. A response with no `web_search_status` says
// nobody searched; a response with `status:"empty"` says somebody searched and
// found nothing. Folding those together is the mistake the vision table made
// one subsystem over.
func TestP0_1660_NoSearchMeansNoMember(t *testing.T) {
	resp := ChatCompletionResponse{
		ID:              "chatcmpl_x",
		Object:          "chat.completion",
		Model:           "gemma4:12b",
		WebSearchStatus: webSearchStatusPayload(nil),
	}
	b, err := json.Marshal(resp)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if strings.Contains(string(b), "web_search_status") {
		t.Errorf("a turn with no web search still published a status: %s", b)
	}

	searched := webSearchTurnStatus{Status: webSearchStatusEmpty, Reason: webSearchReasonNoResults, Searched: true}
	resp.WebSearchStatus = webSearchStatusPayload(&searched)
	b, _ = json.Marshal(resp)
	if !strings.Contains(string(b), `"web_search_status"`) {
		t.Errorf("a turn that DID search published nothing: %s", b)
	}
}

// The schema half. Without this the field is invisible to every generated
// client, which is the state the NOT-CHECKED comment described.
func TestP0_1660_TheContractDeclaresTheMember(t *testing.T) {
	spec, err := os.ReadFile(filepath.Join("..", "..", "openapi.yaml"))
	if err != nil {
		t.Fatalf("EXIT 2 -- cannot read openapi.yaml: %v", err)
	}
	s := string(spec)
	for _, want := range []string{"web_search_status:", "WebSearchTurnStatus:", "results_injected:"} {
		if !strings.Contains(s, want) {
			t.Errorf("openapi.yaml does not declare %q, so no generated client can see the field", want)
		}
	}
}
