// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package security provides audit logging with secret redaction for DoD IL5 compliance.
package security

import (
	"bufio"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	auditfile "github.com/thornveil-ai/rigrun/internal/security/audit"
	"github.com/thornveil-ai/rigrun/internal/security/auditrecord"
)

// CONSTANTS

// MaxQueryLength is the maximum length of query to log before truncation.
const MaxQueryLength = 200

// DefaultMaxFileSize is the default max file size before rotation (10MB).
const DefaultMaxFileSize int64 = 10 * 1024 * 1024

// AUDIT EVENT

// AuditEvent is a single audit log entry.
//
// It is an ALIAS, not a copy. The record format -- the field set, the escaping,
// the column order and the signature suffix -- moved to
// internal/security/auditrecord in P0-31 so that internal/security/audit (the
// AU-6 Reviewer) could parse records with the same definition this package
// renders and signs them with. That package sits below both and imports
// neither, which is the only arrangement in which the two cannot drift. See its
// package comment for the import direction that forced the move, and for the
// record format itself.
type AuditEvent = auditrecord.Event

// auditFieldSep separates columns in an audit record.
const auditFieldSep = auditrecord.FieldSep

// ParseAuditLogLine parses a rendered audit record back into an AuditEvent.
//
// The round-trip half of AuditEvent.Render, and what lets a reviewer -- or
// VerifyChainAgainstLog -- work from audit.log alone instead of trusting a
// separate structure. Any per-line signature suffix is stripped first.
//
// A record in the eight-column layout the second logger wrote before P0-29 is
// refused rather than misread as if its fourth column were a user. A reader
// that has already established it is holding one asks
// auditrecord.ParseLegacyEightColumn for it by name.
func ParseAuditLogLine(line string) (*AuditEvent, error) {
	return auditrecord.Parse(line)
}

// REDACTOR INTERFACE

// Redactor defines the interface for secret redaction.
type Redactor interface {
	// Redact replaces sensitive data in the input string.
	Redact(input string) string
	// Name returns the name of this redactor.
	Name() string
}

// PATTERN REDACTOR

// PatternRedactor redacts text matching a regex pattern.
type PatternRedactor struct {
	name    string
	pattern *regexp.Regexp
	replace string
}

// NewPatternRedactor creates a new pattern-based redactor.
func NewPatternRedactor(name string, pattern *regexp.Regexp, replace string) *PatternRedactor {
	return &PatternRedactor{
		name:    name,
		pattern: pattern,
		replace: replace,
	}
}

// Redact replaces matches with the replacement string.
func (r *PatternRedactor) Redact(input string) string {
	return r.pattern.ReplaceAllString(input, r.replace)
}

// Name returns the redactor name.
func (r *PatternRedactor) Name() string {
	return r.name
}

// BUILT-IN SECRET PATTERNS

// secretPatterns defines patterns for common API keys and secrets.
var secretPatterns = []struct {
	name    string
	pattern *regexp.Regexp
	replace string
}{
	{"OpenAI", regexp.MustCompile(`sk-[a-zA-Z0-9]{20,}`), "[OPENAI_KEY_REDACTED]"},
	{"OpenRouter", regexp.MustCompile(`sk-or-v1-[a-zA-Z0-9]{64}`), "[OPENROUTER_KEY_REDACTED]"},
	{"GitHub", regexp.MustCompile(`gh[pousr]_[a-zA-Z0-9]{36,}`), "[GITHUB_TOKEN_REDACTED]"},
	{"AWS", regexp.MustCompile(`AKIA[0-9A-Z]{16}`), "[AWS_KEY_REDACTED]"},
	{"Bearer", regexp.MustCompile(`Bearer\s+[a-zA-Z0-9\-_.]+`), "Bearer [TOKEN_REDACTED]"},
	{"Password", regexp.MustCompile(`(?i)(password|passwd|pwd)\s*[=:]\s*\S+`), "[PASSWORD_REDACTED]"},
	{"JWT", regexp.MustCompile(`eyJ[a-zA-Z0-9_-]*\.eyJ[a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]*`), "[JWT_REDACTED]"},
	{"Anthropic", regexp.MustCompile(`sk-ant-[a-zA-Z0-9\-]{20,}`), "[ANTHROPIC_KEY_REDACTED]"},
	{"Azure", regexp.MustCompile(`(?i)(?:api[_-]?key|subscription[_-]?key|access[_-]?key)\s*[=:]\s*[a-zA-Z0-9]{32}\b`), "[AZURE_KEY_REDACTED]"}, // Azure keys in key=value context only
}

// defaultRedactors returns the default set of secret redactors.
func defaultRedactors() []Redactor {
	redactors := make([]Redactor, 0, len(secretPatterns))
	for _, sp := range secretPatterns {
		redactors = append(redactors, NewPatternRedactor(sp.name, sp.pattern, sp.replace))
	}
	return redactors
}

// AUDIT LOGGER

// NIST 800-53 AU-5 AUDIT FAILURE RESPONSE

// ErrAuditSystemFailed is returned when the audit system has failed and operations are blocked.
var ErrAuditSystemFailed = fmt.Errorf("audit system has failed - operations blocked per AU-5")

