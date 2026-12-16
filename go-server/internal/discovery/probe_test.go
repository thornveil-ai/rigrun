// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package discovery

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// fakeEndpoint replays one of the recorded shapes.
//
// Hermetic on purpose: every test in this file talks to an httptest server on
// loopback. Nothing reaches the reference box -- a test suite that needs
// someone's rig powered on is a suite that goes red for reasons unrelated to
// the code.
type fakeEndpoint struct {
	modelsStatus     int
	modelsBody       string
	completionStatus int
	completionBody   string
	// completionFor lets one server answer differently per model id, which is
	// how a proxy that advertises three and serves one is replayed.
	completionFor map[string]struct {
		status int
		body   string
	}
	// delay stalls the completion, for the timeout test.
	delay time.Duration

	// observed captures what the probe actually sent.
	requests []map[string]any
	paths    []string
}

func (f *fakeEndpoint) start(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.paths = append(f.paths, r.URL.Path)
		switch r.URL.Path {
		case "/v1/models":
			status := f.modelsStatus
			if status == 0 {
				status = http.StatusOK
			}
			w.WriteHeader(status)
			_, _ = io.WriteString(w, f.modelsBody)
		case "/v1/chat/completions":
			body, _ := io.ReadAll(r.Body)
			var parsed map[string]any
			_ = json.Unmarshal(body, &parsed)
			f.requests = append(f.requests, parsed)

			if f.delay > 0 {
				time.Sleep(f.delay)
			}
			status, respBody := f.completionStatus, f.completionBody
			if f.completionFor != nil {
				id, _ := parsed["model"].(string)
				if per, ok := f.completionFor[id]; ok {
					status, respBody = per.status, per.body
				}
			}
			if status == 0 {
				status = http.StatusOK
			}
			w.WriteHeader(status)
			_, _ = io.WriteString(w, respBody)
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, "Not found")
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func probeFake(t *testing.T, f *fakeEndpoint) ProbeResult {
	t.Helper()
	srv := f.start(t)
	p := &Prober{Client: srv.Client()}
	return p.Probe(context.Background(), srv.URL, SourceTailscale, nil)
}

// --- the five shapes on the reference box ---------------------------------

// A reasoning model at a real budget answers, and the probe says so.
//
// Reverting the budget or the reasoning read turns this red: at 16 tokens this
// model returns empty content, and the answer it does give is under a field a
// naive probe never looks at.
func TestProbe_8087_ReasoningModel_Answers(t *testing.T) {
	res := probeFake(t, &fakeEndpoint{
		modelsBody:     fx8087Models,
		completionBody: fx8087Completion,
	})

	if res.Serving == nil {
		t.Fatalf("expected serving, got %+v", res)
	}
	if len(res.Serving.Models) != 1 {
		t.Fatalf("want 1 proven model, got %d (%+v)", len(res.Serving.Models), res.Serving)
	}
	m := res.Serving.Models[0]
	if m.ID != "qwen3.8-27b" || !m.Answered {
		t.Fatalf("want qwen3.8-27b answered, got %+v", m)
	}
	if m.ContentField != FieldContent {
		t.Errorf("content arrived in content; want content_field=content, got %q", m.ContentField)
	}
	if !m.ReasoningModel {
		t.Error("response carried a non-empty reasoning field; reasoning_model must be true")
	}
	if m.ProbeTokens != 34 {
		t.Errorf("probe_tokens should be the completion budget spent (34), got %d", m.ProbeTokens)
	}
	if len(res.Serving.AdvertisedButDead) != 0 {
		t.Errorf("nothing was dead here, got %+v", res.Serving.AdvertisedButDead)
	}
}

// The whole failure in one test: content empty, answer under `reasoning`.
//
// This is the case that marked two healthy 27B models dead. Delete the
// reasoning read in probeModel and this test fails.
func TestProbe_ReasoningOnly_CountsAsAnswered(t *testing.T) {
	res := probeFake(t, &fakeEndpoint{
		modelsBody:     fx8087Models,
		completionBody: fx8087CompletionStarved,
	})

	if res.Serving == nil || len(res.Serving.Models) != 1 {
		t.Fatalf("a model that answered under `reasoning` must be proven, got %+v", res.Serving)
	}
	m := res.Serving.Models[0]
	if m.ContentField != FieldReasoning {
		t.Errorf("want content_field=reasoning, got %q", m.ContentField)
	}
	if !m.ReasoningModel {
		t.Error("want reasoning_model=true")
	}
	if !m.Answered {
		t.Error("want answered=true")
	}
}

func TestProbe_8088_ReasoningModel_Answers(t *testing.T) {
	res := probeFake(t, &fakeEndpoint{
		modelsBody:     fx8088Models,
		completionBody: fx8088Completion,
	})
	if res.Serving == nil || len(res.Serving.Models) != 1 {
		t.Fatalf("want muse-glimmer-30b proven, got %+v", res.Serving)
	}
	m := res.Serving.Models[0]
	if m.ID != "muse-glimmer-30b" || !m.Answered {
		t.Fatalf("got %+v", m)
	}
	if !m.ReasoningModel {
		t.Error("muse-glimmer emits reasoning; want reasoning_model=true")
	}
	// 123 tokens spent on a one-word answer is the argument for the 256 floor,
	// and the number a later reader needs to make it.
	if m.ProbeTokens != 123 {
		t.Errorf("want probe_tokens=123, got %d", m.ProbeTokens)
	}
	if m.ProbeTokens <= 16 {
		t.Error("this model would have been starved at a 16-token budget")
	}
}

func TestProbe_8089_PlainModel_Answers(t *testing.T) {
	res := probeFake(t, &fakeEndpoint{
		modelsBody:     fx8089Models,
		completionBody: fx8089Completion,
	})
	if res.Serving == nil || len(res.Serving.Models) != 1 {
		t.Fatalf("want gemma4-26b-a4b proven, got %+v", res.Serving)
	}
	m := res.Serving.Models[0]
	if m.ID != "gemma4-26b-a4b" || m.ContentField != FieldContent {
		t.Fatalf("got %+v", m)
	}
	if m.ReasoningModel {
		t.Error("reasoning was null; want reasoning_model=false")
	}
	if m.ProbeTokens != 3 {
		t.Errorf("want probe_tokens=3, got %d", m.ProbeTokens)
	}
}

// The proxy: three advertised, one of them twice, none of them serving.
//
// It must produce a Serving block with zero proven models, both distinct ids in
// AdvertisedButDead with the 502, and the duplicate named. Nothing from here is
// ever offered.
func TestProbe_8090_AdvertisesThreeServesNone(t *testing.T) {
	res := probeFake(t, &fakeEndpoint{
		modelsBody:       fx8090Models,
		completionStatus: http.StatusBadGateway,
		completionBody:   fx8090Completion502,
	})

	if res.Serving == nil {
		t.Fatalf("advertising models is still serving-shaped; got %+v", res)
	}
	if len(res.Serving.Models) != 0 {
		t.Fatalf("nothing answered; Models must be empty, got %+v", res.Serving.Models)
	}
	if res.IsServing() {
		t.Fatal("IsServing must be false when no model completed a round-trip")
	}
	if got := len(res.Serving.AdvertisedButDead); got != 2 {
		t.Fatalf("want 2 distinct dead ids, got %d: %+v", got, res.Serving.AdvertisedButDead)
	}
	for _, d := range res.Serving.AdvertisedButDead {
		if d.Reason == "" {
			t.Errorf("advertised_but_dead entry %q has no reason; the reason is the whole value", d.ID)
		}
		if !strings.Contains(d.Reason, "502") {
			t.Errorf("want the 502 in the reason, got %q", d.Reason)
		}
		if !strings.Contains(d.Reason, "Backend unavailable") {
			t.Errorf("the server's own message should survive into the reason, got %q", d.Reason)
		}
	}
	if len(res.Serving.DuplicateIDs) != 1 || res.Serving.DuplicateIDs[0] != "llama4-maverick" {
		t.Fatalf("the repeated id must be reported, got %+v", res.Serving.DuplicateIDs)
	}
	if ids := res.AnsweredModelIDs(); len(ids) != 0 {
		t.Fatalf("nothing here may be offered, got %v", ids)
	}
}

// A duplicated id is reported once and probed once. Silently collapsing it
// would hide the defect; probing it twice would double the cost for no answer.
func TestProbe_DuplicateIsReportedAndProbedOnce(t *testing.T) {
	f := &fakeEndpoint{
		modelsBody:     fx8090Models,
		completionBody: fx8089Completion,
	}
	res := probeFake(t, f)

	if res.Serving == nil {
		t.Fatalf("got %+v", res)
	}
	if len(res.Serving.Models) != 2 {
		t.Fatalf("two distinct ids answered; got %d: %+v", len(res.Serving.Models), res.Serving.Models)
	}
	if len(res.Serving.DuplicateIDs) != 1 || res.Serving.DuplicateIDs[0] != "llama4-maverick" {
		t.Fatalf("want duplicate_ids=[llama4-maverick], got %+v", res.Serving.DuplicateIDs)
	}
	if len(f.requests) != 2 {
		t.Fatalf("three advertised entries, two distinct ids: want 2 completions, got %d", len(f.requests))
	}
}

// The control web UI: listening, answering, not an inference endpoint.
func TestProbe_8788_ReachableNotServing(t *testing.T) {
	res := probeFake(t, &fakeEndpoint{
		modelsStatus: http.StatusNotFound,
		modelsBody:   fx8788Models404,
	})
	if res.ReachableNotServing == nil {
		t.Fatalf("a 404 on /v1/models is reachable-not-serving, got %+v", res)
	}
	if res.Serving != nil || res.Refused != nil {
		t.Fatalf("exactly one branch may be set, got %+v", res)
	}
	if !strings.Contains(res.ReachableNotServing.Reason, "404") {
		t.Errorf("the reason must name what came back, got %q", res.ReachableNotServing.Reason)
	}
}

// --- the rules the shape enforces ------------------------------------------

// The probe must send a real budget. Reverting ProbeMaxTokens to 16 fails here
// and in TestProbe_8088.
func TestProbe_SendsTheFixedPromptAndBudget(t *testing.T) {
	f := &fakeEndpoint{modelsBody: fx8089Models, completionBody: fx8089Completion}
	_ = probeFake(t, f)

	if len(f.requests) != 1 {
		t.Fatalf("want 1 completion request, got %d", len(f.requests))
	}
	req := f.requests[0]

	budget, ok := req["max_tokens"].(float64)
	if !ok {
		t.Fatalf("max_tokens missing from the probe request: %+v", req)
	}
	if int(budget) < 256 {
		t.Fatalf("max_tokens must be at least 256; a thinking model spends 16 on thinking. got %v", budget)
	}

	msgs, ok := req["messages"].([]any)
	if !ok || len(msgs) != 1 {
		t.Fatalf("want exactly one user message, got %+v", req["messages"])
	}
	first, _ := msgs[0].(map[string]any)
	if first["content"] != ProbePrompt {
		t.Errorf("want the fixed prompt %q, got %v", ProbePrompt, first["content"])
	}
	if first["role"] != "user" {
		t.Errorf("want role=user, got %v", first["role"])
	}
}

// Both fields blank after the full budget is a failure, not a quiet success.
func TestProbe_EmptyAfterFullBudget_IsDead(t *testing.T) {
	res := probeFake(t, &fakeEndpoint{
		modelsBody:     fx8089Models,
		completionBody: `{"choices":[{"message":{"role":"assistant","content":"","reasoning":""}}],"usage":{"completion_tokens":256}}`,
	})
	if res.Serving == nil {
		t.Fatalf("got %+v", res)
	}
	if len(res.Serving.Models) != 0 {
		t.Fatalf("an empty answer is not a capability, got %+v", res.Serving.Models)
	}
	if len(res.Serving.AdvertisedButDead) != 1 {
		t.Fatalf("want it named dead, got %+v", res.Serving.AdvertisedButDead)
	}
	if !strings.Contains(res.Serving.AdvertisedButDead[0].Reason, "256") {
		t.Errorf("the reason must name the budget that was spent, got %q",
			res.Serving.AdvertisedButDead[0].Reason)
	}
}

// reasoning_content is the other spelling. Reading it costs nothing.
func TestProbe_ReasoningContentSpelling(t *testing.T) {
	res := probeFake(t, &fakeEndpoint{
		modelsBody:     fx8089Models,
		completionBody: `{"choices":[{"message":{"role":"assistant","content":"","reasoning_content":"PONG"}}],"usage":{"completion_tokens":9}}`,
	})
	if res.Serving == nil || len(res.Serving.Models) != 1 {
		t.Fatalf("got %+v", res.Serving)
	}
	if res.Serving.Models[0].ContentField != FieldReasoning {
		t.Errorf("want content_field=reasoning, got %q", res.Serving.Models[0].ContentField)
	}
}

// A closed port is a refusal with a cause. Never an empty success.
func TestProbe_ClosedPort_IsRefusedWithAReason(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	url := srv.URL
	srv.Close()

	res := Probe(context.Background(), url, SourceConfigured, nil)
	if res.Refused == nil {
		t.Fatalf("a closed port must be refused, got %+v", res)
	}
	if res.Serving != nil || res.ReachableNotServing != nil {
		t.Fatalf("exactly one branch may be set, got %+v", res)
	}
	if res.Refused.Reason == "" {
		t.Fatal("a refusal without a reason is the failure this package exists to stop")
	}
	if !strings.HasPrefix(res.Refused.Reason, "connect:") {
		t.Errorf("want a connect-shaped reason, got %q", res.Refused.Reason)
	}
	if res.IsServing() {
		t.Fatal("a refused endpoint is never serving")
	}
}

func TestProbe_EmptyEndpoint_IsRefused(t *testing.T) {
	res := Probe(context.Background(), "   ", SourceConfigured, nil)
	if res.Refused == nil || res.Refused.Reason == "" {
		t.Fatalf("want a refusal with a reason, got %+v", res)
	}
}

// 200 on /v1/models with an empty list is not an inference capability.
func TestProbe_EmptyModelList_IsReachableNotServing(t *testing.T) {
	res := probeFake(t, &fakeEndpoint{modelsBody: `{"object":"list","data":[]}`})
	if res.ReachableNotServing == nil {
		t.Fatalf("got %+v", res)
	}
	if !strings.Contains(res.ReachableNotServing.Reason, "no model ids") {
		t.Errorf("got %q", res.ReachableNotServing.Reason)
	}
}

// A slow model is reported as slow, not as broken -- but a probe that never
// returns is still a failure with a named cause.
func TestProbe_Timeout_IsNamedNotGuessed(t *testing.T) {
	f := &fakeEndpoint{
		modelsBody:     fx8089Models,
		completionBody: fx8089Completion,
		delay:          150 * time.Millisecond,
	}
	srv := f.start(t)
	// A client whose own timeout is shorter than the delay stands in for the
	// 45s deadline without making the test take 45s.
	client := srv.Client()
	client.Timeout = 20 * time.Millisecond
	p := &Prober{Client: client}
	res := p.Probe(context.Background(), srv.URL, SourceLocal, nil)

	if res.Serving == nil {
		t.Fatalf("got %+v", res)
	}
	if len(res.Serving.AdvertisedButDead) != 1 {
		t.Fatalf("a model that never answered is dead, got %+v", res.Serving)
	}
	if res.Serving.AdvertisedButDead[0].Reason == "" {
		t.Fatal("a timeout must carry a reason")
	}
}

// --- the wire shape --------------------------------------------------------

// The JSON is the contract four other agents build against. Every key present,
// exactly one branch non-null, no array ever null.
func TestProbeResult_JSONShape(t *testing.T) {
	res := probeFake(t, &fakeEndpoint{
		modelsBody:       fx8090Models,
		completionStatus: http.StatusBadGateway,
		completionBody:   fx8090Completion502,
	})
	peer := "rigrun-elite"
	res.Peer = &peer

	raw, err := json.Marshal(res)
	if err != nil {
		t.Fatal(err)
	}
	var generic map[string]json.RawMessage
	if err := json.Unmarshal(raw, &generic); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{
		"endpoint", "source", "peer", "latency_ms", "probed_at",
		"serving", "reachable_not_serving", "refused",
	} {
		if _, ok := generic[key]; !ok {
			t.Errorf("contract key %q missing from the JSON", key)
		}
	}
	if string(generic["reachable_not_serving"]) != "null" || string(generic["refused"]) != "null" {
		t.Errorf("exactly one branch may be non-null: %s", raw)
	}

	var serving map[string]json.RawMessage
	if err := json.Unmarshal(generic["serving"], &serving); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"models", "advertised_but_dead", "duplicate_ids"} {
		val, ok := serving[key]
		if !ok {
			t.Errorf("contract key serving.%q missing", key)
			continue
		}
		if string(val) == "null" {
			t.Errorf("serving.%s is null; a consumer iterates it, so it must be []", key)
		}
	}

	// probed_at is a second-precision UTC instant, as in the contract.
	var probedAt string
	if err := json.Unmarshal(generic["probed_at"], &probedAt); err != nil {
		t.Fatal(err)
	}
	if _, err := time.Parse("2006-01-02T15:04:05Z", probedAt); err != nil {
		t.Errorf("probed_at %q is not the contract's RFC3339 UTC form: %v", probedAt, err)
	}

	// Nothing in the producer's output claims availability. That is a
	// conclusion a caller draws from answered.
	if strings.Contains(strings.ToLower(string(raw)), "available") &&
		!strings.Contains(string(raw), "Backend unavailable") {
		t.Errorf("the shape must not assert availability: %s", raw)
	}
}

