// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package fileapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/files"
)

// FINISH.md P3-83.
//
// No file over 10 MB could ever be attached. The desktop switches to the
// chunked route above CHUNK_THRESHOLD and posted `size_bytes`; this handler
// reads `total_size`. A JSON field nobody sends decodes to the zero value, so
// `req.TotalSize <= 0` fired on every chunked upload ever attempted and the
// answer was always `400 total_size must be positive` -- reproduced on the
// production build with an 11.5 MB PNG, an ordinary phone photo.
//
// WHY NOTHING CAUGHT IT. The existing chunked tests construct
// CreateUploadSessionRequest as a Go struct and marshal it, so they can only
// ever produce the field name the handler already reads. The one shape that
// mattered -- the bytes the client actually puts on the wire -- was the one
// shape no test sent. Same class as P0-88: a test whose input can never be
// what the product produces.
//
// So the first test below posts RAW JSON, spelled out as a string literal,
// and the second derives that spelling from the struct tag rather than
// repeating it. Between them a rename on either side fails here.
//
// The client half is pinned in
// apps/desktop/src/features/chat/services/__tests__/file-upload-chunked-contract.test.ts,
// which drives the real uploadFile() with an oversized File and asserts the
// body it emits carries this same name.

// createSessionRaw posts a literal JSON body -- not a marshalled struct -- to
// the real POST /v1/files/upload-session route.
func createSessionRaw(t *testing.T, mux *http.ServeMux, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/files/upload-session", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, reqWithFileScope(req))
	return rec
}

// TestChunkedUploadAcceptsTheBodyTheDesktopActuallySends drives the whole
// chunked flow with the exact wire shape file-upload-service.ts emits: create
// the session from raw JSON, PUT each chunk at the index the server's own
// chunk_size implies, then complete.
func TestChunkedUploadAcceptsTheBodyTheDesktopActuallySends(t *testing.T) {
	t.Parallel()

	svc := newTestService(t)
	mux := serveMux(svc)

	// 11.5 MB, the size in the P3-83 repro: over the client's 10 MB threshold
	// and not a whole number of 5 MB chunks, so the tail chunk is short.
	const total = 11*1024*1024 + 512*1024
	payload := make([]byte, total)
	for i := range payload {
		payload[i] = byte(i % 251)
	}
	// A real PNG signature: the P3-83 repro was an ordinary 11.5 MB phone photo,
	// and the completion handler magic-byte-checks the REASSEMBLED file.
	copy(payload, []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A})

	rec := createSessionRaw(t, mux, fmt.Sprintf(
		`{"filename":"photo.png","mime_type":"image/png","total_size":%d}`, total))
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /v1/files/upload-session = %d, want 201.\n"+
			"body: %s\n"+
			"This is the P3-83 failure: the client's JSON does not reach TotalSize.",
			rec.Code, rec.Body.String())
	}

	var session CreateUploadSessionResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &session); err != nil {
		t.Fatalf("decode session: %v", err)
	}
	if session.SessionID == "" || session.ChunkSize <= 0 || session.TotalChunks <= 0 {
		t.Fatalf("session = %+v; the client needs all three to slice the file", session)
	}

	// Slice with the server's chunk size, which is what the client must do:
	// deriving the index from a client-side constant only works while the two
	// constants agree, and nothing makes them.
	want := int((total + session.ChunkSize - 1) / session.ChunkSize)
	if session.TotalChunks != want {
		t.Fatalf("total_chunks = %d, want %d for chunk_size %d", session.TotalChunks, want, session.ChunkSize)
	}

	for i := 0; i < session.TotalChunks; i++ {
		start := int64(i) * session.ChunkSize
		end := start + session.ChunkSize
		if end > total {
			end = total
		}
		req := httptest.NewRequest(http.MethodPut,
			fmt.Sprintf("/v1/files/upload-session/%s/chunks/%d", session.SessionID, i),
			bytes.NewReader(payload[start:end]))
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, reqWithFileScope(req))
		if w.Code < 200 || w.Code >= 300 {
			t.Fatalf("PUT chunk %d = %d: %s", i, w.Code, w.Body.String())
		}
	}

	req := httptest.NewRequest(http.MethodPost,
		fmt.Sprintf("/v1/files/upload-session/%s/complete", session.SessionID), nil)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, reqWithFileScope(req))
	if w.Code != http.StatusCreated {
		t.Fatalf("POST .../complete = %d, want 201: %s", w.Code, w.Body.String())
	}

	var meta files.FileMetadata
	if err := json.Unmarshal(w.Body.Bytes(), &meta); err != nil {
		t.Fatalf("decode completion: %v", err)
	}
	if meta.ID == "" {
		t.Fatal("completion returned no file id")
	}
	if meta.SizeBytes != total {
		t.Errorf("size_bytes = %d, want %d — the reassembled file is not the file", meta.SizeBytes, total)
	}

	// The bytes on disk, because "201 Created" is not evidence that the photo
	// survived being cut into three pieces and glued back together.
	onDisk, err := os.ReadFile(filepath.Join(svc.fileStoragePath, "test-user", meta.ID+filepath.Ext(meta.Filename)))
	if err != nil {
		t.Fatalf("read reassembled file: %v", err)
	}
	if !bytes.Equal(onDisk, payload) {
		t.Errorf("reassembled file differs from the uploaded bytes (%d on disk, %d sent)", len(onDisk), len(payload))
	}
}