// ErrAuditCircuitBreakerOpen is returned when the circuit breaker is open due to repeated failures.
var ErrAuditCircuitBreakerOpen = fmt.Errorf("audit circuit breaker open - too many consecutive failures")

// ErrAuditCapacityCritical is the sentinel error for critical audit storage capacity (AU-5).
var ErrAuditCapacityCritical = fmt.Errorf("audit capacity critical")

// AuditFailureCallback is called when audit logging fails.
// Per AU-5, this allows the system to alert on audit failure.
// CRITICAL: This callback is now SYNCHRONOUS to prevent goroutine leaks.
type AuditFailureCallback func(err error)

// AuditLogger provides thread-safe audit logging with secret redaction.
// Implements NIST 800-53 AU-5 (Response to Audit Processing Failures).
type AuditLogger struct {
	path      string
	file      *os.File
	mu        sync.Mutex
	enabled   bool
	maxSize   int64 // Max file size before rotation
	redactors []Redactor

	// AU-3: Current user identity for automatic population in audit records
	currentUserID string

	// AU-5: Audit Failure Response (CRITICAL SECURITY)
	auditFailed   bool                 // Global flag: true if audit has failed
	lastFailure   error                // Last failure error
	failureCount  int                  // Number of consecutive failures
	onFailure     AuditFailureCallback // Called SYNCHRONOUSLY when logging fails
	haltOnFailure bool                 // Stop operations if logging fails

	// Circuit Breaker Pattern
	circuitBreakerThreshold int           // Number of failures before circuit opens (default: 5)
	circuitBreakerOpen      bool          // Circuit breaker state
	circuitBreakerOpenTime  time.Time     // When circuit breaker opened
	circuitBreakerResetTime time.Duration // How long to wait before attempting reset (default: 1 minute)

	// Storage Capacity
	capacityWarningMB     int64         // Warning threshold (default: 80% of max)
	capacityCriticalMB    int64         // Critical threshold (default: 90% of max)
	lastCapacityCheck     time.Time     // Last time capacity was checked
	capacityCheckInterval time.Duration // How often to check capacity

	// AU-9: HMAC chain protector for tamper-evident audit logging
	protector *AuditProtector
}

// NewAuditLogger creates a new audit logger at the specified path.
func NewAuditLogger(path string) (*AuditLogger, error) {
	// Resolve path
	if path == "" {
		var err error
		path, err = DefaultAuditPath()
		if err != nil {
			return nil, err
		}
	}

	// AU-9 (P0-35): a development build must not append to the production audit
	// log. Checked BEFORE the directory is hardened and the file is opened, so
	// a blocked run leaves no trace at all -- not a created ~/.rigrun, not a
	// touched mtime on audit.log. See audit_writeguard.go.
	if err := GuardDevelopmentRun(path); err != nil {
		return nil, err
	}

	// AU-9: harden the DIRECTORY, not just the log.
	//
	// MkdirAll's mode applies only when the directory is created and is masked
	// by the umask, so against a ~/.rigrun that already exists at 0755 it
	// returns nil having changed nothing. That directory is the root cause of
	// every loose permission underneath it: on Windows it is the DACL each new
	// file inherits, and on Unix a group-traversable directory makes an
	// owner-only file inside it reachable to be renamed or replaced even when
	// it cannot be read.
	//
	// This constructor is the earliest thing cmd/serve runs and its directory
	// IS ~/.rigrun, which makes it the one place where "fix the container once,
	// at startup" can be stated. HardenStateDir also sweeps the secrets already
	// sitting in that directory from earlier runs: each write site hardens its
	// own file now, but several of these keys are written once and never
	// rewritten, so without the sweep an existing install stays exposed
	// forever.
	dir := filepath.Dir(path)
	if err := HardenStateDir(dir); err != nil {
		return nil, fmt.Errorf("failed to secure audit log directory: %w", err)
	}

	// Open file for appending
	file, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return nil, fmt.Errorf("failed to open audit log file: %w", err)
	}

	// AU-9: the 0600 above is applied only on creation and only after the
	// umask, so a log that already exists at 0644 stays 0644 forever. Tighten
	// it explicitly on every open, and refuse to hand back a logger that would
	// append audit records to a file other principals can read or rewrite.
	if err := auditfile.SecureFile(path); err != nil {
		file.Close()
		return nil, fmt.Errorf("failed to secure audit log file: %w", err)
	}

	// Rotated logs are audit records too. Leaving the archive readable while
	// reporting AU-9 as enforced would be a lie about the same control, so the
	// existing rotations are tightened at startup rather than grandfathered.
	if err := auditfile.SecureRotatedLogs(path); err != nil {
		file.Close()
		return nil, err
	}

	return &AuditLogger{
		path:      path,
		file:      file,
		enabled:   true,
		maxSize:   DefaultMaxFileSize,
		redactors: defaultRedactors(),

		// AU-5: Failure tracking (CRITICAL SECURITY)
		auditFailed:   false,
		lastFailure:   nil,
		failureCount:  0,
		haltOnFailure: true, // DEFAULT TO TRUE for security

		// Circuit Breaker defaults
		circuitBreakerThreshold: 5,
		circuitBreakerOpen:      false,
		circuitBreakerResetTime: 1 * time.Minute,

		// AU-5: Default capacity thresholds (will be calculated from storage)
		capacityWarningMB:     0, // 0 means auto-calculate as 80% of available
		capacityCriticalMB:    0, // 0 means auto-calculate as 90% of available
		capacityCheckInterval: 5 * time.Minute,
	}, nil
}

