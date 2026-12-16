// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package imagegenapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/golang-jwt/jwt/v5"
	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/imagegen"
	"github.com/thornveil-ai/rigrun/internal/server/fileapi"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-308 — GENERATED IMAGES ARE USER-SCOPED
// ---------------------------------------------------------------------------
//
// The row was an ownership DECISION, not a missing argument: FileStorer had no
// production implementation and could not be given one, because it carried no
// user while every other stored file does. The decision taken is that they are
// user-scoped and live in the same namespace as uploads.
//
// These tests prove the consequence the row states is the bar -- "a generated
// image a user cannot delete, or that another profile can read, is worse than
// none" -- by driving the REAL file API against what the image store wrote,
// rather than by inspecting the store's own return values.
// ---------------------------------------------------------------------------

// imageStoreRig builds the production store over a real metadata store and a
// real storage directory, plus the file API that reads them back.
func imageStoreRig(t *testing.T) (*UserScopedFileStore, *fileapi.Service, string) {
	t.Helper()
	dir := t.TempDir()
	metaDir := filepath.Join(dir, "file_metadata")
	storageDir := filepath.Join(dir, "files")

	meta, err := files.NewFileMetadataStore(metaDir)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: metadata store: %v", err)
	}
	if err := os.MkdirAll(storageDir, 0o755); err != nil {
		t.Fatalf("COULD NOT CHECK: storage dir: %v", err)
	}

	store, err := NewUserScopedFileStore(meta, storageDir, files.DefaultStorageQuotaBytes)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: NewUserScopedFileStore: %v", err)
	}

	// The same policy shape the upload path runs under, supplied explicitly so
	// this test does not depend on the developer's ~/.rigrun/config.toml.
	api := fileapi.NewServiceWithUploadPolicy(meta, storageDir, fileapi.UploadPolicy{
		Scan:       files.ScanOff,
		QuotaBytes: files.DefaultStorageQuotaBytes,
	})
	return store, api, storageDir
}

// asUser returns a request carrying an authenticated identity, which is what
// every ownership check in the file API reads.
//
// The "files" scope is included because the file API's WRITE routes -- delete
// among them -- sit behind RequireScopeOrAdmin("files"). Omitting it makes a
// delete fail 403 on the scope rather than on ownership, which is a true
// refusal about the wrong thing and would have made this test look like the
// defect it is checking for.
func asUser(t *testing.T, method, target, userID string) *http.Request {
	t.Helper()
	r := httptest.NewRequest(method, target, nil)
	claims := &auth.RigRunClaims{
		RegisteredClaims: jwt.RegisteredClaims{Subject: userID},
		Perms:            []string{"files"},
	}
	return r.WithContext(httputil.WithClaims(r.Context(), claims))
}

// TestP0308AGeneratedImageIsReadableByItsOwnerAndNobodyElse is the row's bar,
// end to end: generate-as-if, then read it back through the real route the
// desktop uses after an imagegen_complete event.
func TestP0308AGeneratedImageIsReadableByItsOwnerAndNobodyElse(t *testing.T) {
	store, api, storageDir := imageStoreRig(t)

	const owner = "user_alice"
	const other = "user_bob"

	fileID, path, err := store.SaveFile(owner, "igen_abc_0.png", []byte("PNG-BYTES-HERE"), "image/png")
	if err != nil {
		t.Fatalf("SaveFile: %v", err)
	}

	// 1. The bytes are in the owner's namespace, which is where the rest of
	//    the product looks for a user's files.
	wantDir := filepath.Join(storageDir, owner)
	if !strings.HasPrefix(path, wantDir) {
		t.Errorf("the image was written to %s, outside the owner's namespace %s", path, wantDir)
	}

	mux := http.NewServeMux()
	api.RegisterRoutes(mux)

	// 2. The owner can fetch it by the id the imagegen_complete event carries.
	//    Before this row there was no production store at all, so this request
	//    had nothing to answer with.
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, asUser(t, http.MethodGet, "/v1/files/"+fileID, owner))
	if rec.Code != http.StatusOK {
		t.Fatalf("the owner cannot download their own generated image: GET /v1/files/%s = %d\n%s",
			fileID, rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); got != "PNG-BYTES-HERE" {
		t.Errorf("downloaded %q, want the bytes that were generated", got)
	}

	// 3. Another profile cannot. This is the half the row calls worse than no
	//    feature at all.
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, asUser(t, http.MethodGet, "/v1/files/"+fileID, other))
	if rec.Code == http.StatusOK {
		t.Errorf("a DIFFERENT profile downloaded the image: GET /v1/files/%s as %s = 200\n%s",
			fileID, other, rec.Body.String())
	}

	// 4. It appears in the owner's listing, tagged as generated rather than
	//    uploaded, and in nobody else's.
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, asUser(t, http.MethodGet, "/v1/files", owner))
	if rec.Code != http.StatusOK {
		t.Fatalf("COULD NOT CHECK: GET /v1/files = %d", rec.Code)
	}
	listing := rec.Body.String()
	if !strings.Contains(listing, fileID) {
		t.Errorf("the generated image is not in its owner's file listing, so no gallery can show it:\n%s", listing)
	}
	if !strings.Contains(listing, PurposeGenerated) {
		t.Errorf("the listing does not mark the image as generated (%q), so nothing can tell it from an upload:\n%s",
			PurposeGenerated, listing)
	}

	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, asUser(t, http.MethodGet, "/v1/files", other))
	if strings.Contains(rec.Body.String(), fileID) {
		t.Errorf("another profile's listing contains the image:\n%s", rec.Body.String())
	}
}

