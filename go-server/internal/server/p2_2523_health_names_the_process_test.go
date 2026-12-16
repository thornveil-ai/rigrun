// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// healthDoc drives GET /health through the REAL registered router and returns
// the decoded body. Not the handler directly: the point of these rows is what
// a client reads, and a handler call cannot tell a registered route from an
// unregistered one.
func healthDoc(t *testing.T, srv *Server) map[string]any {
	t.Helper()
	req := httptest.NewRequest("GET", "/health", nil)
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /health: status = %d, want 200; body = %s", w.Code, w.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("decoding /health: %v; body = %s", err, w.Body.String())
	}
	return out
}

// FINISH.md P2-2523. A restart and an ordinary token expiry were
// byte-identical to a client: authentication:invalid either way, and refresh
// would have worked in one case and not the other. /health carried version,
// ollama_status, chat_backend, sandbox and rolling_alias -- and no process
// identity of any kind, so the fact a client needed in order to choose
// re-login over refresh was nowhere it was entitled to read it.
func TestP22523HealthNamesTheProcessItCameFrom(t *testing.T) {
	srv := NewServer(0)
	srv.WithAuth(NoAuthConfig())

	doc := healthDoc(t, srv)

	proc, ok := doc["process"].(map[string]any)
	if !ok {
		t.Fatalf("/health carries no `process` block; a client cannot tell a restart from an "+
			"aged-out session. keys = %v", keysOfHealthDoc(doc))
	}

	bootID, _ := proc["boot_id"].(string)
	if bootID == "" {
		t.Error("boot_id is empty; either the entropy source failed or nothing mints it")
	}
	if bootID != ProcessBootID() {
		t.Errorf("boot_id = %q, but this process's id is %q", bootID, ProcessBootID())
	}

	startedAt, _ := proc["started_at"].(string)
	if _, err := time.Parse(time.RFC3339, startedAt); err != nil {
		t.Errorf("started_at = %q is not RFC 3339: %v", startedAt, err)
	}

	if _, present := proc["uptime_seconds"]; !present {
		t.Error("uptime_seconds is missing")
	}
}

// The boot id is stable WITHIN a process and identifies the process, not the
// Server object. Two Servers in one process must agree -- otherwise an
// in-process test would disagree with the thing it is testing, and a client
// polling a server that happened to rebuild its Server would read a restart
// that never happened.
func TestP22523TheBootIDIsStableAcrossTwoServersInOneProcess(t *testing.T) {
	a := NewServer(0)
	a.WithAuth(NoAuthConfig())
	b := NewServer(0)
	b.WithAuth(NoAuthConfig())

	da := healthDoc(t, a)["process"].(map[string]any)
	db := healthDoc(t, b)["process"].(map[string]any)

	if da["boot_id"] != db["boot_id"] {
		t.Errorf("two Servers in one process published different boot ids: %v vs %v",
			da["boot_id"], db["boot_id"])
	}
}

// FINISH.md P3-2706. cmd/serve substitutes an installed model when the
// configured default is not installed and calls b.SetModel; /health went on
// publishing the CONFIGURED name, so in one measured run /health said ready
// for llama3.2:3b, /v1/models listed gemma4:e4b, and a completion naming
// llama3.2:3b answered 502 in 0.07 s.
func TestP32706HealthNamesTheModelInUseAndSaysASubstitutionHappened(t *testing.T) {
	mockOllama := mockOllamaServer(t, nil)
	defer mockOllama.Close()

	srv := NewServer(0)
	srv.WithAuth(NoAuthConfig())

	// The status object records what was CONFIGURED -- this is what
	// NewChatBackendStatus is handed in cmd/serve, before any substitution.
	status := NewChatBackendStatus(mockOllama.URL, "llama3.2:3b")
	status.Ready(mockOllama.URL, "llama3.2:3b")

	// The backend is what the next chat request will actually call, and it has
	// been retargeted at the installed model, exactly as logAvailableModels
	// does with SetModel.
	srv.mu.Lock()
	srv.chatBackendStatus = status
	srv.backend = backend.WrapOllamaClient(llm.NewClientWithConfig(&llm.ClientConfig{
		BaseURL:      mockOllama.URL,
		DefaultModel: "gemma4:e4b",
	}))
	srv.mu.Unlock()

	cb, ok := healthDoc(t, srv)["chat_backend"].(map[string]any)
	if !ok {
		t.Fatal("/health carries no chat_backend block")
	}

	if got := cb["model"]; got != "gemma4:e4b" {
		t.Errorf("chat_backend.model = %v, want the model IN USE (gemma4:e4b); publishing the "+
			"configured name is how /health reported ready for a model that answers 502", got)
	}
	if got := cb["model_requested"]; got != "llama3.2:3b" {
		t.Errorf("chat_backend.model_requested = %v, want llama3.2:3b; without it nothing in the "+
			"health document says a substitution happened", got)
	}
	detail, _ := cb["detail"].(string)
	if !strings.Contains(detail, "gemma4:e4b") || !strings.Contains(detail, "llama3.2:3b") {
		t.Errorf("chat_backend.detail = %q; it must name both models, because the user's next "+
			"action depends on knowing which one will fail", detail)
	}
}

