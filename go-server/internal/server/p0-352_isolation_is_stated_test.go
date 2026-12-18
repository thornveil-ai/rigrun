// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// p0-352_isolation_is_stated_test.go — FINISH.md P0-352 and P0-353.
//
// THE ROW, AND THE HALF OF IT THAT WAS WRONG
// ==========================================
// P0-352 says: "the server measures it and the client drops the field", citing
// codegen_handler.go:567 (`"sandbox": useSandbox`) and :678
// (`"sandbox": true`), with useSendMessage.ts reading neither.
//
// That is true of the CHAT SSE STREAM. It is NOT true of the route the row
// quotes. `POST /v1/codegen/execute` returns CodegenResponse, and that struct
// had no isolation field of any kind, on either branch, across all nine
// writeJSON sites. Measured on this box with Docker stopped, before the fix:
//
//	POST /v1/codegen/execute  X-Classification: UNCLASSIFIED
//	{"code":"print(17*3)"}
//	-> 200 {"success":true,"files":[],"stdout":"51\r\n","duration":"..."}
//
// Nothing in that body distinguishes a container run from a host run, because
// nothing in the handler ever put the distinction into it. So on this route the
// bit was not "computed, serialised, transmitted and discarded" — it was never
// serialised, and a renderer-only fix would have left the route exactly as it
// was.
//
// A SECOND ASYMMETRY, on the SSE path this time: codegen.complete carried
// `"sandbox": true` on the sandboxed branch and NO isolation key at all on the
// host branch. A client reading `data.sandbox` therefore saw `undefined` after
// a host run — which is indistinguishable from a backend too old to know the
// question. The one execution path that is not isolated was the one that said
// nothing about isolation.
//
// WHY IT MATTERS MORE THAN A MISSING FIELD
// ========================================
// Host execution is a WEAKER boundary, permitted at UNCLASSIFIED by P0-6's
// policy gate. A user who believes execution is contained will paste code they
// would not otherwise run. Silence here is not cosmetic.

package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

// postBody and health are on this file rather than added to
// codegen_classification_test.go's rig, because that file belongs to another
// row and a wave peer may be editing it. Same rig, extra verbs.

// postBody is rig.post with a caller-supplied body.
func (rig *codegenRig) postBody(t *testing.T, classification, body string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, rig.ts.URL+"/v1/codegen/execute", bytes.NewBufferString(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+rig.jwt)
	req.Header.Set("Content-Type", "application/json")
	if classification != "" {
		req.Header.Set("X-Classification", classification)
	}
	client := rig.ts.Client()
	client.Timeout = 30 * time.Second
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/codegen/execute: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return resp.StatusCode, string(raw)
}

// health drives GET /health through the same live server.
func (rig *codegenRig) health(t *testing.T) HealthResponse {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, rig.ts.URL+"/health", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+rig.jwt)
	resp, err := rig.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("GET /health: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /health = %d: %s", resp.StatusCode, raw)
	}
	var h HealthResponse
	if err := json.Unmarshal(raw, &h); err != nil {
		t.Fatalf("invalid JSON from /health: %v | body=%s", err, raw)
	}
	return h
}

// isolationOf drives the real route and returns the parsed response.
func isolationOf(t *testing.T, rig *codegenRig, classification, code string) (int, map[string]any) {
	t.Helper()
	body := `{"code":` + mustJSONString(code) + `,"timeout":5}`
	status, raw := rig.postBody(t, classification, body)
	var m map[string]any
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		t.Fatalf("POST /v1/codegen/execute returned non-JSON (%d): %v\nbody=%s", status, err, raw)
	}
	return status, m
}

// TestExecutionSaysWhereItRan is the falsifier for P0-352's server half.
func TestExecutionSaysWhereItRan(t *testing.T) {
	rig := newCodegenRig(t)
	t.Setenv(hostExecutionEnv, "unclassified")

	// The rig's PATH is empty, so Docker is unavailable AND no python
	// interpreter resolves: the request reaches the host branch and fails
	// there. Either outcome is fine for this test — what is asserted is that
	// the answer NAMES the environment, whatever happened in it.
	status, body := isolationOf(t, rig, "UNCLASSIFIED", `print(17*3)`)

	iso, ok := body["isolation"]
	if !ok {
		t.Fatalf("POST /v1/codegen/execute answered %d with NO isolation key.\n"+
			"With Docker down this executed outside any sandbox and the response is "+
			"byte-indistinguishable from a containerised run. A user who believes execution "+
			"is contained will paste code they would not otherwise run.\nbody=%v", status, body)
	}
	got, _ := iso.(string)
	switch got {
	case isolationHost, isolationNone:
		// Correct: the container was unavailable.
	case isolationSandbox:
		t.Fatalf("the response claims %q on a machine where the sandbox manager reports "+
			"unavailable. That is the silent downgrade stated out loud, which is worse "+
			"than saying nothing.\nbody=%v", got, body)
	default:
		t.Fatalf("isolation = %q, which is not one of %q/%q/%q", got, isolationSandbox, isolationHost, isolationNone)
	}
}

