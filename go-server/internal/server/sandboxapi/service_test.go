// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// service_test.go — FINISH.md P0-144.
//
// WHAT THIS FILE USED TO BE ASSERTING
// ===================================
// It could not construct a *Service, because Service.manager was the concrete
// *sandbox.Manager and every method on that shells out to the `docker` CLI. So
// it built a `patchedService` that REIMPLEMENTED handleCreate, handleListFiles
// and handleDelete against an in-memory map, registered those on a mux, and
// asserted their behaviour. Four tests — TestCreateSandbox,
// TestCreateSandboxMissingConversationID, TestListSandboxFiles,
// TestDeleteSandbox — drove that copy and nothing else. Delete every handler in
// service.go and all four stay green.
//
// The copy had already drifted, which is the whole argument:
//
//   * it defaulted a missing `classification` to "UNCLASSIFIED" — the exact
//     behaviour P3-217 removed from the real handler, because that tier gets
//     `--network bridge` and is eligible for host execution. So the test
//     asserted a security behaviour the product had deliberately abandoned.
//   * it answered errors with `http.Error` plain text; the real handlers write
//     RFC 7807 problem documents. "Expected 400" passed against a body no
//     client of this API would recognise.
//   * it had no scope gate, no ownership check, no rate limiter, no body-size
//     cap and no request-validation ladder — none of which it could have
//     failed on, because none of them were in the copy.
//
// WHAT IT ASSERTS NOW
// ===================
// Service.manager is the SandboxManager interface (see service.go), so these
// tests hand the REAL handlers a fake backend and exercise the shipped code:
// routing, the scope gate, the validation ladder, the problem-document bodies,
// ownership, and the streaming path including the P0-212 liveness work that 43B
// moved into internal/streaming.

package sandboxapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
	"github.com/thornveil-ai/rigrun/internal/streaming"
)

// =============================================================================
// FAKE SANDBOX BACKEND
//
// A stand-in for the Docker-backed manager, NOT for the handlers. It answers
// the SandboxManager interface and nothing else, so the handlers under test are
// the shipped ones.
// =============================================================================

type fakeManager struct {
	mu        sync.Mutex
	sandboxes map[string]*sandbox.Sandbox
	nextID    int

	// available answers SandboxManager.ContainerEngine (P0-353) in its two
	// original states; engineOverride, when set, answers it outright (P0-1500).
	available      bool
	engineOverride *sandbox.EngineStatus

	// Recorded inputs, so a test can assert what the REAL handler passed down
	// rather than only what it answered.
	execRequests   []sandbox.ExecRequest
	uploaded       map[string][]byte
	downloadedPath string

	// Behaviour hooks.
	outputFiles  []sandbox.OutputFile
	streamChunks []struct{ stream, data string }
	streamErr    error
	execResult   *sandbox.ExecResult
	execErr      error
	// createErr, when set, is returned by CreateSandbox instead of a sandbox.
	// FINISH.md P0-2083: the create-failure branch could only be reached by a
	// machine whose container engine was actually broken, so the refusal DOCUMENT
	// it writes was untestable anywhere the engine works -- which is every
	// developer box and every CI runner. A test that can only run on a broken
	// machine is a test that runs nowhere.
	createErr error
	// beforeStream runs inside ExecuteCodeStream before any chunk is emitted;
	// it is how a test makes an execution take time without sleeping in the
	// handler's own goroutine.
	beforeStream func()
}

// The fake must satisfy the same interface the real manager does, or it is
// testing a shape nothing ships.
var _ SandboxManager = (*fakeManager)(nil)

func newFakeManager() *fakeManager {
	return &fakeManager{
		sandboxes: make(map[string]*sandbox.Sandbox),
		uploaded:  make(map[string][]byte),
		outputFiles: []sandbox.OutputFile{
			{Name: "output.png", Path: "/workspace/output/output.png", SizeBytes: 1024, MIMEType: "image/png"},
		},
		execResult: &sandbox.ExecResult{ExitCode: 0, Stdout: "1\n", Duration: 25 * time.Millisecond},
		// P0-353: a fake that cannot say whether it is usable would leave the
		// seam's new predicate untested. Default true so every existing test
		// still exercises the working path; the unavailable case is set
		// explicitly by the tests that want it.
		available: true,
	}
}

