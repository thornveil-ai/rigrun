// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/files"
)

// FINISH.md P3-154 — with Tools enabled, an attached document must reach the
// model.
//
// handleStreamingCompletion short-circuits into handleAgenticToolStream when
// tools_enabled is set, and it did so ABOVE its own file-injection block. So
// the whole agentic tool-use path dropped attachments: the user attached a
// file, asked about it, and the model answered without ever having seen it. No
// error, no warning. The same shape as the mobile "please upload the document"
// failure (P3-141), reached by a different route, and the exact opposite of
// P0-87 on the neighbouring path -- that one sent the document too widely, this
// one did not send it at all.
//
// The proof is the FILE_INJECT audit line. It is written by the one function
// all three paths now share, immediately after the file body is prepended into
// the last user message, so its presence IS the injection having happened and
// its prefix names which path did it.
func TestAgenticToolPathReadsTheAttachedDocument(t *testing.T) {
	srv := newServerWithSeededFile(t, "contract.txt", "text/plain",
		"CONTRACT CLAUSE 7: the vendor indemnifies the buyer.")

	logs := captureServerLog(t)

	body := map[string]any{
		"model":         "gemma4:e4b",
		"stream":        true,
		"tools_enabled": true,
		"file_ids":      []string{"file_seeded"},
		"messages": []map[string]string{
			{"role": "user", "content": "What does clause 7 say?"},
		},
	}
	w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", body)

	// The request does not complete -- there is no tool registry or Ollama
	// backend in a unit test, so the handler refuses further down. That is
	// fine and deliberate: injection happens at the TOP of
	// handleAgenticToolStream, before any of that, because the classification
	// detector immediately below it has to see the file body. What is being
	// asserted is that the document was read on this path at all, which for
	// the whole life of the feature it was not.
	out := logs.String()
	if !strings.Contains(out, "AGENTIC_FILE_INJECT") {
		t.Fatalf("no AGENTIC_FILE_INJECT in the log: the attached document never reached the agentic path.\n"+
			"response code %d\nlog:\n%s", w.Code, out)
	}
	if !strings.Contains(out, "files=1") {
		t.Errorf("AGENTIC_FILE_INJECT did not report the attachment count\nlog:\n%s", out)
	}
}

// The same request WITHOUT tools_enabled has always worked. Asserting both in
// one place is what makes the row's claim legible: the bug was never about
// attachments, it was about one branch taken before the code that handles them.
func TestNonAgenticPathStillReadsTheAttachedDocument(t *testing.T) {
	srv := newServerWithSeededFile(t, "contract.txt", "text/plain",
		"CONTRACT CLAUSE 7: the vendor indemnifies the buyer.")

	logs := captureServerLog(t)

	body := map[string]any{
		"model":    "gemma4:e4b",
		"stream":   true,
		"file_ids": []string{"file_seeded"},
		"messages": []map[string]string{
			{"role": "user", "content": "What does clause 7 say?"},
		},
	}
	doRequest(t, srv, http.MethodPost, "/v1/chat/completions", body)

	if out := logs.String(); !strings.Contains(out, "STREAM_FILE_INJECT") {
		t.Fatalf("no STREAM_FILE_INJECT in the log for the non-agentic path\nlog:\n%s", out)
	}
}

// TEST HELPERS

// newServerWithSeededFile returns a server whose file store already holds one
// readable upload, owned by the user an unauthenticated test request presents
// as.
func newServerWithSeededFile(t *testing.T, filename, mimeType, content string) *Server {
	t.Helper()

	dir := t.TempDir()
	metaDir := filepath.Join(dir, "meta")
	storageDir := filepath.Join(dir, "storage")

	store, err := files.NewFileMetadataStore(metaDir)
	if err != nil {
		t.Fatalf("file metadata store: %v", err)
	}

	userID := testConvUser
	meta := &files.FileMetadata{
		ID:               "file_seeded",
		Filename:         filename,
		OriginalFilename: filename,
		MimeType:         mimeType,
		SizeBytes:        int64(len(content)),
		UserID:           userID,
		CreatedAt:        time.Now(),
		Status:           files.FileStatusReady,
	}
	if err := store.Save(meta); err != nil {
		t.Fatalf("save metadata: %v", err)
	}

	userDir := filepath.Join(storageDir, userID)
	if err := os.MkdirAll(userDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	onDisk := filepath.Join(userDir, meta.ID+filepath.Ext(filename))
	if err := os.WriteFile(onDisk, []byte(content), 0o644); err != nil {
		t.Fatalf("write file: %v", err)
	}

	srv := NewServer(0)
	srv.fileStore = store
	srv.fileStoragePath = storageDir
	return srv
}

// captureServerLog redirects the standard logger for the duration of a test.
func captureServerLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	buf := &bytes.Buffer{}
	prevOut := log.Writer()
	prevFlags := log.Flags()
	log.SetOutput(buf)
	log.SetFlags(0)
	t.Cleanup(func() {
		log.SetOutput(prevOut)
		log.SetFlags(prevFlags)
	})
	return buf
}