// WithProtector sets the HMAC chain protector for tamper-evident audit logging.
// When set, every successful Log() call also signs the event in the HMAC chain (AU-9).
func (l *AuditLogger) WithProtector(p *AuditProtector) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.protector = p
}

// LOGGING METHODS

// Log writes an audit event to the log file.
// Implements AU-5: Responds to audit failures via callback and BLOCKS operations on failure.
func (l *AuditLogger) Log(event AuditEvent) error {
	l.mu.Lock()

	// SECURITY: Collect pending callbacks to execute after releasing lock
	// This prevents race conditions from unlock/relock during callbacks
	var pendingCallbacks []func()

	// AU-3: Auto-populate UserID from logger's current user if not set on event
	if event.UserID == "" && l.currentUserID != "" {
		event.UserID = l.currentUserID
	}

	if !l.enabled || l.file == nil {
		l.mu.Unlock()
		return nil
	}

	// AU-5 CRITICAL: Check if audit system has failed
	// MUST halt ALL operations if audit has failed
	if l.auditFailed {
		lastErr := l.lastFailure
		l.mu.Unlock()
		return fmt.Errorf("%w: %v", ErrAuditSystemFailed, lastErr)
	}

	// AU-5 CRITICAL: Check circuit breaker
	if l.circuitBreakerOpen {
		// Attempt reset if enough time has passed
		if time.Since(l.circuitBreakerOpenTime) >= l.circuitBreakerResetTime {
			l.circuitBreakerOpen = false
			l.failureCount = 0
			fmt.Fprintf(os.Stderr, "[AU-5 INFO] Circuit breaker reset attempted\n")
		} else {
			l.mu.Unlock()
			return ErrAuditCircuitBreakerOpen
		}
	}

	// Redact sensitive data from query
	if event.Query != "" {
		event.Query = l.redactLocked(event.Query)
	}

	// Redact metadata values
	if event.Metadata != nil {
		for k, v := range event.Metadata {
			event.Metadata[k] = l.redactLocked(v)
		}
	}

	// Redact error message
	if event.Error != "" {
		event.Error = l.redactLocked(event.Error)
	}

	// AU-5: Check storage capacity periodically. Only the CRITICAL threshold
	// is a failure — the WARNING (80%) must NOT run through handleFailureLocked,
	// which sets auditFailed and permanently bricks the logger. Previously any
	// non-nil capacity result (including the mere 80% warning) tripped the
	// failure path, disabling audit at 80% storage instead of just warning.
	if err := l.checkCapacityLocked(); err != nil {
		if errors.Is(err, ErrAuditCapacityCritical) {
			cb, cbErr := l.handleFailureLocked(err)
			if cb != nil {
				errCopy := cbErr
				pendingCallbacks = append(pendingCallbacks, func() { cb(errCopy) })
			}
			if l.haltOnFailure {
				l.mu.Unlock()
				// Execute pending callbacks outside lock
				for _, callback := range pendingCallbacks {
					callback()
				}
				return fmt.Errorf("AU-5: %w", err)
			}
		} else {
			// Advisory only (e.g. 80% warning): log, do not brick.
			log.Printf("AUDIT_CAPACITY_WARNING | %v", err)
		}
	}

	// Check if rotation needed
	if err := l.checkRotationLocked(); err != nil {
		cb, cbErr := l.handleFailureLocked(err)
		if cb != nil {
			errCopy := cbErr
			pendingCallbacks = append(pendingCallbacks, func() { cb(errCopy) })
		}
		if l.haltOnFailure {
			l.mu.Unlock()
			// Execute pending callbacks outside lock
			for _, callback := range pendingCallbacks {
				callback()
			}
			return fmt.Errorf("AU-5: audit rotation failed: %w", err)
		}
	}

	// Render the canonical record ONCE. This exact string is what gets written
	// and, below, what the HMAC chain covers — the chain used to hash
	// json.Marshal(event), which included Metadata that the line never
	// contained, so the chain could not be re-derived from audit.log. Rendering
	// once and signing the rendered bytes is what closes that gap; passing the
	// string to the protector rather than letting it re-render keeps the two
	// from ever drifting apart again.
	canonical, renderErr := event.Render()
	if renderErr != nil {
		// AU-5 fail closed: a record we cannot render in full is not written
		// at all. Writing a partial record is the defect, not the remedy.
		recErr := fmt.Errorf("failed to render audit record: %w", renderErr)
		cb, cbErr := l.handleFailureLocked(recErr)
		if cb != nil {
			errCopy := cbErr
			pendingCallbacks = append(pendingCallbacks, func() { cb(errCopy) })
		}
		l.mu.Unlock()
		for _, callback := range pendingCallbacks {
			callback()
		}
		return recErr
	}
	// Belt and braces: per-field escaping already removed CR/LF, so this is a
	// no-op for anything Render produced. It stays because one event must be
	// one physical line no matter how the record was built.
	canonical = SanitizeLogLine(canonical)

	// AU-9: when a protector is attached, append the record's chain signature
	// so any later modification of this line (or a forged line written without
	// the HMAC key) is cryptographically detectable from the file itself, and
	// so the line carries the very hash the chain stores for it.
	logLine := canonical
	if l.protector != nil {
		logLine = l.protector.AppendChainSignature(canonical)
	}
	if _, err := fmt.Fprintln(l.file, logLine); err != nil {
		writeErr := fmt.Errorf("failed to write audit log: %w", err)
		cb, cbErr := l.handleFailureLocked(writeErr)
		if cb != nil {
			errCopy := cbErr
			pendingCallbacks = append(pendingCallbacks, func() { cb(errCopy) })
		}
		l.mu.Unlock()
		// Execute pending callbacks outside lock
		for _, callback := range pendingCallbacks {
			callback()
		}
		// AU-5 CRITICAL: ALWAYS return error on write failure
		return writeErr
	}

	// Sync to disk to ensure durability
	if err := l.file.Sync(); err != nil {
		syncErr := fmt.Errorf("failed to sync audit log: %w", err)
		cb, cbErr := l.handleFailureLocked(syncErr)
		if cb != nil {
			errCopy := cbErr
			pendingCallbacks = append(pendingCallbacks, func() { cb(errCopy) })
		}
		l.mu.Unlock()
		// Execute pending callbacks outside lock
		for _, callback := range pendingCallbacks {
			callback()
		}
		return syncErr
	}

	// Success - reset failure count
	l.failureCount = 0

	// Capture protector + halt flag before unlocking (reading them after the
	// unlock would be a data race).
	protector := l.protector
	halt := l.haltOnFailure

	l.mu.Unlock()

	// AU-9: Sign entry in HMAC chain OUTSIDE the lock to avoid deadlock.
	// AuditProtector has its own mutex. HMAC failure must NOT lose the audit
	// event (it was already written and synced above) — but in strict/halt
	// mode a chain-signing failure means the tamper-evidence chain is now
	// incomplete, so it MUST be surfaced to the caller rather than swallowed.
	// Previously the error was only logged to stderr and Log() returned
	// success, silently defeating the AU-5/AU-9 halt-on-audit-failure guarantee.
	if protector != nil {
		if signErr := protector.SignLogLine(event, canonical); signErr != nil {
			fmt.Fprintf(os.Stderr, "[AU-9 WARNING] HMAC chain signing failed (audit event preserved): %v\n", signErr)
			if halt {
				for _, callback := range pendingCallbacks {
					callback()
				}
				return fmt.Errorf("AU-9: audit chain signing failed (halt mode): %w", signErr)
			}
		}
	}

	// SECURITY: Execute any pending callbacks outside the lock to prevent races
	for _, callback := range pendingCallbacks {
		callback()
	}

	return nil
}