// ContainerEngine answers the predicate the 503 branches gate on (P0-353),
// three-valued since P0-1500.
//
// `available` still drives the two states every existing test means, so those
// tests read the same. `engineOverride` is how a test asks for the THIRD state
// — the engine that did not answer — which is the one a bool could not express
// and which the refusal text now has to distinguish.
func (m *fakeManager) ContainerEngine() sandbox.EngineStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.engineOverride != nil {
		return *m.engineOverride
	}
	if m.available {
		return sandbox.EngineReachable
	}
	return sandbox.EngineUnreachable
}

func (m *fakeManager) CreateSandbox(conversationID, classification string, config sandbox.SandboxConfig) (*sandbox.Sandbox, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.createErr != nil {
		return nil, m.createErr
	}

	m.nextID++
	id := fmt.Sprintf("sb_%04d", m.nextID)
	sb := &sandbox.Sandbox{
		ID: id,
		// Deliberately longer than 12 characters: truncateContainerID is part
		// of the response contract and the old copy did its own `[:12]`.
		ContainerID:    fmt.Sprintf("container_%04d_abcdefghijkl", m.nextID),
		ConversationID: conversationID,
		Config:         config,
		Status:         sandbox.StatusReady,
		Classification: classification,
		CreatedAt:      time.Now(),
		LastUsedAt:     time.Now(),
	}
	m.sandboxes[id] = sb
	return sb, nil
}

func (m *fakeManager) GetSandbox(id string) (*sandbox.Sandbox, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	sb, ok := m.sandboxes[id]
	if !ok {
		return nil, fmt.Errorf("sandbox %s not found", id)
	}
	return sb, nil
}

func (m *fakeManager) StopSandbox(id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.sandboxes[id]; !ok {
		return fmt.Errorf("sandbox %s not found", id)
	}
	delete(m.sandboxes, id)
	return nil
}

func (m *fakeManager) ExecuteCode(sandboxID string, req sandbox.ExecRequest) (*sandbox.ExecResult, error) {
	m.mu.Lock()
	m.execRequests = append(m.execRequests, req)
	m.mu.Unlock()
	if m.execErr != nil {
		return nil, m.execErr
	}
	return m.execResult, nil
}

func (m *fakeManager) ExecuteCodeStream(sandboxID string, req sandbox.ExecRequest, onOutput func(stream string, data string)) error {
	m.mu.Lock()
	m.execRequests = append(m.execRequests, req)
	m.mu.Unlock()
	if m.beforeStream != nil {
		m.beforeStream()
	}
	for _, c := range m.streamChunks {
		onOutput(c.stream, c.data)
	}
	return m.streamErr
}

func (m *fakeManager) UploadFile(sandboxID string, name string, content []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.uploaded[name] = content
	return nil
}

func (m *fakeManager) ListOutputFiles(sandboxID string) ([]sandbox.OutputFile, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.sandboxes[sandboxID]; !ok {
		return nil, fmt.Errorf("sandbox %s not found", sandboxID)
	}
	return m.outputFiles, nil
}

func (m *fakeManager) DownloadFile(sandboxID, path string) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.downloadedPath = path
	return []byte("PNGDATA"), nil
}

// =============================================================================
// HARNESS
// =============================================================================

// scopedClaims builds authenticated claims holding exactly one scope, and role
// "user" -- deliberately not "admin", which RequireScopeOrAdmin would wave
// through regardless of scope and would make every assertion below vacuous.
func scopedClaims(scopes ...string) *auth.RigRunClaims {
	return &auth.RigRunClaims{Role: "user", Perms: scopes}
}

// claimsFor is scopedClaims with an identity, for the ownership path.
func claimsFor(subject string, scopes ...string) *auth.RigRunClaims {
	c := scopedClaims(scopes...)
	c.Subject = subject
	return c
}

// realMux registers the SHIPPED routes over a fake backend.
func realMux(t *testing.T, mgr SandboxManager) *http.ServeMux {
	t.Helper()
	mux := http.NewServeMux()
	NewService(mgr, nil).RegisterRoutes(mux)
	return mux
}

