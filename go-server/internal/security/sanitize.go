// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// sanitize.go - Secure data sanitization for NIST 800-53 IR-9 compliance.
//
// Provides secure deletion (DoD 5220.22-M standard), memory sanitization,
// and cache/session cleanup capabilities for spillage response procedures.
//
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"crypto/rand"
	"fmt"
	"github.com/thornveil-ai/rigrun/internal/envutil"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// CONSTANTS

// SecureDeletePasses is the number of overwrite passes per DoD 5220.22-M standard.
// 3-pass overwrite: pattern, complement, random
const SecureDeletePasses = 3

// DATA SANITIZER

// DataSanitizer provides secure data sanitization capabilities.
type DataSanitizer struct {
	mu sync.Mutex
}

// NewDataSanitizer creates a new data sanitizer.
func NewDataSanitizer() *DataSanitizer {
	return &DataSanitizer{}
}

// SECURE FILE DELETION

// SecureDeleteFile securely deletes a file using DoD 5220.22-M standard.
// This performs a 3-pass overwrite: pattern (0x00), complement (0xFF), random.
func (d *DataSanitizer) SecureDeleteFile(path string) error {
	d.mu.Lock()
	defer d.mu.Unlock()

	// Get file info
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("failed to stat file: %w", err)
	}

	if info.IsDir() {
		return fmt.Errorf("cannot secure delete directory, use SecureDeleteDirectory")
	}

	size := info.Size()

	// Open file for writing
	file, err := os.OpenFile(path, os.O_WRONLY, 0)
	if err != nil {
		return fmt.Errorf("failed to open file for overwrite: %w", err)
	}
	defer file.Close()

	// Pass 1: Write zeros (0x00)
	if err := overwriteFile(file, size, 0x00); err != nil {
		return fmt.Errorf("pass 1 (zeros) failed: %w", err)
	}

	// Pass 2: Write ones (0xFF)
	if err := overwriteFile(file, size, 0xFF); err != nil {
		return fmt.Errorf("pass 2 (ones) failed: %w", err)
	}

	// Pass 3: Write random data
	if err := overwriteFileRandom(file, size); err != nil {
		return fmt.Errorf("pass 3 (random) failed: %w", err)
	}

	// Sync to disk
	if err := file.Sync(); err != nil {
		return fmt.Errorf("failed to sync file: %w", err)
	}

	// Close before delete
	file.Close()

	// Delete the file
	if err := os.Remove(path); err != nil {
		return fmt.Errorf("failed to remove file: %w", err)
	}

	// Log the secure deletion
	AuditLogEvent("", "DATA_SANITIZED", map[string]string{
		"action": "secure_delete",
		"path":   path,
		"size":   fmt.Sprintf("%d", size),
	})

	return nil
}

// SecureDeleteDirectory securely deletes all files in a directory recursively.
func (d *DataSanitizer) SecureDeleteDirectory(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("failed to stat directory: %w", err)
	}

	if !info.IsDir() {
		return fmt.Errorf("path is not a directory")
	}

	var errors []error

	// Walk through all files
	err = filepath.Walk(path, func(filePath string, fileInfo os.FileInfo, err error) error {
		if err != nil {
			errors = append(errors, err)
			return nil // Continue walking despite errors
		}

		// Skip directories for now - we'll remove them after files
		if fileInfo.IsDir() {
			return nil
		}

		// Securely delete each file
		if err := d.SecureDeleteFile(filePath); err != nil {
			errors = append(errors, fmt.Errorf("failed to delete %s: %w", filePath, err))
		}

		return nil
	})

	if err != nil {
		errors = append(errors, err)
	}

	// Remove empty directories bottom-up
	if err := removeEmptyDirs(path); err != nil {
		errors = append(errors, err)
	}

	if len(errors) > 0 {
		return fmt.Errorf("secure delete completed with %d errors", len(errors))
	}

	// Log the directory deletion
	AuditLogEvent("", "DATA_SANITIZED", map[string]string{
		"action": "secure_delete_dir",
		"path":   path,
	})

	return nil
}

// MEMORY SANITIZATION

