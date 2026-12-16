// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package folders_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/golang-jwt/jwt/v5"
	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/server/folders"
)

func reqAsUser(method, path, body, userID string) *http.Request {
	var reader *strings.Reader
	if body != "" {
		reader = strings.NewReader(body)
	} else {
		reader = strings.NewReader("")
	}
	req := httptest.NewRequest(method, path, reader)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	claims := &auth.RigRunClaims{
		RegisteredClaims: jwt.RegisteredClaims{Subject: userID},
	}
	return req.WithContext(httputil.WithClaims(req.Context(), claims))
}

func TestFolderOwnershipIsolation_UpdateDeleteReorderAndParent(t *testing.T) {
	t.Parallel()
	_, mux := setupService(t)

	// Alice creates a folder.
	wCreate := httptest.NewRecorder()
	mux.ServeHTTP(wCreate, reqAsUser("POST", "/v1/folders", `{"name":"AliceSecret"}`, "user-alice"))
	if wCreate.Code != http.StatusCreated {
		t.Fatalf("alice create: status=%d body=%s", wCreate.Code, wCreate.Body.String())
	}
	var aliceFolder folders.FolderResponse
	if err := json.Unmarshal(wCreate.Body.Bytes(), &aliceFolder); err != nil {
		t.Fatalf("decode alice folder: %v", err)
	}

	// Bob creates his own folder.
	wBobCreate := httptest.NewRecorder()
	mux.ServeHTTP(wBobCreate, reqAsUser("POST", "/v1/folders", `{"name":"BobOwn"}`, "user-bob"))
	if wBobCreate.Code != http.StatusCreated {
		t.Fatalf("bob create: status=%d body=%s", wBobCreate.Code, wBobCreate.Body.String())
	}
	var bobFolder folders.FolderResponse
	if err := json.Unmarshal(wBobCreate.Body.Bytes(), &bobFolder); err != nil {
		t.Fatalf("decode bob folder: %v", err)
	}

	// 1. Bob cannot rename/update Alice's folder via PUT or PATCH.
	for _, method := range []string{"PUT", "PATCH"} {
		wUpd := httptest.NewRecorder()
		mux.ServeHTTP(wUpd, reqAsUser(method, "/v1/folders/"+aliceFolder.ID, `{"name":"Hijacked"}`, "user-bob"))
		if wUpd.Code != http.StatusNotFound {
			t.Fatalf("bob %s alice folder: status=%d, want 404", method, wUpd.Code)
		}
	}

	// 2. Bob cannot create a subfolder nested under Alice's ParentID.
	wSub := httptest.NewRecorder()
	mux.ServeHTTP(wSub, reqAsUser("POST", "/v1/folders", `{"name":"NestedUnderAlice","parent_id":"`+aliceFolder.ID+`"}`, "user-bob"))
	if wSub.Code != http.StatusNotFound {
		t.Fatalf("bob create under alice parent: status=%d, want 404", wSub.Code)
	}

	// 3. Bob cannot reparent his own folder under Alice's ParentID.
	wReparent := httptest.NewRecorder()
	mux.ServeHTTP(wReparent, reqAsUser("PUT", "/v1/folders/"+bobFolder.ID, `{"parent_id":"`+aliceFolder.ID+`"}`, "user-bob"))
	if wReparent.Code != http.StatusNotFound {
		t.Fatalf("bob reparent under alice folder: status=%d, want 404", wReparent.Code)
	}

	// 4. Bob cannot reorder Alice's folder.
	wReorder := httptest.NewRecorder()
	mux.ServeHTTP(wReorder, reqAsUser("POST", "/v1/folders/reorder", `{"ids":["`+bobFolder.ID+`","`+aliceFolder.ID+`"]}`, "user-bob"))
	if wReorder.Code != http.StatusNotFound {
		t.Fatalf("bob reorder alice folder: status=%d, want 404", wReorder.Code)
	}

	// 5. Bob cannot delete Alice's folder.
	wDel := httptest.NewRecorder()
	mux.ServeHTTP(wDel, reqAsUser("DELETE", "/v1/folders/"+aliceFolder.ID, "", "user-bob"))
	if wDel.Code != http.StatusNotFound {
		t.Fatalf("bob delete alice folder: status=%d, want 404", wDel.Code)
	}

	// Verify Alice's folder is still intact and owned by Alice.
	wList := httptest.NewRecorder()
	mux.ServeHTTP(wList, reqAsUser("GET", "/v1/folders", "", "user-alice"))
	if wList.Code != http.StatusOK {
		t.Fatalf("alice list: status=%d", wList.Code)
	}
	if !strings.Contains(wList.Body.String(), "AliceSecret") {
		t.Fatalf("alice folder missing or mutated after bob attempts: %s", wList.Body.String())
	}
}