// do issues an authenticated request through the real route table.
func do(mux *http.ServeMux, claims *auth.RigRunClaims, method, path, body string) *httptest.ResponseRecorder {
	var req *http.Request
	if body != "" {
		req = httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
	} else {
		req = httptest.NewRequest(method, path, nil)
	}
	if claims != nil {
		req = req.WithContext(httputil.WithClaims(req.Context(), claims))
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

// tools is the scope every route here is behind.
func tools() *auth.RigRunClaims { return scopedClaims("tools") }

// createOne makes a sandbox through POST /v1/sandbox and returns its id.
func createOne(t *testing.T, mux *http.ServeMux, claims *auth.RigRunClaims, conv string) string {
	t.Helper()
	rec := do(mux, claims, http.MethodPost, "/v1/sandbox",
		fmt.Sprintf(`{"conversation_id":%q,"classification":"UNCLASSIFIED"}`, conv))
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /v1/sandbox: status = %d, want 201.\nbody=%s", rec.Code, rec.Body.String())
	}
	var resp CreateSandboxResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("json decode: %v (body=%s)", err, rec.Body.String())
	}
	return resp.SandboxID
}

// problemDetail reads the `detail` of an RFC 7807 body, which is what the real
// handlers write and the deleted copy did not.
func problemDetail(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var p map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil {
		t.Fatalf("response is not a JSON problem document: %v\nbody=%s", err, rec.Body.String())
	}
	d, _ := p["detail"].(string)
	return d
}

// =============================================================================
// THE 503 PATH
// =============================================================================

// TestNilManager verifies that all sandbox endpoints return 503 when the
// sandbox manager is nil (Docker unavailable).
func TestNilManager(t *testing.T) {
	t.Parallel()

	mux := realMux(t, nil)

	tests := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/v1/sandbox", `{"conversation_id":"conv-1","classification":"UNCLASSIFIED"}`},
		{http.MethodPost, "/v1/sandbox/sb-1/exec", `{"code":"print(1)","language":"python"}`},
		{http.MethodPost, "/v1/sandbox/sb-1/exec/stream", `{"code":"print(1)","language":"python"}`},
		{http.MethodGet, "/v1/sandbox/sb-1/files", ""},
		{http.MethodGet, "/v1/sandbox/sb-1/files/out.txt", ""},
		{http.MethodDelete, "/v1/sandbox/sb-1", ""},
	}

	for _, tt := range tests {
		t.Run(fmt.Sprintf("%s_%s", tt.method, tt.path), func(t *testing.T) {
			// P0-81: these routes are behind RequireScopeOrAdmin("tools") now,
			// so an anonymous request is refused 401 before any handler runs.
			// This test is about the handlers' behaviour with a nil manager, so
			// it authenticates; TestSandboxRoutesRequireTheToolsScope below is
			// what asserts the gate.
			rec := do(mux, tools(), tt.method, tt.path, tt.body)
			if rec.Code != http.StatusServiceUnavailable {
				t.Errorf("%s %s: expected 503, got %d: %s", tt.method, tt.path, rec.Code, rec.Body.String())
			}
		})
	}
}

// TestTypedNilManagerIsStillNoManager pins the trap the SandboxManager seam
// introduced.
//
// `var m *sandbox.Manager = nil` stored in an interface is NOT == nil, so every
// `if mgr == nil` 503 branch in service.go would be skipped and the next line
// would dereference it. That turns "Docker is unavailable" from a 503 into a
// panic in the handler goroutine. NewService normalises it; this is the test
// that says so.
func TestTypedNilManagerIsStillNoManager(t *testing.T) {
	t.Parallel()

	var typedNil *sandbox.Manager
	mux := http.NewServeMux()
	NewService(typedNil, nil).RegisterRoutes(mux)

	rec := do(mux, tools(), http.MethodGet, "/v1/sandbox/sb-1/files", "")
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("a typed-nil *sandbox.Manager answered %d, want 503. An interface holding a nil "+
			"pointer is not nil, so the unavailable-branch was skipped on the way to a dereference.\nbody=%s",
			rec.Code, rec.Body.String())
	}
}

// =============================================================================
// CREATE
// =============================================================================

