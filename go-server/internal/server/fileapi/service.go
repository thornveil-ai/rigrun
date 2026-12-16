// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package fileapi provides the extracted File domain HTTP handlers.
//
// It was split out of the monolithic server package as part of the God Object
// refactoring. All file upload, download, thumbnail, text-extraction, and
// chunked-upload handlers live here.
package fileapi

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auditid"
	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/httputil"
)

// CONSTANTS

const (
	// MaxUploadFormSize is the maximum size for multipart form parsing (110MB to accommodate archives).
	MaxUploadFormSize int64 = 110 * 1024 * 1024

	// thumbnailSuffix is appended to file IDs for thumbnail storage.
	thumbnailSuffix = "_thumb"

	// thumbnailMaxDim is the maximum width/height for generated thumbnails.
	thumbnailMaxDim = 200

	// thumbnailJPEGQuality is the JPEG quality for generated thumbnails (1-100).
	thumbnailJPEGQuality = 80

	// DefaultChunkSize is the default chunk size for chunked uploads (5MB).
	DefaultChunkSize int64 = 5 * 1024 * 1024

	// MaxChunkedFileSize is the maximum total file size for chunked uploads (500MB).
	MaxChunkedFileSize int64 = 500 * 1024 * 1024

	// sessionExpiry is how long an upload session stays valid.
	sessionExpiry = 24 * time.Hour
)

// thumbnailMimeTypes defines which MIME types support thumbnail generation.
var thumbnailMimeTypes = map[string]bool{
	"image/jpeg": true,
	"image/png":  true,
	"image/webp": true,
	"image/gif":  true,
}

// validSessionIDRegex is a strict allowlist for session IDs to prevent path traversal,
// including URL-encoded variants like %2e%2e that bypass simple substring checks.
var validSessionIDRegex = regexp.MustCompile(`^[a-zA-Z0-9_-]+$`)

// CHUNKED UPLOAD TYPES

// UploadSession tracks the state of a chunked upload.
type UploadSession struct {
	ID             string       `json:"id"`
	Filename       string       `json:"filename"`
	MimeType       string       `json:"mime_type"`
	TotalSize      int64        `json:"total_size"`
	ChunkSize      int64        `json:"chunk_size"`
	TotalChunks    int          `json:"total_chunks"`
	UploadedChunks map[int]bool `json:"uploaded_chunks"`
	UserID         string       `json:"user_id"`
	Purpose        string       `json:"purpose,omitempty"`
	CreatedAt      time.Time    `json:"created_at"`
	mu             sync.Mutex
}

// CreateUploadSessionRequest is the request body for creating an upload session.
type CreateUploadSessionRequest struct {
	Filename  string `json:"filename"`
	MimeType  string `json:"mime_type"`
	TotalSize int64  `json:"total_size"`
	Purpose   string `json:"purpose,omitempty"`
}

// CreateUploadSessionResponse is returned when a session is created.
type CreateUploadSessionResponse struct {
	SessionID   string `json:"session_id"`
	ChunkSize   int64  `json:"chunk_size"`
	TotalChunks int    `json:"total_chunks"`
	ExpiresAt   string `json:"expires_at"`
}

// SERVICE

// Service handles all file-domain HTTP operations: uploads, downloads,
// thumbnails, text extraction, and chunked uploads.
type Service struct {
	fileStore       *files.FileMetadataStore
	fileStoragePath string

	// policy is the resolved upload admission policy: virus scanning and the
	// per-user storage quota. Resolved once, at construction, so that every
	// upload is judged against the same settings and a mid-flight config edit
	// cannot change the rules between the quota check and the write.
	policy UploadPolicy

	// policyErr is why the policy could not be resolved, if it could not.
	//
	// It is carried rather than ignored because NewService cannot return an
	// error without changing every call site, and the alternative - defaulting
	// on a failed resolve - is the exact failure this work exists to remove.
	// Every upload handler refuses while it is set.
	policyErr error

	// quotaLocks serialises the check-write-record window per user.
	//
	// Without it the quota is advisory: two concurrent uploads both read the
	// same "used" figure, both find room, and both land. Per user rather than
	// global so one user's slow 500 MB upload does not block everyone else's.
	quotaLocks sync.Map // userID -> *sync.Mutex

	// activeUploadSessions stores chunked upload sessions in memory.
	activeUploadSessions sync.Map

	// cleanupStop is closed to signal the cleanup goroutine to exit.
	cleanupStop chan struct{}
}

// NewService creates a new file service using the configured upload policy.
//
// A policy that will not resolve is recorded, not swallowed: uploads are then
// refused with 503 rather than accepted under settings nobody chose.
func NewService(store *files.FileMetadataStore, storagePath string) *Service {
	policy, err := ResolveUploadPolicy()
	svc := &Service{
		fileStore:       store,
		fileStoragePath: storagePath,
		policy:          policy,
		policyErr:       err,
	}
	if err == nil {
		LogPolicy(policy)
	} else {
		log.Printf("FILE_UPLOAD_POLICY | UNRESOLVED, all uploads will be refused: %v", err)
	}
	return svc
}

// NewServiceWithUploadPolicy creates a file service with an explicit policy,
// bypassing configuration lookup. For tests and for callers that have already
// resolved a policy themselves.
func NewServiceWithUploadPolicy(store *files.FileMetadataStore, storagePath string, policy UploadPolicy) *Service {
	return &Service{
		fileStore:       store,
		fileStoragePath: storagePath,
		policy:          policy,
	}
}

// UploadPolicy reports the policy this service is enforcing.
func (svc *Service) UploadPolicy() UploadPolicy { return svc.policy }

// ADMISSION CHECKS
//
// Both upload routes - the multipart one and the chunked one - go through
// these. Neither may store a file without them, or the two routes drift and
// the chunked one becomes the way around the controls.

