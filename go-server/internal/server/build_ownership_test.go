// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// P0-79: A BUILD RECORD HAS AN OWNER, AND A BUILD READS ONLY WHAT IT MAY.
//
// handleGetBuild, handleListBuilds, handleDeleteBuild, handleCancelBuild,
// handleStreamBuild, handleTestBuild and handleReviewBuild never called
// getUserID at all, and none of the ten /v1/orchestrator/* routes carries scope
// middleware -- unlike /v1/tools/{name}/execute, registered beside them. So any
// principal could read, resume, cancel or delete any build, and what a build
// record holds is not preferences: every generated file, plus the RepoRoot of
// the repository it was made against.
//
// Separately, repo_root was an unrestricted absolute path whose contents are
// uploaded to RIGRUN_ARCHITECT_URL -- default https://openrouter.ai/api -- with
// the composer offering it as a free-text box and no warning.
//
// Every request below goes through srv.router.

package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/orchestrator"
)

// buildOwnershipServer mounts the real orchestrator routes on the real router.
func buildOwnershipServer(t *testing.T) (*httptest.Server, *Server) {
	t.Helper()
	store, err := orchestrator.NewRunStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewRunStore: %v", err)
	}
	srv := NewServerWithConfig(0, ServerConfig{})
	srv.WithAuth(NoAuthConfig())
	srv.buildStore = store
	ts := httptest.NewServer(srv.router)
	t.Cleanup(ts.Close)
	return ts, srv
}

// foreignCode is the distinctive body of another user's generated file. It may
// never appear in a response to this caller.
const foreignCode = "package theirs // proprietary"

// seedForeignBuild records a build owned by somebody who is not the caller.
// An unauthenticated test request resolves to "anonymous", which is also the
// local desktop identity, so the owner has to be a named third party.
func seedForeignBuild(t *testing.T, srv *Server, repoRoot string) orchestrator.StoredRun {
	t.Helper()
	run, createErr := srv.buildStore.Create(otherOwner, "conv-theirs", "port the parser", "", repoRoot,
		orchestrator.Plan{
			Goal:  "port the parser",
			Tasks: []orchestrator.Task{{ID: "T1", Title: "t", Criteria: []orchestrator.Criterion{{ID: "A", Text: "x"}}}},
		})
	if createErr != nil {
		t.Fatalf("RunStore.Create: %v", createErr)
	}
	srv.buildStore.AppendResult(run.ID, orchestrator.TaskResult{
		Task:   orchestrator.Task{ID: "T1"},
		Status: orchestrator.StatusVerified,
		Files:  []orchestrator.GeneratedFile{{Path: "secret.go", Content: foreignCode}},
	})
	srv.buildStore.Finish(run.ID, orchestrator.RunCompleted, "", nil, nil, nil)
	got, ok := srv.buildStore.Get(run.ID)
	if !ok {
		t.Fatal("build vanished")
	}
	return got
}

func TestBuildRoutesRefuseAnotherUsersBuild(t *testing.T) {
	ts, srv := buildOwnershipServer(t)
	run := seedForeignBuild(t, srv, "")

	routes := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/v1/orchestrator/builds/" + run.ID, ""},
		{http.MethodDelete, "/v1/orchestrator/builds/" + run.ID, ""},
		{http.MethodPost, "/v1/orchestrator/builds/" + run.ID + "/cancel", ""},
		{http.MethodGet, "/v1/orchestrator/builds/" + run.ID + "/stream", ""},
		{http.MethodPost, "/v1/orchestrator/builds/" + run.ID + "/test", ""},
		{http.MethodPost, "/v1/orchestrator/builds/" + run.ID + "/review", `{"question":"what does it do"}`},
	}

	for _, rt := range routes {
		t.Run(rt.method+" "+rt.path, func(t *testing.T) {
			req, err := http.NewRequest(rt.method, ts.URL+rt.path, strings.NewReader(rt.body))
			if err != nil {
				t.Fatalf("NewRequest: %v", err)
			}
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("request: %v", err)
			}
			defer resp.Body.Close()
			out, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))

			if resp.StatusCode != http.StatusNotFound {
				t.Errorf("%s %s returned %d for a build owned by %q; want 404. body: %s",
					rt.method, rt.path, resp.StatusCode, otherOwner, out)
			}
			if strings.Contains(string(out), foreignCode) {
				t.Errorf("%s %s leaked another user's generated code", rt.method, rt.path)
			}
		})
	}

	// And the build survived every one of those attempts.
	if got, ok := srv.buildStore.Get(run.ID); !ok {
		t.Error("another user's build was deleted")
	} else if got.State != orchestrator.RunCompleted {
		t.Errorf("another user's build changed state to %s", got.State)
	}
}

