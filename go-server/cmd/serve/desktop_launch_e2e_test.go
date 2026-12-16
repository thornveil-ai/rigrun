// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-112 — the desktop's launch, end to end, against the real binary.
//
// WHAT THIS EXISTS TO PROVE, AND WHY IT CANNOT BE A UNIT TEST. The desktop used
// to pass `-no-auth` unconditionally, which is the flag that gates ALL of the
// local-owner machinery in main(): `localowner.Ensure`, `CreateUserWithID`, and
// `AdoptLegacyConversations`. That machinery, its handler, its five IPC tests
// and `internal/server/localowner`'s own hardening tests were all correct code
// with no live caller. Every one of those unit tests passed the entire time the
// product was broken, because what was wrong was the argument list, and an
// argument list is only observable from outside the process.
//
// So this builds `cmd/serve`, starts it with EXACTLY the arguments
// `rigrun-desktop/electron/main/backend-process.ts` now passes -- `-port <n>`
// and nothing else -- and asserts the four things the desktop depends on:
//
//	1. An unauthenticated GET /api/v1/conversations is REFUSED. (P0-16.)
//	2. A credential is provisioned into RIGRUN_DATA_DIR, where the desktop's
//	   resolver looks for it. (P3-160.)
//	3. Logging in with it through the ordinary endpoint yields role=admin, so
//	   the scope gates on tools, codegen, Code Mode and /v1/files pass.
//	4. A conversation saved under the pre-authentication owner "anonymous" --
//	   i.e. everything the -no-auth desktop wrote -- is ADOPTED and comes back
//	   in that account's list. THIS IS THE ONE THAT MATTERS TO A USER: the
//	   difference between a working upgrade and "the update deleted my chats".
//
// SAFETY. The port is taken from the OS (listen on :0, close, reuse), so this
// never touches the live backend on 8787 and cannot collide with a parallel
// agent's test server. HOME, USERPROFILE and RIGRUN_DATA_DIR are all redirected
// into t.TempDir(), which is also what keeps the profile guard and the audit
// write guard quiet (internal/envutil/profileguard.go).

package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// desktopArgs is the argument list the desktop actually passes. Written out
// here so the coupling is visible: if backend-process.ts changes, this is the
// line that has to change with it.
func desktopArgs(port int) []string { return []string{"-port", fmt.Sprintf("%d", port)} }

// seedLegacyConversation writes a conversation the way the pre-authentication
// desktop did: through the real store, owned by "anonymous".
func seedLegacyConversation(t *testing.T, dataDir, owner, id, title string) {
	t.Helper()
	store, err := chat.NewChatStoreWithDir(filepath.Join(dataDir, "chat"))
	if err != nil {
		t.Fatalf("opening the seed store: %v", err)
	}
	now := time.Date(2026, 8, 22, 12, 0, 0, 0, time.UTC)
	conv := &chat.Conversation{
		ID:             id,
		UserID:         owner,
		Title:          title,
		Model:          "local",
		Classification: "unclassified",
		CreatedAt:      now,
		UpdatedAt:      now,
		MessageCount:   1,
		RootID:         id + "_root",
	}
	messages := []*chat.Message{{
		ID:             id + "_root",
		ConversationID: id,
		Role:           chat.RoleUser,
		Content:        chat.MessageContent{Type: "text", Text: "written before authentication existed"},
		CreatedAt:      now,
		Status:         chat.StatusDelivered,
	}}
	if err := store.SaveConversation(conv, messages); err != nil {
		t.Fatalf("seeding %s: %v", id, err)
	}
}

