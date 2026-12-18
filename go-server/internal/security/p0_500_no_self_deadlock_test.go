// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// FINISH.md P0-500..P0-503 -- SEVEN SELF-DEADLOCKS IN THE PACKAGE EVERY OTHER
// PACKAGE IMPORTS, AND WHY EVERY ONE OF THEM HAD PASSING UNIT TESTS.
//
// The static half of this is already gated: internal/server's
// p0_420_no_reentrant_lock_test.go parses every non-test .go file in the module
// with go/ast and fails when a function calls a method on a receiver whose mutex
// it is currently holding. Its knownReentrantCalls map named these, and the map
// is empty now -- which is what deleting a row is FOR: the ratchet runs both
// ways, so a reintroduction fails as a new finding and cannot be re-recorded.
//
// THIS FILE EXISTS FOR THE TWO THINGS THAT GATE CANNOT DO.
//
//  1. IT CANNOT SEE A RE-ENTRY THAT LEAVES THE RECEIVER. Half of P0-500 goes
//     out through a package function (AuditLogEvent) and comes back in through
//     a global (the audit logger the protector is attached to). The gate matches
//     `x.M()` on the variable whose lock is held; two hops through a global is
//     not that shape. Only driving the exported entry point finds it, which is
//     what TestP0500AuditRotateKeyWithResignDoesNotDeadlock does.
//
//  2. IT CANNOT SHOW A DEADLOCK ACTUALLY NOT HAPPENING. A gate reports on
//     source; these tests report on a running program, under a WATCHDOG, so a
//     regression FAILS WITH A MESSAGE instead of hanging the suite until the
//     package timeout kills it with a 5,000-line goroutine dump. Every call
//     below runs on its own goroutine and is raced against a deadline.
//
// ON WHY A SINGLE-THREADED TEST NEVER CAUGHT THESE: six of the seven were
// recursive RLock, and Go's sync.RWMutex GRANTS a recursive read lock whenever
// no writer is queued. The deadlock needs a writer to arrive BETWEEN the two
// acquisitions -- load-dependent, production-only, and someone else's machine.
// The concurrency tests below therefore run a writer against the reader rather
// than calling the reader once and declaring victory.

// p0500Deadline is how long a call gets before it is declared hung. Generous on
// purpose: a false "deadlock" from a slow CI box would get this file deleted,
// and the real failures took INFINITY, not 9 seconds.
const p0500Deadline = 20 * time.Second

// mustReturn runs fn on its own goroutine and fails the test if it has not
// returned within p0500Deadline.
//
// It deliberately does NOT try to clean up the stuck goroutine. There is no way
// to interrupt a goroutine blocked in sync.Mutex.Lock, and pretending otherwise
// would mean a cleanup path that itself hangs. The leak is bounded by the test
// binary's lifetime and the failure message is the deliverable.
func mustReturn(t *testing.T, what string, fn func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn()
	}()
	select {
	case <-done:
	case <-time.After(p0500Deadline):
		t.Fatalf("SELF-DEADLOCK: %s did not return in %v.\n\n"+
			"Go's sync.Mutex and sync.RWMutex are NOT reentrant. A function that holds a lock "+
			"and calls something that takes the same lock blocks forever (write lock) or as soon "+
			"as a writer queues between the two acquisitions (read lock). The fix is an unlocked "+
			"core -- `M()` takes the lock and calls `mLocked()`, and the holder calls `mLocked()` "+
			"directly. See internal/server/p0_420_no_reentrant_lock_test.go for the gate that "+
			"finds the static shape of this.", what, p0500Deadline)
	}
}

// hammer runs reader and writer concurrently for iterations rounds each and
// fails if the pair has not finished within p0500Deadline.
//
// THE POINT IS THE WRITER. A recursive RLock is granted while no writer is
// waiting, so a reader called on its own passes every time, forever. Running a
// writer alongside is what makes the latent case reachable.
func hammer(t *testing.T, what string, iterations int, reader, writer func()) {
	t.Helper()
	mustReturn(t, what, func() {
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			for i := 0; i < iterations; i++ {
				writer()
			}
		}()
		go func() {
			defer wg.Done()
			for i := 0; i < iterations; i++ {
				reader()
			}
		}()
		wg.Wait()
	})
}

// ---------------------------------------------------------------------------
// P0-500 -- AuditProtector.RotateKey(true): an UNCONDITIONAL write-lock
// self-deadlock in NIST AU-9 audit key rotation, two separate ways.
// ---------------------------------------------------------------------------

func p0500Protector(t *testing.T) *AuditProtector {
	t.Helper()
	dir := t.TempDir()
	auditPath := filepath.Join(dir, "audit.log")
	if err := os.WriteFile(auditPath, []byte{}, 0600); err != nil {
		t.Fatalf("INSTRUMENT BROKEN: could not create the scratch audit log: %v", err)
	}
	p, err := NewAuditProtector(auditPath)
	if err != nil {
		t.Fatalf("INSTRUMENT BROKEN: NewAuditProtector: %v", err)
	}
	return p
}

