// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// CODEGEN HANDLER
//
// POST /v1/codegen/execute
//
// Accepts Python code, executes it via CodeInterpreterExecutor, stores any
// generated files in the file system, and returns file metadata.

// CodegenRequest is the request body for code execution.
type CodegenRequest struct {
	Code    string `json:"code"`
	Timeout int    `json:"timeout,omitempty"` // seconds, default 60
}

// CodegenResponse is the response body for code execution.
type CodegenResponse struct {
	Success  bool                `json:"success"`
	Files    []CodegenFileResult `json:"files"`
	Stdout   string              `json:"stdout,omitempty"`
	Stderr   string              `json:"stderr,omitempty"`
	Error    string              `json:"error,omitempty"`
	Duration string              `json:"duration"`

	// Isolation says WHERE the code ran: isolationSandbox, isolationHost or
	// isolationNone.
	//
	// FINISH.md P0-352. The row reads "the server measures it and the client
	// drops the field", and that is true of the chat SSE stream -- but NOT of
	// this struct, which is what POST /v1/codegen/execute returns. This struct
	// had NO isolation field at all, on either branch, across all nine
	// writeJSON sites. So the answer to "was my code isolated" was not computed
	// and discarded on this route; it was never serialised. With Docker down at
	// UNCLASSIFIED the route answered {"success":true,"stdout":"51<CRLF>"} --
	// byte-identical to a containerised run of the same code. Fixing only the
	// renderer would have left that untouched.
	//
	// NOT omitempty, deliberately. An absent key means "a backend too old to
	// answer", and that is a different fact from "host" (P3-297). A caller that
	// cannot find this key must treat isolation as unknown and must not assume
	// either answer.
	Isolation string `json:"isolation"`
}

// Isolation values. They describe the boundary the code ran inside, which is
// the one bit a user needs before pasting something they would not run
// unsandboxed.
const (
	// isolationSandbox: executed inside a container -- --network none for
	// anything above UNCLASSIFIED, read-only rootfs, pid limits.
	isolationSandbox = "sandbox"
	// isolationHost: executed in a process on the user's own machine, with
	// that machine's filesystem and network. A WEAKER boundary, permitted only
	// where sandbox.host_execution authorises it (P0-6).
	isolationHost = "host"
	// isolationNone: nothing was executed. A refusal, or a validation failure.
	isolationNone = "none"
)

// CodegenFileResult describes a generated file that has been stored.
type CodegenFileResult struct {
	FileID   string `json:"file_id"`
	Filename string `json:"filename"`
	MimeType string `json:"mime_type"`
	Size     int64  `json:"size_bytes"`
	URL      string `json:"url"`
}

// handleCodegenExecute handles POST /v1/codegen/execute
func (s *Server) handleCodegenExecute(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()

	// Limit request body size to prevent DoS.
	r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBodySize)

	// Parse request
	var req CodegenRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Request body must be valid JSON: " + err.Error(),
			Instance: r.URL.Path,
		})
		return
	}

	if req.Code == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "code field is required",
			Instance: r.URL.Path,
		})
		return
	}

	// Default timeout
	if req.Timeout <= 0 {
		req.Timeout = 60
	}
	if req.Timeout > 300 {
		req.Timeout = 300
	}

	log.Printf("CODEGEN_START | code_len=%d timeout=%ds", len(req.Code), req.Timeout)

	// Determine classification from request context (default: UNCLASSIFIED).
	// Shared with the tool-execute route so the two cannot drift (P0-25).
	classification := requestClassification(r)

	// Try Docker sandbox first, fall back to host-based execution.
	//
	// P0-1500: THREE answers, not two. `IsAvailable()` merged "the engine
	// answered no" with "the engine did not answer", and the second of those
	// used to arrive here as a `false` that routed straight to the user's own
	// machine. The reading now travels to the gate, which refuses the unknown.
	engine := s.codegenEngineStatus()
	if engine == sandbox.EngineReachable {
		s.executeCodegenViaSandbox(ctx, w, r, req, classification)
		return
	}

	// No container sandbox. Host execution is a WEAKER execution mode, not an
	// equivalent one, so it has to be authorised for this classification
	// rather than assumed (P0-6) — and, since P0-1500, only when the absence of
	// a container is something this server actually measured.
	log.Printf("CODEGEN_FALLBACK | engine=%s using=host_executor", engine)
	s.executeCodegenViaHost(ctx, w, r, req, classification, engine)
}