// ClearMemory zeros out a byte slice to prevent memory-based data recovery.
func (d *DataSanitizer) ClearMemory(data []byte) {
	if data == nil {
		return
	}

	// Zero out the memory
	for i := range data {
		data[i] = 0
	}

	// Optional: overwrite with random data for extra security.
	//
	// P0-260: this is a DELIBERATE discarded error and one of the two sites in
	// the tree that should stay that way. Nothing here is an identifier or a
	// key: the buffer is zeroed immediately before and immediately after, so an
	// entropy failure leaves it zeroed, which is the outcome this function
	// exists to produce. The random pass is defence in depth against memory
	// forensics, and refusing to clear memory because the random pass could not
	// run would be strictly worse than clearing it. Written with an explicit
	// blank assignment so the standing sweep sees a decision, not an omission.
	_, _ = rand.Read(data)

	// Zero out again
	for i := range data {
		data[i] = 0
	}
}

// ClearString attempts to clear a string from memory.
// Note: Go strings are immutable, so this creates a new zeroed string
// and relies on GC to clean up the original.
func (d *DataSanitizer) ClearString(s *string) {
	if s == nil || *s == "" {
		return
	}

	// Create a zeroed string of the same length
	*s = string(make([]byte, len(*s)))
}

// CACHE/SESSION SANITIZATION

// SanitizeCache clears the rigrun cache files.
//
// The directory comes from envutil.DataDir, not os.UserHomeDir: internal/cache
// writes cache.json under RIGRUN_DATA_DIR (P5-26), and a sanitizer that looks
// somewhere the writer no longer writes reports success having deleted nothing.
func (d *DataSanitizer) SanitizeCache() error {
	cacheDir, err := envutil.DataDir()
	if err != nil {
		return fmt.Errorf("failed to resolve the data directory: %w", err)
	}

	cacheFiles := []string{
		"cache.json",
		"semantic_cache.json",
	}

	var errors []error

	for _, file := range cacheFiles {
		path := filepath.Join(cacheDir, file)
		if _, err := os.Stat(path); err == nil {
			if err := d.SecureDeleteFile(path); err != nil {
				errors = append(errors, err)
			}
		}
	}

	// Log cache sanitization
	AuditLogEvent("", "DATA_SANITIZED", map[string]string{
		"action": "cache_clear",
	})

	if len(errors) > 0 {
		return fmt.Errorf("cache sanitization completed with %d errors", len(errors))
	}

	return nil
}

// SanitizeSession clears session-related data.
//
// Resolves through envutil.DataDir for the same reason as SanitizeCache: this
// used to join ".rigrun" onto the home directory, so a wipe run with
// RIGRUN_DATA_DIR redirected looked where the session files are not written and
// reported success having deleted nothing (P5-26, P0-53).
func (d *DataSanitizer) SanitizeSession() error {
	dataDir, err := envutil.DataDir()
	if err != nil {
		return fmt.Errorf("failed to resolve the data directory: %w", err)
	}

	// Session files to clear
	sessionPaths := []string{
		filepath.Join(dataDir, "session.json"),
		filepath.Join(dataDir, "current_session.json"),
	}

	var errors []error

	for _, path := range sessionPaths {
		if _, err := os.Stat(path); err == nil {
			if err := d.SecureDeleteFile(path); err != nil {
				errors = append(errors, err)
			}
		}
	}

	// Log session sanitization
	AuditLogEvent("", "DATA_SANITIZED", map[string]string{
		"action": "session_clear",
	})

	if len(errors) > 0 {
		return fmt.Errorf("session sanitization completed with %d errors", len(errors))
	}

	return nil
}