// The ordinary case must be unchanged on the wire: no substitution, no field.
// A key that is always present forces every consumer to compare two names to
// learn that nothing happened.
func TestP32706NoSubstitutionPublishesNoRequestedModel(t *testing.T) {
	mockOllama := mockOllamaServer(t, nil)
	defer mockOllama.Close()

	srv := NewServer(0)
	srv.WithAuth(NoAuthConfig())

	status := NewChatBackendStatus(mockOllama.URL, "gemma4:e4b")
	status.Ready(mockOllama.URL, "gemma4:e4b")
	srv.mu.Lock()
	srv.chatBackendStatus = status
	srv.backend = backend.WrapOllamaClient(llm.NewClientWithConfig(&llm.ClientConfig{
		BaseURL:      mockOllama.URL,
		DefaultModel: "gemma4:e4b",
	}))
	srv.mu.Unlock()

	cb := healthDoc(t, srv)["chat_backend"].(map[string]any)
	if v, present := cb["model_requested"]; present {
		t.Errorf("model_requested = %v is published when nothing was substituted", v)
	}
	if got := cb["model"]; got != "gemma4:e4b" {
		t.Errorf("chat_backend.model = %v, want gemma4:e4b", got)
	}
}

// FINISH.md P3-2082, the cheap half. An operator has to be able to see a
// GROWING count of containers the sweep can never attribute, and the log line
// that carried it is suppressed by design while the number is steady.
//
// null rather than 0 when no sweep has completed: "nothing to clean up" and
// "nobody has looked" are different facts.
func TestP32082TheUnattributableCountIsNullUntilASweepHasRun(t *testing.T) {
	srv := NewServer(0)
	srv.WithAuth(NoAuthConfig())

	sb, ok := healthDoc(t, srv)["sandbox"].(map[string]any)
	if !ok {
		t.Fatal("/health carries no sandbox block")
	}
	v, present := sb["unattributable_containers"]
	if !present {
		t.Fatal("sandbox.unattributable_containers is missing entirely; an absent key cannot be " +
			"told apart from a backend that does not know the key exists (P0-352)")
	}
	if v != nil {
		t.Errorf("unattributable_containers = %v on a server that has never swept, want null", v)
	}
	if age, present := sb["last_sweep_age_seconds"]; !present || age != nil {
		t.Errorf("last_sweep_age_seconds = %v (present=%v), want an explicit null", age, present)
	}
}

func keysOfHealthDoc(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

// The populated case, which the /health test above cannot reach without a
// container engine. sweepCounts is where the decision lives; see its header
// for why it is a pure function.
func TestP32082ASweepThatFoundUnattributableContainersIsPublished(t *testing.T) {
	t.Parallel()

	// 41 is the measured number on the owner's box: every container stranded
	// before P0-2080's owner label, none of which can ever be attributed.
	unknown, age := sweepCounts(sandbox.SweepResult{Answered: true, Listed: 41, Unknown: 41},
		time.Now().Add(-90*time.Second), true)
	if unknown == nil {
		t.Fatal("a completed sweep published no count; the number an operator needs is " +
			"once again readable only from a log line the sweep suppresses while it is steady")
	}
	if *unknown != 41 {
		t.Errorf("unattributable_containers = %d, want 41", *unknown)
	}
	if age == nil {
		t.Fatal("no age was published; a count with no age is a claim, not a measurement")
	}
	if *age < 89 || *age > 120 {
		t.Errorf("last_sweep_age_seconds = %d, want about 90", *age)
	}

	// A sweep that never ran, and a sweep whose timestamp is zero, are both
	// the "nobody has looked" state and must not be reported as zero orphans.
	if u, a := sweepCounts(sandbox.SweepResult{}, time.Time{}, false); u != nil || a != nil {
		t.Errorf("a pool that never swept published (%v, %v), want (nil, nil)", u, a)
	}
	if u, a := sweepCounts(sandbox.SweepResult{Answered: true}, time.Time{}, true); u != nil || a != nil {
		t.Errorf("a sweep with no timestamp published (%v, %v), want (nil, nil)", u, a)
	}
}