// lockUserQuota takes the per-user quota lock and returns its release.
func (svc *Service) lockUserQuota(userID string) func() {
	v, _ := svc.quotaLocks.LoadOrStore(userID, &sync.Mutex{})
	mu := v.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

// admitPolicy reports whether this service is in a state to accept uploads at
// all. False means a refusal has already been written.
func (svc *Service) admitPolicy(w http.ResponseWriter) bool {
	if svc.policyErr != nil {
		writePolicyUnresolved(w, svc.policyErr)
		return false
	}
	return true
}

// admitQuota reports whether userID may store incoming more bytes. False means
// a refusal has already been written.
//
// Caller must hold the user's quota lock, so that the figure this reads is
// still true when the file lands.
func (svc *Service) admitQuota(w http.ResponseWriter, store *files.FileMetadataStore, userID string, incoming int64) bool {
	if err := store.CheckQuota(userID, incoming, svc.policy.QuotaBytes); err != nil {
		log.Printf("FILE_UPLOAD_REFUSED | reason=quota user=%s incoming=%d err=%v", userID, incoming, err)
		writeQuotaProblem(w, err)
		return false
	}
	return true
}

// admitQuotaForSession is admitQuota for the session-creation route, which
// runs outside the per-user quota lock. It takes the lock itself.
//
// Advisory by nature: the session it guards may complete much later, so it can
// only say "there is no room right now". The binding check is the one in the
// completion handler.
func (svc *Service) admitQuotaForSession(w http.ResponseWriter, store *files.FileMetadataStore, userID string, declared int64) bool {
	unlock := svc.lockUserQuota(userID)
	defer unlock()
	return svc.admitQuota(w, store, userID, declared)
}

// uploadedChunkBytes is how many bytes actually landed on disk for a session.
//
// The client-declared TotalSize is not used for the binding quota check: it is
// an unverified number in a request body, and a client that wants to exceed
// its quota would simply understate it.
func (svc *Service) uploadedChunkBytes(sessionID string, session *UploadSession) int64 {
	chunkDir := filepath.Join(svc.fileStoragePath, "chunks", sessionID)
	var total int64
	for i := 0; i < session.TotalChunks; i++ {
		info, err := os.Stat(filepath.Join(chunkDir, fmt.Sprintf("chunk_%04d", i)))
		if err != nil {
			// A chunk that cannot be stated is a broken reassembly, which the
			// loop below reports properly. Charge the declared size here so
			// this function never under-counts into a quota bypass.
			return session.TotalSize
		}
		total += info.Size()
	}
	return total
}

// admitScan reports whether the file at path passed the virus scan. False
// means a refusal has already been written AND the file has been removed.
//
// The three outcomes are kept apart deliberately:
//
//	policy off        no scan is attempted; nothing pretends one happened
//	verdict clean     proceed
//	verdict infected  422, file deleted
//	no verdict        503, file deleted - NEVER accepted
//
// That last line is the whole point of P1-10. The scanner it calls used to
// answer "clean" when clamd was unreachable; it now returns an error, and this
// is the caller that must not turn that error back into an acceptance.
func (svc *Service) admitScan(w http.ResponseWriter, path, displayName string) bool {
	if svc.policy.Scan != files.ScanRequired {
		return true
	}
	if svc.policy.Scanner == nil {
		// Unreachable via ResolveUploadPolicy, which always builds a scanner
		// for ScanRequired. Refuse rather than skip: "required but no scanner
		// configured" must never read as "scanned and clean".
		os.Remove(path)
		writeScannerUnavailable(w, errors.New("no scanner is configured"))
		return false
	}

	infected, err := svc.policy.Scanner.Scan(path)
	if err != nil {
		os.Remove(path)
		log.Printf("FILE_UPLOAD_REFUSED | reason=unscannable file=%s err=%v", displayName, err)
		writeScannerUnavailable(w, err)
		return false
	}
	if infected {
		os.Remove(path)
		log.Printf("FILE_UPLOAD_REFUSED | reason=infected file=%s", displayName)
		writeInfected(w, displayName)
		return false
	}
	return true
}

// RegisterRoutes registers all file routes on the given mux.
//
// Write operations (upload, delete, chunked upload) are gated by the "files"
// scope via RequireScopeOrAdmin. Read operations (download, list, thumbnail,
// text extraction) require only authentication (handled by the global JWT
// middleware in the chain).
// BOTH PREFIXES, NOT ONE. FINISH.md P0-288, and P0-259 is the reason it is not
// cosmetic: `content-panel-file.tsx` requested `/api/v1/files/{id}/text` and
// this package registered only `/v1/...`, so every in-chat file preview 404'd
// and nothing in the tree noticed. `apiFetch`'s default base is `/api/v1`, so
// the two directions are NOT symmetric -- a `/v1`-only route is a latent 404
// waiting for the first client call that does not override the base, and this
// package had nine of them.
//
// The loop is the shape `projects/service.go` already uses, and the route
// scanner in openapi_contract_test.go resolves `[]string{"/v1", "/api/v1"}`
// concatenations, so both spellings appear in the inventory rather than one.
// This is what `Server.route` does for routes registered on the main server;
// a service package that takes a bare *http.ServeMux has to do it itself, and
// the ones that forgot are exactly the ones that 404'd.
func (svc *Service) RegisterRoutes(mux *http.ServeMux) {
	fileScope := httputil.RequireScopeOrAdmin("files")

	for _, prefix := range []string{"/v1", "/api/v1"} {
		// Read-only file operations (no scope required beyond auth)
		mux.HandleFunc("GET "+prefix+"/files/{id}", svc.handleDownloadFile)
		mux.HandleFunc("GET "+prefix+"/files/{id}/thumbnail", svc.handleGetThumbnail)
		mux.HandleFunc("GET "+prefix+"/files/{id}/text", svc.handleGetFileText)
		mux.HandleFunc("GET "+prefix+"/files", svc.handleListFiles)

		// Write file operations — require "files" scope or admin role.
		// The scope middleware wraps the handler for BOTH spellings; wrapping
		// only one would leave the other as an ungated alias, which is the
		// hazard Server.routeHandler's own comment warns about.
		mux.Handle("POST "+prefix+"/files", fileScope(http.HandlerFunc(svc.handleUploadFile)))
		mux.Handle("DELETE "+prefix+"/files/{id}", fileScope(http.HandlerFunc(svc.handleDeleteFile)))

		// Chunked upload operations — require "files" scope or admin role
		mux.Handle("POST "+prefix+"/files/upload-session", fileScope(http.HandlerFunc(svc.handleCreateUploadSession)))
		mux.Handle("PUT "+prefix+"/files/upload-session/{id}/chunks/{index}", fileScope(http.HandlerFunc(svc.handleUploadChunk)))
		mux.Handle("POST "+prefix+"/files/upload-session/{id}/complete", fileScope(http.HandlerFunc(svc.handleCompleteUploadSession)))
	}
}

// STORE ACCESSOR

// getFileStore returns the file metadata store, or writes a 503 error if not configured.
func (svc *Service) getFileStore(w http.ResponseWriter) *files.FileMetadataStore {
	if svc.fileStore == nil {
		httputil.WriteProblem(w, httputil.ProblemServerUnavailable("file storage not configured"))
		return nil
	}
	return svc.fileStore
}

// SANITIZATION HELPERS

// sanitizeForError strips HTML-sensitive characters and truncates user-supplied
// strings before embedding them in error messages, preventing reflected XSS.
func sanitizeForError(s string) string {
	s = strings.ReplaceAll(s, "<", "&lt;")
	s = strings.ReplaceAll(s, ">", "&gt;")
	if len(s) > 100 {
		s = s[:100] + "..."
	}
	return s
}

// POST /v1/files -- Upload a file

// handleUploadFile handles POST /v1/files.
// Accepts multipart/form-data with field "file" and optional "purpose".
// Validates file type, size, extension, and magic bytes before storing.
func (svc *Service) handleUploadFile(w http.ResponseWriter, r *http.Request) {
	store := svc.getFileStore(w)
	if store == nil {
		return
	}

	if !svc.admitPolicy(w) {
		return
	}

	userID := httputil.GetUserID(r)

	// Hold the user's quota lock for the whole check-write-record window. Read
	// early so an unlock is always paired with the lock, even on the error
	// paths below.
	unlockQuota := svc.lockUserQuota(userID)
	defer unlockQuota()

	// Parse multipart form
	if err := r.ParseMultipartForm(MaxUploadFormSize); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationBodyTooLarge(MaxUploadFormSize))
		return
	}

	// Get file from form
	file, handler, err := r.FormFile("file")
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("file", "file is required in multipart form field 'file'"))
		return
	}
	defer file.Close()

	purpose := r.FormValue("purpose")
	originalFilename := handler.Filename

	// 1. Check blocked extensions
	if files.IsBlockedExtension(originalFilename) {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:file:blocked_extension",
			Title:  "Blocked File Extension",
			Status: 400,
			Detail: fmt.Sprintf("Files with extension '%s' are not allowed.", sanitizeForError(filepath.Ext(originalFilename))),
		})
		return
	}

	// 2. Detect and validate MIME type
	contentType := handler.Header.Get("Content-Type")
	if contentType == "" || contentType == "application/octet-stream" {
		// Try to detect from extension
		contentType = detectMimeType(originalFilename)
	}

	if !files.IsAllowedMimeType(contentType) {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:file:invalid_type",
			Title:  "Invalid File Type",
			Status: 400,
			Detail: fmt.Sprintf("MIME type '%s' is not allowed.", sanitizeForError(contentType)),
		})
		return
	}

	// 3. Check size limit for this type
	sizeLimit := files.GetSizeLimit(contentType)
	if handler.Size > sizeLimit {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:file:too_large",
			Title:  "File Too Large",
			Status: 413,
			Detail: fmt.Sprintf("File size %d bytes exceeds limit of %d bytes for type '%s'.", handler.Size, sizeLimit, sanitizeForError(contentType)),
		})
		return
	}

	// 3b. Per-user storage quota (P1-11).
	//
	// Checked here, before a single byte is written to the user's directory,
	// using the part length Go recorded while parsing the form. Refusing after
	// the write would still be correct, but it would let a user over quota
	// consume the disk anyway on every attempt.
	if !svc.admitQuota(w, store, userID, handler.Size) {
		return
	}

	// 4. Read first bytes for magic bytes validation
	headerBytes := make([]byte, 16)
	n, _ := file.Read(headerBytes)
	headerBytes = headerBytes[:n]

	detectedType, isExec := files.ValidateMagicBytes(headerBytes)
	if isExec {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:file:executable_detected",
			Title:  "Executable File Detected",
			Status: 400,
			Detail: fmt.Sprintf("File appears to be an executable (%s). Executables are not allowed.", sanitizeForError(detectedType)),
		})
		return
	}

	// Seek back to beginning after reading magic bytes
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// 5. Generate file ID and paths.
	//
	// FINISH.md P0-250. This fails closed: when the entropy source cannot
	// answer, the upload is REFUSED rather than stored under a guessable id.
	// The id is the capability -- it is the whole of the URL that reads,
	// extracts text from and deletes this file.
	fileID, err := files.GenerateFileID()
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerUnavailable(
			"cannot mint a file id: the system entropy source failed. The upload was refused "+
				"rather than stored under a predictable id."))
		return
	}
	sanitizedName := files.SanitizeFilename(originalFilename)
	ext := filepath.Ext(sanitizedName)
	storageName := fileID + ext

	// Create user directory
	userDir := filepath.Join(svc.fileStoragePath, userID)
	if err := os.MkdirAll(userDir, 0755); err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// 6. Write file to disk
	destPath := filepath.Join(userDir, storageName)
	dst, err := os.Create(destPath)
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	written, err := io.Copy(dst, file)
	closeErr := dst.Close()
	if err != nil {
		os.Remove(destPath)
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}
	if closeErr != nil {
		os.Remove(destPath)
		httputil.WriteProblem(w, httputil.ProblemServerInternal(fmt.Errorf("failed to finalize file write: %w", closeErr)))
		return
	}

	// 6b. Virus scan (P1-10).
	//
	// After the write because the scanner takes a path, and before the
	// thumbnail and the metadata record so that an infected file never becomes
	// a listable, downloadable object. admitScan deletes the file itself on
	// both refusal paths.
	if !svc.admitScan(w, destPath, originalFilename) {
		return
	}

	// 7. Generate thumbnail placeholder for images
	var thumbnailURL string
	if strings.HasPrefix(contentType, "image/") {
		thumbName := fileID + thumbnailSuffix + ext
		thumbPath := filepath.Join(userDir, thumbName)
		// Placeholder: copy the original as thumbnail
		// A real implementation would use an image processing library to resize.
		// Use a closure so file handles are closed promptly instead of leaking until handler return.
		func() {
			src, err := os.Open(destPath)
			if err != nil {
				return
			}
			defer src.Close()
			thumbDst, err := os.Create(thumbPath)
			if err != nil {
				return
			}
			defer thumbDst.Close()
			if _, copyErr := io.Copy(thumbDst, src); copyErr != nil {
				if rmErr := os.Remove(thumbPath); rmErr != nil {
					log.Printf("DEBUG: thumbnail cleanup failed: %v", rmErr)
				}
				log.Printf("THUMBNAIL_COPY_ERROR | file_id=%s error=%v", fileID, copyErr)
			} else {
				thumbnailURL = fmt.Sprintf("/v1/files/%s/thumbnail", fileID)
			}
		}()
	}

	// 8. Save metadata
	meta := &files.FileMetadata{
		ID:               fileID,
		Filename:         sanitizedName,
		OriginalFilename: originalFilename,
		MimeType:         contentType,
		SizeBytes:        written,
		OriginalSize:     handler.Size,
		Purpose:          purpose,
		URL:              fmt.Sprintf("/v1/files/%s", fileID),
		ThumbnailURL:     thumbnailURL,
		UserID:           userID,
		CreatedAt:        time.Now(),
		Status:           files.FileStatusReady,
	}

	if err := store.Save(meta); err != nil {
		os.Remove(destPath)
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// 9. Audit log
	auditid.LogEvent(r.Context(), "", "file.upload", map[string]string{
		"file_id":  fileID,
		"filename": sanitizedName,
		"size":     fmt.Sprintf("%d", written),
		"type":     contentType,
	})

	httputil.WriteJSON(w, http.StatusCreated, meta)
}

