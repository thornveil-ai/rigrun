// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/tools"
)

// P0-78. BuildTest RAN MODEL-GENERATED CODE ON THIS MACHINE AND WAS NOT MARKED.
//
// Its own description said so — "This EXECUTES model-generated code on this
// machine" — it carried RiskHigh and PermissionAsk, and it reached
// exec.CommandContext through orchestrator.RunTests. The one thing it did not
// carry was RunsCodeOnHost, and that flag is not decoration: it is the
// predicate tools.Executor.execute branches on to call
// sandbox.AuthorizeHostExecutionInContext, and the predicate
// handleExecuteTool branches on to apply the classification gate.
//
// internal/sandbox/hostexec_gate.go states, in the file that holds the rule:
// "A control every caller must remember to invoke is not a control ... a new
// tool marked RunsCodeOnHost is gated the moment it is registered, with nobody
// having to notice." Nobody marked it, so nobody was gated, and a CUI payload
// that POST /v1/tools/CodeInterpreter/execute refuses ran here.
//
// These tests drive POST /v1/tools/BuildTest/execute over a real socket through
// the real middleware chain. Removing `RunsCodeOnHost: true` from
// registerBuildTools fails them.

// TestBuildTestIsRefusedForCUIOverHTTP is the differential.
//
// CUI is the marking the host gate exists for: the host has a network stack and
// cannot reproduce the container sandbox's --network none. Unmarked, the
// request fell through to the older guard in handleExecuteTool, which — as the
// comment on that guard says in the source — does not know about CUI at all.
func TestBuildTestIsRefusedForCUIOverHTTP(t *testing.T) {
	rig := newPermGateRig(t)

	status, body := rig.executeAs(t, "BuildTest", "CUI", map[string]interface{}{})

	if status != 403 {
		t.Fatalf("POST /v1/tools/BuildTest/execute under X-Classification: CUI answered %d, want 403.\n"+
			"BuildTest writes model-generated files to disk and runs `go vet`/`go test` over them on "+
			"this host. It must be refused for CUI on the same terms as CodeInterpreter.\nbody=%s",
			status, body)
	}
	if !strings.Contains(body, executionRefusalProblemType) {
		t.Fatalf("BuildTest was refused, but not by the HOST-EXECUTION gate — the problem type is "+
			"wrong, so a client cannot tell this refusal from an unrelated one.\nwant type %q\ngot %s",
			executionRefusalProblemType, body)
	}
}

// TestBuildTestIsGatedByTheSameRuleAsCodeInterpreter compares the two answers
// rather than pinning BuildTest's alone.
//
// The defect was not "BuildTest answers wrongly". It was "two tools that do the
// same dangerous thing answer differently because one of them was flagged".
// Comparing them is the assertion that actually matches the finding.
func TestBuildTestIsGatedByTheSameRuleAsCodeInterpreter(t *testing.T) {
	rig := newPermGateRig(t)

	ciStatus, ciBody := rig.executeAs(t, "CodeInterpreter", "CUI",
		map[string]interface{}{"code": "print(1)"})
	btStatus, btBody := rig.executeAs(t, "BuildTest", "CUI", map[string]interface{}{})

	if ciStatus != btStatus {
		t.Errorf("two tools that both run caller-supplied code on this host answered a CUI request "+
			"differently: CodeInterpreter=%d BuildTest=%d\nCodeInterpreter: %s\nBuildTest: %s",
			ciStatus, btStatus, ciBody, btBody)
	}
	ciGated := strings.Contains(ciBody, executionRefusalProblemType)
	btGated := strings.Contains(btBody, executionRefusalProblemType)
	if ciGated != btGated {
		t.Errorf("only one of them was refused by the host-execution gate: "+
			"CodeInterpreter=%v BuildTest=%v\nCodeInterpreter: %s\nBuildTest: %s",
			ciGated, btGated, ciBody, btBody)
	}
}