// TestP0500AuditRotateKeyWithResignDoesNotDeadlock drives the EXPORTED method,
// not resignChainEntries, because the whole point is that the product's own
// AU-9 key-rotation entry point never returned.
//
// Measured on this branch before the fix, all three shapes:
//
//	DEADLOCK CONFIRMED: RotateKey(true) did not return in 8s (empty chain)
//	DEADLOCK CONFIRMED: RotateKey(true) did not return in 8s (standalone protector, 1 chain entry)
//	DEADLOCK CONFIRMED: RotateKey(true) did not return in 8s (protector attached to the global logger)
//
// and after fixing ONLY the saveChain->saveChainLocked half, the third STILL
// hung -- which is why that third subtest exists and why it is the one that
// matters. It is the configuration the product actually ships.
func TestP0500AuditRotateKeyWithResignDoesNotDeadlock(t *testing.T) {
	// NOT parallel: setupTestHMACKey and SetGlobalAuditLogger are process-global.
	cleanup := setupTestHMACKey(t)
	defer cleanup()

	t.Run("empty chain", func(t *testing.T) {
		p := p0500Protector(t)
		var result *RotationResult
		var err error
		mustReturn(t, "AuditProtector.RotateKey(true) on an empty chain", func() {
			result, err = p.RotateKey(true)
		})
		if err != nil {
			t.Fatalf("RotateKey: %v", err)
		}
		if result == nil {
			t.Fatalf("RotateKey returned a nil result with a nil error")
		}
	})

	t.Run("standalone protector with entries", func(t *testing.T) {
		p := p0500Protector(t)
		for i := 0; i < 3; i++ {
			if err := p.SignLogEntry(AuditEvent{Timestamp: time.Now(), EventType: "P0500_ENTRY"}); err != nil {
				t.Fatalf("SignLogEntry: %v", err)
			}
		}
		var result *RotationResult
		var err error
		mustReturn(t, "AuditProtector.RotateKey(true) with 3 chain entries", func() {
			result, err = p.RotateKey(true)
		})
		if err != nil {
			t.Fatalf("RotateKey: %v", err)
		}
		// Assert what it DID, not merely that it returned: a rotation that
		// returns without re-signing anything is the same compliance hole in a
		// quieter form.
		if result.EntriesResigned != 3 {
			t.Fatalf("RotateKey(true) returned but re-signed %d of 3 entries", result.EntriesResigned)
		}
	})

	// THE ONE THE ONE-LINE FIX DOES NOT COVER. In production the protector being
	// re-signed IS the one attached to the global audit logger, so the per-entry
	// AuditLogEvent inside resignChainEntries re-enters that protector:
	// LogEvent -> AppendChainSignature -> SignLine -> currentKey() [RLock], and
	// -> SignLogLine [Lock]. Under the write lock the resign loop was holding,
	// either blocks forever, on the FIRST entry, before saveChain is reached.
	t.Run("protector attached to the global logger", func(t *testing.T) {
		dir := t.TempDir()
		auditPath := filepath.Join(dir, "audit.log")
		if err := os.WriteFile(auditPath, []byte{}, 0600); err != nil {
			t.Fatalf("INSTRUMENT BROKEN: %v", err)
		}
		p, err := NewAuditProtector(auditPath)
		if err != nil {
			t.Fatalf("INSTRUMENT BROKEN: NewAuditProtector: %v", err)
		}
		logger, err := NewAuditLogger(auditPath)
		if err != nil {
			t.Fatalf("INSTRUMENT BROKEN: NewAuditLogger: %v", err)
		}
		logger.WithProtector(p)

		// THE CLEANUP IS CONDITIONAL, AND THAT IS NOT FUSSINESS -- IT IS THE
		// DIFFERENCE BETWEEN A REPORTED FAILURE AND A HUNG SUITE.
		//
		// Measured while falsifying this very test: with the defect reinstated,
		// the resign goroutine deadlocks INSIDE AuditLogger.LogEvent while
		// holding the logger's own mutex. An unconditional `defer logger.Close()`
		// then blocks forever on that mutex, so the t.Fatalf below never gets to
		// print -- `go test ./internal/security/` ran 574 SECONDS and had to be
		// killed by hand. A deadlock test that hangs the suite is the exact
		// failure mode it exists to prevent.
		//
		// So the logger is closed only if the call returned. If it did not, the
		// handle is left open on purpose: t.TempDir's RemoveAll then reports a
		// cleanup error on Windows, which is noise on an already-failing test and
		// is strictly better than no verdict at all.
		returned := false
		defer func() {
			if returned {
				logger.Close()
			}
		}()

		for i := 0; i < 3; i++ {
			if err := logger.LogEvent("", "P0500_WIRED", map[string]string{"i": "x"}); err != nil {
				t.Fatalf("LogEvent: %v", err)
			}
		}

		// The wiring under test: AuditLogEvent must reach THIS logger, which is
		// what makes the re-entry reachable at all.
		prev := GlobalAuditLogger()
		SetGlobalAuditLogger(logger)
		defer SetGlobalAuditLogger(prev)

		before := len(p.chain)
		if before < 3 {
			t.Fatalf("INSTRUMENT BROKEN: expected at least 3 chain entries, got %d -- "+
				"the logger is not actually signing through this protector, so the re-entry "+
				"this subtest exists for is not reachable and a pass here means nothing", before)
		}

		var result *RotationResult
		mustReturn(t, "AuditProtector.RotateKey(true) with the protector attached to the global logger", func() {
			result, err = p.RotateKey(true)
		})
		returned = true
		if err != nil {
			t.Fatalf("RotateKey: %v", err)
		}
		if result.EntriesResigned != before {
			t.Fatalf("RotateKey(true) re-signed %d of %d entries", result.EntriesResigned, before)
		}
		// And the deferred audit records really were emitted -- the fix moves
		// them out of the lock, it does not drop them.
		if len(p.chain) <= before {
			t.Fatalf("the AUDIT_ENTRY_RESIGNED records were lost: chain went %d -> %d. "+
				"Moving them out from under the lock must DEFER them, not delete them.",
				before, len(p.chain))
		}
	})
}