// executeCodegenViaSandbox runs codegen through Docker sandbox (preferred path).
func (s *Server) executeCodegenViaSandbox(ctx context.Context, w http.ResponseWriter, r *http.Request, req CodegenRequest, classification string) {
	mgr := s.getSandboxManager()

	// Validate code before execution
	if err := sandbox.ValidateCode(req.Code, "python", classification); err != nil {
		s.writeJSON(w, http.StatusOK, CodegenResponse{
			Success:   false,
			Error:     fmt.Sprintf("code validation failed: %s", err.Error()),
			Duration:  "0s",
			Isolation: isolationNone,
		})
		return
	}

	// Get or create a sandbox (use conversation ID from header if available)
	conversationID := r.Header.Get("X-Conversation-ID")
	if conversationID == "" {
		conversationID = fmt.Sprintf("codegen_%d", time.Now().UnixMilli())
	}

	var sb *sandbox.Sandbox
	var err error

	pool := s.getSandboxPool()
	if pool != nil {
		sb, err = pool.Acquire(conversationID, classification)
	} else {
		config := sandbox.DefaultSandboxConfig()
		sb, err = mgr.CreateSandbox(conversationID, classification, config)
	}

	if err != nil {
		// The sandbox was chosen and could not be built. Dropping to the host
		// is a downgrade of the security boundary, so it goes through the same
		// authorization as any other host execution (P0-6). At CUI and above
		// that authorization refuses, which is the point: a container that
		// failed to start is not a reason to run CUI code with a network.
		//
		// P0-1500: a `docker run` that FAILED and a `docker run` that never
		// answered are different facts, and only the first is evidence about
		// containers. The second is passed on as EngineUnknown, which the gate
		// refuses — a container may in fact be starting right now.
		engine := sandbox.EngineReachable
		if errors.Is(err, sandbox.ErrEngineNoAnswer) {
			engine = sandbox.EngineUnknown
		}
		log.Printf("CODEGEN_SANDBOX_ERROR | engine=%s error=%v (host execution requires authorization)", engine, err)
		s.executeCodegenViaHost(ctx, w, r, req, classification, engine)
		return
	}

	start := time.Now()

	execReq := sandbox.ExecRequest{
		Code:     req.Code,
		Language: "python",
		Timeout:  req.Timeout,
	}

	result, err := mgr.ExecuteCode(sb.ID, execReq)
	if err != nil {
		log.Printf("CODEGEN_SANDBOX_EXEC_ERROR | sandbox=%s error=%v", sb.ID, err)
		s.writeJSON(w, http.StatusInternalServerError, CodegenResponse{
			Success:   false,
			Error:     err.Error(),
			Duration:  time.Since(start).String(),
			Isolation: isolationSandbox,
		})
		return
	}

	if result.ExitCode != 0 && len(result.OutputFiles) == 0 {
		log.Printf("CODEGEN_SANDBOX_FAIL | sandbox=%s exit=%d", sb.ID, result.ExitCode)
		s.writeJSON(w, http.StatusOK, CodegenResponse{
			Success:   false,
			Stdout:    result.Stdout,
			Stderr:    result.Stderr,
			Error:     fmt.Sprintf("execution failed with exit code %d", result.ExitCode),
			Duration:  result.Duration.String(),
			Isolation: isolationSandbox,
		})
		return
	}

	// Download output files from sandbox and store them
	fileStore := s.getFileStore(w)
	if fileStore == nil {
		return
	}

	userID := getUserID(r)
	storedFiles := make([]CodegenFileResult, 0, len(result.OutputFiles))

	for _, outFile := range result.OutputFiles {
		content, dlErr := mgr.DownloadFile(sb.ID, outFile.Path)
		if dlErr != nil {
			log.Printf("CODEGEN_SANDBOX_DL_ERROR | file=%s error=%v", outFile.Name, dlErr)
			continue
		}

		stored, storeErr := s.storeSandboxFile(ctx, fileStore, userID, outFile.Name, outFile.MIMEType, content)
		if storeErr != nil {
			log.Printf("CODEGEN_SANDBOX_STORE_ERROR | file=%s error=%v", outFile.Name, storeErr)
			continue
		}

		storedFiles = append(storedFiles, *stored)
		log.Printf("CODEGEN_SANDBOX_FILE | file_id=%s filename=%s size=%d", stored.FileID, stored.Filename, stored.Size)
	}

	log.Printf("CODEGEN_SANDBOX_COMPLETE | sandbox=%s files=%d duration=%v", sb.ID, len(storedFiles), result.Duration)

	s.writeJSON(w, http.StatusOK, CodegenResponse{
		Success:   true,
		Files:     storedFiles,
		Stdout:    result.Stdout,
		Stderr:    result.Stderr,
		Duration:  result.Duration.String(),
		Isolation: isolationSandbox,
	})
}