// scratchHome is t.TempDir() minus the cleanup that fails on Windows.
//
// The server keeps <home>/.rigrun/audit.log open, and on Windows an open handle
// makes RemoveAll fail -- which t.TempDir reports as a test failure, so the test
// would go red for a reason that has nothing to do with what it asserts.
// Removal is attempted anyway, and what survives is a temp directory the OS
// reclaims.
func scratchHome(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "rigrun-desktop-launch")
	if err != nil {
		t.Fatalf("creating a scratch home: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func waitForHealth(t *testing.T, base string, deadline time.Duration) {
	t.Helper()
	stop := time.Now().Add(deadline)
	var last error
	for time.Now().Before(stop) {
		resp, err := http.Get(base + "/health")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return
			}
			last = fmt.Errorf("health returned %d", resp.StatusCode)
		} else {
			last = err
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatalf("the server never became healthy at %s: %v", base, last)
}

func TestDesktopLaunchAuthenticatesAndKeepsHistory(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs the server binary; skipped in -short")
	}

	bin := buildServe(t)
	home := scratchHome(t)
	dataDir := filepath.Join(home, "data")
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatalf("creating the scratch profile: %v", err)
	}

	// THE TEST PROCESS'S OWN HOME IS MOVED TOO, before anything is seeded.
	//
	// Not hygiene -- correctness, and it took a failing run to see it.
	// Conversations are encrypted at rest with the master key, and the key used
	// to resolve to <home>/.rigrun/master.key via os.UserHomeDir, which did NOT
	// follow RIGRUN_DATA_DIR. Seeding from a process still pointed at the
	// developer's real home therefore sealed the file with the REAL install's
	// key, and the server -- running with a different home, and so a different
	// key -- could not decode it. It logged
	//
	//	CHAT_ADOPT | adopted=0 skipped=1 (unreadable, left untouched)
	//
	// which is exactly the behaviour adopt.go promises for an unreadable file,
	// and would have read as "adoption is broken" rather than "the fixture was
	// written with the wrong key".
	//
	// THAT MISMATCH IS NOW FIXED AT THE SOURCE (P0-115): security.MasterKeyPath
	// resolves through envutil.DataDir, so the key follows the store it seals.
	// Which is why RIGRUN_DATA_DIR is set HERE as well as in the server's
	// environment below, and it is the same correctness point wearing a
	// different hat: the seeding process and the server must agree about which
	// profile they are writing, or the seeder seals with one key and the server
	// looks for another. Before the fix that agreement was reached by accident,
	// because BOTH processes resolved the key out of the home directory and
	// neither honoured the variable -- the bug and the workaround cancelling
	// out. Now the variable is the answer, so the test has to state it.
	//
	// The home is still moved as well, for the reason every test here moves it
	// -- nothing in a test run touches the developer's real profile (P1-26) --
	// and because the audit log is still pinned to ~/.rigrun (P0-72), so the
	// two processes must agree about the home for that too.
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv(envutil.DataDirEnvVar, dataDir)

	// History the -no-auth desktop wrote. BOTH placeholder owners, because they
	// are not interchangeable and only one of them is obvious:
	//
	//	"anonymous" is what an unauthenticated request carried before
	//	            UnauthenticatedMiddleware existed.
	//	"dev"       is what the desktop is writing RIGHT NOW. The middleware
	//	            sets Subject = "dev" deliberately (auth_middleware.go), so a
	//	            migration that only claimed "anonymous" would orphan
	//	            precisely the conversations this release is upgrading from.
	//
	// Seeded BEFORE the server starts, so the adoption pass has something to
	// find.
	seedLegacyConversation(t, dataDir, "anonymous", "conv_legacy_anon", "chat from before the update")
	seedLegacyConversation(t, dataDir, "dev", "conv_legacy_dev", "chat written by today's desktop")

	port := freePort(t)
	base := fmt.Sprintf("http://127.0.0.1:%d", port)

	cmd := exec.Command(bin, desktopArgs(port)...)
	cmd.Env = append(os.Environ(),
		"HOME="+home,
		"USERPROFILE="+home,
		"RIGRUN_DATA_DIR="+dataDir,
		// Keep the run self-contained: no cloud routing, no model pulls.
		"RIGRUN_OFFLINE=1",
		// Match desktop shutdown wiring so t.Cleanup drains the sandbox pool cleanly (W2).
		"RIGRUN_STOP_ON_STDIN_EOF=1",
	)
	var out lockedBuffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	stdinPipe, err := cmd.StdinPipe()
	if err != nil {
		t.Fatalf("creating stdin pipe: %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("starting the server: %v", err)
	}
	exitDone := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(exitDone)
	}()
	t.Cleanup(func() {
		stopServeProcess(t, cmd, stdinPipe, exitDone, out.String, false)
		if t.Failed() {
			t.Logf("server output:\n%s", out.String())
		}
	})

	waitForHealth(t, base, 90*time.Second)

	// 1. Unauthenticated access is refused. This is P0-16's acceptance test,
	//    run against the arguments the product actually uses.
	resp, err := http.Get(base + "/api/v1/conversations")
	if err != nil {
		t.Fatalf("unauthenticated list: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusForbidden {
		t.Fatalf("an unauthenticated caller got HTTP %d from /api/v1/conversations.\n"+
			"The desktop's launch arguments are serving an unauthenticated API.\nBody: %s",
			resp.StatusCode, string(body))
	}

	// 2. The credential is where the desktop's resolver looks: inside
	//    RIGRUN_DATA_DIR, NOT unconditionally in the home directory.
	credPath := filepath.Join(dataDir, "local-credential.json")
	raw, err := os.ReadFile(credPath)
	if err != nil {
		t.Fatalf("no credential at %s: %v\n"+
			"Without -no-auth the server must provision one here -- this is what makes "+
			"rigrun-desktop/electron/main/local-credential.ts able to find it.", credPath, err)
	}
	if _, err := os.Stat(filepath.Join(home, ".rigrun", "local-credential.json")); err == nil {
		t.Errorf("a credential was ALSO written to the home directory; RIGRUN_DATA_DIR was not honoured exclusively")
	}
	var cred struct {
		UserID   string `json:"user_id"`
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := json.Unmarshal(raw, &cred); err != nil {
		t.Fatalf("credential is not the JSON the desktop parses: %v", err)
	}
	if cred.Username == "" || cred.Password == "" || cred.UserID == "" {
		t.Fatalf("credential is missing a field the desktop needs: %+v", struct{ U, P, I bool }{
			cred.Username != "", cred.Password != "", cred.UserID != "",
		})
	}

	// 3. It logs in through the ordinary endpoint and comes back an admin, so
	//    RequireScope("admin") and RequireScopeOrAdmin both pass. Tool
	//    execution, tool approval, grant revocation, codegen, Code Mode, the
	//    sandbox routes and /v1/files all depend on this.
	loginBody, _ := json.Marshal(map[string]string{"username": cred.Username, "password": cred.Password})
	loginResp, err := http.Post(base+"/v1/auth/login", "application/json", strings.NewReader(string(loginBody)))
	if err != nil {
		t.Fatalf("login: %v", err)
	}
	loginRaw, _ := io.ReadAll(loginResp.Body)
	_ = loginResp.Body.Close()
	if loginResp.StatusCode != http.StatusOK {
		t.Fatalf("login with the provisioned credential returned HTTP %d: %s", loginResp.StatusCode, string(loginRaw))
	}
	// authapi.LoginSuccessResponse. The role is nested under "user"; asserting
	// against a top-level "role" here would have passed vacuously with "".
	var login struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
		User        struct {
			ID       string `json:"id"`
			Username string `json:"username"`
			Role     string `json:"role"`
		} `json:"user"`
	}
	if err := json.Unmarshal(loginRaw, &login); err != nil {
		t.Fatalf("login response is not JSON: %v (%s)", err, string(loginRaw))
	}
	if login.AccessToken == "" {
		t.Fatalf("login returned no access token: %s", string(loginRaw))
	}
	if login.User.Role != "admin" {
		t.Errorf("the local owner logged in as role %q, want admin -- every scope-gated route will refuse it", login.User.Role)
	}
	if login.User.Username != cred.Username {
		t.Errorf("logged in as %q, want %q", login.User.Username, cred.Username)
	}
	// The desktop turns expires_in into an absolute instant and schedules its
	// proactive refresh from it; a server that omits it leaves the app with
	// expiresAt 0, which useAuth.ts reads as "never refresh".
	if login.ExpiresIn <= 0 {
		t.Errorf("login returned expires_in=%d; the desktop cannot schedule a refresh from that", login.ExpiresIn)
	}

	// 4. THE HISTORY. The conversation saved under "anonymous" must come back
	//    for this account. If it does not, the update presents to the user as
	//    data loss, which is the kind of thing that gets a security fix
	//    reverted.
	req, _ := http.NewRequest(http.MethodGet, base+"/api/v1/conversations", nil)
	req.Header.Set("Authorization", "Bearer "+login.AccessToken)
	listResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("authenticated list: %v", err)
	}
	listRaw, _ := io.ReadAll(listResp.Body)
	_ = listResp.Body.Close()
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("authenticated list returned HTTP %d: %s", listResp.StatusCode, string(listRaw))
	}
	for _, id := range []string{"conv_legacy_anon", "conv_legacy_dev"} {
		if !strings.Contains(string(listRaw), id) {
			t.Fatalf("the pre-authentication conversation %s was NOT adopted -- it is orphaned.\n"+
				"AdoptLegacyConversations either did not run or did not claim it.\nList: %s",
				id, string(listRaw))
		}
	}

	// And the file on disk really changed owner, rather than the listing being
	// permissive about it.
	store, err := chat.NewChatStoreWithDir(filepath.Join(dataDir, "chat"))
	if err != nil {
		t.Fatalf("reopening the store: %v", err)
	}
	for id, title := range map[string]string{
		"conv_legacy_anon": "chat from before the update",
		"conv_legacy_dev":  "chat written by today's desktop",
	} {
		adopted, msgs, loadErr := store.LoadConversation(id)
		if loadErr != nil {
			t.Fatalf("loading the adopted conversation %s: %v", id, loadErr)
		}
		if adopted.UserID != cred.UserID {
			t.Errorf("%s is owned by %q, want the local owner's id %q", id, adopted.UserID, cred.UserID)
		}
		if adopted.Title != title {
			t.Errorf("adoption changed %s's title to %q; ownership is the only thing it may touch", id, adopted.Title)
		}
		if len(msgs) == 0 {
			t.Errorf("%s lost its messages during adoption", id)
		}
	}

	// The server's own account of what it did, asserted rather than assumed.
	//
	// adopt.go reports an unreadable conversation by SKIPPING it and logging the
	// count -- deliberately, because a migration that deletes what it cannot
	// parse is worse than one that leaves it alone. The consequence is that
	// "nothing was adopted" and "everything was adopted" both leave the listing
	// endpoint returning something, so the log line is the only place the
	// difference is visible. An early run of this very test hit exactly that:
	// CHAT_ADOPT | adopted=0 skipped=1, because the fixture had been sealed with
	// a different master key.
	log := out.String()
	for _, line := range strings.Split(log, "\n") {
		if strings.Contains(line, "Local owner ready") ||
			strings.Contains(line, "Adopted ") ||
			strings.Contains(line, "CHAT_ADOPT") {
			t.Logf("server said: %s", strings.TrimSpace(line))
		}
	}
	if !strings.Contains(log, "Adopted 2 conversation(s) saved before authentication was enabled") {
		t.Errorf("the server never reported adopting the pre-authentication conversation")
	}
	if strings.Contains(log, "CHAT_ADOPT") {
		t.Errorf("adoption skipped a conversation it could not read; nothing may be left behind")
	}
}

