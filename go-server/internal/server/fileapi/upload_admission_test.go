// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package fileapi

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/files"
)

// P1-10 / P1-11 ACCEPTANCE TESTS
//
// Everything here drives the real HTTP route. Nothing calls VirusScanner.Scan
// or GetStorageUsed directly: those already had passing tests and zero
// callers, which is precisely the defect, so a test that calls them again
// would prove nothing new. The subject under test is POST /v1/files.

// EICAR
//
// eicar returns the EICAR anti-malware test string, assembled at run time.
//
// Assembled rather than written as one literal so that neither this source
// file nor the compiled test binary contains the contiguous signature: those
// artifacts persist on the developer's disk, and a real endpoint scanner would
// quarantine them. The file this test writes is short-lived - it goes into a
// t.TempDir, and the handler under test deletes it on the rejection path,
// which is itself one of the things asserted below.
func eicar() []byte {
	return []byte("X5O!P%@AP[4\\PZX54(P^)7CC)7}" + "$EICAR" +
		"-STANDARD-ANTIVIRUS-TEST-FILE!" + "$H+H*")
}

// MOCK CLAMD

// mockClamd starts a listener speaking the clamd INSTREAM protocol.
//
// It returns FOUND only for a stream whose bytes are exactly what the caller
// nominated as malicious, and OK otherwise. That matters: it makes the test
// prove the uploaded file's real bytes travelled the real scan path, rather
// than proving only that a canned FOUND produces a 422.
func mockClamd(t *testing.T, malicious []byte) (addr string) {
	t.Helper()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	t.Cleanup(func() { ln.Close() })

	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return // listener closed
			}
			go serveMockClamd(conn, malicious)
		}
	}()

	return ln.Addr().String()
}

func serveMockClamd(conn net.Conn, malicious []byte) {
	defer conn.Close()

	cmd := make([]byte, len("zINSTREAM\x00"))
	if _, err := io.ReadFull(conn, cmd); err != nil || string(cmd) != "zINSTREAM\x00" {
		return
	}

	var streamed []byte
	for {
		var lenBuf [4]byte
		if _, err := io.ReadFull(conn, lenBuf[:]); err != nil {
			return
		}
		chunkLen := binary.BigEndian.Uint32(lenBuf[:])
		if chunkLen == 0 {
			break
		}
		chunk := make([]byte, chunkLen)
		if _, err := io.ReadFull(conn, chunk); err != nil {
			return
		}
		streamed = append(streamed, chunk...)
	}

	resp := "stream: OK"
	if len(malicious) > 0 && string(streamed) == string(malicious) {
		resp = "stream: Eicar-Test-Signature FOUND"
	}
	conn.Write([]byte(resp))
	if tc, ok := conn.(*net.TCPConn); ok {
		tc.CloseWrite()
	}
}

// HARNESS

// newAdmissionService builds a Service through the real configuration path.
//
// The policy is set with the same environment variables an operator would use,
// and NewService resolves it exactly as it does in cmd/serve. A test that
// handed NewServiceWithUploadPolicy a hand-built struct would skip the
// resolver, which is half of what "configuration must be easy" means.
func newAdmissionService(t *testing.T, env map[string]string) (svc *Service, metaDir string) {
	t.Helper()

	for k, v := range env {
		t.Setenv(k, v)
	}

	metaDir = t.TempDir()
	storageDir := t.TempDir()

	store, err := files.NewFileMetadataStore(metaDir)
	if err != nil {
		t.Fatalf("NewFileMetadataStore: %v", err)
	}

	svc = NewService(store, storageDir)
	if svc.policyErr != nil {
		t.Fatalf("upload policy did not resolve: %v", svc.policyErr)
	}
	return svc, metaDir
}

// storedFileCount counts files on disk under the service's storage root,
// ignoring the chunk staging area. Used to prove a refused upload left nothing
// behind, which is the difference between rejecting a file and merely hiding
// it from the listing.
func storedFileCount(t *testing.T, svc *Service) int {
	t.Helper()

	var n int
	chunkRoot := filepath.Join(svc.fileStoragePath, "chunks")
	err := filepath.Walk(svc.fileStoragePath, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			if path == chunkRoot {
				return filepath.SkipDir
			}
			return nil
		}
		n++
		return nil
	})
	if err != nil {
		t.Fatalf("walk storage: %v", err)
	}
	return n
}