// executeCodegenViaHost runs codegen through the host-based CodeInterpreterExecutor.
//
// P0-6: this is the weaker execution environment, so it starts by asking
// whether the requested classification may use it at all. Before that check
// existed this function was reached silently whenever Docker was missing, and
// it never called sandbox.ValidateCode — so the SECRET refusal and the
// classification-aware import checks were both absent from the only path that
// ran on a machine without Docker.
func (s *Server) executeCodegenViaHost(ctx context.Context, w http.ResponseWriter, r *http.Request, req CodegenRequest, classification string, engine sandbox.EngineStatus) {
	// P0-1500: the engine reading is an argument because "no container is
	// available" is the PREMISE this authorization rests on, and a probe that
	// timed out has not established it. EngineUnknown is refused here with a
	// retryable 503; nothing is executed.
	if err := s.authorizeHostFallback(classification, engine); err != nil {
		log.Printf("CODEGEN_REFUSED | classification=%s env=host engine=%s detail=%v",
			normalizeClassificationForLog(classification), engine, err)
		s.writeExecutionRefusal(w, r, err)
		return
	}

	// The classification-aware validation the container path always ran.
	if err := sandbox.ValidateCode(req.Code, "python", classification); err != nil {
		log.Printf("CODEGEN_REFUSED | classification=%s env=host detail=validation:%v",
			normalizeClassificationForLog(classification), err)
		s.writeJSON(w, http.StatusOK, CodegenResponse{
			Success:   false,
			Error:     fmt.Sprintf("code validation failed: %s", err.Error()),
			Duration:  "0s",
			Isolation: isolationNone,
		})
		return
	}

	// Execute via CodeInterpreterExecutor
	executor := &tools.CodeInterpreterExecutor{}
	params := map[string]interface{}{
		"code":    req.Code,
		"timeout": req.Timeout,
	}

	result, err := executor.Execute(ctx, params)
	// Always clean up temp directory after we're done copying files
	if result.TempDir != "" {
		defer os.RemoveAll(result.TempDir)
	}
	if err != nil {
		log.Printf("CODEGEN_ERROR | error=%v", err)
		s.writeJSON(w, http.StatusInternalServerError, CodegenResponse{
			Success:   false,
			Error:     err.Error(),
			Duration:  result.Duration.String(),
			Isolation: isolationHost,
		})
		return
	}

	if !result.Success {
		log.Printf("CODEGEN_FAIL | error=%s duration=%v", result.Error, result.Duration)
		s.writeJSON(w, http.StatusOK, CodegenResponse{
			Success:   false,
			Error:     result.Error,
			Duration:  result.Duration.String(),
			Isolation: isolationHost,
		})
		return
	}

	// Parse the executor result to get generated files
	var execResult struct {
		Files  []tools.GeneratedFile `json:"files"`
		Stdout string                `json:"stdout"`
		Stderr string                `json:"stderr"`
	}
	if err := json.Unmarshal([]byte(result.Output), &execResult); err != nil {
		log.Printf("CODEGEN_PARSE_ERROR | error=%v", err)
		s.writeJSON(w, http.StatusOK, CodegenResponse{
			Success:   true,
			Stdout:    result.Output,
			Duration:  result.Duration.String(),
			Isolation: isolationHost,
		})
		return
	}

	// Store each generated file via FileMetadataStore
	fileStore := s.getFileStore(w)
	if fileStore == nil {
		return // Error already written by getFileStore
	}

	userID := getUserID(r)
	storedFiles := make([]CodegenFileResult, 0, len(execResult.Files))

	for _, genFile := range execResult.Files {
		stored, err := s.storeGeneratedFile(ctx, fileStore, userID, genFile)
		if err != nil {
			log.Printf("CODEGEN_STORE_ERROR | file=%s error=%v", genFile.Filename, err)
			continue // Skip files that fail to store
		}
		storedFiles = append(storedFiles, *stored)
		log.Printf("CODEGEN_FILE_STORED | file_id=%s filename=%s size=%d", stored.FileID, stored.Filename, stored.Size)
	}

	log.Printf("CODEGEN_COMPLETE | files=%d duration=%v", len(storedFiles), result.Duration)

	s.writeJSON(w, http.StatusOK, CodegenResponse{
		Success:   true,
		Files:     storedFiles,
		Stdout:    execResult.Stdout,
		Stderr:    execResult.Stderr,
		Duration:  result.Duration.String(),
		Isolation: isolationHost,
	})
}

// storeGeneratedFile copies a generated file to permanent storage.
func (s *Server) storeGeneratedFile(
	_ context.Context,
	store *files.FileMetadataStore,
	userID string,
	genFile tools.GeneratedFile,
) (*CodegenFileResult, error) {
	// Generate a unique file ID. FINISH.md P0-250: this fails closed now --
	// a predictable id is not an acceptable substitute for a random one.
	fileID, err := files.GenerateFileID()
	if err != nil {
		return nil, err
	}

	// Determine storage path
	ext := filepath.Ext(genFile.Filename)
	storageName := fileID + ext

	s.mu.RLock()
	storagePath := s.fileStoragePath
	s.mu.RUnlock()

	userDir := filepath.Join(storagePath, userID)
	if err := os.MkdirAll(userDir, 0755); err != nil {
		return nil, fmt.Errorf("failed to create user dir: %w", err)
	}

	destPath := filepath.Join(userDir, storageName)

	// Copy file from temp to permanent storage.
	// Explicitly close and sync to ensure data is flushed and errors are caught.
	srcFile, err := os.Open(genFile.TempPath)
	if err != nil {
		return nil, fmt.Errorf("failed to open source: %w", err)
	}
	defer srcFile.Close()

	dstFile, err := os.Create(destPath)
	if err != nil {
		return nil, fmt.Errorf("failed to create dest: %w", err)
	}
	// Ensure file descriptor is closed on all paths (including panics).
	// Explicit Close() below runs first; this defer becomes a safe no-op.
	defer dstFile.Close()

	written, err := io.Copy(dstFile, srcFile)
	if err != nil {
		if rmErr := os.Remove(destPath); rmErr != nil {
			log.Printf("DEBUG: cleanup failed: %v", rmErr)
		}
		return nil, fmt.Errorf("failed to copy file: %w", err)
	}

	// Sync to ensure data reaches disk before we report success.
	if err := dstFile.Sync(); err != nil {
		if rmErr := os.Remove(destPath); rmErr != nil {
			log.Printf("DEBUG: cleanup failed: %v", rmErr)
		}
		return nil, fmt.Errorf("failed to sync file: %w", err)
	}

	if err := dstFile.Close(); err != nil {
		if rmErr := os.Remove(destPath); rmErr != nil {
			log.Printf("DEBUG: cleanup failed: %v", rmErr)
		}
		return nil, fmt.Errorf("failed to close dest file: %w", err)
	}

	// Save metadata
	meta := &files.FileMetadata{
		ID:               fileID,
		Filename:         genFile.Filename,
		OriginalFilename: genFile.Filename,
		MimeType:         genFile.MimeType,
		SizeBytes:        written,
		OriginalSize:     genFile.SizeBytes,
		Purpose:          "codegen_output",
		URL:              fmt.Sprintf("/v1/files/%s", fileID),
		UserID:           userID,
		CreatedAt:        time.Now(),
		Status:           files.FileStatusReady,
	}

	if err := store.Save(meta); err != nil {
		if rmErr := os.Remove(destPath); rmErr != nil {
			log.Printf("DEBUG: cleanup failed: %v", rmErr)
		}
		return nil, fmt.Errorf("failed to save metadata: %w", err)
	}

	return &CodegenFileResult{
		FileID:   fileID,
		Filename: genFile.Filename,
		MimeType: genFile.MimeType,
		Size:     written,
		URL:      meta.URL,
	}, nil
}