// handleFailureLocked handles an audit failure (caller must hold lock).
// Implements AU-5: Alert on audit processing failure and HALT operations.
// CRITICAL SECURITY FIX: No more goroutine leaks - callback is SYNCHRONOUS.
// Returns callback and error to be executed by caller AFTER releasing lock.
// SECURITY: No lock release during callback to prevent races
func (l *AuditLogger) handleFailureLocked(err error) (callback func(error), callbackErr error) {
	// Increment failure count
	l.failureCount++
	l.lastFailure = err

	// Alert via stderr (always)
	fmt.Fprintf(os.Stderr, "[AU-5 AUDIT FAILURE #%d] %v\n", l.failureCount, err)

	// Check circuit breaker threshold
	if l.failureCount >= l.circuitBreakerThreshold {
		l.circuitBreakerOpen = true
		l.circuitBreakerOpenTime = time.Now()
		l.auditFailed = true // Set global failure flag
		fmt.Fprintf(os.Stderr, "[AU-5 CRITICAL] Circuit breaker OPEN - audit system FAILED after %d consecutive failures\n", l.failureCount)
	}

	// CRITICAL: Only set auditFailed if haltOnFailure is true
	// This ensures operations are blocked when required
	if l.haltOnFailure {
		l.auditFailed = true
	}

	// SECURITY: Return callback to be executed outside lock to prevent races
	// Caller is responsible for invoking callback after releasing lock
	if l.onFailure != nil {
		return l.onFailure, err
	}
	return nil, nil
}

// checkCapacityLocked checks storage capacity and logs warnings.
// Implements AU-5: Alert when audit log storage is running low.
func (l *AuditLogger) checkCapacityLocked() error {
	// Only check periodically
	if time.Since(l.lastCapacityCheck) < l.capacityCheckInterval {
		return nil
	}
	l.lastCapacityCheck = time.Now()

	// Get storage capacity
	usedMB, totalMB, err := l.getCapacityLocked()
	if err != nil {
		return nil // Ignore capacity check errors
	}

	// Calculate thresholds (use configured or auto-calculate)
	warningMB := l.capacityWarningMB
	criticalMB := l.capacityCriticalMB
	if warningMB == 0 {
		warningMB = totalMB * 80 / 100 // 80%
	}
	if criticalMB == 0 {
		criticalMB = totalMB * 90 / 100 // 90%
	}

	// Check thresholds
	if usedMB >= criticalMB {
		// M-29: Wrap sentinel error so callers can use errors.Is instead of string matching.
		return fmt.Errorf("AUDIT_CAPACITY_CRITICAL: storage at %d%% (%dMB/%dMB): %w",
			usedMB*100/totalMB, usedMB, totalMB, ErrAuditCapacityCritical)
	}
	if usedMB >= warningMB {
		return fmt.Errorf("AUDIT_CAPACITY_WARNING: storage at %d%% (%dMB/%dMB)",
			usedMB*100/totalMB, usedMB, totalMB)
	}

	return nil
}