// GET /v1/files/{id} -- Download a file

// handleDownloadFile handles GET /v1/files/{id}.
// Streams the file with proper Content-Type and Content-Disposition headers.
func (svc *Service) handleDownloadFile(w http.ResponseWriter, r *http.Request) {
	store := svc.getFileStore(w)
	if store == nil {
		return
	}

	fileID := r.PathValue("id")
	if fileID == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("id", "file ID is required"))
		return
	}

	// Sanitize ID to prevent path traversal
	if !isValidFileID(fileID) {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("id", "invalid file ID format"))
		return
	}

	userID := httputil.GetUserID(r)

	meta, err := store.Get(fileID)
	if err != nil {
		if errors.Is(err, files.ErrFileNotFound) {
			httputil.WriteProblem(w, httputil.ProblemResourceNotFound("File", fileID))
			return
		}
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// Verify ownership (unless userID is empty, i.e., no auth)
	if userID != "" && meta.UserID != userID {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("File", fileID))
		return
	}

	// Find file on disk
	filePath := svc.resolveFilePath(meta)
	f, err := os.Open(filePath)
	if err != nil {
		if os.IsNotExist(err) {
			httputil.WriteProblem(w, httputil.ProblemResourceNotFound("File", fileID))
			return
		}
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}
	defer f.Close()

	// Audit log
	auditid.LogEvent(r.Context(), "", "file.download", map[string]string{
		"file_id":  fileID,
		"filename": meta.Filename,
	})

	// Set Content-Length so clients can show download progress and validate integrity.
	if stat, err := f.Stat(); err == nil {
		w.Header().Set("Content-Length", strconv.FormatInt(stat.Size(), 10))
	}

	// Set headers and stream.
	// Use inline disposition for previewable types (PDF, images) so iframes
	// and browser tabs can render them; attachment for everything else.
	w.Header().Set("Content-Type", meta.MimeType)
	disposition := "attachment"
	if meta.MimeType == "application/pdf" || strings.HasPrefix(meta.MimeType, "image/") {
		disposition = "inline"
		// Allow embedding in iframe from desktop app (override SecurityHeadersMiddleware).
		// Safe: file content is user-generated (codegen output), not user-supplied HTML.
		w.Header().Del("X-Frame-Options")
		w.Header().Del("Content-Security-Policy")
	}
	// Sanitize filename to prevent header injection (strip control chars, quotes, newlines)
	safeName := strings.Map(func(r rune) rune {
		if r == '"' || r == '\n' || r == '\r' || r < 32 {
			return '_'
		}
		return r
	}, meta.OriginalFilename)
	w.Header().Set("Content-Disposition",
		fmt.Sprintf(`%s; filename="%s"`, disposition, safeName))
	if _, err := io.Copy(w, f); err != nil {
		log.Printf("FILE_DOWNLOAD_ERROR | file_id=%s user=%s error=%v", fileID, userID, err)
	}
}

