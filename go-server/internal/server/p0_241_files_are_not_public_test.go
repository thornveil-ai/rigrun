// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/server/fileapi"
)

// P0-241 / P3-67 / P3-76 / P3-99.
//
// A sent image rendered as a broken icon because `<img src=".../v1/files/{id}">`
// cannot carry an Authorization header. Two repairs were on the table and they
// are NOT equivalent:
//
//  1. add "/v1/files/" to publicPathPrefixes, or
//  2. have the renderer fetch the bytes with the token and hand the blob to an
//     object URL.
//
// This file is the argument for (2), stated as a measurement rather than as an
// opinion, and it is a TRIPWIRE: if a later wave reaches for (1) because it is
// the smaller diff, this test goes red and says why.
//
// The decisive fact is not "an unauthenticated prefix is riskier". It is that
// option (1) does not work AT ALL, and the reason is visible in three lines of
// this package: JWTAuthMiddleware answers isPublicPath BEFORE it parses the
// Authorization header, and stamps the request anonymous. So a public
// /v1/files/ makes every download anonymous even when the renderer sends a
// perfectly good token -- and handleDownloadFile's ownership check then refuses
// the owner's own file. The 401 would become a 404. See TestP0241 below.

// TestP0241_FilesPrefixMustNotBePublic pins the allowlist itself.
func TestP0241_FilesPrefixMustNotBePublic(t *testing.T) {
	for _, path := range []string{
		"/v1/files",
		"/v1/files/file_0123456789abcdef",
		"/v1/files/file_0123456789abcdef/thumbnail",
		"/v1/files/file_0123456789abcdef/text",
		"/api/v1/files/file_0123456789abcdef",
	} {
		if isPublicPath(path) {
			t.Errorf("%s is public. Stored user files must never answer without a "+
				"credential; see the comment at the top of this file for why making "+
				"them public also BREAKS the feature it was meant to fix.", path)
		}
	}
}

// TestP0241_AnonymousDownloadIsRefused measures the consequence of option (1)
// against the real handler: a request carrying no identity -- which is exactly
// what a public path produces, token or no token -- cannot read a stored file.
func TestP0241_AnonymousDownloadIsRefused(t *testing.T) {
	metaDir := t.TempDir()
	storageDir := t.TempDir()

	store, err := files.NewFileMetadataStore(metaDir)
	if err != nil {
		t.Fatalf("NewFileMetadataStore: %v", err)
	}
	svc := fileapi.NewService(store, storageDir)
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	// Real bytes on disk, at the path resolveFilePath derives
	// (<storage>/<userID>/<id><ext>). Without them every case below would 404
	// for the same uninteresting reason and the anonymous assertion could not
	// fail, which would make this test decoration.
	const owner = "user-a"
	if err := os.MkdirAll(filepath.Join(storageDir, owner), 0o700); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	pngBytes := []byte("rigrun-p0-241-stand-in-image-bytes")
	if err := os.WriteFile(filepath.Join(storageDir, owner, "file_00000000deadbeef.png"), pngBytes, 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	// A file owned by a real principal.
	meta := &files.FileMetadata{
		ID:       "file_00000000deadbeef",
		Filename: "shot.png",
		MimeType: "image/png",
		UserID:   owner,
		Status:   files.FileStatusReady,
		URL:      "/v1/files/file_00000000deadbeef",
	}
	if err := store.Save(meta); err != nil {
		t.Fatalf("store.Save: %v", err)
	}

	get := func(claims *auth.RigRunClaims) (int, int) {
		req := httptest.NewRequest(http.MethodGet, "/v1/files/"+meta.ID, nil)
		if claims != nil {
			req = req.WithContext(httputil.WithClaims(req.Context(), claims))
		}
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec.Code, rec.Body.Len()
	}

	ownerClaims := &auth.RigRunClaims{Role: "user"}
	ownerClaims.Subject = owner
	otherClaims := &auth.RigRunClaims{Role: "user"}
	otherClaims.Subject = "user-b"

	// The owner gets the bytes. This line is what makes the two refusals below
	// meaningful: the only difference between this case and those is identity.
	if code, n := get(ownerClaims); code != http.StatusOK || n != len(pngBytes) {
		t.Fatalf("owner got %d with %d bytes, want 200 with %d", code, n, len(pngBytes))
	}

	// A different authenticated user is refused. This is the boundary that
	// option (1) would delete.
	if code, _ := get(otherClaims); code != http.StatusNotFound {
		t.Errorf("non-owner got %d, want 404: the ownership check is not holding", code)
	}

	// AND the same refusal lands on an ANONYMOUS request -- which is what the
	// desktop renderer would become under a public /v1/files/ prefix, because
	// the middleware short-circuits before reading the token it was sent. So
	// option (1) does not open a hole in this feature; it closes the feature.
	if code, _ := get(nil); code != http.StatusNotFound {
		t.Errorf("anonymous got %d, want 404. If this ever becomes 200 the "+
			"ownership check has been weakened and every stored file is readable "+
			"by anything that can name an id.", code)
	}
}
