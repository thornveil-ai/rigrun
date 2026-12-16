// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// P0-1642 -- WEB SEARCH FAILS SILENTLY AND THE BADGE STAYS LIT.
//
// Measured on the packaged app with egress blocked: the user enabled Web
// search, asked for the latest JWST news, the server logged
//
//	STREAM_WEB_SEARCH_ERROR | ... proxyconnect tcp: dial tcp 127.0.0.1:1 ... refused
//
// and the turn came back as a confident, uncited answer out of training data
// with the Web search badge lit for the whole turn. Nothing on the wire said
// the search had not happened, so no renderer could have said so either: the
// ONLY record of the failure was a line in a log file the user cannot see.
//
// That is the worst shape a local-AI product can take. A silent degradation
// became a false citation.
//
// These tests drive the real entry point (POST /v1/chat/completions on the
// server's own router) and assert on the SSE BODY, which is the only channel
// the renderer has. They are deliberately written against the wire and not
// against the helper, because a helper returning the right struct while the
// stream says nothing is exactly the state this row is about.
package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
)

// sseEvent is one `event:`/`data:` pair lifted off an SSE body.
type sseEvent struct {
	name string
	data map[string]interface{}
}

// parseSSE lifts every named event out of an SSE body. Events whose data is
// not a JSON object (the `[DONE]` sentinel, for one) carry a nil map rather
// than being dropped, so a caller can still see that they arrived.
func parseSSE(t *testing.T, body string) []sseEvent {
	t.Helper()
	var out []sseEvent
	var name string
	for _, line := range strings.Split(body, "\n") {
		line = strings.TrimRight(line, "\r")
		switch {
		case strings.HasPrefix(line, "event:"):
			name = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, "data:"):
			raw := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			var parsed map[string]interface{}
			if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
				parsed = nil
			}
			out = append(out, sseEvent{name: name, data: parsed})
			name = ""
		}
	}
	return out
}

// findSSE returns the first event with the given name.
func findSSE(events []sseEvent, name string) (sseEvent, bool) {
	for _, e := range events {
		if e.name == name {
			return e, true
		}
	}
	return sseEvent{}, false
}