// GET /v1/files/{id}/text -- Extract plain text from any supported file

// handleGetFileText returns the extracted text content of a file.
// For binary formats (PDF, DOCX, PPTX, XLSX) it uses the files.ExtractText() pipeline.
// For text-based files it returns the raw content. Returns 422 for unsupported types.
func (svc *Service) handleGetFileText(w http.ResponseWriter, r *http.Request) {
	store := svc.getFileStore(w)
	if store == nil {
		return
	}

	fileID := r.PathValue("id")
	if fileID == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("id", "file ID is required"))
		return
	}
	if !isValidFileID(fileID) {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("id", "invalid file ID format"))
		return
	}

	userID := httputil.GetUserID(r)
	meta, err := store.Get(fileID)
	if err != nil {
		if errors.Is(err, files.ErrFileNotFound) {
			httputil.WriteProblem(w, httputil.ProblemResourceNotFound("File", fileID))
			return
		}
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	if userID != "" && meta.UserID != userID {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("File", fileID))
		return
	}

	filePath := svc.resolveFilePath(meta)
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")

	// Binary format extraction (PDF, DOCX, PPTX, XLSX).
	if files.HasExtractor(meta.MimeType) {
		text, err := files.ExtractText(filePath, meta.MimeType)
		if err != nil {
			httputil.WriteProblem(w, httputil.ProblemServerInternal(fmt.Errorf("extract text: %w", err)))
			return
		}
		if len(text) > 500_000 {
			text = text[:500_000] + "\n... [truncated]"
		}
		w.Write([]byte(text))
		return
	}

	// Text-based files: return raw content.
	if strings.HasPrefix(meta.MimeType, "text/") ||
		meta.MimeType == "application/json" ||
		meta.MimeType == "application/xml" {
		data, err := os.ReadFile(filePath)
		if err != nil {
			httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
			return
		}
		if len(data) > 500_000 {
			data = data[:500_000]
			data = append(data, []byte("\n... [truncated]")...)
		}
		w.Write(data)
		return
	}

	// Unsupported type.
	http.Error(w, "Text extraction not supported for this file type", http.StatusUnprocessableEntity)
}

// GET /v1/files/{id}/thumbnail -- Download thumbnail