// getCapacityLocked returns the used and total storage in MB (caller must hold lock).
func (l *AuditLogger) getCapacityLocked() (usedMB, totalMB int64, err error) {
	// Get the directory containing the audit log
	dir := filepath.Dir(l.path)

	// Get disk usage - this is platform-specific, use a simple approximation
	// by checking file sizes in the rigrun directory
	var usedBytes int64
	filepath.Walk(dir, func(path string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() {
			usedBytes += info.Size()
		}
		return nil
	})

	usedMB = usedBytes / (1024 * 1024)

	// For total, we'd ideally use syscall to get disk space
	// For now, use a reasonable default or calculate from used + available
	// This is a simplified implementation - production would use platform-specific syscalls
	totalMB = 10240 // Default 10GB assumption

	return usedMB, totalMB, nil
}

// LogQuery is a convenience method for logging queries.
func (l *AuditLogger) LogQuery(sessionID, tier, query string, tokens int, cost float64, success bool) error {
	// Truncate query
	truncatedQuery := truncateQuery(query, MaxQueryLength)

	event := AuditEvent{
		Timestamp: time.Now(),
		EventType: "QUERY",
		SessionID: sessionID,
		Tier:      tier,
		Query:     truncatedQuery,
		Tokens:    tokens,
		Cost:      cost,
		Success:   success,
	}

	return l.Log(event)
}

// LogQueryWithError logs a failed query with an error message.
func (l *AuditLogger) LogQueryWithError(sessionID, tier, query string, tokens int, cost float64, errMsg string) error {
	// Truncate query
	truncatedQuery := truncateQuery(query, MaxQueryLength)

	event := AuditEvent{
		Timestamp: time.Now(),
		EventType: "QUERY",
		SessionID: sessionID,
		Tier:      tier,
		Query:     truncatedQuery,
		Tokens:    tokens,
		Cost:      cost,
		Success:   false,
		Error:     errMsg,
	}

	return l.Log(event)
}

// LogEvent logs a generic event with optional metadata.
func (l *AuditLogger) LogEvent(sessionID, eventType string, metadata map[string]string) error {
	event := AuditEvent{
		Timestamp: time.Now(),
		EventType: eventType,
		SessionID: sessionID,
		Success:   true,
		Metadata:  metadata,
	}

	return l.Log(event)
}

// FINISH.md P0-220. LogStartup and LogShutdown ARE DELETED, NOT REGISTERED.
//
// Both were one-liners writing the event types "STARTUP" and "SHUTDOWN", and
// neither had a caller. The row read that as "nothing records application
// lifecycle". Half of that was right: SERVER_STARTUP has been written by
// cmd/serve since P0-30, through auditid.LogSystemEvent so the record carries
// the system identity instead of a blank user column; the SHUTDOWN half was
// genuinely missing and went only to stdout, and cmd/serve now writes
// SERVER_SHUTDOWN the same way.
//
// So a working sibling exists and P0-143 applies: keeping these would give the
// audit log two vocabularies for one event, and the one they speak loses the
// identity stamp. `rigrun audit show` colours SERVER_STARTUP/SERVER_SHUTDOWN.
//
// LogSessionStart, LogSessionEnd and LogTimeout below are the opposite case
// and are now live: internal/security/session.go routes through them.

// LogBannerAck logs banner acknowledgment for compliance.
func (l *AuditLogger) LogBannerAck(sessionID string) error {
	return l.LogEvent(sessionID, "BANNER_ACK", nil)
}

// LogSessionStart logs the start of a user session.
func (l *AuditLogger) LogSessionStart(sessionID string, metadata map[string]string) error {
	return l.LogEvent(sessionID, "SESSION_START", metadata)
}

// LogSessionEnd logs the end of a user session.
func (l *AuditLogger) LogSessionEnd(sessionID string, metadata map[string]string) error {
	return l.LogEvent(sessionID, "SESSION_END", metadata)
}

// LogTimeout logs a session timeout event.
func (l *AuditLogger) LogTimeout(sessionID string) error {
	return l.LogEvent(sessionID, "SESSION_TIMEOUT", nil)
}

// REDACTION

// Redact applies all redactors to sanitize the input string.
func (l *AuditLogger) Redact(input string) string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.redactLocked(input)
}

// redactLocked applies redaction without locking (caller must hold lock).
func (l *AuditLogger) redactLocked(input string) string {
	result := input
	for _, redactor := range l.redactors {
		result = redactor.Redact(result)
	}
	return result
}

// AddRedactor adds a custom redactor.
func (l *AuditLogger) AddRedactor(r Redactor) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.redactors = append(l.redactors, r)
}