// problemType pulls the RFC 7807 type out of a response body.
func problemType(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()

	var problem struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &problem); err != nil {
		t.Fatalf("response was not a problem document (%q): %v", rec.Body.String(), err)
	}
	return problem.Type
}

// P1-10: VIRUS SCANNING

// TestUpload_EicarRejected is the P1-10 acceptance test: an EICAR file posted
// to the real upload endpoint is rejected, and is not stored.
func TestUpload_EicarRejected(t *testing.T) {
	svc, _ := newAdmissionService(t, map[string]string{
		virusScanEnv:     "required",
		clamavAddressEnv: "tcp:" + mockClamd(t, eicar()),
		storageQuotaEnv:  "-1", // isolate this test from the quota control
	})
	mux := serveMux(svc)

	rec := uploadFile(t, mux, "eicar.txt", "text/plain", eicar())

	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("EICAR upload returned %d, want 422: %s", rec.Code, rec.Body.String())
	}
	if got := problemType(t, rec); got != ProblemTypeInfected {
		t.Errorf("problem type = %q, want %q", got, ProblemTypeInfected)
	}

	// A rejected upload must not survive anywhere.
	if n := storedFileCount(t, svc); n != 0 {
		t.Errorf("%d file(s) left in storage after an infected upload; want 0", n)
	}
	if list, err := svc.fileStore.List(""); err != nil {
		t.Fatalf("List: %v", err)
	} else if len(list) != 0 {
		t.Errorf("%d metadata record(s) saved for an infected upload; want 0", len(list))
	}
}

// TestUpload_CleanFileAcceptedWhenScanRequired shows the control discriminates.
//
// Without this, TestUpload_EicarRejected would also pass against a handler that
// simply refused every upload when scanning was on.
func TestUpload_CleanFileAcceptedWhenScanRequired(t *testing.T) {
	svc, _ := newAdmissionService(t, map[string]string{
		virusScanEnv:     "required",
		clamavAddressEnv: "tcp:" + mockClamd(t, eicar()),
		storageQuotaEnv:  "-1",
	})
	mux := serveMux(svc)

	rec := uploadFile(t, mux, "clean.txt", "text/plain", []byte("entirely ordinary text"))

	if rec.Code != http.StatusCreated {
		t.Fatalf("clean upload returned %d, want 201: %s", rec.Code, rec.Body.String())
	}
}

// TestUpload_ScannerUnavailableRefuses pins the no-fallback rule at the HTTP
// boundary: scanning is required, clamd is not there, and the upload is
// refused rather than quietly accepted unscanned.
func TestUpload_ScannerUnavailableRefuses(t *testing.T) {
	svc, _ := newAdmissionService(t, map[string]string{
		virusScanEnv: "required",
		// Port 1 with nothing listening: the state of every host that has not
		// installed ClamAV.
		clamavAddressEnv: "tcp:127.0.0.1:1",
		storageQuotaEnv:  "-1",
	})
	mux := serveMux(svc)

	rec := uploadFile(t, mux, "unscannable.txt", "text/plain", []byte("could be anything"))

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("unscannable upload returned %d, want 503: %s", rec.Code, rec.Body.String())
	}
	if got := problemType(t, rec); got != ProblemTypeScannerUnavailable {
		t.Errorf("problem type = %q, want %q", got, ProblemTypeScannerUnavailable)
	}
	if n := storedFileCount(t, svc); n != 0 {
		t.Errorf("%d file(s) stored despite never being scanned; want 0", n)
	}

	// The refusal must name the setting that changes the answer, or an
	// operator has a 503 and no next step.
	body := rec.Body.String()
	for _, want := range []string{virusScanEnv, "files.clamav_address"} {
		if !strings.Contains(body, want) {
			t.Errorf("refusal does not mention %q: %s", want, body)
		}
	}
}

// TestUpload_ScanOffAcceptsWithoutScanner documents the default posture: with
// scanning off, no scan is attempted and uploads work on a host with no ClamAV.
func TestUpload_ScanOffAcceptsWithoutScanner(t *testing.T) {
	svc, _ := newAdmissionService(t, map[string]string{
		virusScanEnv:    "off",
		storageQuotaEnv: "-1",
	})
	if svc.policy.Scanner != nil {
		t.Error("a scanner was constructed under virus_scan=off; nothing should be dialled")
	}

	rec := uploadFile(t, serveMux(svc), "ordinary.txt", "text/plain", []byte("hello"))
	if rec.Code != http.StatusCreated {
		t.Fatalf("upload returned %d, want 201: %s", rec.Code, rec.Body.String())
	}
}