// handleGetThumbnail handles GET /v1/files/{id}/thumbnail.
// Implements lazy thumbnail generation: if a cached thumbnail exists it is served
// directly; otherwise, for supported image types, a thumbnail is generated on-demand,
// cached to disk, and then served.
func (svc *Service) handleGetThumbnail(w http.ResponseWriter, r *http.Request) {
	store := svc.getFileStore(w)
	if store == nil {
		return
	}

	fileID := r.PathValue("id")
	if fileID == "" || !isValidFileID(fileID) {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("id", "file ID is required"))
		return
	}

	userID := httputil.GetUserID(r)

	meta, err := store.Get(fileID)
	if err != nil {
		if errors.Is(err, files.ErrFileNotFound) {
			httputil.WriteProblem(w, httputil.ProblemResourceNotFound("File", fileID))
			return
		}
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	if userID != "" && meta.UserID != userID {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("File", fileID))
		return
	}

	// Check if the file type supports thumbnails
	if !thumbnailMimeTypes[meta.MimeType] {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:file:no_thumbnail",
			Title:  "No Thumbnail Available",
			Status: 404,
			Detail: fmt.Sprintf("Thumbnails are not supported for MIME type '%s'.", meta.MimeType),
		})
		return
	}

	// Resolve thumbnail cache path (always JPEG)
	thumbName := fileID + thumbnailSuffix + ".jpg"
	userDir := filepath.Join(svc.fileStoragePath, meta.UserID)
	thumbPath := filepath.Join(userDir, thumbName)

	// Try to serve cached thumbnail
	if f, err := os.Open(thumbPath); err == nil {
		defer f.Close()
		if stat, statErr := f.Stat(); statErr == nil {
			w.Header().Set("Content-Length", strconv.FormatInt(stat.Size(), 10))
		}
		w.Header().Set("Content-Type", "image/jpeg")
		w.Header().Set("Content-Disposition",
			fmt.Sprintf(`inline; filename="thumb_%s.jpg"`, fileID))
		if _, copyErr := io.Copy(w, f); copyErr != nil {
			log.Printf("THUMBNAIL_SERVE_ERROR | file_id=%s error=%v", fileID, copyErr)
		}
		return
	}

	// Generate thumbnail on-demand
	srcPath := svc.resolveFilePath(meta)
	thumbData, err := generateThumbnail(srcPath, meta.MimeType)
	if err != nil {
		log.Printf("THUMBNAIL_ERROR | file_id=%s error=%v", fileID, err)
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// Cache to disk
	if err := os.MkdirAll(userDir, 0755); err == nil {
		_ = os.WriteFile(thumbPath, thumbData, 0644)
	}

	// Update metadata thumbnail URL if not set
	if meta.ThumbnailURL == "" {
		meta.ThumbnailURL = fmt.Sprintf("/v1/files/%s/thumbnail", fileID)
		_ = store.Save(meta)
	}

	// Audit log
	auditid.LogEvent(r.Context(), "", "file.thumbnail.generate", map[string]string{
		"file_id": fileID,
		"size":    fmt.Sprintf("%d", len(thumbData)),
	})

	log.Printf("THUMBNAIL_GENERATED | file_id=%s size=%d", fileID, len(thumbData))

	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Content-Disposition",
		fmt.Sprintf(`inline; filename="thumb_%s.jpg"`, fileID))
	w.Write(thumbData)
}

// GET /v1/files -- List files for user

// handleListFiles handles GET /v1/files.
// Returns all file metadata for the authenticated user.
func (svc *Service) handleListFiles(w http.ResponseWriter, r *http.Request) {
	store := svc.getFileStore(w)
	if store == nil {
		return
	}

	userID := httputil.GetUserID(r)

	filesList, err := store.List(userID)
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	if filesList == nil {
		filesList = []files.FileMetadata{}
	}

	httputil.WriteJSON(w, http.StatusOK, filesList)
}

// DELETE /v1/files/{id} -- Delete a file

// handleDeleteFile handles DELETE /v1/files/{id}.
// Removes both the file on disk and its metadata.
func (svc *Service) handleDeleteFile(w http.ResponseWriter, r *http.Request) {
	store := svc.getFileStore(w)
	if store == nil {
		return
	}

	fileID := r.PathValue("id")
	if fileID == "" || !isValidFileID(fileID) {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("id", "file ID is required"))
		return
	}

	userID := httputil.GetUserID(r)

	// Load metadata to get file paths and verify ownership
	meta, err := store.Get(fileID)
	if err != nil {
		if errors.Is(err, files.ErrFileNotFound) {
			httputil.WriteProblem(w, httputil.ProblemResourceNotFound("File", fileID))
			return
		}
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	if userID != "" && meta.UserID != userID {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("File", fileID))
		return
	}

	// Remove file from disk
	filePath := svc.resolveFilePath(meta)
	os.Remove(filePath)

	// Remove thumbnail if it exists.
	// On-demand thumbnail generation always saves as .jpg (see handleGetThumbnail),
	// but the initial upload path used the original extension. Try both to ensure
	// cleanup regardless of which path created the thumbnail.
	if meta.ThumbnailURL != "" {
		thumbNameJPG := fileID + thumbnailSuffix + ".jpg"
		thumbPathJPG := filepath.Join(svc.fileStoragePath, meta.UserID, thumbNameJPG)
		os.Remove(thumbPathJPG)

		// Also try original extension in case the upload-time thumbnail used it.
		ext := filepath.Ext(meta.Filename)
		if ext != ".jpg" {
			thumbNameOrig := fileID + thumbnailSuffix + ext
			thumbPathOrig := filepath.Join(svc.fileStoragePath, meta.UserID, thumbNameOrig)
			os.Remove(thumbPathOrig)
		}
	}

	// Remove metadata
	if err := store.Delete(fileID); err != nil {
		if errors.Is(err, files.ErrFileNotFound) {
			httputil.WriteProblem(w, httputil.ProblemResourceNotFound("File", fileID))
			return
		}
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// Audit log
	auditid.LogEvent(r.Context(), "", "file.delete", map[string]string{
		"file_id":  fileID,
		"filename": meta.Filename,
	})

	w.WriteHeader(http.StatusNoContent)
}

// POST /v1/files/upload-session -- Create chunked upload session