// TestChunkedUploadRejectsTheOldClientSpelling states the defect as a fact
// rather than a memory: `size_bytes` is NOT a synonym here.
//
// Accepting both names would make every chunked upload work again and is
// precisely the wrong repair -- reading two field names is how a contract
// stops being one, because the wrong shape keeps working and nothing ever
// reports that it is wrong. So the server keeps one name and the client was
// corrected to send it.
func TestChunkedUploadRejectsTheOldClientSpelling(t *testing.T) {
	t.Parallel()

	mux := serveMux(newTestService(t))
	rec := createSessionRaw(t, mux,
		`{"filename":"photo.png","mime_type":"image/png","size_bytes":12058624}`)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("POST with size_bytes = %d, want 400: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "total_size") {
		t.Errorf("the 400 does not name the field it wanted; body: %s", rec.Body.String())
	}
}

// TestUploadSessionFieldNamesAreReadFromTheStruct derives the wire names from
// the struct tags, so the two literals above cannot quietly become stale the
// way the client's did.
func TestUploadSessionFieldNamesAreReadFromTheStruct(t *testing.T) {
	t.Parallel()

	tagOf := func(v any, field string) string {
		f, ok := reflect.TypeOf(v).FieldByName(field)
		if !ok {
			t.Fatalf("%T has no field %s", v, field)
		}
		return strings.Split(f.Tag.Get("json"), ",")[0]
	}

	if got := tagOf(CreateUploadSessionRequest{}, "TotalSize"); got != "total_size" {
		t.Errorf("CreateUploadSessionRequest.TotalSize json tag = %q, want total_size; "+
			"the raw-JSON tests above and the desktop client both spell it out", got)
	}
	for field, want := range map[string]string{
		"SessionID":   "session_id",
		"ChunkSize":   "chunk_size",
		"TotalChunks": "total_chunks",
	} {
		if got := tagOf(CreateUploadSessionResponse{}, field); got != want {
			t.Errorf("CreateUploadSessionResponse.%s json tag = %q, want %q", field, got, want)
		}
	}
}

// TestUploadSessionResponseHasNoUploadURL records a deliberate absence.
//
// The desktop's UploadSessionResponse interface declared `upload_url: string`,
// which this handler has never emitted. Nothing read it -- the client builds
// the chunk URL from session_id itself -- so it was a required field that was
// always undefined: exactly the kind of quiet disagreement that made
// `size_bytes` survive. It has been removed client-side; if a future change
// adds a real upload_url here, this test is the reminder to add it there too.
func TestUploadSessionResponseHasNoUploadURL(t *testing.T) {
	t.Parallel()

	rt := reflect.TypeOf(CreateUploadSessionResponse{})
	for i := 0; i < rt.NumField(); i++ {
		if strings.Split(rt.Field(i).Tag.Get("json"), ",")[0] == "upload_url" {
			t.Fatal("CreateUploadSessionResponse now emits upload_url; " +
				"add it back to UploadSessionResponse in file-upload-service.ts")
		}
	}
}

// TestChunkThresholdIsBelowTheServerChunkSize is the arithmetic that makes the
// two routes cover the whole range with no gap.
//
// The client sends anything above 10 MB here. The server slices at
// DefaultChunkSize. If DefaultChunkSize ever exceeded the client threshold the
// flow would still work, but a "chunked" upload of one chunk is worth knowing
// about; if the ceiling ever dropped below the threshold, a band of file sizes
// would be refused by both routes at once.
func TestChunkThresholdIsBelowTheServerChunkSize(t *testing.T) {
	t.Parallel()

	const clientChunkThreshold = 10 * 1024 * 1024 // CHUNK_THRESHOLD in file-upload-service.ts

	if MaxChunkedFileSize <= clientChunkThreshold {
		t.Fatalf("MaxChunkedFileSize (%d) is not above the client's chunked threshold (%d): "+
			"files between the two are refused by both upload routes",
			MaxChunkedFileSize, clientChunkThreshold)
	}
	if DefaultChunkSize > clientChunkThreshold {
		t.Errorf("DefaultChunkSize (%d) exceeds the client threshold (%d), so every chunked "+
			"upload is a single chunk", DefaultChunkSize, clientChunkThreshold)
	}
}

// TestClientSendsTotalSize reads the desktop source and asserts it posts the
// name this handler reads.
//
// A Go test reaching into TypeScript is unusual, and it is here because the
// alternative failed for the whole life of the feature: both sides were
// individually tested and internally consistent, and the defect lived only in
// the space between them. Skips cleanly if the desktop tree is absent (CI
// images that build only the server).
func TestClientSendsTotalSize(t *testing.T) {
	t.Parallel()

	path := filepath.Join("..", "..", "..", "..", "rigrun-desktop",
		"apps", "desktop", "src", "features", "chat", "services", "file-upload-service.ts")
	src, err := os.ReadFile(path)
	if err != nil {
		t.Skipf("desktop tree not present (%v)", err)
	}

	body := string(src)
	start := strings.Index(body, "async function uploadFileChunked")
	if start < 0 {
		t.Fatal("uploadFileChunked not found; this test needs re-pointing")
	}
	// The session-creation call only, not the whole function: `size_bytes` is a
	// legitimate name elsewhere in the file (it is a FileUploadResponse field).
	call := body[start:]
	end := strings.Index(call, "});")
	if end < 0 {
		t.Fatal("could not delimit the upload-session call")
	}
	call = call[:end]

	if !strings.Contains(call, "total_size:") {
		t.Errorf("uploadFileChunked does not post total_size — every chunked upload will 400.\n"+
			"session-creation call:\n%s", call)
	}
	if strings.Contains(call, "size_bytes:") {
		t.Errorf("uploadFileChunked still posts size_bytes, which this handler ignores.\n"+
			"session-creation call:\n%s", call)
	}
}
