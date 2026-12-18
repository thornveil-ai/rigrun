// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// p0_1500_unknown_isolation_is_not_permission_test.go — FINISH.md P0-1500.
//
// THE HALF P0-1340 LEFT STANDING
// ==============================
// P0-1340 fixed the RECORDING: a probe that could not answer is no longer
// written down as `unavailable`, so /health stopped publishing a claim nobody
// measured. Its author named what remained, and this file is that:
//
//	"IsAvailable() still returns false on a non-answer, and false still routes
//	to host execution. I narrowed the window from ~4% of readings to near zero
//	- I did NOT remove the shape. Worse, I made the remaining case quieter."
//
// The rate is measured and reproducible: 15 of 200 fresh probes on the owner's
// box, container engine UP with 14 containers running, came back false, and
// every single one was a deadline miss rather than a refusal.
//
// WHAT THIS FILE DRIVES
// =====================
// The real route, over a real socket, through the server's own middleware
// chain — not the gate function. DOCKER_HOST points at a listener this test
// owns which completes the TCP connect and then never answers, which is the
// only way to produce a genuine non-answer without touching the owner's
// daemon. PATH is left ALONE, deliberately: the host python executor must be
// reachable, or "nothing ran on the host" would be proved by the absence of an
// interpreter rather than by the fix.
//
// The load-bearing assertion is not the status code. It is that the sentinel
// file the submitted program would create DOES NOT EXIST afterwards.

package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// unknownEngineRig is a live server whose container engine accepts connections
// and never answers.
type unknownEngineRig struct {
	ts       *httptest.Server
	jwt      string
	sentinel string
}

// newUnknownEngineRig points DOCKER_HOST at a socket that hangs.
//
// The backlog accepts the connect at kernel level without Accept ever being
// called, so the CLI blocks until the probe's own deadline. That is a HANG, and
// it is the case a stopped daemon (which refuses) cannot produce.
func newUnknownEngineRig(t *testing.T) *unknownEngineRig {
	t.Helper()

	if _, err := exec.LookPath("docker"); err != nil {
		t.Skipf("COULD NOT CHECK (exit 2): no docker binary on PATH (%v), so a real non-answer "+
			"cannot be produced and this row cannot be measured on this box", err)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Skipf("COULD NOT CHECK (exit 2): no loopback listener available (%v)", err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	t.Setenv("DOCKER_HOST", fmt.Sprintf("tcp://%s", ln.Addr().String()))

	mgr := sandbox.NewManager(sandbox.DefaultManagerConfig())
	t.Cleanup(mgr.Cleanup)

	if got := mgr.ContainerEngine(); got != sandbox.EngineUnknown {
		t.Skipf("COULD NOT CHECK (exit 2): the rig wanted an engine that does not answer and got %v. "+
			"Without that state this test proves nothing.", got)
	}

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-p0-1500-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}
	fileStore, err := files.NewFileMetadataStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewFileMetadataStore: %v", err)
	}

	s := NewServerWithConfig(0, ServerConfig{
		JWTService:      jwtSvc,
		SandboxManager:  mgr,
		FileStore:       fileStore,
		FileStoragePath: t.TempDir(),
	})
	handler, err := s.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}
	if s.rateLimiter != nil {
		t.Cleanup(s.rateLimiter.Stop)
	}

	token, err := jwtSvc.GenerateAccessToken(
		"p0-1500-owner", "admin", []string{"read", "write", "admin", "tools"},
		"session-under-test", false, "device-under-test",
	)
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}

	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	return &unknownEngineRig{
		ts:       ts,
		jwt:      token,
		sentinel: "P0-1500-THIS-PROGRAM-RAN-ON-THE-USERS-MACHINE",
	}
}

// post submits a program that prints the sentinel, and returns the response.
//
// A stdout marker rather than a file, and the reason is worth recording because
// the first attempt used a file: sandbox.ValidateCode refuses any `open()` on
// an absolute path, so a file-writing witness is blocked by a DIFFERENT control
// before it can testify about this one. Its verdict would then be "nothing was
// written" for a program that really did execute — a witness that reports a
// pass for the wrong reason, which is the failure this whole lane is about.
// stdout comes back in the response body and nothing filters it.
func (rig *unknownEngineRig) post(t *testing.T) (int, http.Header, string) {
	t.Helper()

	code := `print("` + rig.sentinel + `")`
	payload, err := json.Marshal(map[string]interface{}{"code": code, "timeout": 10})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}

	req, err := http.NewRequest(http.MethodPost, rig.ts.URL+"/v1/codegen/execute", bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+rig.jwt)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Classification", "UNCLASSIFIED")

	client := rig.ts.Client()
	client.Timeout = 90 * time.Second
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/codegen/execute: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return resp.StatusCode, resp.Header, string(raw)
}