// handleCreateUploadSession handles POST /v1/files/upload-session.
func (svc *Service) handleCreateUploadSession(w http.ResponseWriter, r *http.Request) {
	store := svc.getFileStore(w)
	if store == nil {
		return
	}

	if !svc.admitPolicy(w) {
		return
	}

	userID := httputil.GetUserID(r)

	var req CreateUploadSessionRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	// Validate filename
	if req.Filename == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("filename", "filename is required"))
		return
	}

	// Check blocked extensions
	if files.IsBlockedExtension(req.Filename) {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:file:blocked_extension",
			Title:  "Blocked File Extension",
			Status: 400,
			Detail: fmt.Sprintf("Files with extension '%s' are not allowed.", filepath.Ext(req.Filename)),
		})
		return
	}

	// Validate MIME type
	if req.MimeType == "" {
		req.MimeType = detectMimeType(req.Filename)
	}
	if !files.IsAllowedMimeType(req.MimeType) {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:file:invalid_type",
			Title:  "Invalid File Type",
			Status: 400,
			Detail: fmt.Sprintf("MIME type '%s' is not allowed.", req.MimeType),
		})
		return
	}

	// Validate size
	if req.TotalSize <= 0 {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("total_size", "total_size must be positive"))
		return
	}
	if req.TotalSize > MaxChunkedFileSize {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:file:too_large",
			Title:  "File Too Large",
			Status: 413,
			Detail: fmt.Sprintf("Total size %d exceeds maximum of %d bytes.", req.TotalSize, MaxChunkedFileSize),
		})
		return
	}

	// Storage quota, on the declared size (P1-11).
	//
	// The binding check is in the completion handler, against the bytes that
	// actually arrived - a client is free to lie here. This one exists so a
	// client that told the truth is told "no room" before it spends twenty
	// minutes uploading 500 MB that will be rejected at the end.
	if !svc.admitQuotaForSession(w, store, userID, req.TotalSize) {
		return
	}

	// Calculate chunks
	chunkSize := DefaultChunkSize
	if chunkSize <= 0 {
		chunkSize = 1024 * 1024 // 1MB fallback
	}
	totalChunks := int((req.TotalSize + chunkSize - 1) / chunkSize)

	// Generate session ID.
	//
	// P0-260: minted before the chunk directory is created, so a failure leaves
	// no half-made session on disk.
	sessionID, idErr := generateSessionID()
	if idErr != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(idErr))
		return
	}

	// Create chunk storage directory
	chunkDir := filepath.Join(svc.fileStoragePath, "chunks", sessionID)
	if err := os.MkdirAll(chunkDir, 0755); err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	session := &UploadSession{
		ID:             sessionID,
		Filename:       req.Filename,
		MimeType:       req.MimeType,
		TotalSize:      req.TotalSize,
		ChunkSize:      chunkSize,
		TotalChunks:    totalChunks,
		UploadedChunks: make(map[int]bool),
		UserID:         userID,
		Purpose:        req.Purpose,
		CreatedAt:      time.Now(),
	}

	svc.activeUploadSessions.Store(sessionID, session)

	httputil.WriteJSON(w, http.StatusCreated, CreateUploadSessionResponse{
		SessionID:   sessionID,
		ChunkSize:   chunkSize,
		TotalChunks: totalChunks,
		ExpiresAt:   session.CreatedAt.Add(sessionExpiry).Format(time.RFC3339),
	})
}

// PUT /v1/files/upload-session/{id}/chunks/{index} -- Upload a chunk

// handleUploadChunk handles PUT /v1/files/upload-session/{id}/chunks/{index}.
func (svc *Service) handleUploadChunk(w http.ResponseWriter, r *http.Request) {
	sessionID := r.PathValue("id")
	indexStr := r.PathValue("index")

	if sessionID == "" || indexStr == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("id", "session ID and chunk index are required"))
		return
	}

	// Validate session ID format (strict allowlist prevents path traversal including URL-encoded variants)
	if !validSessionIDRegex.MatchString(sessionID) {
		http.Error(w, "invalid session ID", http.StatusBadRequest)
		return
	}

	chunkIndex, err := strconv.Atoi(indexStr)
	if err != nil || chunkIndex < 0 {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("index", "chunk index must be a non-negative integer"))
		return
	}

	// Look up session
	val, ok := svc.activeUploadSessions.Load(sessionID)
	if !ok {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("UploadSession", sessionID))
		return
	}
	session := val.(*UploadSession)

	// Ownership check: the caller must be the session owner.
	callerID := httputil.GetUserID(r)
	if session.UserID != callerID {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("UploadSession", sessionID))
		return
	}

	// Check expiry
	if time.Since(session.CreatedAt) > sessionExpiry {
		svc.activeUploadSessions.Delete(sessionID)
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:file:session_expired",
			Title:  "Upload Session Expired",
			Status: 410,
			Detail: "This upload session has expired.",
		})
		return
	}

	// Validate chunk index
	if chunkIndex >= session.TotalChunks {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("index",
			fmt.Sprintf("chunk index %d out of range (0-%d)", chunkIndex, session.TotalChunks-1)))
		return
	}

	// Read chunk data
	data, err := io.ReadAll(io.LimitReader(r.Body, session.ChunkSize+1024)) // small buffer for overhead
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// Write chunk to disk
	chunkPath := filepath.Join(svc.fileStoragePath, "chunks", sessionID, fmt.Sprintf("chunk_%04d", chunkIndex))
	if err := os.WriteFile(chunkPath, data, 0644); err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// Mark chunk as uploaded
	session.mu.Lock()
	session.UploadedChunks[chunkIndex] = true
	uploadedCount := len(session.UploadedChunks)
	session.mu.Unlock()

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"chunk_index":     chunkIndex,
		"uploaded_chunks": uploadedCount,
		"total_chunks":    session.TotalChunks,
		"complete":        uploadedCount == session.TotalChunks,
	})
}

// POST /v1/files/upload-session/{id}/complete -- Reassemble chunks