// storeSandboxFile stores a file downloaded from a sandbox container into
// permanent file storage. This is the sandbox equivalent of storeGeneratedFile.
func (s *Server) storeSandboxFile(
	_ context.Context,
	store *files.FileMetadataStore,
	userID string,
	filename string,
	mimeType string,
	content []byte,
) (*CodegenFileResult, error) {
	// FINISH.md P0-250: fails closed rather than minting a timestamp id.
	fileID, err := files.GenerateFileID()
	if err != nil {
		return nil, err
	}

	ext := filepath.Ext(filename)
	storageName := fileID + ext

	s.mu.RLock()
	storagePath := s.fileStoragePath
	s.mu.RUnlock()

	userDir := filepath.Join(storagePath, userID)
	if err := os.MkdirAll(userDir, 0755); err != nil {
		return nil, fmt.Errorf("failed to create user dir: %w", err)
	}

	destPath := filepath.Join(userDir, storageName)

	if err := os.WriteFile(destPath, content, 0644); err != nil {
		return nil, fmt.Errorf("failed to write file: %w", err)
	}

	meta := &files.FileMetadata{
		ID:               fileID,
		Filename:         filename,
		OriginalFilename: filename,
		MimeType:         mimeType,
		SizeBytes:        int64(len(content)),
		OriginalSize:     int64(len(content)),
		Purpose:          "sandbox_output",
		URL:              fmt.Sprintf("/v1/files/%s", fileID),
		UserID:           userID,
		CreatedAt:        time.Now(),
		Status:           files.FileStatusReady,
	}

	if err := store.Save(meta); err != nil {
		if rmErr := os.Remove(destPath); rmErr != nil {
			log.Printf("DEBUG: cleanup failed: %v", rmErr)
		}
		return nil, fmt.Errorf("failed to save metadata: %w", err)
	}

	return &CodegenFileResult{
		FileID:   fileID,
		Filename: filename,
		MimeType: mimeType,
		Size:     int64(len(content)),
		URL:      meta.URL,
	}, nil
}

// STREAMING INTEGRATION: Auto-detect and execute code blocks in LLM output

// codegenBlockRegex matches <codegen>...</codegen> tags in LLM output.
// The LLM is instructed to wrap executable code in these tags.
var codegenBlockRegex = regexp.MustCompile(`(?s)<codegen>(.*?)</codegen>`)

// pythonCodeBlockRegex matches ```python ... ``` blocks as a fallback.
// Uses multiline mode (^/$ match line boundaries) so mid-line backticks
// (e.g. "use the ```python` tag") are not mistaken for code fences.
var pythonCodeBlockRegex = regexp.MustCompile("(?ms)^```python\\s*\\n(.*?)\\n```")