// FILE ROTATION

// Rotate rotates the log file, keeping the old file with a timestamp suffix.
func (l *AuditLogger) Rotate() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.rotateLocked()
}

// rotateLocked performs rotation without locking (caller must hold lock).
func (l *AuditLogger) rotateLocked() error {
	if l.file == nil {
		return nil
	}

	// Close current file
	if err := l.file.Close(); err != nil {
		return fmt.Errorf("failed to close audit log for rotation: %w", err)
	}

	// Generate rotated filename with timestamp
	timestamp := time.Now().Format("20060102_150405")
	ext := filepath.Ext(l.path)
	base := strings.TrimSuffix(l.path, ext)
	rotatedPath := fmt.Sprintf("%s_%s%s", base, timestamp, ext)

	// Rename current file
	if err := os.Rename(l.path, rotatedPath); err != nil {
		// Try to reopen original file if rename fails
		l.file, _ = os.OpenFile(l.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
		return fmt.Errorf("failed to rotate audit log: %w", err)
	}

	// AU-9: the rename carries the old permissions onto the archive, and the
	// fresh log is subject to the umask again. Both need explicit tightening.
	if err := auditfile.SecureFile(rotatedPath); err != nil {
		return fmt.Errorf("failed to secure rotated audit log: %w", err)
	}

	// Open new file
	file, err := os.OpenFile(l.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return fmt.Errorf("failed to create new audit log after rotation: %w", err)
	}
	if err := auditfile.SecureFile(l.path); err != nil {
		file.Close()
		return fmt.Errorf("failed to secure new audit log after rotation: %w", err)
	}
	l.file = file

	return nil
}

// checkRotationLocked checks if rotation is needed based on file size.
func (l *AuditLogger) checkRotationLocked() error {
	if l.maxSize <= 0 {
		return nil
	}

	info, err := l.file.Stat()
	if err != nil {
		return nil // Ignore stat errors
	}

	if info.Size() >= l.maxSize {
		return l.rotateLocked()
	}

	return nil
}

// SetMaxSize sets the maximum file size before rotation.
func (l *AuditLogger) SetMaxSize(size int64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.maxSize = size
}

// CONFIGURATION

// SetEnabled enables or disables logging.
func (l *AuditLogger) SetEnabled(enabled bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.enabled = enabled
}

// IsEnabled returns whether logging is enabled.
func (l *AuditLogger) IsEnabled() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.enabled
}

// SetCurrentUserID sets the current user ID for AU-3 compliance.
// All subsequent audit events will automatically include this UserID.
func (l *AuditLogger) SetCurrentUserID(id string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.currentUserID = id
}

// GetCurrentUserID returns the current user ID.
func (l *AuditLogger) GetCurrentUserID() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.currentUserID
}

// Path returns the audit log file path.
func (l *AuditLogger) Path() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.path
}

// AU-5 AUDIT FAILURE RESPONSE CONFIGURATION

// SetOnFailure sets the callback for audit failures (AU-5).
// CRITICAL: The callback is now called SYNCHRONOUSLY to prevent goroutine leaks.
func (l *AuditLogger) SetOnFailure(callback AuditFailureCallback) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.onFailure = callback
}

// SetHaltOnFailure enables/disables halting on audit failure (AU-5).
// When enabled, operations will fail if audit logging fails.
// DEFAULT: TRUE for security compliance.
func (l *AuditLogger) SetHaltOnFailure(halt bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.haltOnFailure = halt
}

// IsHaltOnFailure returns whether halt on failure is enabled.
func (l *AuditLogger) IsHaltOnFailure() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.haltOnFailure
}

// HasAuditFailed returns whether the audit system has failed.
// When true, all audited operations MUST be blocked.
func (l *AuditLogger) HasAuditFailed() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.auditFailed
}

// GetLastFailure returns the last audit failure error.
func (l *AuditLogger) GetLastFailure() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.lastFailure
}

// GetFailureCount returns the number of consecutive failures.
func (l *AuditLogger) GetFailureCount() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.failureCount
}

// IsCircuitBreakerOpen returns whether the circuit breaker is open.
func (l *AuditLogger) IsCircuitBreakerOpen() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.circuitBreakerOpen
}

// SetCircuitBreakerThreshold sets the number of failures before circuit opens.
// Default is 5 failures.
func (l *AuditLogger) SetCircuitBreakerThreshold(threshold int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if threshold > 0 {
		l.circuitBreakerThreshold = threshold
	}
}

// ResetAuditFailure manually resets the audit failure state.
// WARNING: This should only be called after fixing the underlying issue.
// This is primarily for testing and emergency recovery.
func (l *AuditLogger) ResetAuditFailure() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.auditFailed = false
	l.lastFailure = nil
	l.failureCount = 0
	l.circuitBreakerOpen = false
	fmt.Fprintf(os.Stderr, "[AU-5 INFO] Audit failure state manually reset\n")
}

// SetCapacityThresholds sets the warning and critical thresholds in MB (AU-5).
// Set to 0 to use automatic calculation (80% warning, 90% critical).
func (l *AuditLogger) SetCapacityThresholds(warningMB, criticalMB int64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.capacityWarningMB = warningMB
	l.capacityCriticalMB = criticalMB
}

