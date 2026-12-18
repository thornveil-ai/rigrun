// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// P0-1636 -- /health SAYS OLLAMA IS UNAVAILABLE AND ADOPTED IN THE SAME BODY.
//
// Measured simultaneously on the packaged app: sidebar dot amber with
// title="Local model engine not running"; /health returning
//
//	ollama_status : "unavailable"
//	status        : "degraded"
//	chat_backend  : {state:"adopted", base_url:"http://127.0.0.1:11434",
//	                 model:"gemma4:e4b", detail:"found on this machine"}
//
// with Ollama live, four models listed, and Code Mode producing a real plan
// through it seconds later.
//
// THE ROW'S STATED CAUSE IS WRONG, AND THIS FILE IS WHERE THAT IS RECORDED.
// The row says handleHealth "probes ollamaClient.HealthCheck against the
// PRE-retarget address". It does not: OllamaAdapter.HealthCheck follows its
// delegate (ollama_adapter.go:129), so after adoption the probe goes to the
// CURRENT address. The address was never stale.
//
// What is actually wrong is the PROTOCOL of the probe. OllamaAdapter.
// RetargetChat installs a *LlamaCppClient for any adopted target, including
// the local Ollama it just discovered on this machine. LlamaCppClient.
// HealthCheck asks `GET <base>/health` -- a llama.cpp/vLLM endpoint that is no
// part of the OpenAI-compatible contract. Measured against the owner's live
// Ollama on 2026-09-20:
//
//	GET /health     -> 404
//	GET /           -> 200
//	GET /api/tags   -> 200
//	GET /v1/models  -> 200
//
// So the probe reports a server that is up, serving four models and answering
// chat as "unavailable", and handleHealth then sets the whole response to
// "degraded" on the strength of it. One handler, two answers -- the row's
// symptom is exactly right and its mechanism is not.
//
// A SECOND, SEPARABLE DEFECT is in the same block and it is the one the row's
// rule column names: `ollama_status` is derived from `ollamaClient.HealthCheck`,
// which FOLLOWS the delegate. So once chat is retargeted at a remote vLLM the
// field called `ollama_status` stops describing Ollama at all, while
// sidebar-footer.tsx renders it as "Local model engine not running". Two facts
// wearing one name.

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// ollamaShapedServer answers exactly what a real Ollama answers, and exactly
// what it does NOT: there is no /health route, so an unknown path 404s the way
// the owner's engine does.
func ollamaShapedServer(t *testing.T) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	// The liveness endpoint Ollama actually serves.
	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			// Everything else, /health included, is a 404 -- which is the whole
			// point of this fixture.
			http.NotFound(w, r)
			return
		}
		w.WriteHeader(http.StatusOK)
		w.Write([]byte("Ollama is running"))
	})
	mux.HandleFunc("GET /api/tags", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(llm.ListModelsResponse{
			Models: []llm.ModelInfo{{Name: "gemma4:e4b", Size: 4_000_000_000}},
		})
	})
	// The OpenAI-compatible listing Ollama also serves. This is the contract an
	// OpenAI-compatible client is entitled to.
	mux.HandleFunc("GET /v1/models", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"object":"list","data":[{"id":"gemma4:e4b","object":"model"}]}`))
	})
	ts := httptest.NewServer(mux)
	t.Cleanup(ts.Close)
	return ts
}

// healthJSON drives the real GET /health on the server's own router.
func healthJSON(t *testing.T, srv *Server) map[string]interface{} {
	t.Helper()
	ts := httptest.NewServer(srv.router)
	t.Cleanup(ts.Close)

	resp, err := http.Get(ts.URL + "/health")
	if err != nil {
		t.Fatalf("GET /health: %v", err)
	}
	defer resp.Body.Close()
	var body map[string]interface{}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode /health: %v", err)
	}
	return body
}

// adoptedOllamaServer is the measured configuration: an OllamaAdapter over a
// real-shaped Ollama, with the background search having adopted THAT SAME
// Ollama ("found on this machine").
func adoptedOllamaServer(t *testing.T) (*Server, string) {
	t.Helper()
	engine := ollamaShapedServer(t)

	client := llm.NewClientWithConfig(&llm.ClientConfig{
		BaseURL:      engine.URL,
		DefaultModel: "gemma4:e4b",
		Timeout:      5 * time.Second,
		MaxRetries:   1,
		RetryDelay:   10 * time.Millisecond,
	})
	adapter := backend.WrapOllamaClient(client)

	// The status object has to be INJECTED. `srv.chatBackendStatus` is nil on a
	// plain NewServer, every mutator on ChatBackendStatus returns early on nil,
	// and Snapshot() answers "ready" for a nil receiver -- so a fixture that set
	// the field after construction recorded nothing and the test measured a
	// server that had never searched. Caught by the fixture's own vacuity guard
	// at HEAD, which is what that guard is for.
	status := NewChatBackendStatus(engine.URL, "gemma4:e4b")
	srv := NewServerWithConfig(0, ServerConfig{ChatBackendStatus: status})
	srv.mu.Lock()
	srv.backend = adapter
	srv.mu.Unlock()

	// Exactly what cmd/serve's adoptChatBackend does when the local sweep finds
	// the Ollama already running on this machine.
	adapter.RetargetChat(engine.URL, "gemma4:e4b")
	status.Adopted(engine.URL, "gemma4:e4b", "found on this machine")

	return srv, engine.URL
}

// ---------------------------------------------------------------------------
// THE ROW. One body must not answer the same question twice.
// ---------------------------------------------------------------------------

func TestHealth_AdoptedLocalOllamaIsNotReportedUnavailable(t *testing.T) {
	srv, engineURL := adoptedOllamaServer(t)
	body := healthJSON(t, srv)

	chat, _ := body["chat_backend"].(map[string]interface{})
	if chat == nil {
		t.Fatalf("/health carried no chat_backend: %#v", body)
	}
	// Vacuity guard: if the adoption did not take, the contradiction under test
	// cannot arise and every assertion below is about nothing.
	if state, _ := chat["state"].(string); state != "adopted" {
		t.Fatalf("fixture did not adopt (state=%q); nothing to contradict", state)
	}
	if got, _ := chat["base_url"].(string); got != engineURL {
		t.Fatalf("chat_backend.base_url = %q, want the adopted engine %q", got, engineURL)
	}

	ollamaStatus, _ := body["ollama_status"].(string)
	status, _ := body["status"].(string)

	if ollamaStatus == "unavailable" {
		t.Errorf("ollama_status = %q while the same body reports chat adopted at %s "+
			"and the engine is answering. The only always-on status light in the product "+
			"reads this field alone and renders 'Local model engine not running'.",
			ollamaStatus, engineURL)
	}
	if status == "degraded" {
		t.Errorf("status = %q on a server whose chat backend is adopted and whose engine "+
			"answers. One handler, two answers, and the weaker one won.", status)
	}
}

// The invariant, stated as an invariant rather than as a value. This is what
// must remain true whatever either probe is changed to.
func TestHealth_NoBodyCanSayAdoptedAndDegradedForTheSameReason(t *testing.T) {
	srv, _ := adoptedOllamaServer(t)
	body := healthJSON(t, srv)

	chat, _ := body["chat_backend"].(map[string]interface{})
	state, _ := chat["state"].(string)
	status, _ := body["status"].(string)

	if (state == "adopted" || state == "ready") && status == "degraded" {
		t.Fatalf("chat_backend.state=%q and status=%q in one response. "+
			"A client cannot act on a body that answers its question both ways.",
			state, status)
	}
}

// The control, and it is the assertion that stops the fix from being "always
// say ok". A server with NO engine answering must still report it.
func TestHealth_ReportsUnavailableWhenTheEngineIsActuallyDown(t *testing.T) {
	// A listener that is closed immediately: connections are refused, which is
	// a transport failure and not a 404.
	dead := httptest.NewServer(http.NotFoundHandler())
	deadURL := dead.URL
	dead.Close()

	client := llm.NewClientWithConfig(&llm.ClientConfig{
		BaseURL:      deadURL,
		DefaultModel: "gemma4:e4b",
		Timeout:      2 * time.Second,
		MaxRetries:   1,
		RetryDelay:   10 * time.Millisecond,
	})
	srv := NewServer(0)
	srv.mu.Lock()
	srv.backend = backend.WrapOllamaClient(client)
	srv.mu.Unlock()

	body := healthJSON(t, srv)
	if got, _ := body["ollama_status"].(string); got != "unavailable" {
		t.Fatalf("ollama_status = %q with nothing listening; the field is not measuring anything", got)
	}
	if got, _ := body["status"].(string); got != "degraded" {
		t.Fatalf("status = %q with no engine at all", got)
	}
}

// ---------------------------------------------------------------------------
// The second defect: `ollama_status` must be ABOUT OLLAMA.
//
// sidebar-footer.tsx renders this one field as "Local model engine not
// running". After chat is retargeted at a remote server the field described
// the REMOTE server, so the local light reported a machine it was not about.
// ---------------------------------------------------------------------------

func TestHealth_OllamaStatusDescribesTheOllamaEngineNotTheChatTarget(t *testing.T) {
	engine := ollamaShapedServer(t)

	// A remote OpenAI-compatible server that is DOWN. Chat is retargeted at it;
	// the local Ollama is untouched and still answering.
	remote := httptest.NewServer(http.NotFoundHandler())
	remoteURL := remote.URL
	remote.Close()

	client := llm.NewClientWithConfig(&llm.ClientConfig{
		BaseURL:      engine.URL,
		DefaultModel: "gemma4:e4b",
		Timeout:      2 * time.Second,
		MaxRetries:   1,
		RetryDelay:   10 * time.Millisecond,
	})
	adapter := backend.WrapOllamaClient(client)

	status := NewChatBackendStatus(remoteURL, "remote-model")
	srv := NewServerWithConfig(0, ServerConfig{ChatBackendStatus: status})
	srv.mu.Lock()
	srv.backend = adapter
	srv.mu.Unlock()
	adapter.RetargetChat(remoteURL, "remote-model")
	status.Adopted(remoteURL, "remote-model", "saved build stack")

	body := healthJSON(t, srv)

	if got, _ := body["ollama_status"].(string); got != "ok" {
		t.Errorf("ollama_status = %q while the local Ollama engine at %s is answering. "+
			"The field is named for the local engine and the sidebar renders it as "+
			"'Local model engine not running'; it must not silently become a report "+
			"about whatever chat was pointed at.", got, engine.URL)
	}
	// And the response must still say the product is degraded, because the
	// thing the user came for -- chat -- cannot be served.
	if got, _ := body["status"].(string); got != "degraded" {
		t.Errorf("status = %q while the adopted chat target is refusing connections", got)
	}
}

// A backend that is not Ollama at all must not have its health reported under
// Ollama's name. This is the same rule from the other direction: a field with
// no subject says nothing, and saying nothing is what `not_configured` is for.
func TestHealth_NonOllamaBackendReportsNoOllamaStatus(t *testing.T) {
	vllm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(http.StatusOK)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(vllm.Close)

	srv := NewServer(0)
	srv.mu.Lock()
	srv.backend = backend.NewLlamaCppClient(backend.LlamaCppConfig{
		BaseURL:      vllm.URL,
		DefaultModel: "qwen",
		Timeout:      2 * time.Second,
	})
	srv.mu.Unlock()

	body := healthJSON(t, srv)
	if got, _ := body["ollama_status"].(string); got != "not_configured" {
		t.Errorf("ollama_status = %q on a server with no Ollama in it at all", got)
	}
	if got, _ := body["status"].(string); got != "ok" {
		t.Errorf("status = %q on a healthy vLLM-backed server with no Ollama; "+
			"an absent Ollama is not a degradation when nothing needs it", got)
	}
}

// ---------------------------------------------------------------------------
// The probe itself. Stated at the level it is wrong at, so a future change to
// handleHealth cannot make this pass while the probe stays broken.
// ---------------------------------------------------------------------------

func TestLlamaCppHealthCheck_AnOpenAIServerWithoutHealthIsNotDown(t *testing.T) {
	engine := ollamaShapedServer(t)

	c := backend.NewLlamaCppClient(backend.LlamaCppConfig{
		BaseURL:      engine.URL,
		DefaultModel: "gemma4:e4b",
		Timeout:      2 * time.Second,
	})
	if err := c.HealthCheck(context.Background()); err != nil {
		t.Fatalf("HealthCheck called a live OpenAI-compatible server down: %v\n"+
			"`/health` is a llama.cpp/vLLM extension, not part of the OpenAI-compatible "+
			"contract. Ollama answers 404 for it and 200 for /v1/models.", err)
	}
}

// And the control on THAT: a server that is genuinely not there must still be
// reported as not there. A probe that cannot fail is not a probe.
func TestLlamaCppHealthCheck_ARefusedConnectionIsStillDown(t *testing.T) {
	dead := httptest.NewServer(http.NotFoundHandler())
	deadURL := dead.URL
	dead.Close()

	c := backend.NewLlamaCppClient(backend.LlamaCppConfig{
		BaseURL:      deadURL,
		DefaultModel: "x",
		Timeout:      2 * time.Second,
	})
	if err := c.HealthCheck(context.Background()); err == nil {
		t.Fatalf("HealthCheck passed against a closed port")
	}
}

// A server that answers /health with a real llama.cpp error status must stay
// down. The widened probe must not convert a reported failure into a pass by
// asking a second, easier question.
func TestLlamaCppHealthCheck_AReportedFailureIsNotRescuedByTheSecondProbe(t *testing.T) {
	loading := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			w.Write([]byte(`{"status":"loading model"}`))
		case "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(`{"object":"list","data":[]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(loading.Close)

	c := backend.NewLlamaCppClient(backend.LlamaCppConfig{
		BaseURL:      loading.URL,
		DefaultModel: "x",
		Timeout:      2 * time.Second,
	})
	err := c.HealthCheck(context.Background())
	if err == nil {
		t.Fatalf("a server reporting `loading model` on its own /health was called healthy " +
			"because a second endpoint answered. That is the fallback that hides a failure.")
	}
}
