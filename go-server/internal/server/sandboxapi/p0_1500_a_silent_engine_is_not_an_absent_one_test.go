// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandboxapi

// FINISH.md P0-1500, the sandboxapi half.
//
// This package was NOT the security half of the row. Its seven routes refuse
// for both "the engine said no" and "the engine said nothing", which is the
// correct fail-closed answer and was already in place from P0-353.
//
// What was wrong is what it SAID while refusing: one sentence covered both, and
// the sentence was "Container isolation is not running on this machine" — a
// claim about the user's computer that this server cannot support when the
// engine has merely gone quiet. It also reads as permanent, so a user whose
// container engine is briefly busy is told to stop expecting isolation when the
// honest answer is "ask again".
//
// That is the same defect as the row itself — a non-answer rendered as a fact —
// one surface further out, and this package exists because of P0-194.

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// TestP0_1500_ASilentEngineIsRefusedDIFFERENTLYFromAnAbsentOne.
func TestP0_1500_ASilentEngineIsRefusedDIFFERENTLYFromAnAbsentOne(t *testing.T) {
	t.Parallel()

	unknown := sandbox.EngineUnknown
	mgr := newFakeManager()
	mgr.engineOverride = &unknown
	mux := realMux(t, mgr)

	rec := do(mux, tools(), http.MethodPost, "/v1/sandbox",
		`{"conversation_id":"c","classification":"UNCLASSIFIED"}`)

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("an engine that did not answer produced %d, want 503 — the request must still be "+
			"refused, because a container nobody could confirm must not be assumed present.\nbody=%s",
			rec.Code, rec.Body.String())
	}

	var problem struct {
		Type   string `json:"type"`
		Title  string `json:"title"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &problem); err != nil {
		t.Fatalf("COULD NOT CHECK: not a problem document: %v\nbody=%s", err, rec.Body.String())
	}

	if problem.Type == "urn:rigrun:error:sandbox:unavailable" {
		t.Fatalf("a SILENT engine was refused with the ABSENT engine's document.\n"+
			"Detail: %q\nThat sentence claims something about the user's machine that this server "+
			"did not measure, and it reads as permanent when the honest answer is `ask again`.",
			problem.Detail)
	}
	if !strings.Contains(problem.Type, "isolation_unknown") {
		t.Errorf("problem type = %q; want the isolation_unknown document", problem.Type)
	}
	if rec.Header().Get("Retry-After") == "" {
		t.Error("no Retry-After on a refusal whose whole remedy is to ask again")
	}
	if !strings.Contains(problem.Detail, "Nothing was executed") {
		t.Errorf("the refusal does not state that nothing ran: %s", problem.Detail)
	}
	for _, homework := range []string{
		"install ", "docker.com", "docker desktop", "terminal", "run '", "command line", "visit ",
	} {
		if strings.Contains(strings.ToLower(problem.Detail), homework) {
			t.Errorf("refusal detail contains homework %q: %s", homework, problem.Detail)
		}
	}
	t.Logf("MEASURED: silent engine -> 503 %s, Retry-After=%s, detail=%q",
		problem.Type, rec.Header().Get("Retry-After"), problem.Detail)
}

// TestP0_1500_AnAbsentEngineKeepsItsOwnSentence is the other half of the trade.
//
// Splitting the refusal must not make the ABSENT case say "ask again" — a
// machine with no container engine will not grow one in a second, and a
// Retry-After that never pays off is how a product teaches people to ignore
// one (P3-215's shape, in an error document).
func TestP0_1500_AnAbsentEngineKeepsItsOwnSentence(t *testing.T) {
	t.Parallel()

	mgr := newFakeManager()
	mgr.available = false
	mux := realMux(t, mgr)

	rec := do(mux, tools(), http.MethodPost, "/v1/sandbox",
		`{"conversation_id":"c","classification":"UNCLASSIFIED"}`)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status %d, want 503\nbody=%s", rec.Code, rec.Body.String())
	}
	var problem struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &problem); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	if problem.Type != "urn:rigrun:error:sandbox:unavailable" {
		t.Errorf("problem type = %q; an engine that ANSWERED and is absent must keep the durable "+
			"refusal, not the retryable one", problem.Type)
	}
	if ra := rec.Header().Get("Retry-After"); ra != "" {
		t.Errorf("Retry-After=%q on a machine with no container engine; retrying will not produce "+
			"one, and a retry hint that never pays off is one people learn to ignore", ra)
	}
}
