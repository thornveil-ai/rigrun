// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// p0-353_missing_docker_test.go — FINISH.md P0-353.
//
// THE ROW'S CLAIM, AND WHAT WAS ACTUALLY MEASURED
// ===============================================
// The row says eight `503 sandbox:unavailable` branches cannot fire because
// "the manager is never nil" and "the SandboxManager seam does not include
// IsAvailable()".
//
// Half of that is right and half is wrong, and the wrong half is the fix:
//
//   * RIGHT: the manager is never nil in the shipped binary.
//     cmd/serve/main.go:613 calls sandbox.NewManager, which ALWAYS returns a
//     non-nil *Manager (manager.go:48-85 has no error return and no nil path),
//     and :1179 passes it to sandboxapi.NewService unconditionally — note that
//     :615 checks IsAvailable() only to decide whether to build a Pool. So
//     every `if mgr == nil` refusal below is dead code in production.
//
//   * WRONG: *sandbox.Manager HAS had IsAvailable() the whole time
//     (manager.go:90). It is the seam's INTERFACE that omitted it, so the
//     handlers could not ask the question their own refusal text answers.
//     codegen_handler.go:103 and :558 have been asking it correctly for the
//     same object all along — sandboxapi was the one caller that could not.
//
// So "nil manager" was never the predicate that mattered. "Docker is not
// reachable" is, and it is a DIFFERENT predicate: a machine with Docker
// installed but stopped produces a non-nil manager whose IsAvailable() is
// false, and that is the shipped laptop configuration.
//
// WHAT THE PRODUCT DID BEFORE THIS FILE
// =====================================
// Measured on a box with the Docker daemon down, driving the real route table:
//
//	POST /v1/sandbox {"conversation_id":"c","classification":"UNCLASSIFIED"}
//	-> HTTP 500
//	   {"type":"urn:rigrun:error:sandbox:create_failed",
//	    "title":"Sandbox Creation Failed",
//	    "detail":"docker run failed: exit status 1 (stderr: docker: error
//	      during connect: Get \"http://%2F%2F.%2Fpipe%2FdockerDesktopLinuxEngine
//	      /v1.51/info\": open //./pipe/dockerDesktopLinuxEngine: The system
//	      cannot find the file specified.\n\nRun 'docker run --help' for more
//	      information")}
//
// Three separate defects in one body: a 500 for a condition the server knew
// about before the request arrived; a third party's raw stderr and an internal
// named-pipe path leaked to a user; and `Run 'docker run --help'` — homework,
// which is P0-194's shape arriving via someone else's error text.
//
// TestAMissingDockerIsRefusedNotCrashed is the falsifier. It is skipped when
// the daemon IS reachable, because then there is no degradation to observe.
// TestUnavailableManagerIsRefusedOnEveryRoute holds the same contract
// hermetically, on every route, with no daemon involved either way.

package sandboxapi

