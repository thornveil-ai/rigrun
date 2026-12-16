// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// A refusal the client cannot read is a refusal nobody made.
//
// OBSERVED end to end in the packaged build. Air-gapped mode on, Research
// pressed, one message sent. On screen:
//
//	"The model server at http://127.0.0.1:11434 (gemma4:12b) is connected and
//	 lists 5 models, so this is not a missing-model problem. The request
//	 failed: Error: SSE connection failed: 403 Forbidden."
//
// Ollama was fine. The refusal is about EGRESS, and this handler already said
// so exactly: "Research mode is unavailable in offline/paranoid mode: every
// step of the research pipeline is an external web search (NIST SC-7)."
//
// The sentence never arrived. `s.writeError` emits the OpenAI-style
// {"error":{"message","type":"invalid_request_error","code"}} envelope;
// packages/network's SSE client parses RFC 7807 and attaches problem:null for
// anything else; the renderer's parseServerRefusal requires a top-level `type`
// and numeric `status`; describeChatFailure then falls through to its
// readiness diagnosis, which is written for a model-server fault. Every step
// correct in isolation, and the user is sent to check the wrong component.
//
// websearch_egress_ordering_test.go already proves these refusals HAPPEN and
// that nothing egressed. This proves the refusal is LEGIBLE to the client that
// receives it, which is a different property and was the one that was false.
package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// The fields packages/network/src/sse-client.ts reads off a failed response
// and the renderer's parseServerRefusal then requires. Named here rather than
// asserted field by field, so the reason each one matters stays attached.
type readableRefusal struct {
	// parseServerRefusal: `if (typeof o.type !== 'string' || o.type === '') return null`
	Type string `json:"type"`
	// parseServerRefusal: `if (typeof o.status !== 'number') return null`
	Status int `json:"status"`
	// refusalText prefers detail, falling back to title. With neither, the
	// user gets "The server refused this request (<urn>)" -- true, and useless.
	Title  string `json:"title"`
	Detail string `json:"detail"`
}

// The vocabulary the renderer already knows (model-readiness.ts). A refusal
// outside it makes describeChatFailure fall back to the readiness path on
// purpose -- documented behaviour for a type a build does not recognise, and
// exactly how this defect presented.
var renderableRefusalTypes = map[string]bool{
	"urn:rigrun:error:routing:paranoid_mode":              true,
	"urn:rigrun:error:authorization:classification_block": true,
}

func assertRefusalIsReadable(t *testing.T, body string) {
	t.Helper()

	// The legacy envelope this replaced. Checked FIRST and by name, because it
	// parses as JSON perfectly well and yields an empty readableRefusal -- so
	// without this the failure would read "type is empty" rather than "this is
	// the wrong envelope", which is the actual fault.
	var legacy struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	var r readableRefusal
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatalf("refusal body does not parse as JSON: %v\nbody: %s", err, body)
	}
	if json.Unmarshal([]byte(body), &legacy) == nil && legacy.Error.Message != "" && r.Type == "" {
		t.Fatalf("this is the OpenAI-style {\"error\":{...}} envelope, not RFC 7807.\n"+
			"The sentence inside it (%q) is correct and unreachable: the SSE client "+
			"attaches problem:null, parseServerRefusal returns null, and the user is "+
			"shown a model-server diagnosis instead.", legacy.Error.Message)
	}

	if r.Type == "" {
		t.Error("no `type`: parseServerRefusal returns null without one, so this renders " +
			"as a status-code guess")
	}
	if r.Status == 0 {
		t.Error("no numeric `status`: parseServerRefusal requires one and returns null without it")
	}
	if r.Detail == "" && r.Title == "" {
		t.Error("neither `detail` nor `title`: the user gets \"The server refused this " +
			"request (<urn>)\", which names no cause and no remedy")
	}
	if r.Type != "" && !renderableRefusalTypes[r.Type] {
		t.Errorf("type %q is not in the renderer's vocabulary, so describeChatFailure "+
			"deliberately falls through to the readiness path -- the same wrong answer "+
			"this row is about. Add it to model-readiness.ts's table in the same change, "+
			"or reuse a type that already carries the right remedy.", r.Type)
	}
}

// The refusal that was observed: Research pressed with air-gapped mode on.
func TestResearchOfflineRefusalIsReadableByTheClient(t *testing.T) {
	h, _, _, srv := egressTestServer(t)
	srv.paranoidMode.Store(true)

	status, body := postEgressChat(t, h, map[string]interface{}{
		"model":         "local",
		"stream":        true,
		"research_mode": true,
		"messages": []map[string]string{
			{"role": "user", "content": "What is the population of Reykjavik?"},
		},
	}, nil)

	if status != http.StatusForbidden {
		t.Fatalf("research in air-gapped mode answered %d, want 403. Nothing was checked: "+
			"this test is about the SHAPE of the refusal, and there was no refusal.", status)
	}
	assertRefusalIsReadable(t, body)

	// The sentence still has to carry the two facts a reader needs: what is
	// blocking, and which control it belongs to. Not a wording assertion --
	// the egress-ordering suite owns "SC-7 is named"; this is about the body
	// that reaches the renderer being the same one.
	var r readableRefusal
	_ = json.Unmarshal([]byte(body), &r)
	if !strings.Contains(strings.ToLower(r.Detail), "web search") {
		t.Errorf("the refusal detail does not say what is blocking: %q", r.Detail)
	}
	if !strings.Contains(r.Detail, "Air-gapped mode") {
		t.Errorf("the refusal detail should name Air-gapped mode, got %q", r.Detail)
	}
	if strings.Contains(strings.ToLower(r.Detail), "paranoid") || strings.Contains(r.Detail, "SC-7") {
		t.Errorf("the refusal detail still uses internal control wording: %q", r.Detail)
	}
}

// The other refusal on the same handler, so a fix applied to one does not
// leave the other writing an envelope nothing reads.
func TestResearchClassificationRefusalIsReadableByTheClient(t *testing.T) {
	h, rec, _, _ := egressTestServer(t)

	status, body := postEgressChat(t, h, map[string]interface{}{
		"model":         "local",
		"stream":        true,
		"research_mode": true,
		"messages": []map[string]string{
			{"role": "user", "content": "CUI//SP-PRVCY Research the vendor's delivery schedule"},
		},
	}, nil)

	if status != http.StatusForbidden {
		t.Fatalf("research over CUI content answered %d, want 403. Nothing was checked.", status)
	}
	assertRefusalIsReadable(t, body)

	// And the control itself still holds: a refusal that reads beautifully
	// while the query already left the machine would be worse than the bug.
	if queries := rec.snapshot(); len(queries) != 0 {
		t.Fatalf("research egressed despite CUI content: %#v", queries)
	}
}

// Positive control: when Air-gapped mode is off and content is unclassified,
// the same research handler accepts the request and enters the research stream
// instead of returning a 403 refusal.
func TestResearchProceedsWhenUnclassifiedAndSwitchIsOff(t *testing.T) {
	h, _, _, srv := egressTestServer(t)
	srv.paranoidMode.Store(false)

	status, body := postEgressChat(t, h, map[string]interface{}{
		"model":         "local",
		"stream":        true,
		"research_mode": true,
		"messages": []map[string]string{
			{"role": "user", "content": "What is the population of Reykjavik?"},
		},
	}, nil)

	if status != http.StatusOK {
		t.Fatalf("unclassified research with Air-gapped off answered %d, want 200", status)
	}
	if !strings.Contains(body, "research_wave") {
		t.Fatalf("expected research SSE stream to start wave 1 when permitted, got: %s", body)
	}
}