// TestDesktopLaunchWithNoAuthProvisionsNothing is the reverted case, kept.
//
// It is what the desktop did until P0-112: the same binary, the same profile,
// plus `-no-auth`. Nothing is provisioned, so there is nothing for
// `auth:login-local` to read -- the whole local-owner subsystem sits inert,
// which is precisely why every unit test around it passed while the product was
// broken. Keeping the negative case makes the positive one above mean something.
func TestDesktopLaunchWithNoAuthProvisionsNothing(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs the server binary; skipped in -short")
	}

	bin := buildServe(t)
	home := scratchHome(t)
	dataDir := filepath.Join(home, "data")
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatalf("creating the scratch profile: %v", err)
	}
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	seedLegacyConversation(t, dataDir, "anonymous", "conv_legacy_anon", "chat from before the update")

	port := freePort(t)
	base := fmt.Sprintf("http://127.0.0.1:%d", port)

	cmd := exec.Command(bin, append(desktopArgs(port), "-no-auth")...)
	cmd.Env = append(os.Environ(),
		"HOME="+home,
		"USERPROFILE="+home,
		"RIGRUN_DATA_DIR="+dataDir,
		"RIGRUN_OFFLINE=1",
		"RIGRUN_STOP_ON_STDIN_EOF=1",
	)
	var out lockedBuffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	stdinPipe, err := cmd.StdinPipe()
	if err != nil {
		t.Fatalf("creating stdin pipe: %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("starting the server: %v", err)
	}
	exitDone := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(exitDone)
	}()
	t.Cleanup(func() {
		stopServeProcess(t, cmd, stdinPipe, exitDone, out.String, false)
		if t.Failed() {
			t.Logf("server output:\n%s", out.String())
		}
	})

	waitForHealth(t, base, 90*time.Second)

	if _, err := os.Stat(filepath.Join(dataDir, "local-credential.json")); err == nil {
		t.Fatalf("-no-auth provisioned a credential; the gate in cmd/serve/main.go has moved and " +
			"the reasoning in backend-process.ts needs revisiting")
	}

	// The conversation is still owned by "anonymous": nothing adopted it.
	store, err := chat.NewChatStoreWithDir(filepath.Join(dataDir, "chat"))
	if err != nil {
		t.Fatalf("reopening the store: %v", err)
	}
	conv, _, err := store.LoadConversation("conv_legacy_anon")
	if err != nil {
		t.Fatalf("loading the conversation: %v", err)
	}
	if conv.UserID != "anonymous" {
		t.Errorf("owner is %q under -no-auth; expected the placeholder to be untouched", conv.UserID)
	}
}