// processCodegenBlocks scans the completed LLM response for code blocks,
// executes them, stores output files, and emits SSE events for the frontend.
func (s *Server) processCodegenBlocks(ctx context.Context, w http.ResponseWriter, flusher http.Flusher, content string, r *http.Request) {
	// Look for explicit <codegen> tags first, then fallback to ```python blocks
	var codeBlocks []string

	if matches := codegenBlockRegex.FindAllStringSubmatch(content, -1); len(matches) > 0 {
		for _, m := range matches {
			code := strings.TrimSpace(m[1])
			// Strip markdown code fences that the LLM may have included
			// inside the <codegen> tags (e.g. ```python\n...\n```)
			code = stripMarkdownFences(code)
			if code != "" {
				codeBlocks = append(codeBlocks, code)
			}
		}
	}

	// If no <codegen> tags, check for ```python blocks that contain file-generation patterns
	if len(codeBlocks) == 0 {
		if matches := pythonCodeBlockRegex.FindAllStringSubmatch(content, -1); len(matches) > 0 {
			for _, m := range matches {
				code := strings.TrimSpace(m[1])
				if code != "" && looksLikeDocGenCode(code) {
					codeBlocks = append(codeBlocks, code)
				}
			}
		}
	}

	if len(codeBlocks) == 0 {
		return // No code to execute
	}

	// Get file store
	s.mu.RLock()
	fileStore := s.fileStore
	storagePath := s.fileStoragePath
	s.mu.RUnlock()

	if fileStore == nil || storagePath == "" {
		log.Printf("CODEGEN_SKIP | reason=file_store_not_configured")
		return
	}

	userID := getUserID(r)

	// Determine classification from request context. Same helper as the two
	// HTTP execution routes, so all three read the header identically (P0-25).
	classification := requestClassification(r)

	// Check if Docker sandbox is available.
	//
	// P0-1500: three-valued. `useSandbox` is still a bool because the loop
	// below branches two ways, but the READING it came from travels with it, so
	// the host branch can tell "the engine said no" from "the engine said
	// nothing" — and refuse the second rather than execute on it.
	engine := s.codegenEngineStatus()
	useSandbox := engine == sandbox.EngineReachable

	// P0-352. `sandbox` (bool) has been on this event since it was written and
	// no consumer has ever read it; `isolation` is the same fact as an explicit
	// string, and it is stated on EVERY codegen event on BOTH branches. The
	// distinction matters more than it looks: the boolean was emitted here on
	// both branches but on codegen.complete only on the SANDBOXED one, so a
	// client reading `data.sandbox` on completion got `undefined` after a host
	// run -- indistinguishable from an old backend. A fact conveyed by the
	// ABSENCE of a key cannot be told apart from a backend that does not know
	// it, which is why isolation is always present and never omitempty.
	isolation := isolationHost
	if useSandbox {
		isolation = isolationSandbox
	}
	if engine == sandbox.EngineUnknown {
		// P0-1500, and it is P0-352's rule rather than a new one. codegen.start
		// states the INTENDED isolation, and when the engine has not answered
		// the intention is to run this nowhere: AuthorizeHostFallback refuses
		// every unknown, so the codegen.error that follows carries
		// isolation=none. Announcing "host" here and "none" at the end would be
		// the start event disagreeing with the finish event, which is the exact
		// contradiction P0-352 was opened about.
		isolation = isolationNone
	}

	for i, code := range codeBlocks {
		toolUseID := fmt.Sprintf("codegen_%d_%d", time.Now().UnixMilli(), i)

		// Emit codegen.start event
		if err := s.emitCodegenEvent(w, flusher, "codegen.start", map[string]interface{}{
			"tool_use_id":  toolUseID,
			"code_preview": truncateCodePreview(code, 200),
			"sandbox":      useSandbox,
			// INTENDED isolation. codegen.complete carries the ACTUAL one, and
			// a codegen.isolation event is emitted in between if they diverge
			// (the container failed to start).
			"isolation": isolation,
		}); err != nil {
			log.Printf("CODEGEN_SSE_ERR | tool_use_id=%s event=start err=%v", toolUseID, err)
			return
		}

		if useSandbox {
			s.processCodegenBlockViaSandbox(ctx, w, flusher, code, toolUseID, fileStore, userID, classification)
		} else {
			s.processCodegenBlockViaHost(ctx, w, flusher, code, toolUseID, fileStore, userID, classification, engine)
		}
	}
}