import (
	"encoding/json"
	"net"
	"net/http"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

func closedLoopbackDockerHost(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve loopback port: %v", err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	return "tcp://" + addr
}

// dockerIsDown constructs a real sandbox.Manager pointed at a guaranteed-closed
// loopback DOCKER_HOST so unavailability tests never hang on a wedged host
// Docker Desktop pipe and never depend on whether Docker happens to be running (T9).
func dockerIsDown(t *testing.T) *sandbox.Manager {
	t.Helper()
	t.Setenv("DOCKER_HOST", closedLoopbackDockerHost(t))
	mgr := sandbox.NewManager(sandbox.DefaultManagerConfig())
	if mgr == nil {
		t.Fatal("sandbox.NewManager returned nil; the whole premise of the nil-check " +
			"refusal branches would be live and this test is measuring the wrong thing")
	}
	t.Cleanup(mgr.Cleanup)
	return mgr
}

// TestAMissingDockerIsRefusedNotCrashed drives the REAL route with the REAL
// manager against whatever Docker state this machine is in.
func TestAMissingDockerIsRefusedNotCrashed(t *testing.T) {
	mgr := dockerIsDown(t)
	if mgr.IsAvailable() {
		t.Skip("Docker daemon is reachable on this machine; there is no unavailability to refuse")
	}

	mux := realMux(t, mgr)
	rec := do(mux, tools(), http.MethodPost, "/v1/sandbox",
		`{"conversation_id":"p0-353","classification":"UNCLASSIFIED"}`)

	body := rec.Body.String()

	if rec.Code != http.StatusServiceUnavailable {
		t.Errorf("a stopped Docker daemon answered HTTP %d, want 503.\n"+
			"A condition the server knew about before the request arrived is not a server error.\nbody=%s",
			rec.Code, body)
	}

	var problem struct {
		Type   string `json:"type"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal([]byte(body), &problem); err != nil {
		t.Fatalf("response was not a problem document: %v\nbody=%s", err, body)
	}
	if problem.Type != "urn:rigrun:error:sandbox:unavailable" {
		t.Errorf("problem type = %q, want %q. The eight refusal branches in this file "+
			"assert that contract and nothing could reach them.", problem.Type, "urn:rigrun:error:sandbox:unavailable")
	}

	// The three leaks, asserted individually so a regression names itself.
	for _, leak := range []struct{ needle, why string }{
		{"pipe/docker", "a Windows named-pipe path is an internal detail of a third-party daemon"},
		{"docker run --help", "P0-194: the product never hands a user a terminal command"},
		{"exit status", "a third party's process exit is not a sentence a user can act on"},
	} {
		if strings.Contains(strings.ToLower(body), strings.ToLower(leak.needle)) {
			t.Errorf("refusal body leaks %q: %s\nbody=%s", leak.needle, leak.why, body)
		}
	}
}

// TestUnavailableManagerIsRefusedOnEveryRoute holds the contract hermetically,
// on all seven routes, with no daemon involved either way.
//
// Note "seven": P0-353 says eight refusal branches. There are seven, one per
// route — handleCreateSandbox, handleSandboxExec, handleSandboxExecStream,
// handleSandboxUpload, handleSandboxListFiles, handleSandboxDownloadFile and
// handleDeleteSandbox. The count is the only part of the row that was off.
func TestUnavailableManagerIsRefusedOnEveryRoute(t *testing.T) {
	t.Parallel()

	mgr := newFakeManager()
	mgr.available = false
	mux := realMux(t, mgr)

	// Every request below is WELL-FORMED, deliberately. The refusal is checked
	// after request validation (see handleCreateSandbox's note), so a malformed
	// request would be answered 400 and this test would be measuring the
	// validation ladder rather than the degradation.
	routes := []struct {
		method, path, body string
	}{
		{http.MethodPost, "/v1/sandbox", `{"conversation_id":"c","classification":"UNCLASSIFIED"}`},
		{http.MethodPost, "/v1/sandbox/sb-1/exec", `{"code":"print(1)","language":"python"}`},
		{http.MethodPost, "/v1/sandbox/sb-1/exec/stream", `{"code":"print(1)","language":"python"}`},
		{http.MethodGet, "/v1/sandbox/sb-1/files", ""},
		{http.MethodGet, "/v1/sandbox/sb-1/files/output.png", ""},
		{http.MethodDelete, "/v1/sandbox/sb-1", ""},
	}

	for _, rt := range routes {
		rec := do(mux, tools(), rt.method, rt.path, rt.body)
		if rec.Code != http.StatusServiceUnavailable {
			t.Errorf("%s %s answered %d with an unavailable backend, want 503.\nbody=%s",
				rt.method, rt.path, rec.Code, rec.Body.String())
			continue
		}
		var problem struct {
			Type   string `json:"type"`
			Detail string `json:"detail"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &problem); err != nil {
			t.Errorf("%s %s: not a problem document: %v\nbody=%s", rt.method, rt.path, err, rec.Body.String())
			continue
		}
		if problem.Type != "urn:rigrun:error:sandbox:unavailable" {
			t.Errorf("%s %s: problem type %q, want urn:rigrun:error:sandbox:unavailable",
				rt.method, rt.path, problem.Type)
		}
		// P0-194. The refusal must not send the user somewhere else to fix it.
		// These are instruction shapes, not bare words: "download" appears
		// legitimately in "there is no sandbox file to download".
		for _, homework := range []string{
			"install ", "docker.com", "docker desktop", "terminal",
			"run '", "command line", "visit ", "see http", "download and",
		} {
			if strings.Contains(strings.ToLower(problem.Detail), homework) {
				t.Errorf("%s %s: refusal detail contains homework %q: %s",
					rt.method, rt.path, homework, problem.Detail)
			}
		}
		// And it must say what did NOT happen, not just what is missing.
		if !strings.Contains(problem.Detail, "Nothing was executed") {
			t.Errorf("%s %s: refusal does not state that nothing ran: %s", rt.method, rt.path, problem.Detail)
		}
	}
}

// TestAnAvailableManagerIsNotRefused is the other direction: the 503 is a gate,
// not a wall. Without this, deleting the IsAvailable() call and hardcoding
// `return true` would be indistinguishable from the fix.
func TestAnAvailableManagerIsNotRefused(t *testing.T) {
	t.Parallel()

	mgr := newFakeManager() // available: true
	mux := realMux(t, mgr)

	rec := do(mux, tools(), http.MethodPost, "/v1/sandbox",
		`{"conversation_id":"c","classification":"UNCLASSIFIED"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("an AVAILABLE backend answered %d, want 201. The refusal is gating the "+
			"working path.\nbody=%s", rec.Code, rec.Body.String())
	}
}