// CheckCapacity returns the current storage capacity (AU-5).
// Returns used MB, total MB, and any error.
func (l *AuditLogger) CheckCapacity() (usedMB, totalMB int64, err error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.getCapacityLocked()
}

// VerifyIntegrity checks the integrity of the audit log file.
// Returns an error if the file appears corrupted or tampered with.
func (l *AuditLogger) VerifyIntegrity() error {
	l.mu.Lock()
	defer l.mu.Unlock()

	if l.file == nil {
		return fmt.Errorf("audit log file not open")
	}

	// Get file info
	info, err := l.file.Stat()
	if err != nil {
		return fmt.Errorf("failed to stat audit log: %w", err)
	}

	// Basic integrity checks
	// 1. An empty file is only innocent when nothing claims otherwise.
	//
	// P0-58: this used to `return nil` unconditionally, which made the
	// strongest possible tampering -- deleting the entire audit log -- the one
	// case that skipped every check below it, including the chain-vs-log
	// re-derivation. An attacker who removed one record was caught; one who
	// removed all of them was not. A zero-byte log with a populated
	// audit_chain.json beside it is not a new install, it is an erased one, so
	// the emptiness is now something the protector is asked about rather than
	// something that ends the conversation.
	if info.Size() == 0 && l.protector == nil {
		return nil
	}

	// 2. AU-9: the audit record must be owner-only. This asks the OS what the
	// file's access control actually is; it does not read Go's file mode,
	// which on Windows is a synthesised 0666 for every writable file and so
	// could never satisfy a 0077 test no matter how the file was locked down.
	if err := auditfile.VerifyFileSecurity(l.path); err != nil {
		return err
	}

	// 3. AU-9: Verify HMAC chain integrity via protector
	if l.protector != nil {
		valid, violations, verifyErr := l.protector.VerifyLogIntegrity()
		if verifyErr != nil {
			return fmt.Errorf("AU-9: audit log integrity check failed: %w", verifyErr)
		}
		if !valid {
			return fmt.Errorf("AU-9: audit log integrity violations detected: %v", violations)
		}

		// The chain being internally consistent says nothing about whether it
		// describes THIS file. Re-derive it from the log's own bytes; that is
		// the check that catches a record edited or removed on disk.
		derived, chainIssues, chainErr := l.protector.VerifyChainAgainstLog(l.path)
		if chainErr != nil {
			return fmt.Errorf("AU-9: audit chain could not be re-derived from the log: %w", chainErr)
		}
		if !derived {
			return fmt.Errorf("AU-9: the audit chain does not match the log on disk: %v", chainIssues)
		}
	} else {
		// No protector — verify file is at least readable with valid log lines
		readFile, err := os.Open(l.path)
		if err != nil {
			return fmt.Errorf("failed to open audit log for verification: %w", err)
		}
		defer readFile.Close()

		scanner := bufio.NewScanner(readFile)
		lineCount := 0
		for scanner.Scan() {
			lineCount++
			line := scanner.Text()
			if !strings.Contains(line, " | ") {
				return fmt.Errorf("audit log line %d has invalid format", lineCount)
			}
		}
		if err := scanner.Err(); err != nil {
			return fmt.Errorf("error reading audit log: %w", err)
		}
	}

	return nil
}

// CLEANUP

// Close closes the audit log file.
func (l *AuditLogger) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()

	if l.file == nil {
		return nil
	}

	err := l.file.Close()
	l.file = nil
	return err
}

// Sync flushes the audit log to disk.
func (l *AuditLogger) Sync() error {
	l.mu.Lock()
	defer l.mu.Unlock()

	if l.file == nil {
		return nil
	}

	return l.file.Sync()
}

// HELPER FUNCTIONS

// DefaultAuditPath returns the default audit log path (~/.rigrun/audit.log).
//
// P1-31: no working-directory fallback. An audit log written next to whatever
// directory the process started in is an AU-9 chain that silently forks: the
// tamper-evident record everyone believes is at ~/.rigrun/audit.log is not the
// file the events went into, and the HMAC chain in the real one has a hole
// nobody can account for.
func DefaultAuditPath() (string, error) {
	home, err := RigrunHomeDir()
	if err != nil {
		return "", fmt.Errorf("refusing to place the audit log: %w", err)
	}
	return filepath.Join(home, "audit.log"), nil
}

// truncateQuery truncates a query to the specified length, adding ellipsis if needed.
func truncateQuery(query string, maxLen int) string {
	// Remove newlines and normalize whitespace
	cleaned := strings.Join(strings.Fields(query), " ")

	// Use rune-based truncation for Unicode safety
	runes := []rune(cleaned)
	if len(runes) <= maxLen {
		return cleaned
	}

	// Truncate and add ellipsis
	if maxLen > 3 {
		return string(runes[:maxLen-3]) + "..."
	}
	return string(runes[:maxLen])
}

// STANDALONE REDACT FUNCTION

// RedactSecrets applies default redaction patterns to the input string.
// This can be used without an AuditLogger instance.
func RedactSecrets(input string) string {
	result := input
	for _, sp := range secretPatterns {
		result = sp.pattern.ReplaceAllString(result, sp.replace)
	}
	return result
}

