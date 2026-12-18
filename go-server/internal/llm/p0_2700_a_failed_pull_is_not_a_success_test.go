// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package llm

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// FINISH.md P0-2700. A MODEL DOWNLOAD THAT FAILED REPORTED "success".
//
// Ollama reports a manifest failure with HTTP 200 and the error INSIDE the
// stream, so the status-code branch never fires. `PullProgress` had fields
// Status/Digest/Total/Completed and no `error`, the decoder dropped the
// unknown key, the callback emitted `status:""`, the loop reached io.EOF and
// returned nil -- and the handler then wrote its own `{"status":"success"}`
// because PullModel had reported no error.
//
// The stand-in below answers exactly as a real Ollama does with no network,
// transcribed from the engine 67D drove on :41099.

func pullServer(t *testing.T, lines ...string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/pull" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/x-ndjson")
		w.WriteHeader(http.StatusOK)
		for _, l := range lines {
			_, _ = w.Write([]byte(l + "\n"))
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func pullClient(t *testing.T, base string) *Client {
	t.Helper()
	cfg := DefaultConfig()
	cfg.BaseURL = base
	return NewClientWithConfig(cfg)
}

func TestP0_2700_AnErrorInTheStreamIsAnError(t *testing.T) {
	srv := pullServer(t,
		`{"status":"pulling manifest"}`,
		`{"error":"pull model manifest: Get \"https://registry.ollama.ai/v2/library/llama3.2/manifests/3b\": dial tcp: lookup registry.ollama.ai: no such host"}`,
	)
	err := pullClient(t, srv.URL).PullModel(context.Background(), "llama3.2:3b", func(PullProgress) {})
	if err == nil {
		t.Fatal("a pull that failed with a manifest error returned nil; the handler then writes {\"status\":\"success\"}")
	}
	if !strings.Contains(err.Error(), "registry.ollama.ai") {
		t.Errorf("the engine's own reason did not reach the caller: %v", err)
	}
}

// The other half, and it is the row's acceptance in one sentence: a download
// is not complete because the stream ended. `POST /v1/models/local/pull
// {"name":"rigrun67d-no-such-model"}` produced "pulling manifest", then an
// EMPTY status, then EOF -- no "success" marker anywhere -- and RigRun
// reported success.
func TestP0_2700_EndOfStreamWithoutSuccessIsNotSuccess(t *testing.T) {
	srv := pullServer(t,
		`{"status":"pulling manifest"}`,
		`{"status":""}`,
	)
	err := pullClient(t, srv.URL).PullModel(context.Background(), "rigrun69d-no-such-model", func(PullProgress) {})
	if err == nil {
		t.Fatal("the stream ended with no success marker and PullModel called it done")
	}
	if !strings.Contains(err.Error(), "rigrun69d-no-such-model") {
		t.Errorf("the refusal does not name the model: %v", err)
	}
}

// And the working case still works, or the fix has bought a false alarm --
// which on this path means a model that downloaded fine reported as failed.
func TestP0_2700_ARealPullStillSucceeds(t *testing.T) {
	srv := pullServer(t,
		`{"status":"pulling manifest"}`,
		`{"status":"downloading sha256:abc","digest":"sha256:abc","total":100,"completed":100}`,
		`{"status":"verifying sha256 digest"}`,
		`{"status":"writing manifest"}`,
		`{"status":"success"}`,
	)
	seen := 0
	err := pullClient(t, srv.URL).PullModel(context.Background(), "gemma4:12b", func(p PullProgress) {
		seen++
		if p.Error != "" {
			t.Errorf("a healthy progress line carried an error: %q", p.Error)
		}
	})
	if err != nil {
		t.Fatalf("a complete pull was reported as a failure: %v", err)
	}
	if seen != 5 {
		t.Errorf("progress callback fired %d times, want 5", seen)
	}
}