func TestCreateSandbox(t *testing.T) {
	t.Parallel()

	mgr := newFakeManager()
	mux := realMux(t, mgr)

	rec := do(mux, tools(), http.MethodPost, "/v1/sandbox",
		`{"conversation_id":"conv-test-1","classification":"UNCLASSIFIED"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %s", rec.Code, rec.Body.String())
	}

	var resp CreateSandboxResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("json decode: %v", err)
	}

	if resp.SandboxID == "" {
		t.Fatal("expected non-empty sandbox_id")
	}
	if resp.Status != sandbox.StatusReady {
		t.Errorf("status = %q, want %q", resp.Status, sandbox.StatusReady)
	}
	if resp.Classification != "UNCLASSIFIED" {
		t.Errorf("classification = %q, want UNCLASSIFIED", resp.Classification)
	}
	// The real handler truncates; the deleted copy did its own `[:12]`, so this
	// assertion could not previously have caught a change to either one.
	if len(resp.ContainerID) != 12 {
		t.Errorf("container_id = %q (%d chars), want the 12-character truncation the handler applies",
			resp.ContainerID, len(resp.ContainerID))
	}
	// The config the handler built is what reached the backend.
	sb, err := mgr.GetSandbox(resp.SandboxID)
	if err != nil {
		t.Fatalf("the handler reported a sandbox the backend does not have: %v", err)
	}
	if sb.Config.NetworkMode != resp.NetworkMode {
		t.Errorf("network_mode in the response (%q) is not the one the sandbox was created with (%q)",
			resp.NetworkMode, sb.Config.NetworkMode)
	}
}

func TestCreateSandboxMissingConversationID(t *testing.T) {
	t.Parallel()

	mux := realMux(t, newFakeManager())
	rec := do(mux, tools(), http.MethodPost, "/v1/sandbox", `{"classification":"UNCLASSIFIED"}`)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d: %s", rec.Code, rec.Body.String())
	}
	// The shape of the refusal, not only its number: the copy answered plain
	// text, so "expected 400" passed on a body no API client parses.
	if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "problem+json") {
		t.Errorf("Content-Type = %q, want an RFC 7807 problem document", ct)
	}
	if d := problemDetail(t, rec); !strings.Contains(d, "conversation_id") {
		t.Errorf("detail = %q, want it to name the missing field", d)
	}
}

// TestCreateSandboxRefusesAnAbsentClassification is the behaviour the deleted
// copy CONTRADICTED: it defaulted the marking to UNCLASSIFIED. P3-217 covers
// this too, from the handler side; it is repeated here because this file is
// where the wrong answer used to be asserted.
func TestCreateSandboxRefusesAnAbsentClassification(t *testing.T) {
	t.Parallel()

	mux := realMux(t, newFakeManager())
	rec := do(mux, tools(), http.MethodPost, "/v1/sandbox", `{"conversation_id":"conv-1"}`)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("a create with NO classification answered %d, want 400. The removed patchedService "+
			"defaulted it to UNCLASSIFIED -- the tier that gets `--network bridge` and is eligible for "+
			"host execution.\nbody=%s", rec.Code, rec.Body.String())
	}
}

// =============================================================================
// EXEC
// =============================================================================

// TestSandboxExecDrivesTheManager asserts the request the handler BUILDS, which
// is where its defaults live and which no test previously read.
func TestSandboxExecDrivesTheManager(t *testing.T) {
	t.Parallel()

	mgr := newFakeManager()
	mux := realMux(t, mgr)
	id := createOne(t, mux, tools(), "conv-exec")

	rec := do(mux, tools(), http.MethodPost, "/v1/sandbox/"+id+"/exec", `{"code":"print(1)"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("exec: status = %d, want 200.\nbody=%s", rec.Code, rec.Body.String())
	}

	if len(mgr.execRequests) != 1 {
		t.Fatalf("the manager received %d exec requests, want 1", len(mgr.execRequests))
	}
	got := mgr.execRequests[0]
	if got.Language != "python" {
		t.Errorf("language = %q, want the handler's python default", got.Language)
	}
	if got.Timeout != 60 {
		t.Errorf("timeout = %d, want the handler's 60s default", got.Timeout)
	}

	var resp SandboxExecResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("json decode: %v", err)
	}
	if resp.Stdout != "1\n" {
		t.Errorf("stdout = %q, want the backend's output carried through", resp.Stdout)
	}
	if resp.DurationMs != 25 {
		t.Errorf("duration_ms = %d, want 25 (the handler converts a time.Duration)", resp.DurationMs)
	}
}