// TestP0308AGeneratedImageCanBeDeletedByItsOwner is the other half of the bar.
func TestP0308AGeneratedImageCanBeDeletedByItsOwner(t *testing.T) {
	store, api, _ := imageStoreRig(t)
	const owner = "user_alice"

	fileID, path, err := store.SaveFile(owner, "igen_abc_0.png", []byte("PNG-BYTES-HERE"), "image/png")
	if err != nil {
		t.Fatalf("SaveFile: %v", err)
	}

	mux := http.NewServeMux()
	api.RegisterRoutes(mux)

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, asUser(t, http.MethodDelete, "/v1/files/"+fileID, owner))
	if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent {
		t.Fatalf("the owner cannot delete their own generated image: DELETE /v1/files/%s = %d\n%s\n"+
			"An image a user cannot delete is worse than no image generation at all.",
			fileID, rec.Code, rec.Body.String())
	}
	if _, statErr := os.Stat(path); statErr == nil {
		t.Errorf("DELETE succeeded but the bytes are still at %s", path)
	}
}

// TestP0308TheStoreRefusesAnUnownedImage. NO FALLBACKS: an empty user is not a
// shared namespace, not "anonymous", and not the first profile on the box.
func TestP0308TheStoreRefusesAnUnownedImage(t *testing.T) {
	store, _, storageDir := imageStoreRig(t)

	for _, userID := range []string{"", "   "} {
		_, _, err := store.SaveFile(userID, "igen_abc_0.png", []byte("PNG"), "image/png")
		if err == nil {
			t.Fatalf("SaveFile(userID=%q) stored the image. It would live under a directory named %q, "+
				"be listed by nobody and be deletable by nobody.", userID, filepath.Join(storageDir, userID))
		}
		if !strings.Contains(err.Error(), "no user") {
			t.Errorf("SaveFile(userID=%q) failed for the wrong reason: %v", userID, err)
		}
	}

	// And nothing was written on the way to refusing.
	entries, err := os.ReadDir(storageDir)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Errorf("the refused saves left %v in the storage directory", names)
	}
}

// TestP0308GeneratedImagesCountAgainstTheUserQuota. A diffusion backend writes
// megabytes per request; bytes no cap counts are the reason quota exists.
func TestP0308GeneratedImagesCountAgainstTheUserQuota(t *testing.T) {
	dir := t.TempDir()
	meta, err := files.NewFileMetadataStore(filepath.Join(dir, "file_metadata"))
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	storageDir := filepath.Join(dir, "files")
	if err := os.MkdirAll(storageDir, 0o755); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}

	// Room for one 10-byte image and not two.
	store, err := NewUserScopedFileStore(meta, storageDir, 15)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}

	if _, _, err := store.SaveFile("user_alice", "a.png", []byte("0123456789"), "image/png"); err != nil {
		t.Fatalf("the first image was refused with room for it: %v", err)
	}
	if _, _, err := store.SaveFile("user_alice", "b.png", []byte("0123456789"), "image/png"); err == nil {
		t.Fatal("a second image was stored past the user's quota: generated bytes are not being counted")
	}
	// The other user's cap is their own.
	if _, _, err := store.SaveFile("user_bob", "b.png", []byte("0123456789"), "image/png"); err != nil {
		t.Errorf("a DIFFERENT user was refused by alice's usage: %v", err)
	}
}

// TestP0308GenerateRefusesWithoutAnAuthenticatedUser drives the real HTTP
// handler. The refusal must land BEFORE the SSE headers, because after them
// the only thing left to say is an imagegen_error, and "who are you" is not an
// error about a generation.
func TestP0308GenerateRefusesWithoutAnAuthenticatedUser(t *testing.T) {
	svc := NewService(newTestImagegenService())
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	body := strings.NewReader(`{"prompt":"a cat"}`)
	r := httptest.NewRequest(http.MethodPost, "/v1/imagegen/generate", body)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, r)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("an unauthenticated generate returned %d, want 401\n%s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); strings.Contains(ct, "event-stream") {
		t.Errorf("the refusal opened an SSE stream (Content-Type %q); it must refuse before the headers", ct)
	}
	var pd struct {
		Type   string `json:"type"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &pd); err != nil {
		t.Fatalf("COULD NOT CHECK: the refusal is not a problem document: %v\n%s", err, rec.Body.String())
	}
	if !strings.Contains(pd.Detail, "Nothing was generated") {
		t.Errorf("the refusal does not say whether anything happened: %s", pd.Detail)
	}
}

// TestP0308AGenerationRequestWithNoOwnerIsRefusedBeforeTheBackend closes the
// same hole one layer down, so a future caller that builds a GenerationRequest
// itself cannot route around the handler.
func TestP0308AGenerationRequestWithNoOwnerIsRefusedBeforeTheBackend(t *testing.T) {
	req := imagegen.DefaultGenerationRequest()
	req.Prompt = "a cat"
	if err := req.Validate(4); err == nil {
		t.Fatal("a GenerationRequest with no UserID validated; the images would have nowhere to belong")
	}
	req.UserID = "user_alice"
	if err := req.Validate(4); err != nil {
		t.Fatalf("a request WITH a user was refused: %v", err)
	}
}