// GLOBAL AUDIT LOGGER

// All access to globalLogger/globalLoggerInitErr goes through
// globalLoggerMu. The previous design mixed a sync.Once lazy init with a
// mutex-protected setter and a lock-free getter read: burning the Once in
// the setter opened a window where a concurrent GlobalAuditLogger() saw the
// Once as done but not yet the assignment (nil return → panic in audit
// helpers), and the unlocked read raced the locked writers under -race.
// A single mutex with a nil-check is the whole design now.
var (
	globalLogger   *AuditLogger
	globalLoggerMu sync.Mutex
)

// globalLoggerInitErr holds initialization error for fail-secure checking
var globalLoggerInitErr error

// ensureGlobalLoggerLocked lazily constructs the default logger.
// Callers MUST hold globalLoggerMu.
func ensureGlobalLoggerLocked() {
	if globalLogger != nil {
		return
	}
	var err error
	globalLogger, err = NewAuditLogger("")
	if err != nil {
		// SECURITY: Fail-secure - record error for callers to check
		globalLoggerInitErr = fmt.Errorf("SECURITY CRITICAL: audit logger init failed: %w", err)
		// Log to stderr since audit logging doesn't work
		fmt.Fprintf(os.Stderr, "[SECURITY CRITICAL] Audit logger initialization failed: %v\n", err)
		// Create disabled logger but mark it as unhealthy
		globalLogger = &AuditLogger{
			enabled: false,
		}
	}
}

// GlobalAuditLogger returns the global audit logger instance.
// It lazily initializes the logger with the default path.
// SECURITY CRITICAL: Check GlobalAuditLoggerHealthy() before relying on audit logging.
func GlobalAuditLogger() *AuditLogger {
	globalLoggerMu.Lock()
	defer globalLoggerMu.Unlock()
	ensureGlobalLoggerLocked()
	return globalLogger
}

// GlobalAuditLoggerHealthy returns true if the global logger initialized successfully.
// SECURITY: Callers should check this for compliance with AU-5 (audit failure response).
func GlobalAuditLoggerHealthy() bool {
	globalLoggerMu.Lock()
	defer globalLoggerMu.Unlock()
	ensureGlobalLoggerLocked()
	return globalLoggerInitErr == nil
}

// GlobalAuditLoggerError returns the initialization error, if any.
func GlobalAuditLoggerError() error {
	globalLoggerMu.Lock()
	defer globalLoggerMu.Unlock()
	ensureGlobalLoggerLocked()
	return globalLoggerInitErr
}

// NewNoOpAuditLogger returns a logger that opens no file and records nothing.
//
// FINISH.md P3-3241. It exists for ONE shape, and the shape is narrow on
// purpose: a tool mode whose declared contract is "reads, never writes".
// `p0126seal -readback` is the case that produced this -- it opens the sealed
// backup with the product's own ChatStore and loads every conversation, which
// is meant to be the harmless half, and the lazy global logger meant every run
// of it appended to ~/.rigrun/audit.log. Four such records exist.
//
// WHY THIS IS NOT A GENERAL OFF SWITCH, since an exported "disable auditing" is
// exactly the kind of API that gets reached for later:
//
//   - It constructs a logger; it does not turn the global one off. A caller has
//     to install it deliberately, at the top of a mode it has declared.
//   - It is not selected by an environment variable, so no deployment can end
//     up with it by accident.
//   - A run that installs it is expected to SAY SO on stderr. `p0126seal` does.
//
// The zero value is the whole implementation: Log's first test is
// `!l.enabled || l.file == nil`, and this satisfies both. That is deliberate
// too -- a sink that cannot write is better than one that can and chooses not
// to, because there is no path through it that ends in an open file handle on
// the production log.
func NewNoOpAuditLogger() *AuditLogger { return &AuditLogger{} }

// SetGlobalAuditLogger installs the process-wide audit logger. Installing a
// working logger clears any recorded lazy-init failure.
func SetGlobalAuditLogger(logger *AuditLogger) {
	globalLoggerMu.Lock()
	defer globalLoggerMu.Unlock()
	globalLogger = logger
	globalLoggerInitErr = nil
}

// InitGlobalAuditLogger initializes the global audit logger with the given path.
func InitGlobalAuditLogger(path string, enabled bool) error {
	globalLoggerMu.Lock()
	defer globalLoggerMu.Unlock()

	logger, err := NewAuditLogger(path)
	if err != nil {
		return err
	}
	logger.SetEnabled(enabled)
	globalLogger = logger
	globalLoggerInitErr = nil
	return nil
}

// AuditLog logs an event to the global audit logger.
func AuditLog(event AuditEvent) error {
	return GlobalAuditLogger().Log(event)
}

// AuditLogQuery logs a query to the global audit logger.
func AuditLogQuery(sessionID, tier, query string, tokens int, cost float64, success bool) error {
	return GlobalAuditLogger().LogQuery(sessionID, tier, query, tokens, cost, success)
}

// AuditLogEvent logs a generic event to the global audit logger.
func AuditLogEvent(sessionID, eventType string, metadata map[string]string) error {
	return GlobalAuditLogger().LogEvent(sessionID, eventType, metadata)
}