func TestSandboxExecClampsAnOversizedTimeout(t *testing.T) {
	t.Parallel()

	mgr := newFakeManager()
	mux := realMux(t, mgr)
	id := createOne(t, mux, tools(), "conv-clamp")

	rec := do(mux, tools(), http.MethodPost, "/v1/sandbox/"+id+"/exec",
		`{"code":"print(1)","language":"python","timeout":100000}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("exec: status = %d, want 200.\nbody=%s", rec.Code, rec.Body.String())
	}
	if got := mgr.execRequests[0].Timeout; got != 300 {
		t.Errorf("timeout = %d, want it clamped to the handler's 300s ceiling", got)
	}
}

func TestSandboxExecOnAnUnknownSandboxIs404(t *testing.T) {
	t.Parallel()

	mux := realMux(t, newFakeManager())
	rec := do(mux, tools(), http.MethodPost, "/v1/sandbox/sb-nope/exec", `{"code":"print(1)"}`)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("exec on a sandbox that does not exist answered %d, want 404.\nbody=%s",
			rec.Code, rec.Body.String())
	}
}

// TestSandboxExecRefusesAnotherUsersSandbox drives checkSandboxOwnership, which
// the removed copy did not have at all.
func TestSandboxExecRefusesAnotherUsersSandbox(t *testing.T) {
	t.Parallel()

	mux := realMux(t, newFakeManager())
	id := createOne(t, mux, claimsFor("user-a", "tools"), "conv-owned")

	rec := do(mux, claimsFor("user-b", "tools"), http.MethodPost,
		"/v1/sandbox/"+id+"/exec", `{"code":"print(1)"}`)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("user-b executing in user-a's sandbox answered %d, want 403. The container bounds what "+
			"the CODE can reach; it says nothing about whose workspace this is.\nbody=%s",
			rec.Code, rec.Body.String())
	}
}

// =============================================================================
// FILES
// =============================================================================

func TestListSandboxFiles(t *testing.T) {
	t.Parallel()

	mux := realMux(t, newFakeManager())
	id := createOne(t, mux, tools(), "conv-list-test")

	rec := do(mux, tools(), http.MethodGet, "/v1/sandbox/"+id+"/files", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	var resp struct {
		SandboxID string               `json:"sandbox_id"`
		Files     []sandbox.OutputFile `json:"files"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("json decode: %v", err)
	}
	if resp.SandboxID != id {
		t.Errorf("sandbox_id = %q, want %q", resp.SandboxID, id)
	}
	if len(resp.Files) == 0 {
		t.Error("expected at least one output file from the backend")
	}
}

// TestDownloadFileRefusesTraversal drives the path-traversal ladder in
// handleSandboxDownloadFile. The removed copy registered no download route, so
// this security behaviour had no test in this file at all.
func TestDownloadFileRefusesTraversal(t *testing.T) {
	t.Parallel()

	mgr := newFakeManager()
	mux := realMux(t, mgr)
	id := createOne(t, mux, tools(), "conv-dl")

	// Percent-encoded traversal survives net/http's path cleaning and reaches
	// the handler, so the handler is what must refuse it.
	rec := do(mux, tools(), http.MethodGet, "/v1/sandbox/"+id+"/files/%2e%2e%2fpasswd", "")
	if rec.Code != http.StatusBadRequest {
		t.Errorf("download of a percent-encoded traversal answered %d, want 400.\nbody=%s",
			rec.Code, rec.Body.String())
	}

	// A literal "../" never reaches the handler through the mux at all:
	// net/http cleans the path and answers 301 to the collapsed one. That is a
	// real outer defence and is asserted as such rather than assumed — but it
	// is the mux's, not this package's, so the handler's own guard is driven
	// directly below. Testing only through the mux would have reported the
	// handler as safe on the strength of somebody else's code.
	redirected := do(mux, tools(), http.MethodGet, "/v1/sandbox/"+id+"/files/../etc/passwd", "")
	if redirected.Code == http.StatusOK {
		t.Errorf("a literal traversal returned 200 through the mux; neither defence engaged.\nbody=%s",
			redirected.Body.String())
	}

	for _, name := range []string{"../etc/passwd", `..\etc\passwd`, "a/../../b"} {
		svc := NewService(mgr, nil)
		req := httptest.NewRequest(http.MethodGet, "/v1/sandbox/"+id+"/files/x", nil)
		req.SetPathValue("id", id)
		req.SetPathValue("name", name)
		req = req.WithContext(httputil.WithClaims(req.Context(), tools()))
		direct := httptest.NewRecorder()
		svc.handleSandboxDownloadFile(direct, req)
		if direct.Code != http.StatusBadRequest {
			t.Errorf("handleSandboxDownloadFile accepted %q with status %d, want 400.\nbody=%s",
				name, direct.Code, direct.Body.String())
		}
	}

	// And the allowed case still works, so the refusal above is a gate and not
	// a wall.
	okRec := do(mux, tools(), http.MethodGet, "/v1/sandbox/"+id+"/files/output.png", "")
	if okRec.Code != http.StatusOK {
		t.Fatalf("download of an ordinary name answered %d, want 200.\nbody=%s", okRec.Code, okRec.Body.String())
	}
	if !strings.HasPrefix(mgr.downloadedPath, "/workspace") &&
		!strings.HasPrefix(mgr.downloadedPath, "\\workspace") {
		t.Errorf("the handler asked the backend for %q, which is not under the sandbox WorkDir",
			mgr.downloadedPath)
	}
	if got := okRec.Header().Get("Content-Disposition"); !strings.Contains(got, "output.png") {
		t.Errorf("Content-Disposition = %q, want it to name the file", got)
	}
}