// TestEveryServerRegisteredToolStatesItsIsolation is the internal/tools guard
// applied to the registry the SERVER actually serves.
//
// tools.RegisterBuiltins does not know about BuildTest — build tools are
// registered by registerBuildTools against s.toolRegistry — so
// TestEveryHostExecutingToolDeclaresItsIsolation in internal/tools walked a
// registry that BuildTest was never in. That is precisely how BuildTest went
// unmarked while two sibling tools were covered by a registry-walking test:
// the walk was over the wrong registry.
func TestEveryServerRegisteredToolStatesItsIsolation(t *testing.T) {
	s := NewServerWithConfig(0, ServerConfig{})
	if s.toolRegistry == nil {
		t.Fatal("the server has no tool registry; this test is asserting nothing")
	}

	hostTools := 0
	for _, tool := range s.toolRegistry.All() {
		if !tool.RunsCodeOnHost {
			continue
		}
		hostTools++
		if tool.Isolation == tools.IsolationUnknown {
			t.Errorf("%s runs code on this host and reports its isolation as %q. "+
				"An operator approving this call is entitled to know what contains it, and "+
				"%q is not an answer they can act on. Set Tool.Isolation.",
				tool.Name, tool.Isolation.String(), tool.Isolation.String())
		}
	}
	if hostTools == 0 {
		t.Fatal("no server-registered tool is marked RunsCodeOnHost; this test is asserting nothing")
	}

	// The specific regression: BuildTest exists, executes, and is marked.
	bt := s.toolRegistry.Get("BuildTest")
	if bt == nil {
		t.Fatal("BuildTest is not registered; the tests above are asserting against a 404")
	}
	if !bt.RunsCodeOnHost {
		t.Error("BuildTest is not marked RunsCodeOnHost. Its own description says it EXECUTES " +
			"model-generated code on this machine, and the flag is what turns that sentence into " +
			"a gate in tools.Executor.execute and handleExecuteTool.")
	}
}

// TestBuildTestDescriptionDoesNotUnderstateWhereItRuns.
//
// The prose is what a model is shown and, through the approval prompt, what a
// human reads. "Runs the toolchain" is technically true and tells the reader
// nothing about whose machine it is; the description has to say.
func TestBuildTestDescriptionDoesNotUnderstateWhereItRuns(t *testing.T) {
	s := NewServerWithConfig(0, ServerConfig{})
	bt := s.toolRegistry.Get("BuildTest")
	if bt == nil {
		t.Fatal("BuildTest is not registered")
	}
	lower := strings.ToLower(bt.Description)
	for _, want := range []string{"on this machine", "no container", "no sandbox"} {
		if !strings.Contains(lower, want) {
			t.Errorf("BuildTest's description omits %q. It writes model-generated files to disk "+
				"and runs their tests as the server's own user; the reader deciding whether to "+
				"approve that needs it stated.\ndescription: %s", want, bt.Description)
		}
	}
}

// executeAs posts to POST /v1/tools/{name}/execute under a classification.
//
// A separate method rather than a parameter on permGateRig.execute so that the
// existing P0-34 tests keep sending exactly the request they always sent, and
// because execute deliberately fails the test on a 403 -- which is the outcome
// this file is asserting.
func (rig *permGateRig) executeAs(t *testing.T, tool, classification string,
	input map[string]interface{}) (int, string) {
	t.Helper()

	body, err := json.Marshal(map[string]interface{}{"input": input})
	if err != nil {
		t.Fatalf("marshal input: %v", err)
	}

	req, err := http.NewRequest(http.MethodPost, rig.ts.URL+"/v1/tools/"+tool+"/execute",
		bytes.NewReader(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+rig.jwt)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Classification", classification)

	client := rig.ts.Client()
	client.Timeout = 60 * time.Second
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/tools/%s/execute: %v", tool, err)
	}
	defer func() { _ = resp.Body.Close() }()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	// A 404 or 405 would make every assertion below vacuously true.
	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed {
		t.Fatalf("/v1/tools/%s/execute is not reachable (%d); an assertion against an "+
			"unrouted path proves nothing: %s", tool, resp.StatusCode, string(raw))
	}
	return resp.StatusCode, string(raw)
}
