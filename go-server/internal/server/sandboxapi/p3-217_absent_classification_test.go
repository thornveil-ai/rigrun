// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandboxapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// FINISH.md P3-217, the grouped half: "`sandboxapi/service.go:234` creates a
// sandbox with no classification as `"UNCLASSIFIED"`, upstream of
// `AuthorizeHostExecutionForClassification`."
//
// The handler read:
//
//	classification := req.Classification
//	if classification == "" { classification = "UNCLASSIFIED" }
//
// which is httputil.GetUserID's "anonymous" wearing a different hat: a request
// that carried NO decision was given a concrete value, and the value was the
// most permissive one on the ladder. The marking is not decorative on this
// path. sandbox.SecurityArgsForClassification gives tierUnclassified
// `--network bridge`, and AuthorizeHostExecutionForClassification uses the same
// tier to decide whether caller-supplied code may run in a process on this
// machine. So "I did not say" was silently upgraded to "networked execution is
// fine".
//
// What makes it unambiguous rather than a defensible default: classifyForExecution
// ALREADY fails closed on a marking it does not recognise ("unknown
// classification level %q: code execution blocked (fail-closed)"). Absence was
// the single input treated more leniently than an unrecognised string.
//
// This drives the REAL handler. The sibling tests in service_test.go use a
// `patchedService` that reimplements handleCreate, so they cannot see this
// code at all -- reported separately. The refusal lands before any Docker call,
// so a real (unused) manager is enough.

func realService(t *testing.T) *Service {
	t.Helper()
	// T9: The refusal lands before any Docker call; use newFakeManager() so
	// validation tests never stall on the host Docker Desktop engine.
	return NewService(newFakeManager(), nil)
}

func postCreate(t *testing.T, svc *Service, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/sandbox", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	svc.handleCreateSandbox(rec, req)
	// FINISH.md P3-2080. A create that SUCCEEDS starts a real container, and on
	// a box with a reachable engine this helper was starting one per run and
	// never stopping it -- so `go test ./internal/server/sandboxapi/` left
	// exactly one container behind for the life of the file. It was invisible
	// until [[P0-2080]]'s owner label made attribution possible.
	//
	// The removal has to happen HERE, in the test that created it: the sweep
	// that would otherwise reap it runs in a LATER process whose isolated data
	// directory cannot see this one's lease ([[P3-2081]]). A test in this
	// package is not exempt from the defect it is shipped beside.
	stopIfCreated(t, svc, rec)
	return rec
}

// stopIfCreated registers a cleanup that deletes a sandbox the helper above
// actually created, through the product's own delete handler.
//
// Deliberately silent about a delete that fails: this is hygiene, not a
// subject. A failure to remove shows up as the leak it is, in the one place
// that measures leaks, rather than as a confusing second error here.
func stopIfCreated(t *testing.T, svc *Service, rec *httptest.ResponseRecorder) {
	t.Helper()
	if rec.Code != http.StatusCreated {
		return
	}
	var resp CreateSandboxResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil || resp.SandboxID == "" {
		return
	}
	t.Cleanup(func() {
		req := httptest.NewRequest(http.MethodDelete, "/v1/sandbox/"+resp.SandboxID, nil)
		req.SetPathValue("id", resp.SandboxID)
		svc.handleDeleteSandbox(httptest.NewRecorder(), req)
	})
}

// TestAbsentClassificationIsRefusedNotDefaulted is the row.
func TestAbsentClassificationIsRefusedNotDefaulted(t *testing.T) {
	svc := realService(t)

	for _, body := range []string{
		`{"conversation_id":"conv-1"}`,                        // field omitted entirely
		`{"conversation_id":"conv-1","classification":""}`,    // present and empty
		`{"conversation_id":"conv-1","classification":"   "}`, // whitespace
	} {
		rec := postCreate(t, svc, body)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("POST /v1/sandbox %s: status = %d, want 400.\n"+
				"P3-217: an absent marking was defaulted to UNCLASSIFIED -- the tier that gets `--network bridge` and "+
				"is eligible for host execution. A caller that said nothing about classification must not be granted "+
				"the most permissive answer; classifyForExecution already blocks an UNRECOGNISED marking fail-closed, "+
				"and absence cannot be treated more leniently than that.\nBody: %s",
				body, rec.Code, rec.Body.String())
		}
	}
}

// TestExplicitUnclassifiedIsStillAccepted is the other direction: the fix must
// refuse SILENCE, not refuse UNCLASSIFIED. A caller that states the marking is
// making the decision the row asks for, and must still get through.
//
// Asserted by what the refusal does NOT say: with no Docker in CI the create
// proceeds past this gate and fails later, so the pin is that the 400 the gate
// raises is gone.
func TestExplicitUnclassifiedIsStillAccepted(t *testing.T) {
	svc := realService(t)
	rec := postCreate(t, svc, `{"conversation_id":"conv-1","classification":"UNCLASSIFIED"}`)

	if rec.Code == http.StatusBadRequest {
		var p map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &p)
		if detail, _ := p["detail"].(string); strings.Contains(detail, "classification is required") {
			t.Errorf("POST /v1/sandbox with an EXPLICIT UNCLASSIFIED was refused as if the marking were absent.\n"+
				"P3-217 refuses silence, not the marking itself. Detail: %s", detail)
		}
	}
}
