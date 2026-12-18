// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// P0-135 — discovery.go asserted; DiscoverModels now proves.
//
// These drive the REAL exported entry point against real HTTP servers that
// replay the two shapes measured on the reference box. Nothing here is a
// unit-test of a helper: the defect was that the function callers actually use
// offered models nobody had asked to speak.
//
// The local sweep is unavoidably part of DiscoverModels (it is what makes a
// fresh install with Ollama work), so every assertion below is scoped to the
// endpoint the test stood up. A developer with LM Studio running is not a
// failing test.

// discoverTestBudget bounds each call to the real entry point.
//
// Deliberately short. DiscoverModels always sweeps this machine, and on a
// developer box with Ollama loaded that means waiting on real 26B models to
// warm up — one run here spent the full sixty seconds on localhost:11434 while
// the endpoint under test had answered instantly. A local model that misses
// this window simply does not appear, and every assertion below is scoped to
// the endpoint the test itself stood up, so that costs nothing.
const discoverTestBudget = 8 * time.Second

// modelsBody renders a /v1/models list with the given ids, duplicates included.
func modelsBody(ids ...string) string {
	type entry struct {
		ID     string `json:"id"`
		Object string `json:"object"`
	}
	payload := struct {
		Object string  `json:"object"`
		Data   []entry `json:"data"`
	}{Object: "list"}
	for _, id := range ids {
		payload.Data = append(payload.Data, entry{ID: id, Object: "model"})
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		panic(err)
	}
	return string(raw)
}

// deadProxy replays :8090: it advertises three entries, one of them twice, and
// answers every completion with the proxy's own 502 HTML.
func deadProxy(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(modelsBody("local", "llama4-maverick", "llama4-maverick")))
		case "/v1/chat/completions":
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte("<!DOCTYPE HTML>\n<html><body><h1>Error response</h1>" +
				"<p>Error code: 502</p><p>Message: Backend unavailable.</p></body></html>\n"))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

// servingModel replays a healthy vLLM: it advertises one id and answers.
func servingModel(t *testing.T, id string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(modelsBody(id)))
		case "/v1/chat/completions":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"c","object":"chat.completion","model":"` + id + `",` +
				`"choices":[{"index":0,"message":{"role":"assistant","content":"PONG"},` +
				`"finish_reason":"stop"}],"usage":{"completion_tokens":3}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func findEndpoint(found []Discovered, base string) (Discovered, bool) {
	for _, d := range found {
		if d.BaseURL == base {
			return d, true
		}
	}
	return Discovered{}, false
}

// A proxy that advertises three models and serves none must offer NONE of them.
//
// This is the whole of P0-135. The previous implementation read GET /v1/models
// as truth, so all three ids — including the duplicate — arrived in Models and
// were eligible for a role. Revert discover.go and this fails on the first
// assertion with `local llama4-maverick llama4-maverick`.
func TestDiscoverOffersNothingAnEndpointCannotServe(t *testing.T) {
	proxy := deadProxy(t)

	ctx, cancel := context.WithTimeout(context.Background(), discoverTestBudget)
	defer cancel()
	found := DiscoverModels(ctx, []string{proxy.URL})

	d, ok := findEndpoint(found, proxy.URL)
	if !ok {
		t.Fatalf("the configured endpoint %s produced no entry at all; found=%+v", proxy.URL, found)
	}
	if len(d.Models) != 0 {
		t.Fatalf("offered %v from an endpoint that answers 502 for every id", d.Models)
	}
	if len(d.AdvertisedButDead) == 0 {
		t.Fatal("advertised_but_dead is empty; 'found nothing' and " +
			"'found three that do not work' are different answers and only one is the user's problem")
	}
	for _, dead := range d.AdvertisedButDead {
		if !strings.Contains(dead.Reason, "502") {
			t.Errorf("%s was reported dead without the server's own reason: %q", dead.ID, dead.Reason)
		}
	}
	// And nothing downstream may build a stack out of it. Scoped to this
	// endpoint on purpose: a developer with three real models on localhost has a
	// legitimate stack, and asserting over the whole sweep would fail for them
	// while testing nothing about the proxy.
	if roles := AssignRoles([]Discovered{d}); len(roles) != 0 {
		t.Fatalf("assigned roles %+v from an endpoint that serves nothing", roles)
	}
}

// P3-204 — a configured address is swept AT THE PORT THE USER GAVE.
//
// httptest listens on an ephemeral port, which is exactly the case that used to
// disappear: DiscoverModels took the HOST out of a configured URL and then
// swept a canned list of eighteen ports, so a model server on :9001 was
// invisible to /discover and to Settings' "Detect my models" even when every
// role was already wired to it. Revert discover.go and this fails with "no
// entry", because 127.0.0.1:<ephemeral> is in nobody's port catalogue.
func TestDiscoverSweepsTheConfiguredPort(t *testing.T) {
	srv := servingModel(t, "qwen3.8-27b")

	ctx, cancel := context.WithTimeout(context.Background(), discoverTestBudget)
	defer cancel()

	// Given the way a user actually types it: the URL their provider documents,
	// which ends in /v1. Probing that unchanged asks for /v1/v1/models.
	found := DiscoverModels(ctx, []string{srv.URL + "/v1"})

	d, ok := findEndpoint(found, srv.URL)
	if !ok {
		t.Fatalf("configured endpoint %s was not swept at the port it was given; found=%+v", srv.URL, found)
	}
	if len(d.Models) != 1 || d.Models[0] != "qwen3.8-27b" {
		t.Fatalf("expected the one model it proved, got %v", d.Models)
	}
}

// The same address configured AND local is one rig, not two.
//
// Its port is added to the local sweep on purpose — someone running a server on
// an unusual port often runs its neighbours nearby — which means loopback
// endpoints are probed twice. Reporting both is how a ledger starts lying about
// how much hardware someone has.
func TestDiscoverDoesNotReportOneEndpointTwice(t *testing.T) {
	srv := servingModel(t, "gemma4-26b-a4b")

	ctx, cancel := context.WithTimeout(context.Background(), discoverTestBudget)
	defer cancel()
	found := DiscoverModels(ctx, []string{srv.URL})

	var seen int
	for _, d := range found {
		if d.BaseURL == srv.URL {
			seen++
		}
	}
	if seen != 1 {
		t.Fatalf("endpoint %s appears %d times; found=%+v", srv.URL, seen, found)
	}
}