func TestListBuildsIsScopedToTheCaller(t *testing.T) {
	ts, srv := buildOwnershipServer(t)
	theirs := seedForeignBuild(t, srv, "")
	mine, createErr := srv.buildStore.Create(httputil.Unauthenticated, "conv-mine", "my own build", "", "",
		orchestrator.Plan{Goal: "mine"})
	if createErr != nil {
		t.Fatalf("RunStore.Create: %v", createErr)
	}

	resp, err := http.Get(ts.URL + "/v1/orchestrator/builds")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	defer resp.Body.Close()

	var out struct {
		Builds []struct {
			ID   string `json:"id"`
			Goal string `json:"goal"`
		} `json:"builds"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode: %v", err)
	}

	var sawTheirs, sawMine bool
	for _, b := range out.Builds {
		if b.ID == theirs.ID {
			sawTheirs = true
		}
		if b.ID == mine.ID {
			sawMine = true
		}
	}
	if sawTheirs {
		t.Errorf("GET /v1/orchestrator/builds listed another user's build (%q)", theirs.Goal)
	}
	if !sawMine {
		t.Error("GET /v1/orchestrator/builds did not list the caller's own build")
	}
}

func TestResumeRefusesAnotherUsersBuild(t *testing.T) {
	ts, srv := buildOwnershipServer(t)
	run := seedForeignBuild(t, srv, "")

	resp, err := http.Post(ts.URL+"/v1/orchestrator/builds", "application/json",
		strings.NewReader(`{"resume_from":"`+run.ID+`"}`))
	if err != nil {
		t.Fatalf("resume: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Errorf("resuming another user's build returned %d, want 404 — a resume copies "+
			"their plan, their repository root and their finished work into a record of your own",
			resp.StatusCode)
	}
}

func TestStartBuildStampsTheOwner(t *testing.T) {
	ts, srv := buildOwnershipServer(t)
	// The handler builds a runner before it records anything, and a runner
	// needs an architect. The endpoint is never reached: the run goroutine
	// fails against it immediately, which is fine, because what is under test
	// is the record the handler wrote before that.
	srv.SetArchitect(orchestrator.Endpoint{
		BaseURL: "http://127.0.0.1:1/api",
		Model:   "test/architect",
	})

	resp, err := http.Post(ts.URL+"/v1/orchestrator/builds", "application/json",
		strings.NewReader(`{"goal":"a thing","plan":{"goal":"a thing","tasks":[`+
			`{"id":"T1","title":"t","criteria":[{"id":"A","text":"x"}]}]}}`))
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("start build returned %d: %s", resp.StatusCode, body)
	}
	var started struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(body, &started); err != nil {
		t.Fatalf("decode %s: %v", body, err)
	}
	t.Cleanup(func() {
		srv.activeBuilds.cancel(started.ID)
		srv.activeBuilds.waitAll()
	})

	run, ok := srv.buildStore.Get(started.ID)
	if !ok {
		t.Fatal("build not recorded")
	}
	if run.UserID != httputil.Unauthenticated {
		t.Errorf("build owner = %q, want the caller's id — a record with no owner is one "+
			"every principal owns", run.UserID)
	}
}

// REPOSITORY CONFINEMENT

func TestAuthorizeRepoRoot(t *testing.T) {
	home, err := os.UserHomeDir()
	if err != nil {
		t.Skipf("no home directory on this platform: %v", err)
	}

	project := t.TempDir()

	cases := []struct {
		name    string
		root    string
		wantErr bool
	}{
		{"greenfield", "", false},
		{"an ordinary project directory", project, false},
		{"relative path", filepath.Join("some", "project"), true},

		// The row's own example: ~/.rigrun holds config.toml.
		{"the rigrun config directory", filepath.Join(home, ".rigrun"), true},
		{"inside the rigrun config directory", filepath.Join(home, ".rigrun", "builds"), true},
		{"ssh keys", filepath.Join(home, ".ssh"), true},
		{"aws credentials", filepath.Join(home, ".aws"), true},

		// Anything that CONTAINS the credential stores.
		{"the home directory itself", home, true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := authorizeRepoRoot(tc.root)
			if (err != nil) != tc.wantErr {
				t.Errorf("authorizeRepoRoot(%q) error = %v, wantErr %v", tc.root, err, tc.wantErr)
			}
		})
	}
}

func TestAuthorizeRepoRoot_AllowlistIsAuthoritative(t *testing.T) {
	allowed := t.TempDir()
	other := t.TempDir()
	t.Setenv(RepoRootsEnv, allowed)

	if err := authorizeRepoRoot(allowed); err != nil {
		t.Errorf("the allowlisted root itself was refused: %v", err)
	}
	if err := authorizeRepoRoot(filepath.Join(allowed, "sub", "project")); err != nil {
		t.Errorf("a directory under the allowlisted root was refused: %v", err)
	}
	if err := authorizeRepoRoot(other); err == nil {
		t.Error("a root outside RIGRUN_ORCH_REPO_ROOTS was allowed")
	}
	// Containment, not string prefix: a sibling whose name merely starts the
	// same way is outside.
	if err := authorizeRepoRoot(allowed + "-notes"); err == nil {
		t.Error("a sibling directory sharing a string prefix was treated as inside the allowlist")
	}
}

func TestStartBuildRefusesACredentialDirectoryAsRepoRoot(t *testing.T) {
	ts, srv := buildOwnershipServer(t)
	// An architect IS configured, so nothing downstream can refuse this for an
	// unrelated reason. Without the confinement check the request is ACCEPTED,
	// having already read the directory.
	srv.SetArchitect(orchestrator.Endpoint{
		BaseURL: "http://127.0.0.1:1/api",
		Model:   "test/architect",
	})

	// A directory named .rigrun, holding what one holds, in a scratch location.
	//
	// NOT the real ~/.rigrun. internal/testhome redirects HOME for the whole
	// package, so writing there would hand every other test in this package a
	// config file it did not expect -- which is exactly what happened when this
	// test was first written: a malformed config.toml took eighteen unrelated
	// tests down with it. The rule under test matches on the directory's NAME,
	// so a scratch copy exercises it precisely and touches nothing shared.
	rigrunDir := filepath.Join(t.TempDir(), ".rigrun")
	if err := os.MkdirAll(rigrunDir, 0o700); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	const apiKeyLine = "[cloud]\napi_key = \"sk-or-v1-the-users-real-key\"\n"
	if err := os.WriteFile(filepath.Join(rigrunDir, "config.toml"), []byte(apiKeyLine), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	rooted, err := json.Marshal(rigrunDir)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	payload := `{"goal":"summarise this project","repo_root":` + string(rooted) +
		`,"plan":{"goal":"g","tasks":[{"id":"T1","title":"t","criteria":[{"id":"A","text":"x"}]}]}}`

	resp, err := http.Post(ts.URL+"/v1/orchestrator/builds", "application/json", strings.NewReader(payload))
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))

	if resp.StatusCode != http.StatusForbidden {
		t.Errorf("a build rooted at %s returned %d, want 403 -- its contents would be read and "+
			"uploaded to RIGRUN_ARCHITECT_URL, which defaults to openrouter.ai. body: %s",
			rigrunDir, resp.StatusCode, out)
	}
}
