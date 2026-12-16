// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// FINISH.md P3-82 — the rolling-memory alias port.
//
// The alias bind happened inside a goroutine via ListenAndServe, so a failure
// produced one SERVER_WARN line and nothing a client could read. That is the
// dangerous case: the desktop derives the alias URL by port arithmetic and then
// PROBES it, so when another process already holds the port — most plausibly a
// second RigRun backend with a different data directory — the probe succeeds
// against the STRANGER, no banner fires, and chat completions go there.
//
// A probe cannot distinguish "this backend answered" from "some other backend
// answered". Only the server knows which, so /health has to say it.

// A caller must be able to learn the alias port from the server rather than by
// re-deriving it, and must be told when this process does not own it.
func TestHealthReportsRollingAliasNotBoundWhenThePortIsTaken(t *testing.T) {
	// Hold a port so the server's bind attempt against it fails, exactly as a
	// second RigRun backend would.
	squatter, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("could not take a port to squat on: %v", err)
	}
	defer squatter.Close()
	_, port, err := net.SplitHostPort(squatter.Addr().String())
	if err != nil {
		t.Fatalf("splitting squatter addr: %v", err)
	}
	t.Setenv("RIGRUN_ROLLING_MEMORY_PORT", port)

	srv := NewServer(0)
	// Drive the same bind path Start drives, then ask /health.
	srv.startRollingMemoryAlias("127.0.0.1", srv.router)
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })

	h := getHealthResponse(t, srv)

	if h.RollingAlias.Port != port {
		t.Errorf("health rolling_alias.port = %q, want %q — a client still has to guess the alias port",
			h.RollingAlias.Port, port)
	}
	if h.RollingAlias.Bound {
		t.Fatalf("health says the alias is bound by this process, but the port is held by another listener. "+
			"A client that probes it reaches the OTHER process and is told nothing. reason=%q",
			h.RollingAlias.Reason)
	}
	if h.RollingAlias.Reason == "" {
		t.Error("a failed alias bind reported no reason; the failure is still invisible")
	}
}

// The success case, so the assertion above cannot pass by the server simply
// never claiming the alias.
func TestHealthReportsRollingAliasBoundWhenThisProcessOwnsIt(t *testing.T) {
	free, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserving a port: %v", err)
	}
	_, port, err := net.SplitHostPort(free.Addr().String())
	if err != nil {
		t.Fatalf("splitting addr: %v", err)
	}
	free.Close() // release it so the server can take it

	t.Setenv("RIGRUN_ROLLING_MEMORY_PORT", port)

	srv := NewServer(0)
	srv.startRollingMemoryAlias("127.0.0.1", srv.router)
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })

	h := getHealthResponse(t, srv)

	if !h.RollingAlias.Bound {
		t.Fatalf("this process bound the alias port but health says it did not (reason=%q)", h.RollingAlias.Reason)
	}
	if h.RollingAlias.Port != port {
		t.Errorf("health rolling_alias.port = %q, want %q", h.RollingAlias.Port, port)
	}
}

// The port stopped being a bare literal: an operator whose 8096 belongs to
// something else can move ours instead of silently losing the alias.
func TestRollingAliasPortIsConfigurableAndDefaultsTo8096(t *testing.T) {
	if got := rollingAliasPort(); got != "8096" {
		t.Errorf("default alias port = %q, want 8096 — the desktop derives that number by arithmetic", got)
	}

	t.Setenv("RIGRUN_ROLLING_MEMORY_PORT", "9123")
	if got := rollingAliasPort(); got != "9123" {
		t.Errorf("alias port = %q with RIGRUN_ROLLING_MEMORY_PORT=9123, want 9123 — the port is still hardcoded", got)
	}
}

// An unusable value falls back to the default rather than being used. Port 0
// would take a RANDOM port and report a bound alias nothing can find — this
// row's failure wearing a green badge.
func TestRollingAliasPortRefusesAnUnusableValue(t *testing.T) {
	for _, bad := range []string{"0", "-1", "70000", "eight-thousand"} {
		t.Setenv("RIGRUN_ROLLING_MEMORY_PORT", bad)
		if got := rollingAliasPort(); got != "8096" {
			t.Errorf("RIGRUN_ROLLING_MEMORY_PORT=%q produced alias port %q, want the 8096 default", bad, got)
		}
	}
}

func TestRollingAliasDisableLogsExplicitlyAndStopOnStdinEOFIsRecognised(t *testing.T) {
	var buf bytes.Buffer
	orig := log.Writer()
	log.SetOutput(&buf)
	defer log.SetOutput(orig)

	t.Setenv("RIGRUN_ROLLING_MEMORY_DISABLE", "1")
	srv := NewServer(0)
	srv.maybeStartRollingMemoryAlias("127.0.0.1", srv.router)

	if !strings.Contains(buf.String(), "SERVER_INFO | rolling_memory_alias=disabled source=RIGRUN_ROLLING_MEMORY_DISABLE") {
		t.Fatalf("expected explicit disabled log line, got: %s", buf.String())
	}

	if unrec := envutil.UnrecognisedEnvVars([]string{"RIGRUN_STOP_ON_STDIN_EOF=1"}); len(unrec) > 0 {
		t.Fatalf("expected RIGRUN_STOP_ON_STDIN_EOF to be recognised by envutil, got unrecognised: %v", unrec)
	}
}

func getHealthResponse(t *testing.T, srv *Server) HealthResponse {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /health = %d, want 200\nbody: %s", rec.Code, rec.Body.String())
	}
	var h HealthResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &h); err != nil {
		t.Fatalf("invalid JSON from /health: %v\nbody: %s", err, rec.Body.String())
	}
	return h
}