// postStreamingChat sends a streaming chat completion the way the desktop
// composer does and returns the status and the raw SSE body.
func postStreamingChat(t *testing.T, h *egressHarness, payload map[string]interface{}) (int, string) {
	t.Helper()
	payload["stream"] = true
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, h.ts.URL+"/v1/chat/completions", bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("chat request: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(body)
}

// The query the row was measured with. It must be neither trivial nor
// conversational or the search is skipped before it can fail, and the test
// would pass for the wrong reason. TestWebSearchStatus_QueryIsActuallySearched
// below is the guard on that assumption.
const jwstQuery = "What are the latest James Webb Space Telescope discoveries announced this month?"

// TestWebSearchStatus_QueryIsActuallySearched is the vacuity guard for every
// test in this file. If this query ever starts being classified trivial or
// conversational, the failure tests below would see no search attempt at all
// and their assertions would become statements about nothing.
func TestWebSearchStatus_QueryIsActuallySearched(t *testing.T) {
	h, rec, _, _ := egressTestServer(t)

	status, body := postStreamingChat(t, h, map[string]interface{}{
		"model":      "local",
		"web_search": true,
		"messages": []map[string]string{
			{"role": "user", "content": jwstQuery},
		},
	})
	if status != http.StatusOK {
		t.Fatalf("chat returned %d: %s", status, body)
	}
	if got := rec.snapshot(); len(got) != 1 {
		t.Fatalf("the fixture query never reached the egress sink (%d queries: %#v); "+
			"every assertion in this file is vacuous until it does", len(got), got)
	}
}

// ---------------------------------------------------------------------------
// THE ROW ITSELF.
//
// Egress refuses exactly the way the packaged measurement refused. The stream
// must carry a web_search_status event saying the search did not happen, so
// the renderer can retract the badge and mark the turn as unsourced.
// ---------------------------------------------------------------------------

func TestWebSearchStatus_FailureIsAnnouncedOnTheStream(t *testing.T) {
	h, _, prompts, srv := egressTestServer(t)

	// The measured failure: a proxy that refuses the connection.
	srv.searchEgress = func(_ context.Context, _ string) (string, error) {
		return "", errors.New(`Get "https://search.example/?q=jwst": proxyconnect tcp: dial tcp 127.0.0.1:1: connectex: No connection could be made because the target machine actively refused it.`)
	}

	status, body := postStreamingChat(t, h, map[string]interface{}{
		"model":      "local",
		"web_search": true,
		"messages": []map[string]string{
			{"role": "user", "content": jwstQuery},
		},
	})
	if status != http.StatusOK {
		t.Fatalf("chat returned %d: %s", status, body)
	}

	// Vacuity guard: the turn still ANSWERED. That is the whole problem -- the
	// model was asked and replied from training data. If the turn had failed
	// outright there would be nothing to mislabel.
	if prompts.joined() == "" {
		t.Fatalf("the model was never called, so this turn is not the one the row describes")
	}

	events := parseSSE(t, body)
	ev, ok := findSSE(events, "web_search_status")
	if !ok {
		var names []string
		for _, e := range events {
			if e.name != "" {
				names = append(names, e.name)
			}
		}
		t.Fatalf("web search failed and the stream never said so. Events on the wire: %v\n"+
			"The user gets a confident uncited answer and a lit badge; the only record of the "+
			"failure is a server log line they cannot see.", names)
	}
	if ev.data == nil {
		t.Fatalf("web_search_status carried no JSON object")
	}
	if got, _ := ev.data["status"].(string); got != "error" {
		t.Errorf("status = %q, want \"error\"", got)
	}
	if got, _ := ev.data["searched"].(bool); got {
		t.Errorf("searched = true after the egress sink refused")
	}
	if got, _ := ev.data["results_injected"].(bool); got {
		t.Errorf("results_injected = true when nothing was injected")
	}
	// The reason has to be specific enough to act on. A generic "search
	// failed" is the same silence with a label.
	detail, _ := ev.data["detail"].(string)
	if detail == "" {
		t.Errorf("no detail on the failure; the user cannot tell a blocked proxy from an outage")
	}
}

// The control. A gate that fires on everything is not a gate, and a status
// event that always says "error" is worse than none.
func TestWebSearchStatus_SuccessIsAnnouncedToo(t *testing.T) {
	h, rec, _, _ := egressTestServer(t)

	status, body := postStreamingChat(t, h, map[string]interface{}{
		"model":      "local",
		"web_search": true,
		"messages": []map[string]string{
			{"role": "user", "content": jwstQuery},
		},
	})
	if status != http.StatusOK {
		t.Fatalf("chat returned %d: %s", status, body)
	}
	if got := rec.snapshot(); len(got) != 1 {
		t.Fatalf("expected one egress query, got %#v", got)
	}

	ev, ok := findSSE(parseSSE(t, body), "web_search_status")
	if !ok {
		t.Fatalf("a successful search said nothing either; the renderer cannot distinguish " +
			"a turn that searched from a turn that silently did not")
	}
	if got, _ := ev.data["status"].(string); got != "ok" {
		t.Errorf("status = %q, want \"ok\"", got)
	}
	if got, _ := ev.data["searched"].(bool); !got {
		t.Errorf("searched = false on a search that reached the network and returned results")
	}
	if got, _ := ev.data["results_injected"].(bool); !got {
		t.Errorf("results_injected = false although results were injected into the prompt")
	}
}

// A search that was DECLINED before it ran is a different fact from one that
// failed, and it must not be reported as either a success or an error. This is
// the "trivial query" narrowing: the badge was lit, nothing was searched, and
// the answer is still unsourced.
func TestWebSearchStatus_SkippedIsItsOwnAnswer(t *testing.T) {
	h, rec, _, _ := egressTestServer(t)

	status, body := postStreamingChat(t, h, map[string]interface{}{
		"model":      "local",
		"web_search": true,
		"messages": []map[string]string{
			{"role": "user", "content": "hi"},
		},
	})
	if status != http.StatusOK {
		t.Fatalf("chat returned %d: %s", status, body)
	}
	if got := rec.snapshot(); len(got) != 0 {
		t.Fatalf("a conversational query reached the network: %#v", got)
	}

	ev, ok := findSSE(parseSSE(t, body), "web_search_status")
	if !ok {
		t.Fatalf("web search was switched on, no search ran, and the stream said nothing")
	}
	if got, _ := ev.data["status"].(string); got != "skipped" {
		t.Errorf("status = %q, want \"skipped\"", got)
	}
	if got, _ := ev.data["searched"].(bool); got {
		t.Errorf("searched = true on a turn that never opened a socket")
	}
	if reason, _ := ev.data["reason"].(string); reason == "" {
		t.Errorf("a skip with no reason cannot be told from a failure")
	}
}

// Web search OFF must stay silent. An always-present event would put a
// permanent notice under every turn and teach users to ignore it.
func TestWebSearchStatus_SilentWhenWebSearchIsOff(t *testing.T) {
	h, _, _, _ := egressTestServer(t)

	status, body := postStreamingChat(t, h, map[string]interface{}{
		"model": "local",
		"messages": []map[string]string{
			{"role": "user", "content": jwstQuery},
		},
	})
	if status != http.StatusOK {
		t.Fatalf("chat returned %d: %s", status, body)
	}
	if _, ok := findSSE(parseSSE(t, body), "web_search_status"); ok {
		t.Fatalf("web_search_status emitted on a turn where the user never asked for search")
	}
}

// Policy refusals already have their own renderer surface (P3-134's blocked
// pill), but the TURN still has to say the search did not happen -- the
// composer pill describes the NEXT message, not the one already answered.
func TestWebSearchStatus_PolicyBlockIsAnnouncedOnTheStream(t *testing.T) {
	h, rec, _, _ := egressTestServer(t)

	status, body := postStreamingChat(t, h, map[string]interface{}{
		"model":      "local",
		"web_search": true,
		"messages": []map[string]string{
			{"role": "user", "content": "CUI//SP-PRVCY " + jwstQuery},
		},
	})
	if status != http.StatusOK {
		t.Fatalf("chat returned %d: %s", status, body)
	}
	if got := rec.snapshot(); len(got) != 0 {
		t.Fatalf("marked content reached the network: %#v", got)
	}

	ev, ok := findSSE(parseSSE(t, body), "web_search_status")
	if !ok {
		t.Fatalf("a policy-blocked search said nothing on the stream")
	}
	if got, _ := ev.data["status"].(string); got != "blocked" {
		t.Errorf("status = %q, want \"blocked\"", got)
	}
	if got, _ := ev.data["searched"].(bool); got {
		t.Errorf("searched = true on a turn AC-4 refused")
	}
}