// ---------------------------------------------------------------------------
// P0-501 -- BackupManager.GetBackupStatus re-entered its own read lock.
// ---------------------------------------------------------------------------

func TestP0501BackupStatusDoesNotReenterItsReadLock(t *testing.T) {
	// The struct literal is deliberate and it is NOT a fallback for a
	// constructor that would not run. NewBackupManager refuses without an
	// initialised global EncryptionManager, and initialising encryption inside
	// this test would install a process-global key that every other test in the
	// package would then inherit -- for a code path (GetBackupStatus ->
	// listBackupsUnlocked) that never touches encryptionMgr at all.
	//
	// t.Skip was the alternative and it is worse than either: a skipped test
	// reports green while measuring nothing, which is the failure mode this
	// whole audit exists to end. Every field the two methods under test read is
	// set here; encryptionMgr stays nil precisely because a nil dereference
	// would prove the test had drifted onto a path it does not cover.
	dir := t.TempDir()
	bm := &BackupManager{
		backupDir:     dir,
		maxBackups:    DefaultMaxBackups,
		retentionDays: DefaultBackupRetentionDays,
		stopScheduler: make(chan struct{}),
	}

	// Two real backups on disk, so the aggregate is non-vacuous: a status built
	// over zero backups exercises the lock but proves nothing about the listing
	// that used to re-lock.
	for i := 0; i < 2; i++ {
		id := fmt.Sprintf("full_2026010%d_120000", i+1)
		meta := BackupMetadata{
			ID:            id,
			Type:          BackupTypeFull,
			Timestamp:     time.Date(2026, 1, i+1, 12, 0, 0, 0, time.UTC),
			OriginalSize:  128,
			EncryptedSize: 256,
			Files:         []string{"chat.db"},
			Version:       "test",
		}
		raw, err := json.Marshal(meta)
		if err != nil {
			t.Fatalf("INSTRUMENT BROKEN: %v", err)
		}
		if err := os.WriteFile(filepath.Join(dir, id+BackupMetadataExt), raw, 0600); err != nil {
			t.Fatalf("INSTRUMENT BROKEN: %v", err)
		}
		if err := os.WriteFile(filepath.Join(dir, id+BackupFileExt), make([]byte, 256), 0600); err != nil {
			t.Fatalf("INSTRUMENT BROKEN: %v", err)
		}
	}

	// Once, for the result.
	var status *BackupStatus
	var err error
	mustReturn(t, "BackupManager.GetBackupStatus()", func() {
		status, err = bm.GetBackupStatus()
	})
	if err != nil {
		t.Fatalf("GetBackupStatus: %v", err)
	}
	if status == nil {
		t.Fatalf("GetBackupStatus returned nil with a nil error")
	}
	// Assert what it DID. GetBackupStatus not deadlocking while also reporting
	// zero backups is the regression in a quieter form -- listBackupsUnlocked is
	// the call that produces this number.
	if status.TotalBackups != 2 {
		t.Fatalf("GetBackupStatus reported TotalBackups=%d, want 2 -- the listing that "+
			"used to re-enter the read lock is not returning the backups on disk", status.TotalBackups)
	}
	if status.TotalSize != 512 {
		t.Fatalf("GetBackupStatus reported TotalSize=%d, want 512", status.TotalSize)
	}
	if status.LastBackup == nil {
		t.Fatalf("GetBackupStatus reported no LastBackup over 2 backups")
	}

	// Then against a writer, which is the condition the recursive RLock needs.
	hammer(t, "GetBackupStatus() concurrent with SetRetentionPolicy()", 200,
		func() {
			if _, rerr := bm.GetBackupStatus(); rerr != nil {
				t.Errorf("GetBackupStatus under contention: %v", rerr)
			}
		},
		func() {
			if werr := bm.SetRetentionPolicy(7, 30); werr != nil {
				t.Errorf("SetRetentionPolicy: %v", werr)
			}
		})
}