// TestUploadPolicy_DefaultIsScanOff pins the zero-config default, so that
// changing it is a deliberate act with a failing test attached.
func TestUploadPolicy_DefaultIsScanOff(t *testing.T) {
	svc, _ := newAdmissionService(t, nil)

	if svc.policy.Scan != files.ScanOff {
		t.Errorf("default scan policy = %v, want off", svc.policy.Scan)
	}
	if svc.policy.QuotaBytes != files.DefaultStorageQuotaBytes {
		t.Errorf("default quota = %d, want %d (an unset quota must still be a quota)",
			svc.policy.QuotaBytes, files.DefaultStorageQuotaBytes)
	}
}

// TestUploadPolicy_BadSettingRefusesUploads shows an unparseable setting does
// not quietly become the (more permissive) default.
func TestUploadPolicy_BadSettingRefusesUploads(t *testing.T) {
	t.Setenv(virusScanEnv, "requird")

	metaDir, storageDir := t.TempDir(), t.TempDir()
	store, err := files.NewFileMetadataStore(metaDir)
	if err != nil {
		t.Fatalf("NewFileMetadataStore: %v", err)
	}
	svc := NewService(store, storageDir)
	if svc.policyErr == nil {
		t.Fatal("a misspelled virus_scan setting resolved successfully; it must be an error")
	}

	rec := uploadFile(t, serveMux(svc), "x.txt", "text/plain", []byte("hi"))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("upload under an unresolved policy returned %d, want 503: %s", rec.Code, rec.Body.String())
	}
}

// P1-11: PER-USER STORAGE QUOTA

// TestUpload_QuotaExceededRefused is the P1-11 acceptance test: uploads are
// accepted until the quota is spent, and the next one is refused.
func TestUpload_QuotaExceededRefused(t *testing.T) {
	const quota = 300

	svc, _ := newAdmissionService(t, map[string]string{
		virusScanEnv:    "off",
		storageQuotaEnv: fmt.Sprintf("%d", quota),
	})
	mux := serveMux(svc)

	body := make([]byte, 100)
	for i := range body {
		body[i] = 'a'
	}

	// Three 100-byte files exactly fill a 300-byte quota.
	for i := 0; i < 3; i++ {
		rec := uploadFile(t, mux, fmt.Sprintf("fill-%d.txt", i), "text/plain", body)
		if rec.Code != http.StatusCreated {
			t.Fatalf("upload %d returned %d, want 201 (quota not yet spent): %s", i, rec.Code, rec.Body.String())
		}
	}

	// The fourth must be refused.
	rec := uploadFile(t, mux, "over.txt", "text/plain", body)
	if rec.Code != http.StatusInsufficientStorage {
		t.Fatalf("upload over quota returned %d, want 507: %s", rec.Code, rec.Body.String())
	}
	if got := problemType(t, rec); got != ProblemTypeQuotaExceeded {
		t.Errorf("problem type = %q, want %q", got, ProblemTypeQuotaExceeded)
	}

	// Refused before the write, so nothing was consumed.
	if n := storedFileCount(t, svc); n != 3 {
		t.Errorf("%d files in storage after a refused upload; want the 3 that were admitted", n)
	}

	used, err := svc.fileStore.StorageUsed("test-user")
	if err != nil {
		t.Fatalf("StorageUsed: %v", err)
	}
	if used != 300 {
		t.Errorf("storage used = %d, want 300", used)
	}

	// Freeing space must make room again, or the quota is a one-way ratchet.
	list, err := svc.fileStore.List("test-user")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	delReq := httptest.NewRequest(http.MethodDelete, "/v1/files/"+list[0].ID, nil)
	delReq = reqWithFileScope(delReq)
	delRec := httptest.NewRecorder()
	mux.ServeHTTP(delRec, delReq)
	if delRec.Code != http.StatusNoContent {
		t.Fatalf("DELETE returned %d, want 204", delRec.Code)
	}

	if rec := uploadFile(t, mux, "after-delete.txt", "text/plain", body); rec.Code != http.StatusCreated {
		t.Fatalf("upload after freeing space returned %d, want 201: %s", rec.Code, rec.Body.String())
	}
}