// processCodegenBlockViaSandbox executes a single code block through Docker sandbox.
func (s *Server) processCodegenBlockViaSandbox(
	ctx context.Context,
	w http.ResponseWriter,
	flusher http.Flusher,
	code, toolUseID string,
	fileStore *files.FileMetadataStore,
	userID, classification string,
) {
	mgr := s.getSandboxManager()

	// Validate code
	if err := sandbox.ValidateCode(code, "python", classification); err != nil {
		_ = s.emitCodegenEvent(w, flusher, "codegen.error", map[string]interface{}{
			"tool_use_id": toolUseID,
			"error":       fmt.Sprintf("code validation failed: %s", err.Error()),
			"isolation":   isolationNone,
		})
		return
	}

	// Get or create sandbox
	conversationID := fmt.Sprintf("codegen_stream_%d", time.Now().UnixMilli())
	var sb *sandbox.Sandbox
	var err error

	pool := s.getSandboxPool()
	if pool != nil {
		sb, err = pool.Acquire(conversationID, classification)
	} else {
		config := sandbox.DefaultSandboxConfig()
		sb, err = mgr.CreateSandbox(conversationID, classification, config)
	}

	if err != nil {
		// Same rule as the non-streaming path: a container that failed to start
		// does not authorise the host (P0-6), and since P0-1500 a container
		// creation that never ANSWERED does not even establish that it failed.
		engine := sandbox.EngineReachable
		if errors.Is(err, sandbox.ErrEngineNoAnswer) {
			engine = sandbox.EngineUnknown
		}
		log.Printf("CODEGEN_STREAM_SANDBOX_ERR | engine=%s error=%v (host execution requires authorization)", engine, err)

		// P0-352. codegen.start has ALREADY told the client "sandbox", because
		// at that point it was what this server intended to do. This is the
		// moment that stopped being true, so it is the moment the client is
		// told -- not silently reconciled at completion, and not left to a
		// consumer to notice that the last event disagreed with the first.
		//
		// The codegen.complete this delegation produces also carries
		// isolation=host, so a client that ignores this event still ends up
		// with the right answer; this one makes the downgrade observable WHILE
		// the code is running, which is when a user would want to stop it.
		//
		// P0-1500: the REASON differs by what was actually learned. "The
		// container could not be started" is a claim, and a `docker run` that
		// never came back has not earned it.
		revised, reason := isolationHost, "the container could not be started, so this code will run "+
			"on this machine instead of inside a container, if the policy for its classification allows it"
		if engine == sandbox.EngineUnknown {
			// isolationNone, not isolationHost: the delegation below refuses,
			// so nothing runs anywhere. Saying "host" here and "none" at
			// completion would be the same contradiction between a start event
			// and a finish event that P0-352 was opened about.
			revised, reason = isolationNone, "this machine's container engine did not answer while a "+
				"container was being started, so RigRun cannot tell whether this code would be "+
				"isolated. It has not been run"
		}
		_ = s.emitCodegenEvent(w, flusher, "codegen.isolation", map[string]interface{}{
			"tool_use_id": toolUseID,
			"isolation":   revised,
			"reason":      reason,
		})
		s.processCodegenBlockViaHost(ctx, w, flusher, code, toolUseID, fileStore, userID, classification, engine)
		return
	}

	execReq := sandbox.ExecRequest{
		Code:     code,
		Language: "python",
		Timeout:  60,
	}

	result, err := mgr.ExecuteCode(sb.ID, execReq)
	if err != nil {
		_ = s.emitCodegenEvent(w, flusher, "codegen.error", map[string]interface{}{
			"tool_use_id": toolUseID,
			"error":       err.Error(),
			"isolation":   isolationSandbox,
		})
		return
	}

	if result.ExitCode != 0 && len(result.OutputFiles) == 0 {
		_ = s.emitCodegenEvent(w, flusher, "codegen.error", map[string]interface{}{
			"tool_use_id": toolUseID,
			"error":       fmt.Sprintf("exit code %d: %s", result.ExitCode, result.Stderr),
			"stderr":      result.Stderr,
			"isolation":   isolationSandbox,
		})
		return
	}

	// Download and store output files
	storedCount := 0
	for _, outFile := range result.OutputFiles {
		content, dlErr := mgr.DownloadFile(sb.ID, outFile.Path)
		if dlErr != nil {
			log.Printf("CODEGEN_STREAM_SANDBOX_DL_ERR | file=%s error=%v", outFile.Name, dlErr)
			continue
		}

		stored, storeErr := s.storeSandboxFile(ctx, fileStore, userID, outFile.Name, outFile.MIMEType, content)
		if storeErr != nil {
			log.Printf("CODEGEN_STREAM_SANDBOX_STORE_ERR | file=%s error=%v", outFile.Name, storeErr)
			continue
		}

		storedCount++
		_ = s.emitCodegenEvent(w, flusher, "codegen.file", map[string]interface{}{
			"tool_use_id": toolUseID,
			"file_id":     stored.FileID,
			"filename":    stored.Filename,
			"mime_type":   stored.MimeType,
			"size_bytes":  stored.Size,
			"url":         stored.URL,
		})
	}

	_ = s.emitCodegenEvent(w, flusher, "codegen.complete", map[string]interface{}{
		"tool_use_id": toolUseID,
		"exit_code":   result.ExitCode,
		"duration_ms": result.Duration.Milliseconds(),
		"files_count": storedCount,
		"stdout":      result.Stdout,
		"sandbox":     true,
		"isolation":   isolationSandbox,
	})

	log.Printf("CODEGEN_STREAM_SANDBOX_COMPLETE | tool_use_id=%s sandbox=%s files=%d duration=%v",
		toolUseID, sb.ID, storedCount, result.Duration)
}