// ---------------------------------------------------------------------------
// P0-502 -- four TrainingManager readers re-entered their own read lock.
// ---------------------------------------------------------------------------

func TestP0502TrainingReadersDoNotReenterTheirReadLock(t *testing.T) {
	tm := NewTrainingManager(WithTrainingDataPath(filepath.Join(t.TempDir(), "training.json")))

	if err := tm.RecordCompletion("p0502-user", "security-awareness", 100); err != nil {
		t.Fatalf("RecordCompletion: %v", err)
	}

	// Each composite reader, once, with its result asserted -- a reader that
	// returns an empty aggregate has "not deadlocked" and also not worked.
	var report TrainingReport
	mustReturn(t, "TrainingManager.GenerateTrainingReport()", func() {
		report = tm.GenerateTrainingReport(RoleUser)
	})
	if report.TotalUsers != 1 {
		t.Fatalf("GenerateTrainingReport returned TotalUsers=%d, want 1", report.TotalUsers)
	}

	var status TrainingStatus
	mustReturn(t, "TrainingManager.GetTrainingStatus()", func() {
		status = tm.GetTrainingStatus("p0502-user", RoleUser)
	})
	if status.RequiredCourses == 0 {
		t.Fatalf("GetTrainingStatus reported 0 required courses for RoleUser; "+
			"the unlocked core is not reading t.courses: %+v", status)
	}

	mustReturn(t, "TrainingManager.IsTrainingCurrent()", func() {
		_ = tm.IsTrainingCurrent("p0502-user", RoleUser)
	})

	// And all four against the only writer on t.mu.
	hammer(t, "the TrainingManager composite readers concurrent with RecordCompletion()", 200,
		func() {
			_ = tm.GenerateTrainingReport(RoleUser)
			_ = tm.GetTrainingStatus("p0502-user", RoleUser)
			_ = tm.IsTrainingCurrent("p0502-user", RoleUser)
			_ = tm.GetExpiringTraining(30)
		},
		func() {
			if err := tm.RecordCompletion("p0502-user", "security-awareness", 100); err != nil {
				t.Errorf("RecordCompletion under contention: %v", err)
			}
		})
}

// ---------------------------------------------------------------------------
// P0-503 -- VulnScanner.ExportReport re-entered its read lock ONE HOP DOWN.
// ---------------------------------------------------------------------------

func TestP0503ExportReportDoesNotReenterItsReadLock(t *testing.T) {
	vs := NewVulnScanner()
	vs.mu.Lock()
	vs.vulnerabilities = append(vs.vulnerabilities, Vulnerability{
		ID:        "P0503-1",
		Severity:  "HIGH",
		Component: "test",
	})
	vs.lastScanTime = time.Now()
	vs.mu.Unlock()

	var buf bytes.Buffer
	var err error
	mustReturn(t, "VulnScanner.ExportReport(\"json\")", func() {
		err = vs.ExportReport("json", &buf)
	})
	if err != nil {
		t.Fatalf("ExportReport(json): %v", err)
	}
	// Assert what it DID: the summary is the value that came through the hop
	// that used to re-lock, so an export missing it is the regression in a
	// quieter form.
	if !bytes.Contains(buf.Bytes(), []byte(`"summary"`)) || !bytes.Contains(buf.Bytes(), []byte(`"HIGH": 1`)) {
		t.Fatalf("ExportReport(json) did not carry the severity summary computed through "+
			"scanSummaryLocked:\n%s", buf.String())
	}

	buf.Reset()
	mustReturn(t, "VulnScanner.ExportReport(\"csv\")", func() {
		err = vs.ExportReport("csv", &buf)
	})
	if err != nil {
		t.Fatalf("ExportReport(csv): %v", err)
	}

	hammer(t, "ExportReport() concurrent with ClearVulnerabilities()", 200,
		func() {
			var b bytes.Buffer
			if eerr := vs.ExportReport("json", &b); eerr != nil {
				t.Errorf("ExportReport under contention: %v", eerr)
			}
		},
		func() { vs.ClearVulnerabilities() })
}