// SanitizeConversations clears all saved conversations.
//
// Same reason as SanitizeCache: storage.ConversationStore writes under
// RIGRUN_DATA_DIR (P5-26), so this must resolve the same way or a wipe run with
// the data directory redirected deletes an empty directory and logs success.
//
// SCOPE, deliberately narrow: this is the "conversations" ENTRY, not "the
// user's conversations". The encrypted chat store the desktop actually writes
// is <data dir>/chat, and this function does not and should not touch it -- the
// full wipe is SanitizeAll, which iterates wipeManifest and covers both. That
// split is what P0-53 was: this narrow function was ALSO the whole of the full
// wipe, so "sanitize --all" deleted a legacy directory and left chat/ intact.
func (d *DataSanitizer) SanitizeConversations() error {
	convDir, err := envutil.DataPath("conversations")
	if err != nil {
		return fmt.Errorf("failed to resolve the data directory: %w", err)
	}

	if _, err := os.Stat(convDir); os.IsNotExist(err) {
		return nil // Directory doesn't exist, nothing to do
	}

	if err := d.SecureDeleteDirectory(convDir); err != nil {
		return fmt.Errorf("failed to sanitize conversations: %w", err)
	}

	// Recreate empty directory
	os.MkdirAll(convDir, 0700)

	// Log conversation sanitization
	AuditLogEvent("", "DATA_SANITIZED", map[string]string{
		"action": "conversations_clear",
	})

	return nil
}

// SanitizeAll securely deletes every store the wipe manifest marks as user
// content, and nothing else.
//
// It used to be three calls -- cache, session, conversations -- which is where
// P0-53 came from: that set covered less than half the data directory and
// omitted chat/, the encrypted store the desktop actually writes. The set of
// stores is now wipeManifest, one table with a stated decision and reason per
// entry, and TestWipeManifestNamesEveryDataDirEntry fails when a store exists
// that the table does not mention. There is no second list to fall behind.
//
// Entries the manifest does not name are left alone on purpose. The data
// directory is not exclusively RigRun's on every machine, and deleting an
// unrecognised file is a worse failure than skipping one -- which is why the
// completeness check is a compile-time-adjacent test rather than a runtime
// "delete everything here".
//
// Errors are collected, not returned on the first failure: a locked file part
// way down the list must not stop the remaining stores from being wiped, and
// the caller needs the count.
func (d *DataSanitizer) SanitizeAll() error {
	dataDir, err := envutil.DataDir()
	if err != nil {
		return fmt.Errorf("failed to resolve the data directory: %w", err)
	}

	var errors []error
	wiped := 0

	for _, entry := range wipeManifest {
		if !entry.Wiped {
			continue
		}

		path := filepath.Join(dataDir, filepath.FromSlash(entry.Name))
		info, statErr := os.Lstat(path)
		if statErr != nil {
			continue // Absent: nothing to wipe, and that is not an error.
		}

		if info.IsDir() {
			if err := d.SecureDeleteDirectory(path); err != nil {
				errors = append(errors, fmt.Errorf("%s: %w", entry.Name, err))
				continue
			}
			// SecureDeleteDirectory removes empty directories bottom-up, but
			// only best-effort; make the entry's own removal explicit so a
			// surviving directory is a reported error rather than a silent
			// "wiped" that left the name in place.
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				errors = append(errors, fmt.Errorf("%s: directory emptied but not removed: %w", entry.Name, err))
				continue
			}
		} else {
			if err := d.SecureDeleteFile(path); err != nil {
				errors = append(errors, fmt.Errorf("%s: %w", entry.Name, err))
				continue
			}
		}
		wiped++
	}

	// Log full sanitization. The counts are the point: a full_sanitize event
	// that wiped zero stores is the P0-53 signature, and it is now visible in
	// the audit record instead of being indistinguishable from success.
	AuditLogEvent("", "DATA_SANITIZED", map[string]string{
		"action":  "full_sanitize",
		"wiped":   fmt.Sprintf("%d", wiped),
		"kept":    fmt.Sprintf("%d", len(KeptEntries())),
		"errors":  fmt.Sprintf("%d", len(errors)),
		"covered": fmt.Sprintf("%d", len(WipedEntries())),
	})

	if len(errors) > 0 {
		return fmt.Errorf("full sanitization completed with %d errors: %w", len(errors), joinWipeErrors(errors))
	}

	return nil
}

// joinWipeErrors combines the per-store failures into one error that names
// every store it could not wipe. A count alone tells an operator that the
// control did not fully run without telling them what is still on disk.
func joinWipeErrors(errs []error) error {
	msgs := make([]string, 0, len(errs))
	for _, e := range errs {
		msgs = append(msgs, e.Error())
	}
	return fmt.Errorf("%s", strings.Join(msgs, "; "))
}