// TestUpload_QuotaIsPerUser shows the cap is scoped to one user's files rather
// than to the store as a whole.
func TestUpload_QuotaIsPerUser(t *testing.T) {
	const quota = 150

	svc, _ := newAdmissionService(t, map[string]string{
		virusScanEnv:    "off",
		storageQuotaEnv: fmt.Sprintf("%d", quota),
	})
	mux := serveMux(svc)

	body := make([]byte, 100)

	// Another user has already filled more than this quota.
	for i := 0; i < 3; i++ {
		if err := svc.fileStore.Save(&files.FileMetadata{
			ID:        fmt.Sprintf("file_ffffffffffff%04d", i),
			Filename:  "other.txt",
			SizeBytes: 100,
			UserID:    "somebody-else",
			Status:    files.FileStatusReady,
		}); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}

	if rec := uploadFile(t, mux, "mine.txt", "text/plain", body); rec.Code != http.StatusCreated {
		t.Fatalf("upload returned %d, want 201: another user's files must not consume this user's quota: %s",
			rec.Code, rec.Body.String())
	}
}

// TestUpload_QuotaConcurrentUploadsCannotOverrun shows the check-write window
// is serialised per user.
//
// Without the per-user lock, N simultaneous uploads all read the same "used"
// figure, all find room, and all land - the quota holds only for clients
// polite enough to upload one file at a time.
func TestUpload_QuotaConcurrentUploadsCannotOverrun(t *testing.T) {
	const (
		quota    = 400
		fileSize = 100
		attempts = 12
	)

	svc, _ := newAdmissionService(t, map[string]string{
		virusScanEnv:    "off",
		storageQuotaEnv: fmt.Sprintf("%d", quota),
	})
	mux := serveMux(svc)

	body := make([]byte, fileSize)

	var wg sync.WaitGroup
	codes := make([]int, attempts)
	for i := 0; i < attempts; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			codes[i] = uploadFile(t, mux, fmt.Sprintf("race-%d.txt", i), "text/plain", body).Code
		}(i)
	}
	wg.Wait()

	var created int
	for _, c := range codes {
		if c == http.StatusCreated {
			created++
		}
	}
	if created != quota/fileSize {
		t.Errorf("%d of %d concurrent uploads were accepted; a %d-byte quota admits exactly %d",
			created, attempts, quota, quota/fileSize)
	}

	used, err := svc.fileStore.StorageUsed("test-user")
	if err != nil {
		t.Fatalf("StorageUsed: %v", err)
	}
	if used > quota {
		t.Errorf("storage used = %d, over the %d-byte quota", used, quota)
	}
}