// handleCompleteUploadSession handles POST /v1/files/upload-session/{id}/complete.
func (svc *Service) handleCompleteUploadSession(w http.ResponseWriter, r *http.Request) {
	store := svc.getFileStore(w)
	if store == nil {
		return
	}

	if !svc.admitPolicy(w) {
		return
	}

	sessionID := r.PathValue("id")
	if sessionID == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("id", "session ID is required"))
		return
	}

	// Validate session ID format (strict allowlist prevents path traversal including URL-encoded variants)
	if !validSessionIDRegex.MatchString(sessionID) {
		http.Error(w, "invalid session ID", http.StatusBadRequest)
		return
	}

	// Look up session
	val, ok := svc.activeUploadSessions.Load(sessionID)
	if !ok {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("UploadSession", sessionID))
		return
	}
	session := val.(*UploadSession)

	// Ownership check: the caller must be the session owner.
	callerID := httputil.GetUserID(r)
	if session.UserID != callerID {
		httputil.WriteProblem(w, httputil.ProblemResourceNotFound("UploadSession", sessionID))
		return
	}

	// Hold the user's quota lock across reassembly and the metadata write, so
	// the multipart route cannot slip a file in between this check and the
	// Save below.
	unlockQuota := svc.lockUserQuota(session.UserID)
	defer unlockQuota()

	// Verify all chunks uploaded
	session.mu.Lock()
	uploadedCount := len(session.UploadedChunks)
	session.mu.Unlock()

	if uploadedCount != session.TotalChunks {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:   "urn:rigrun:error:file:incomplete_upload",
			Title:  "Incomplete Upload",
			Status: 400,
			Detail: fmt.Sprintf("Only %d of %d chunks uploaded.", uploadedCount, session.TotalChunks),
		})
		return
	}

	// Storage quota against the bytes that actually arrived (P1-11).
	//
	// Recomputed here rather than trusted from session creation: the user may
	// have uploaded other files in the meantime, and the chunks that landed
	// are the authority on size, not the total_size the client declared.
	if !svc.admitQuota(w, store, session.UserID, svc.uploadedChunkBytes(sessionID, session)) {
		return
	}

	// Generate file ID and paths. FINISH.md P0-250: fails closed, same as the
	// single-shot upload path above.
	fileID, err := files.GenerateFileID()
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerUnavailable(
			"cannot mint a file id: the system entropy source failed. The upload was refused "+
				"rather than stored under a predictable id."))
		return
	}
	sanitizedName := files.SanitizeFilename(session.Filename)
	ext := filepath.Ext(sanitizedName)
	storageName := fileID + ext

	userDir := filepath.Join(svc.fileStoragePath, session.UserID)
	if err := os.MkdirAll(userDir, 0755); err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// Reassemble chunks into final file
	destPath := filepath.Join(userDir, storageName)
	dst, err := os.Create(destPath)
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	var totalWritten int64
	chunkDir := filepath.Join(svc.fileStoragePath, "chunks", sessionID)

	for i := 0; i < session.TotalChunks; i++ {
		chunkPath := filepath.Join(chunkDir, fmt.Sprintf("chunk_%04d", i))
		chunkData, err := os.ReadFile(chunkPath)
		if err != nil {
			dst.Close()
			os.Remove(destPath)
			os.RemoveAll(chunkDir)
			svc.activeUploadSessions.Delete(sessionID)
			httputil.WriteProblem(w, httputil.ProblemServerInternal(fmt.Errorf("failed to read chunk %d: %w", i, err)))
			return
		}
		n, err := dst.Write(chunkData)
		if err != nil {
			dst.Close()
			os.Remove(destPath)
			os.RemoveAll(chunkDir)
			svc.activeUploadSessions.Delete(sessionID)
			httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
			return
		}
		totalWritten += int64(n)
	}
	dst.Close()

	// Validate magic bytes on reassembled file
	f, err := os.Open(destPath)
	if err == nil {
		headerBytes := make([]byte, 16)
		n, _ := f.Read(headerBytes)
		f.Close()
		headerBytes = headerBytes[:n]

		_, isExec := files.ValidateMagicBytes(headerBytes)
		if isExec {
			os.Remove(destPath)
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:   "urn:rigrun:error:file:executable_detected",
				Title:  "Executable File Detected",
				Status: 400,
				Detail: "Reassembled file appears to be an executable. Executables are not allowed.",
			})
			// Clean up chunks
			os.RemoveAll(chunkDir)
			svc.activeUploadSessions.Delete(sessionID)
			return
		}
	}

	// Virus scan the reassembled file (P1-10).
	//
	// The chunked route needs this as much as the multipart one: scanning
	// individual chunks would be worse than useless, because a signature split
	// across a chunk boundary matches neither half.
	if !svc.admitScan(w, destPath, session.Filename) {
		os.RemoveAll(chunkDir)
		svc.activeUploadSessions.Delete(sessionID)
		return
	}

	// Save metadata
	meta := &files.FileMetadata{
		ID:               fileID,
		Filename:         sanitizedName,
		OriginalFilename: session.Filename,
		MimeType:         session.MimeType,
		SizeBytes:        totalWritten,
		OriginalSize:     session.TotalSize,
		Purpose:          session.Purpose,
		URL:              fmt.Sprintf("/v1/files/%s", fileID),
		UserID:           session.UserID,
		CreatedAt:        time.Now(),
		Status:           files.FileStatusReady,
	}

	if err := store.Save(meta); err != nil {
		os.Remove(destPath)
		os.RemoveAll(chunkDir)
		svc.activeUploadSessions.Delete(sessionID)
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	// Clean up chunk directory
	os.RemoveAll(chunkDir)
	svc.activeUploadSessions.Delete(sessionID)

	// Audit log
	auditid.LogUserEvent(session.UserID, "", "file.upload", map[string]string{
		"file_id":  fileID,
		"filename": sanitizedName,
		"size":     fmt.Sprintf("%d", totalWritten),
		"type":     session.MimeType,
		"method":   "chunked",
	})

	httputil.WriteJSON(w, http.StatusCreated, meta)
}

// BACKGROUND CLEANUP
//
// Periodically scans activeUploadSessions and removes expired entries along
// with their chunk directories on disk. Without this, abandoned upload sessions
// (e.g., client crashes mid-upload) leak memory and disk space indefinitely.

// StartChunkedUploadCleanup starts a background goroutine that periodically
// removes expired upload sessions and their chunk data from disk.
func (svc *Service) StartChunkedUploadCleanup() {
	svc.cleanupStop = make(chan struct{})
	go func() {
		ticker := time.NewTicker(1 * time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-svc.cleanupStop:
				return
			case <-ticker.C:
				svc.cleanExpiredUploadSessions()
			}
		}
	}()
}

// StopChunkedUploadCleanup signals the background cleanup goroutine to stop.
// Safe to call even if StartChunkedUploadCleanup was never called.
func (svc *Service) StopChunkedUploadCleanup() {
	if svc.cleanupStop != nil {
		select {
		case <-svc.cleanupStop:
			// Already closed.
		default:
			close(svc.cleanupStop)
		}
	}
}