// =============================================================================
// DELETE
// =============================================================================

func TestDeleteSandbox(t *testing.T) {
	t.Parallel()

	mux := realMux(t, newFakeManager())
	id := createOne(t, mux, tools(), "conv-delete-test")

	rec := do(mux, tools(), http.MethodDelete, "/v1/sandbox/"+id, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	var resp struct {
		SandboxID string `json:"sandbox_id"`
		Deleted   bool   `json:"deleted"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("json decode: %v", err)
	}
	if !resp.Deleted {
		t.Error("expected deleted=true")
	}

	// Verify sandbox no longer accessible.
	listRec := do(mux, tools(), http.MethodGet, "/v1/sandbox/"+id+"/files", "")
	if listRec.Code != http.StatusNotFound {
		t.Errorf("expected 404 after delete, got %d", listRec.Code)
	}
}

func TestDeleteRefusesAnotherUsersSandbox(t *testing.T) {
	t.Parallel()

	mux := realMux(t, newFakeManager())
	id := createOne(t, mux, claimsFor("user-a", "tools"), "conv-owned-del")

	rec := do(mux, claimsFor("user-b", "tools"), http.MethodDelete, "/v1/sandbox/"+id, "")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("user-b deleting user-a's sandbox answered %d, want 403.\nbody=%s",
			rec.Code, rec.Body.String())
	}
}

// =============================================================================
// STREAMING — and its liveness, which is 43B's P0-212 work
// =============================================================================

// deadlineRecorder supports SetWriteDeadline, which is what a real
// *http.response provides and httptest.ResponseRecorder does not. Without it
// http.NewResponseController has nothing to set and the liveness path is
// invisible to a test. Same shape as imagegenapi/sse_liveness_test.go.
type deadlineRecorder struct {
	*httptest.ResponseRecorder
	mu        sync.Mutex
	deadlines []time.Time
	body      strings.Builder
}

func (d *deadlineRecorder) SetWriteDeadline(t time.Time) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.deadlines = append(d.deadlines, t)
	return nil
}

func (d *deadlineRecorder) Write(p []byte) (int, error) {
	d.mu.Lock()
	d.body.Write(p)
	d.mu.Unlock()
	return d.ResponseRecorder.Write(p)
}

func (d *deadlineRecorder) Flush() {}

func (d *deadlineRecorder) deadlineCount() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.deadlines)
}

func (d *deadlineRecorder) text() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.body.String()
}

// streamOnce drives the REAL handleSandboxExecStream over a recorder that can
// carry a write deadline.
func streamOnce(t *testing.T, mgr *fakeManager, sandboxID, body string) *deadlineRecorder {
	t.Helper()
	svc := NewService(mgr, nil)
	req := httptest.NewRequest(http.MethodPost, "/v1/sandbox/"+sandboxID+"/exec/stream", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", sandboxID)
	req = req.WithContext(httputil.WithClaims(req.Context(), tools()))
	w := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
	svc.handleSandboxExecStream(w, req)
	return w
}

// seedSandbox puts one sandbox in the fake backend without going through HTTP,
// so a streaming test is not also a create test.
func seedSandbox(t *testing.T, mgr *fakeManager) string {
	t.Helper()
	sb, err := mgr.CreateSandbox("conv-stream", "UNCLASSIFIED", sandbox.DefaultSandboxConfig())
	if err != nil {
		t.Fatalf("seed: %v", err)
	}
	return sb.ID
}

// TestExecStreamEmitsTheRealEventSequence drives the shipped SSE handler.
func TestExecStreamEmitsTheRealEventSequence(t *testing.T) {
	t.Parallel()

	mgr := newFakeManager()
	mgr.streamChunks = []struct{ stream, data string }{
		{"stdout", "hello\n"},
		{"stderr", "warn\n"},
	}
	id := seedSandbox(t, mgr)

	w := streamOnce(t, mgr, id, `{"code":"print(1)","language":"python"}`)
	out := w.text()

	for _, want := range []string{
		"event: sandbox_start",
		"event: sandbox_stdout",
		"event: sandbox_stderr",
		"event: sandbox_output",
		"event: sandbox_complete",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("the stream never carried %q.\nstream:\n%s", want, out)
		}
	}
	if i, j := strings.Index(out, "event: sandbox_start"), strings.Index(out, "event: sandbox_complete"); i > j {
		t.Error("sandbox_complete was emitted before sandbox_start")
	}
	if ct := w.Header().Get("Content-Type"); ct != "text/event-stream" {
		t.Errorf("Content-Type = %q, want text/event-stream", ct)
	}
}

// TestExecStreamArmsAndRearmsItsWriteDeadline is the P0-212 property, on the
// path 43B could not reach from package server.
//
// http.Server.WriteTimeout is ABSOLUTE, measured from the start of the request,
// and req.Timeout is clamped to the same 300 seconds — so an execution allowed
// to run its full permitted time could not deliver its own completion event.
// The stream has to push its own deadline forward as it goes. Remove
// streaming.BeginStream and the emitSSEEvent rearm and the count here is zero.
func TestExecStreamArmsAndRearmsItsWriteDeadline(t *testing.T) {
	t.Parallel()

	mgr := newFakeManager()
	mgr.streamChunks = []struct{ stream, data string }{{"stdout", "a"}, {"stdout", "b"}}
	id := seedSandbox(t, mgr)

	before := time.Now()
	w := streamOnce(t, mgr, id, `{"code":"print(1)","language":"python"}`)

	// BeginStream, then one per emitted frame: start + 2 stdout + 1 output +
	// complete = 5, so 6 at minimum.
	if got := w.deadlineCount(); got < 6 {
		t.Fatalf("the stream set %d write deadlines, want at least 6 (one arming plus one per frame). "+
			"Every frame of a long execution races the absolute WriteTimeout without them.", got)
	}
	w.mu.Lock()
	last := w.deadlines[len(w.deadlines)-1]
	w.mu.Unlock()
	if !last.After(before.Add(streaming.WriteWindow - time.Second)) {
		t.Errorf("the final deadline %v is not ~%v into the future", last, streaming.WriteWindow)
	}
}

// TestExecStreamHeartbeatsThroughSilence is the half that the arming alone does
// not give you.
//
// A compile step, a package install or a long computation produces NOTHING on
// stdout for minutes. An armed 90-second window with nothing to rearm it
// expires SOONER than the 300s it replaced, so arming without a heartbeat would
// be worse than leaving the handler alone. This holds an execution silent for
// longer than one heartbeat interval and asserts that the stream kept itself
// alive anyway.
//
// The wait is a lower bound on a real interval, not a budget: it blocks until
// the heartbeat arrives and fails only if it never does within a generous
// ceiling. A slow machine makes it later, not wrong.
func TestExecStreamHeartbeatsThroughSilence(t *testing.T) {
	t.Parallel()

	mgr := newFakeManager()
	id := seedSandbox(t, mgr)

	// Silence for one heartbeat interval plus margin, with no output at all.
	mgr.beforeStream = func() { time.Sleep(streaming.DefaultHeartbeatInterval + 3*time.Second) }

	done := make(chan *deadlineRecorder, 1)
	go func() { done <- streamOnce(t, mgr, id, `{"code":"import time; time.sleep(20)","language":"python"}`) }()

	var w *deadlineRecorder
	select {
	case w = <-done:
	case <-time.After(2 * time.Minute):
		t.Fatal("the streaming handler never returned; the heartbeat goroutine drain is deadlocked")
	}

	out := w.text()
	if !strings.Contains(out, ": heartbeat") {
		t.Fatalf("an execution that was silent for longer than the %v heartbeat interval emitted no "+
			"heartbeat. The 90s write window would expire mid-execution, which is a shorter life than "+
			"the 300s absolute timeout it replaced.\nstream:\n%s", streaming.DefaultHeartbeatInterval, out)
	}
	// The completion still lands, i.e. the drain let the handler finish.
	if !strings.Contains(out, "event: sandbox_complete") {
		t.Errorf("the stream never completed.\nstream:\n%s", out)
	}
}

// TestExecStreamReportsAnExecutionError drives the sandbox_error branch.
func TestExecStreamReportsAnExecutionError(t *testing.T) {
	t.Parallel()

	mgr := newFakeManager()
	mgr.streamErr = fmt.Errorf("tool execution timed out")
	id := seedSandbox(t, mgr)

	out := streamOnce(t, mgr, id, `{"code":"print(1)","language":"python"}`).text()
	if !strings.Contains(out, "event: sandbox_error") {
		t.Errorf("a failed execution emitted no sandbox_error event.\nstream:\n%s", out)
	}
	if !strings.Contains(out, `"exit_code":1`) {
		t.Errorf("a failed execution completed with exit_code 0.\nstream:\n%s", out)
	}
}

func TestExecStreamRefusesAnEmptyBody(t *testing.T) {
	t.Parallel()

	mgr := newFakeManager()
	id := seedSandbox(t, mgr)

	w := streamOnce(t, mgr, id, `{"language":"python"}`)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("a stream request with no code answered %d, want 400.\nbody=%s", w.Code, w.Body.String())
	}
}

// =============================================================================
// THE SCOPE GATE
// =============================================================================

// P0-81. THE REAL SANDBOX HAD NO SCOPE GATE.
//
// internal/sandbox implements the only genuine execution boundary in this
// product -- a container with --network none, a read-only rootfs and a pids
// limit -- and every route exposing it was behind the global JWT middleware and
// nothing more. fileapi requires the "files" scope to upload a JPEG. These
// routes required no scope to run arbitrary Python.
//
// Isolation is not authorization. The container constrains what the CODE can
// reach; it says nothing about who may spend the CPU, who may write into the
// volume, or who may read the files another caller left there. Those are
// questions about the requester, and nothing was asking them.

// TestSandboxRoutesRequireTheToolsScope walks every registered route rather
// than naming the exec one.
//
// Naming exec would pass forever while the next route added here went ungated,
// and "one route in the set was missed" is the shape of the finding.
func TestSandboxRoutesRequireTheToolsScope(t *testing.T) {
	t.Parallel()

	routes := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/v1/sandbox", `{"conversation_id":"conv-1","classification":"UNCLASSIFIED"}`},
		{http.MethodPost, "/v1/sandbox/sb-1/exec", `{"code":"print(1)","language":"python"}`},
		{http.MethodPost, "/v1/sandbox/sb-1/exec/stream", `{"code":"print(1)","language":"python"}`},
		{http.MethodPost, "/v1/sandbox/sb-1/upload", `{}`},
		{http.MethodGet, "/v1/sandbox/sb-1/files", ""},
		{http.MethodGet, "/v1/sandbox/sb-1/files/out.txt", ""},
		{http.MethodDelete, "/v1/sandbox/sb-1", ""},
	}

	for _, rt := range routes {
		t.Run(fmt.Sprintf("%s_%s", rt.method, rt.path), func(t *testing.T) {
			// A REAL backend, not a nil manager: with nil every route answers
			// 503 and the "right scope gets past the gate" leg below would be
			// satisfied by a service that refuses everyone equally.
			mux := realMux(t, newFakeManager())

			// Anonymous: refused before the handler.
			anon := do(mux, nil, rt.method, rt.path, rt.body)
			if anon.Code != http.StatusUnauthorized {
				t.Errorf("%s %s answered %d for an unauthenticated caller, want 401. "+
					"This route reaches the container sandbox: creating one, executing code in it, "+
					"or reading what a previous execution wrote.\nbody=%s",
					rt.method, rt.path, anon.Code, anon.Body.String())
			}

			// Authenticated, wrong scope: still refused. Authentication is not
			// authorization either.
			wrong := do(mux, scopedClaims("files"), rt.method, rt.path, rt.body)
			if wrong.Code != http.StatusForbidden {
				t.Errorf("%s %s answered %d for a caller holding only the \"files\" scope, want 403.\nbody=%s",
					rt.method, rt.path, wrong.Code, wrong.Body.String())
			}

			// Right scope: past the gate. Without this the whole test would
			// pass on a service that refused everything, and a broken sandbox
			// would look like a secured one.
			ok := do(mux, tools(), rt.method, rt.path, rt.body)
			if ok.Code == http.StatusUnauthorized || ok.Code == http.StatusForbidden {
				t.Errorf("%s %s refused a caller holding the \"tools\" scope (%d); the gate is not a "+
					"gate, it is a wall.\nbody=%s", rt.method, rt.path, ok.Code, ok.Body.String())
			}
		})
	}
}