// processCodegenBlockViaHost executes a single code block through the host-based executor.
//
// P0-6: gated identically to executeCodegenViaHost. This is the path the chat
// stream takes on a machine without Docker, which is the path that actually
// runs in the shipped configuration.
func (s *Server) processCodegenBlockViaHost(
	ctx context.Context,
	w http.ResponseWriter,
	flusher http.Flusher,
	code, toolUseID string,
	fileStore *files.FileMetadataStore,
	userID, classification string,
	engine sandbox.EngineStatus,
) {
	// P0-1500: same gate and same reading as the non-streaming route, so the
	// two cannot answer an unknown differently. `code` distinguishes a policy
	// refusal (do not retry) from a could-not-check (retrying is the remedy),
	// which is the difference a client needs in order to render either one
	// honestly.
	if err := s.authorizeHostFallback(classification, engine); err != nil {
		problemType := executionRefusalProblemType
		var refusal *sandbox.ExecutionRefusal
		if errors.As(err, &refusal) && refusal.Retryable {
			problemType = isolationUnknownProblemType
		}
		log.Printf("CODEGEN_STREAM_REFUSED | tool_use_id=%s classification=%s env=host engine=%s detail=%v",
			toolUseID, normalizeClassificationForLog(classification), engine, err)
		_ = s.emitCodegenEvent(w, flusher, "codegen.error", map[string]interface{}{
			"tool_use_id": toolUseID,
			"error":       err.Error(),
			"refused":     true,
			"retryable":   problemType == isolationUnknownProblemType,
			"code":        problemType,
			"isolation":   isolationNone,
		})
		return
	}

	if err := sandbox.ValidateCode(code, "python", classification); err != nil {
		log.Printf("CODEGEN_STREAM_REFUSED | tool_use_id=%s classification=%s env=host detail=validation:%v",
			toolUseID, normalizeClassificationForLog(classification), err)
		_ = s.emitCodegenEvent(w, flusher, "codegen.error", map[string]interface{}{
			"tool_use_id": toolUseID,
			"error":       fmt.Sprintf("code validation failed: %s", err.Error()),
			"refused":     true,
			"isolation":   isolationNone,
		})
		return
	}

	executor := &tools.CodeInterpreterExecutor{}
	params := map[string]interface{}{
		"code":    code,
		"timeout": 60,
	}

	result, err := executor.Execute(ctx, params)
	if err != nil || !result.Success {
		if result.TempDir != "" {
			os.RemoveAll(result.TempDir)
		}
		errMsg := "execution failed"
		stderrMsg := ""
		if err != nil {
			errMsg = err.Error()
		} else if result.Error != "" {
			errMsg = result.Error
		}

		log.Printf("CODEGEN_STREAM_ERROR | tool_use_id=%s error=%s", toolUseID, errMsg)
		_ = s.emitCodegenEvent(w, flusher, "codegen.error", map[string]interface{}{
			"tool_use_id": toolUseID,
			"error":       errMsg,
			"stderr":      stderrMsg,
			"isolation":   isolationHost,
		})
		return
	}

	// Parse result
	var execResult struct {
		Files  []tools.GeneratedFile `json:"files"`
		Stdout string                `json:"stdout"`
		Stderr string                `json:"stderr"`
	}
	if err := json.Unmarshal([]byte(result.Output), &execResult); err != nil {
		log.Printf("CODEGEN_STREAM_PARSE_ERROR | error=%v", err)
		if result.TempDir != "" {
			os.RemoveAll(result.TempDir)
		}
		return
	}

	// Store files and emit events
	storedCount := 0
	for _, genFile := range execResult.Files {
		stored, err := s.storeGeneratedFile(ctx, fileStore, userID, genFile)
		if err != nil {
			log.Printf("CODEGEN_STREAM_STORE_ERROR | file=%s error=%v", genFile.Filename, err)
			continue
		}

		storedCount++
		_ = s.emitCodegenEvent(w, flusher, "codegen.file", map[string]interface{}{
			"tool_use_id": toolUseID,
			"file_id":     stored.FileID,
			"filename":    stored.Filename,
			"mime_type":   stored.MimeType,
			"size_bytes":  stored.Size,
			"url":         stored.URL,
		})

		log.Printf("CODEGEN_STREAM_FILE | tool_use_id=%s file_id=%s filename=%s",
			toolUseID, stored.FileID, stored.Filename)
	}

	// Emit completion.
	//
	// P0-352: `sandbox` and `isolation` are stated HERE too. Before this, the
	// sandboxed branch emitted `"sandbox": true` on completion and this branch
	// emitted no isolation key at all -- so the one execution path that is NOT
	// isolated was the one that said nothing about isolation.
	_ = s.emitCodegenEvent(w, flusher, "codegen.complete", map[string]interface{}{
		"tool_use_id": toolUseID,
		"exit_code":   0,
		"duration_ms": result.Duration.Milliseconds(),
		"files_count": storedCount,
		"stdout":      execResult.Stdout,
		"sandbox":     false,
		"isolation":   isolationHost,
	})

	log.Printf("CODEGEN_STREAM_COMPLETE | tool_use_id=%s files=%d duration=%v",
		toolUseID, storedCount, result.Duration)

	// Clean up temp directory after files are copied
	if result.TempDir != "" {
		os.RemoveAll(result.TempDir)
	}
}

// emitCodegenEvent sends a named SSE event for code generation progress.
// Returns an error if the write fails (client disconnected).
func (s *Server) emitCodegenEvent(w http.ResponseWriter, flusher http.Flusher, eventName string, data map[string]interface{}) error {
	// P0-202: roll the write deadline forward on every event, the way
	// emitArtifactEvent already does.
	//
	// These events are emitted AFTER close(streamDone) stops the chat
	// heartbeat, so during codegen nothing else is rearming the deadline --
	// and a codegen block runs real sandbox execution, which is precisely the
	// kind of work that outlives a 90-second window. The artifact path next to
	// it got this and this one did not, which is the same one-of-five split
	// P0-202 exists to close.
	extendSSEDeadline(w)

	jsonData, err := json.Marshal(data)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", eventName, jsonData); err != nil {
		return err
	}
	flusher.Flush()
	return nil
}

// looksLikeDocGenCode checks if Python code appears to be document generation
// (imports python-docx, python-pptx, openpyxl, reportlab, or saves files).
func looksLikeDocGenCode(code string) bool {
	docGenPatterns := []string{
		"from docx",
		"from pptx",
		"from openpyxl",
		"from reportlab",
		"import docx",
		"import pptx",
		"import openpyxl",
		"import reportlab",
		"from fpdf",
		"import fpdf",
		"pdflatex",
		"xelatex",
		"lualatex",
		"\\documentclass",
		"\\begin{document}",
		".save(",
	}
	codeLower := strings.ToLower(code)
	for _, pattern := range docGenPatterns {
		if strings.Contains(codeLower, pattern) {
			return true
		}
	}
	return false
}