// TestP0_1500_AnUnknownEngineDoesNotRunCodeOnTheUsersMachine is the row.
//
// UNCLASSIFIED on purpose: it is the classification the default policy PERMITS
// on the host, so it is the only one where refusing can be attributed to the
// unknown reading rather than to P0-6's classification rules. If this passed at
// CUI and failed here, the gate would be refusing for the old reason.
func TestP0_1500_AnUnknownEngineDoesNotRunCodeOnTheUsersMachine(t *testing.T) {
	rig := newUnknownEngineRig(t)

	status, header, body := rig.post(t)

	// THE assertion. Everything else is how the product explains itself; this
	// is whether the defect is present. The sentinel can only appear in this
	// body if a python process on this machine printed it.
	if strings.Contains(body, rig.sentinel) {
		t.Fatalf("THE SUBMITTED PROGRAM RAN ON THIS MACHINE — its own output came back in the "+
			"response.\n"+
			"The container engine was never heard from: it accepted the connection and said nothing.\n"+
			"This server treated that silence as evidence that no container was available, which is\n"+
			"the permission slip the host-execution policy was configured against — an operator who\n"+
			"set sandbox.host_execution answered a question about ABSENCE, not about ignorance.\n"+
			"7.5%% of fresh probes produce that silence on a HEALTHY engine (P0-1340).\n"+
			"status=%d body=%s", status, body)
	}
	// The same fact from the other direction, and it survives a program that
	// prints nothing: the route must not report that it used the host.
	if strings.Contains(body, `"isolation":"host"`) {
		t.Fatalf("the route reported isolation=host for a request whose container engine never "+
			"answered. Even if this particular program produced no output, the server has recorded "+
			"that it chose the weaker execution environment on the strength of a non-answer.\n"+
			"status=%d body=%s", status, body)
	}

	if status != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503.\nA could-not-check is not a policy verdict: 403 tells the "+
			"user their code is forbidden when the only problem is that this server could not reach "+
			"its own container engine, and a 200 would mean something ran.\nbody=%s", status, body)
	}
	if header.Get("Retry-After") == "" {
		t.Errorf("no Retry-After on a refusal whose entire remedy is to try again (the probe is " +
			"~183 ms); without it a client has no reason to believe this clears")
	}

	var problem struct {
		Type   string `json:"type"`
		Title  string `json:"title"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal([]byte(body), &problem); err != nil {
		t.Fatalf("COULD NOT CHECK: the refusal is not a problem document: %v\n%s", err, body)
	}
	if !strings.Contains(problem.Type, "isolation_unknown") {
		t.Errorf("problem type = %q; it must be distinct from the classification refusal, or a client "+
			"cannot tell a durable `no` from a transient `could not check`", problem.Type)
	}
	// The owner's rule: RigRun does its own setup and hands over no homework.
	for _, homework := range []string{"config.toml", "docker desktop", "install ", "terminal"} {
		if strings.Contains(strings.ToLower(problem.Detail), homework) {
			t.Errorf("the refusal hands the user homework (%q): %s", homework, problem.Detail)
		}
	}

	t.Logf("MEASURED: engine accepted and never answered -> %d %s; nothing executed; detail=%q",
		status, problem.Type, problem.Detail)
}

// TestP0_1500_HealthSaysTheEngineWentQUIET is the "quieter" half of the row.
//
// P0-1340 replaced a wrong `unavailable` with an honest `unknown`. But `unknown`
// is ALSO what /health says on a server that has simply never asked, so a
// container engine that has been hanging for an hour and a fresh boot became
// indistinguishable on the one endpoint that exists to report this. Not
// recording a non-answer as a READING and not recording that it HAPPENED are
// different requirements; only the first was met.
func TestP0_1500_HealthSaysTheEngineWentQUIET(t *testing.T) {
	rig := newUnknownEngineRig(t)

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
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}

	var body struct {
		Sandbox struct {
			Status   string `json:"status"`
			Isolated *bool  `json:"isolated"`
			Reason   string `json:"reason"`
		} `json:"sandbox"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		t.Fatalf("COULD NOT CHECK: /health does not parse: %v\n%s", err, raw)
	}

	if body.Sandbox.Status != "unknown" {
		t.Fatalf("sandbox.status = %q for an engine that never answered; want unknown (P0-1340)\n%s",
			body.Sandbox.Status, raw)
	}
	if body.Sandbox.Isolated != nil {
		t.Errorf("sandbox.isolated = %v, want null: this server has no reading to publish",
			*body.Sandbox.Isolated)
	}
	if !strings.Contains(strings.ToLower(body.Sandbox.Reason), "no answer") {
		t.Fatalf("sandbox.reason does not say the engine was ASKED and said nothing, so this state is\n"+
			"indistinguishable from a server that has never asked. An engine hanging for an hour and a\n"+
			"fresh boot must not read the same.\nreason=%q", body.Sandbox.Reason)
	}
	t.Logf("MEASURED: status=%q isolated=null reason=%q", body.Sandbox.Status, body.Sandbox.Reason)
}