// cleanExpiredUploadSessions iterates over all active sessions and removes
// any that have exceeded sessionExpiry. Chunk directories are deleted from disk.
func (svc *Service) cleanExpiredUploadSessions() {
	var cleaned int
	svc.activeUploadSessions.Range(func(key, value interface{}) bool {
		session, ok := value.(*UploadSession)
		if !ok {
			svc.activeUploadSessions.Delete(key)
			return true
		}
		if time.Since(session.CreatedAt) > sessionExpiry {
			sessionID, _ := key.(string)
			// Remove chunk directory from disk.
			if svc.fileStoragePath != "" && sessionID != "" {
				chunkDir := filepath.Join(svc.fileStoragePath, "chunks", sessionID)
				if err := os.RemoveAll(chunkDir); err != nil {
					log.Printf("UPLOAD_CLEANUP | session=%s error removing chunks: %v", sessionID, err)
				}
			}
			svc.activeUploadSessions.Delete(key)
			cleaned++
		}
		return true
	})
	if cleaned > 0 {
		log.Printf("UPLOAD_CLEANUP | removed %d expired upload sessions", cleaned)
	}
}

// HELPERS

// resolveFilePath constructs the on-disk path for a file from its metadata.
func (svc *Service) resolveFilePath(meta *files.FileMetadata) string {
	ext := filepath.Ext(meta.Filename)
	storageName := meta.ID + ext
	return filepath.Join(svc.fileStoragePath, meta.UserID, storageName)
}

// isValidFileID checks that a file ID has the expected format and no path traversal.
func isValidFileID(id string) bool {
	if !strings.HasPrefix(id, "file_") {
		return false
	}
	if strings.Contains(id, "..") || strings.Contains(id, "/") || strings.Contains(id, "\\") {
		return false
	}
	// file_ + 16 hex chars = 21
	if len(id) != 21 {
		return false
	}
	return true
}

// detectMimeType guesses MIME type from filename extension.
func detectMimeType(filename string) string {
	ext := strings.ToLower(filepath.Ext(filename))
	mimeMap := map[string]string{
		".png":  "image/png",
		".jpg":  "image/jpeg",
		".jpeg": "image/jpeg",
		".gif":  "image/gif",
		".webp": "image/webp",
		".svg":  "image/svg+xml",
		".pdf":  "application/pdf",
		".txt":  "text/plain",
		".md":   "text/markdown",
		".csv":  "text/csv",
		".json": "application/json",
		".xml":  "application/xml",
		".html": "text/html",
		".py":   "text/x-python",
		".go":   "text/x-go",
		".java": "text/x-java",
		".c":    "text/x-c",
		".cpp":  "text/x-c++",
		".rs":   "text/x-rust",
		".js":   "text/javascript",
		".ts":   "text/typescript",
		".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
		".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		".yaml": "text/x-yaml",
		".yml":  "text/x-yaml",
		".toml": "text/x-toml",
		".zip":  "application/zip",
		".gz":   "application/gzip",
		".tar":  "application/x-tar",
		".7z":   "application/x-7z-compressed",
	}
	if mime, ok := mimeMap[ext]; ok {
		return mime
	}
	return "application/octet-stream"
}

// generateThumbnail reads an image from srcPath, decodes it, resizes to fit within
// thumbnailMaxDim x thumbnailMaxDim, and encodes as JPEG.
func generateThumbnail(srcPath, mimeType string) ([]byte, error) {
	f, err := os.Open(srcPath)
	if err != nil {
		return nil, fmt.Errorf("open source: %w", err)
	}
	defer f.Close()

	var src image.Image
	switch mimeType {
	case "image/png":
		src, err = png.Decode(f)
	case "image/jpeg":
		src, err = jpeg.Decode(f)
	default:
		// For gif and webp, fall back to generic decode which uses registered decoders
		src, _, err = image.Decode(f)
	}
	if err != nil {
		return nil, fmt.Errorf("decode image: %w", err)
	}

	// Calculate target dimensions preserving aspect ratio
	bounds := src.Bounds()
	origW := bounds.Dx()
	origH := bounds.Dy()

	newW, newH := origW, origH
	if origW > thumbnailMaxDim || origH > thumbnailMaxDim {
		ratioW := float64(thumbnailMaxDim) / float64(origW)
		ratioH := float64(thumbnailMaxDim) / float64(origH)
		ratio := ratioW
		if ratioH < ratioW {
			ratio = ratioH
		}
		newW = int(float64(origW) * ratio)
		newH = int(float64(origH) * ratio)
		if newW < 1 {
			newW = 1
		}
		if newH < 1 {
			newH = 1
		}
	}

	// Nearest-neighbor resize using stdlib only
	thumb := image.NewRGBA(image.Rect(0, 0, newW, newH))
	for y := 0; y < newH; y++ {
		srcY := bounds.Min.Y + y*origH/newH
		for x := 0; x < newW; x++ {
			srcX := bounds.Min.X + x*origW/newW
			thumb.Set(x, y, src.At(srcX, srcY))
		}
	}

	// Encode as JPEG
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, thumb, &jpeg.Options{Quality: thumbnailJPEGQuality}); err != nil {
		return nil, fmt.Errorf("encode thumbnail: %w", err)
	}

	return buf.Bytes(), nil
}

// generateSessionID creates a unique session ID for a chunked upload.
//
// P0-260. The fallback this replaced derived the id from time.Now(). That is
// not a nanosecond clock on Windows, the platform this product ships on:
// measured on the development box it advances in 0.500 ms steps, and 200,000
// consecutive time.Now().UnixNano() calls returned FIVE distinct values. So the
// fallback did not merely make the id guessable, it made it COLLIDE.
//
// An upload session id addresses the buffer that later chunks are appended to,
// so two sessions sharing an id interleave two users' uploads into one file.
func generateSessionID() (string, error) {
	b := make([]byte, 16)
	if _, err := randRead(b); err != nil {
		return "", fmt.Errorf("cannot mint an upload session id: the system entropy source failed: %w", err)
	}
	return "sess_" + hex.EncodeToString(b), nil
}

// randRead is crypto/rand.Read behind a seam, so the entropy-failure branch
// above is REACHABLE from a test rather than only assertable by reading the
// source. Unexported and never reassigned outside _test.go.
var randRead = rand.Read