// truncateCodePreview truncates code to a preview length.
func truncateCodePreview(code string, maxLen int) string {
	if len(code) <= maxLen {
		return code
	}
	return code[:maxLen] + "..."
}

// stripMarkdownFences removes markdown code fences that LLMs sometimes include
// inside <codegen> tags. Handles ```python, ```py, and plain ``` fences.
var markdownFenceStartRegex = regexp.MustCompile("^```(?:python|py)?\\s*\\n?")
var markdownFenceEndRegex = regexp.MustCompile("\\n?```\\s*$")

func stripMarkdownFences(code string) string {
	code = markdownFenceStartRegex.ReplaceAllString(code, "")
	code = markdownFenceEndRegex.ReplaceAllString(code, "")
	return strings.TrimSpace(code)
}

// Note: getUserID(r) is defined in chat_handlers.go and reused here.

const errCodeToolContainerFailed = "The code did not run: the container could not be started."

// runCodeToolInSandbox executes an approved CodeInterpreter tool call inside an
// isolated container, stopping the container afterwards rather than returning
// a dirty /workspace to the pool, and refusing to fall back to the host if the
// container could not start.
func (s *Server) runCodeToolInSandbox(ctx context.Context, code string, timeoutSec int, classification string) tools.Result {
	start := time.Now()
	if err := sandbox.ValidateCode(code, "python", classification); err != nil {
		return tools.Result{
			Success:  false,
			Error:    fmt.Sprintf("code validation failed: %s", err.Error()),
			Duration: time.Since(start),
		}
	}
	// T2: If paranoidMode is on without process-wide offline mode (e.g. direct
	// test mutation), clamp classification to CUI so SecurityArgsForClassification
	// and Pool.Acquire still guarantee --network none.
	effectiveClassification := classification
	if s.paranoidMode.Load() && !offline.IsOfflineMode() {
		effectiveClassification = "cui"
	}
	if s.runCodeToolInSandboxFn != nil {
		return s.runCodeToolInSandboxFn(ctx, code, timeoutSec, effectiveClassification)
	}

	mgr := s.getSandboxManager()
	if mgr == nil {
		return tools.Result{
			Success:  false,
			Error:    errCodeToolContainerFailed,
			Duration: time.Since(start),
		}
	}

	conversationID := fmt.Sprintf("code_tool_%d", time.Now().UnixMilli())
	var sb *sandbox.Sandbox
	var err error
	if pool := s.getSandboxPool(); pool != nil {
		sb, err = pool.Acquire(conversationID, effectiveClassification)
	} else {
		sb, err = mgr.CreateSandbox(conversationID, effectiveClassification, sandbox.DefaultSandboxConfig())
	}
	if err != nil || sb == nil {
		log.Printf("CODE_TOOL_SANDBOX_ERR | classification=%s error=%v", normalizeClassificationForLog(classification), err)
		return tools.Result{
			Success:  false,
			Error:    errCodeToolContainerFailed,
			Duration: time.Since(start),
		}
	}
	defer func() {
		if stopErr := mgr.StopSandbox(sb.ID); stopErr != nil {
			log.Printf("CODE_TOOL_SANDBOX_STOP_ERR | sandbox=%s error=%v", sb.ID, stopErr)
		}
	}()

	if timeoutSec <= 0 || timeoutSec > 60 {
		timeoutSec = 60
	} else if timeoutSec < 5 {
		timeoutSec = 5
	}

	res, err := mgr.ExecuteCode(sb.ID, sandbox.ExecRequest{
		Code:     code,
		Language: "python",
		Timeout:  timeoutSec,
	})
	if err != nil || res == nil {
		log.Printf("CODE_TOOL_EXEC_ERR | sandbox=%s error=%v", sb.ID, err)
		return tools.Result{
			Success:  false,
			Error:    errCodeToolContainerFailed,
			Duration: time.Since(start),
		}
	}

	generated := make([]tools.GeneratedFile, 0, len(res.OutputFiles))
	for _, outFile := range res.OutputFiles {
		generated = append(generated, tools.GeneratedFile{
			TempPath:  outFile.Path,
			Filename:  outFile.Name,
			MimeType:  outFile.MIMEType,
			SizeBytes: outFile.SizeBytes,
		})
	}

	if res.ExitCode != 0 && len(generated) == 0 {
		return tools.Result{
			Success:  false,
			Error:    fmt.Sprintf("exit code %d\nstdout: %s\nstderr: %s", res.ExitCode, res.Stdout, res.Stderr),
			Duration: time.Since(start),
		}
	}

	var warn string
	if res.ExitCode != 0 {
		warn = fmt.Sprintf("script exited with code %d but produced %d file(s)", res.ExitCode, len(generated))
	}
	return tools.Result{
		Success:      true,
		Output:       tools.FormatCodeRunReport(generated, res.Stdout, res.Stderr, res.ExitCode, warn),
		Duration:     time.Since(start),
		FilesMatched: len(generated),
	}
}