// TestARefusalSaysNothingRan closes the other end: a refusal must not report an
// execution environment, because there was no execution.
func TestARefusalSaysNothingRan(t *testing.T) {
	rig := newCodegenRig(t)
	t.Setenv(hostExecutionEnv, "unclassified")

	status, raw := rig.post(t, "SECRET")
	if status != http.StatusForbidden {
		t.Fatalf("SECRET was not refused (%d): %s", status, raw)
	}
	// The refusal is an RFC 7807 problem document, not a CodegenResponse, so
	// the assertion is that it does NOT claim an execution environment.
	if strings.Contains(raw, `"isolation":"sandbox"`) || strings.Contains(raw, `"isolation":"host"`) {
		t.Fatalf("a refusal claims an execution environment; nothing ran.\nbody=%s", raw)
	}
}

// TestHealthStatesTheSandboxPosture is P0-353's second half: /health carried
// twelve keys and none concerned the sandbox, so the product's one
// consolidated degradation report could not mention the most consequential
// dependency it has.
func TestHealthStatesTheSandboxPosture(t *testing.T) {
	rig := newCodegenRig(t)
	t.Setenv(hostExecutionEnv, "unclassified")

	h := rig.health(t)

	if h.Sandbox.Status == "" {
		t.Fatal("/health has no sandbox status. Twelve keys and not one says whether " +
			"code submitted to this server is isolated from the user's machine.")
	}
	// The rig's PATH is empty, so the manager is wired and unavailable.
	if h.Sandbox.Status != "unavailable" {
		t.Errorf("sandbox.status = %q, want \"unavailable\" — the rig wires a manager and "+
			"guarantees Docker cannot be resolved", h.Sandbox.Status)
	}
	// P0-432: Isolated is a *bool so it can be null when there is no current
	// reading. The rig has just constructed a manager, so there IS one, and a
	// null here would mean the reading never reached the wire.
	if h.Sandbox.Isolated == nil {
		t.Error("sandbox.isolated is null immediately after the manager pinged: a reading was taken " +
			"and did not reach the response")
	} else if *h.Sandbox.Isolated {
		t.Error("sandbox.isolated is true on a machine with no reachable container engine")
	}
	// P0-432: and the age travels with it, or the bit is indistinguishable
	// from a fact about an unknown time.
	if h.Sandbox.MeasuredAgeSeconds == nil {
		t.Error("sandbox.measured_age_seconds is null beside a non-null isolated: the reading was " +
			"published without saying when it was taken, which is the whole of P0-432")
	}
	if h.Sandbox.HostExecution != "unclassified" {
		t.Errorf("sandbox.host_execution = %q, want \"unclassified\" (set by this test)",
			h.Sandbox.HostExecution)
	}
	if h.Sandbox.HostExecutionSource == "" {
		t.Error("sandbox.host_execution_source is empty: an operator cannot tell a policy " +
			"that was read from one that was defaulted")
	}
	if h.Sandbox.Reason == "" {
		t.Error("sandbox.reason is empty for a non-ok status")
	}
	// P0-194: the report may not hand the user a job to do elsewhere.
	for _, homework := range []string{"install ", "docker.com", "terminal", "run '", "visit "} {
		if strings.Contains(strings.ToLower(h.Sandbox.Reason), homework) {
			t.Errorf("sandbox.reason contains homework %q: %s", homework, h.Sandbox.Reason)
		}
	}
}

// TestHealthDoesNotClaimIsolationTheExecutionRouteWouldContradict is the
// coherence check, and it is the whole point of reporting this on /health at
// all: the two must be the same predicate, not two opinions about Docker.
func TestHealthDoesNotClaimIsolationTheExecutionRouteWouldContradict(t *testing.T) {
	rig := newCodegenRig(t)
	t.Setenv(hostExecutionEnv, "unclassified")

	h := rig.health(t)
	_, body := isolationOf(t, rig, "UNCLASSIFIED", `print(17*3)`)

	ran, _ := body["isolation"].(string)

	// P0-432 — AND THE LIMIT OF THIS CHECK, STATED RATHER THAN LEFT IMPLICIT.
	//
	// The lane that wrote this row named it: "the coherence test cannot catch
	// [a stale reading] because both halves read the same stale bit, which is
	// exactly why they agree." That is still true of the agreement below, and
	// no assertion here can fix it — agreement between two readers of one
	// value is not evidence about the value.
	//
	// What changed is that /health may now decline to answer. When Isolated is
	// null there is no claim to contradict, and this check is VACUOUS rather
	// than passing. It says so instead of counting as a clean.
	if h.Sandbox.Isolated == nil {
		t.Logf("COULD NOT CHECK: /health made no isolation claim (status=%q), so there is nothing "+
			"for the execution route (%q) to contradict. Do not read this as coherence.",
			h.Sandbox.Status, ran)
		return
	}
	if *h.Sandbox.Isolated && ran == isolationHost {
		t.Fatalf("/health says isolated=true and the execution route ran on the HOST. "+
			"Two probes, two answers — which is exactly why this is reported from the "+
			"manager the execution route branches on.\nhealth=%+v execution=%v", h.Sandbox, body)
	}
	if !*h.Sandbox.Isolated && ran == isolationSandbox {
		t.Fatalf("/health says isolated=false and the execution route reports a sandbox.\n"+
			"health=%+v execution=%v", h.Sandbox, body)
	}
}
