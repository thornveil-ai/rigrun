// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"path/filepath"
	"sync"
	"testing"
)

// TestSetGlobalAuditLogger_SurvivesLazyInit is the regression test for the
// AU-9 wiring bug: the original SetGlobalAuditLogger assigned globalLogger
// without disarming the lazy init, so the first later GlobalAuditLogger()
// call replaced the installed (protected) logger with a fresh unprotected
// instance. cmd/serve installs the HMAC-protected logger at startup; if this
// test fails, runtime audit events silently stop entering the HMAC chain.
func TestSetGlobalAuditLogger_SurvivesLazyInit(t *testing.T) {
	dir := t.TempDir()
	custom, err := NewAuditLogger(filepath.Join(dir, "audit.log"))
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	t.Cleanup(func() {
		// Detach the global from the temp-dir logger so later tests can't
		// write through a closed logger, then close it so Windows lets
		// t.TempDir() remove audit.log.
		SetGlobalAuditLogger(&AuditLogger{enabled: false})
		_ = custom.Close()
	})

	SetGlobalAuditLogger(custom)

	if got := GlobalAuditLogger(); got != custom {
		t.Fatalf("GlobalAuditLogger() replaced the installed logger: got %p, want %p", got, custom)
	}
	// A second call must also return the installed instance.
	if got := GlobalAuditLogger(); got != custom {
		t.Fatalf("second GlobalAuditLogger() call replaced the installed logger")
	}
}

// TestGlobalAuditLogger_ConcurrentSetGet exercises the getter/setter under
// concurrency. The pre-fix design (sync.Once burned in the setter + lock-free
// getter read) could return nil from GlobalAuditLogger() mid-install and
// failed -race; this must stay clean and never observe nil.
func TestGlobalAuditLogger_ConcurrentSetGet(t *testing.T) {
	dir := t.TempDir()
	custom, err := NewAuditLogger(filepath.Join(dir, "audit.log"))
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	t.Cleanup(func() {
		SetGlobalAuditLogger(&AuditLogger{enabled: false})
		_ = custom.Close()
	})

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			for j := 0; j < 200; j++ {
				SetGlobalAuditLogger(custom)
			}
		}()
		go func() {
			defer wg.Done()
			for j := 0; j < 200; j++ {
				if got := GlobalAuditLogger(); got == nil {
					t.Error("GlobalAuditLogger() returned nil during concurrent install")
					return
				}
			}
		}()
	}
	wg.Wait()
}