func TestProbeResult_AnsweredModelIDs(t *testing.T) {
	res := probeFake(t, &fakeEndpoint{
		modelsBody: fx8090Models,
		completionFor: map[string]struct {
			status int
			body   string
		}{
			"local":           {http.StatusOK, fx8089Completion},
			"llama4-maverick": {http.StatusBadGateway, fx8090Completion502},
		},
	})
	ids := res.AnsweredModelIDs()
	if len(ids) != 1 || ids[0] != "local" {
		t.Fatalf("only the id that completed a round-trip may be offered, got %v", ids)
	}
	if len(res.Serving.AdvertisedButDead) != 1 || res.Serving.AdvertisedButDead[0].ID != "llama4-maverick" {
		t.Fatalf("the failing id must be named dead, got %+v", res.Serving.AdvertisedButDead)
	}
}

// --- reason rendering ------------------------------------------------------

func TestDescribeHTTPFailure(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		want   string
	}{
		{"pyros html", http.StatusBadGateway, fx8090Completion502, "502 Backend unavailable."},
		{"openai json", http.StatusNotFound, `{"error":{"message":"The model does not exist","type":"invalid_request_error"}}`, "404 The model does not exist"},
		{"plain error string", http.StatusForbidden, `{"error":"key has no credit"}`, "403 key has no credit"},
		{"empty body", http.StatusInternalServerError, "", "500 Internal Server Error"},
		{"opaque body", http.StatusServiceUnavailable, "upstream down", "503 Service Unavailable: upstream down"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := describeHTTPFailure(tc.status, []byte(tc.body)); got != tc.want {
				t.Errorf("got %q want %q", got, tc.want)
			}
		})
	}
}

func TestNormalizeEndpoint(t *testing.T) {
	cases := []struct {
		in       string
		wantBase string
		wantHP   string
		wantErr  bool
	}{
		{"100.64.0.1:8087", "http://100.64.0.1:8087", "100.64.0.1:8087", false},
		{"http://127.0.0.1:11434/", "http://127.0.0.1:11434", "127.0.0.1:11434", false},
		{"https://api.example.com/openai", "https://api.example.com/openai", "api.example.com:443", false},
		{"ftp://nope", "", "", true},
		{"", "", "", true},
	}
	for _, tc := range cases {
		base, hp, err := normalizeEndpoint(tc.in)
		if tc.wantErr {
			if err == nil {
				t.Errorf("%q: want error", tc.in)
			}
			continue
		}
		if err != nil {
			t.Errorf("%q: %v", tc.in, err)
			continue
		}
		if base != tc.wantBase || hp != tc.wantHP {
			t.Errorf("%q: got (%q,%q) want (%q,%q)", tc.in, base, hp, tc.wantBase, tc.wantHP)
		}
	}
}