// TestUpload_QuotaNotEvaluableRefuses pins the second half of the no-fallback
// rule: a quota that cannot be worked out is not a quota that passed.
func TestUpload_QuotaNotEvaluableRefuses(t *testing.T) {
	svc, metaDir := newAdmissionService(t, map[string]string{
		virusScanEnv:    "off",
		storageQuotaEnv: "1000",
	})
	mux := serveMux(svc)

	// One unreadable metadata record is enough: usage can no longer be
	// established, so it is no longer known whether this upload fits.
	if err := svc.fileStore.Save(&files.FileMetadata{
		ID:        "file_0123456789abcdef",
		Filename:  "ok.txt",
		SizeBytes: 10,
		UserID:    "test-user",
		Status:    files.FileStatusReady,
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	corrupt := filepath.Join(metaDir, "file_0123456789abcdef.json")
	if err := os.WriteFile(corrupt, []byte("{ this is not json"), 0o644); err != nil {
		t.Fatalf("corrupt metadata: %v", err)
	}

	rec := uploadFile(t, mux, "blocked.txt", "text/plain", []byte("data"))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("upload with unevaluable quota returned %d, want 503: %s", rec.Code, rec.Body.String())
	}
}

// CHUNKED ROUTE
//
// The chunked route reassembles a file from parts and stores it, so it is a
// second front door. If the controls only guarded the multipart route, the way
// to upload malware would be to upload it in pieces.

// chunkedUpload runs the full three-call chunked flow and returns the response
// to whichever call first refused, or the completion response.
func chunkedUpload(t *testing.T, mux *http.ServeMux, filename, mimeType string, content []byte) *httptest.ResponseRecorder {
	t.Helper()

	createBody, err := json.Marshal(CreateUploadSessionRequest{
		Filename:  filename,
		MimeType:  mimeType,
		TotalSize: int64(len(content)),
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}

	createReq := httptest.NewRequest(http.MethodPost, "/v1/files/upload-session", bytes.NewReader(createBody))
	createReq.Header.Set("Content-Type", "application/json")
	createReq = reqWithFileScope(createReq)
	createRec := httptest.NewRecorder()
	mux.ServeHTTP(createRec, createReq)
	if createRec.Code != http.StatusCreated {
		return createRec
	}

	var session CreateUploadSessionResponse
	if err := json.Unmarshal(createRec.Body.Bytes(), &session); err != nil {
		t.Fatalf("decode session: %v", err)
	}

	for i := 0; i < session.TotalChunks; i++ {
		start := int64(i) * session.ChunkSize
		end := start + session.ChunkSize
		if end > int64(len(content)) {
			end = int64(len(content))
		}
		url := fmt.Sprintf("/v1/files/upload-session/%s/chunks/%d", session.SessionID, i)
		chunkReq := httptest.NewRequest(http.MethodPut, url, bytes.NewReader(content[start:end]))
		chunkReq = reqWithFileScope(chunkReq)
		chunkRec := httptest.NewRecorder()
		mux.ServeHTTP(chunkRec, chunkReq)
		if chunkRec.Code != http.StatusOK {
			return chunkRec
		}
	}

	completeReq := httptest.NewRequest(http.MethodPost,
		"/v1/files/upload-session/"+session.SessionID+"/complete", nil)
	completeReq = reqWithFileScope(completeReq)
	completeRec := httptest.NewRecorder()
	mux.ServeHTTP(completeRec, completeReq)
	return completeRec
}

// TestChunkedUpload_EicarRejected proves the chunked route is not a way around
// the scanner. The reassembled file is scanned, not the individual chunks - a
// signature split across a chunk boundary matches neither half.
func TestChunkedUpload_EicarRejected(t *testing.T) {
	svc, _ := newAdmissionService(t, map[string]string{
		virusScanEnv:     "required",
		clamavAddressEnv: "tcp:" + mockClamd(t, eicar()),
		storageQuotaEnv:  "-1",
	})
	mux := serveMux(svc)

	rec := chunkedUpload(t, mux, "eicar-chunked.txt", "text/plain", eicar())

	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("chunked EICAR upload returned %d, want 422: %s", rec.Code, rec.Body.String())
	}
	if got := problemType(t, rec); got != ProblemTypeInfected {
		t.Errorf("problem type = %q, want %q", got, ProblemTypeInfected)
	}
	if n := storedFileCount(t, svc); n != 0 {
		t.Errorf("%d file(s) left in storage after an infected chunked upload; want 0", n)
	}
}

// TestChunkedUpload_QuotaExceededRefused proves the chunked route is not a way
// around the quota either.
func TestChunkedUpload_QuotaExceededRefused(t *testing.T) {
	svc, _ := newAdmissionService(t, map[string]string{
		virusScanEnv:    "off",
		storageQuotaEnv: "120",
	})
	mux := serveMux(svc)

	body := make([]byte, 100)

	if rec := chunkedUpload(t, mux, "first.txt", "text/plain", body); rec.Code != http.StatusCreated {
		t.Fatalf("first chunked upload returned %d, want 201: %s", rec.Code, rec.Body.String())
	}
	rec := chunkedUpload(t, mux, "second.txt", "text/plain", body)
	if rec.Code != http.StatusInsufficientStorage {
		t.Fatalf("chunked upload over quota returned %d, want 507: %s", rec.Code, rec.Body.String())
	}
	if got := problemType(t, rec); got != ProblemTypeQuotaExceeded {
		t.Errorf("problem type = %q, want %q", got, ProblemTypeQuotaExceeded)
	}
}

// TestChunkedUpload_CleanFileAccepted keeps the two above honest: the chunked
// route still works when the file is fine and there is room.
func TestChunkedUpload_CleanFileAccepted(t *testing.T) {
	svc, _ := newAdmissionService(t, map[string]string{
		virusScanEnv:     "required",
		clamavAddressEnv: "tcp:" + mockClamd(t, eicar()),
		storageQuotaEnv:  "-1",
	})

	rec := chunkedUpload(t, serveMux(svc), "clean-chunked.txt", "text/plain", []byte("ordinary chunked content"))
	if rec.Code != http.StatusCreated {
		t.Fatalf("clean chunked upload returned %d, want 201: %s", rec.Code, rec.Body.String())
	}
}