// SpillageResponse executes the complete spillage response procedure.
// This is the IR-9 mandated response to a spillage event.
func (d *DataSanitizer) SpillageResponse() error {
	// Log initiation
	AuditLogEvent("", "SPILLAGE_RESPONSE_INITIATED", map[string]string{
		"action": "full_spillage_response",
	})

	var errors []error

	// Step 1: Clear every store the manifest marks as user content.
	//
	// This used to be three narrow calls (cache, session, conversations), which
	// meant an IR-9 response to a confirmed spillage left the encrypted chat
	// store -- the store the spilled text was most likely to be IN -- untouched.
	// One call, one table, same coverage as SanitizeAll.
	if err := d.SanitizeAll(); err != nil {
		errors = append(errors, fmt.Errorf("data clear: %w", err))
	}

	// Step 2: Clear temporary files.
	if err := d.clearTempFiles(); err != nil {
		errors = append(errors, fmt.Errorf("temp clear: %w", err))
	}

	// Log completion
	AuditLogEvent("", "SPILLAGE_RESPONSE_COMPLETED", map[string]string{
		"errors": fmt.Sprintf("%d", len(errors)),
	})

	if len(errors) > 0 {
		return fmt.Errorf("spillage response completed with %d errors", len(errors))
	}

	return nil
}

// clearTempFiles clears any temporary files created by rigrun.
func (d *DataSanitizer) clearTempFiles() error {
	// Get temp directory
	tempDir := os.TempDir()
	rigrunTemp := filepath.Join(tempDir, "rigrun")

	if _, err := os.Stat(rigrunTemp); os.IsNotExist(err) {
		return nil // No temp directory
	}

	return d.SecureDeleteDirectory(rigrunTemp)
}

// HELPER FUNCTIONS

// overwriteFile overwrites a file with a specific byte pattern.
func overwriteFile(file *os.File, size int64, pattern byte) error {
	// Seek to beginning
	if _, err := file.Seek(0, 0); err != nil {
		return err
	}

	// Create buffer of the pattern
	bufSize := int64(64 * 1024) // 64KB buffer
	buf := make([]byte, bufSize)
	for i := range buf {
		buf[i] = pattern
	}

	// Write in chunks
	written := int64(0)
	for written < size {
		toWrite := bufSize
		if written+toWrite > size {
			toWrite = size - written
		}

		n, err := file.Write(buf[:toWrite])
		if err != nil {
			return err
		}
		written += int64(n)
	}

	return nil
}

// overwriteFileRandom overwrites a file with random data.
func overwriteFileRandom(file *os.File, size int64) error {
	// Seek to beginning
	if _, err := file.Seek(0, 0); err != nil {
		return err
	}

	// Create random buffer
	bufSize := int64(64 * 1024) // 64KB buffer
	buf := make([]byte, bufSize)

	// Write in chunks
	written := int64(0)
	for written < size {
		toWrite := bufSize
		if written+toWrite > size {
			toWrite = size - written
		}

		// Generate random data
		if _, err := rand.Read(buf[:toWrite]); err != nil {
			return err
		}

		n, err := file.Write(buf[:toWrite])
		if err != nil {
			return err
		}
		written += int64(n)
	}

	return nil
}

// removeEmptyDirs removes empty directories recursively bottom-up.
func removeEmptyDirs(path string) error {
	var dirs []string

	// Collect all directories
	filepath.Walk(path, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		if info.IsDir() {
			dirs = append(dirs, p)
		}
		return nil
	})

	// Remove directories in reverse order (deepest first)
	for i := len(dirs) - 1; i >= 0; i-- {
		os.Remove(dirs[i]) // Ignore errors - dir may not be empty
	}

	return nil
}

// GLOBAL INSTANCE

var (
	globalSanitizer     *DataSanitizer
	globalSanitizerOnce sync.Once
)

// GlobalSanitizer returns the global data sanitizer instance.
func GlobalSanitizer() *DataSanitizer {
	globalSanitizerOnce.Do(func() {
		globalSanitizer = NewDataSanitizer()
	})
	return globalSanitizer
}
