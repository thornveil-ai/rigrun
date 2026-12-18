// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// audit_events.go - AU-2/AU-3/AU-9 (P0-41): route auth audit events into the
// one chained audit log, instead of into a second one that went to stderr.
//
// ---------------------------------------------------------------------------
// WHAT WAS HERE, AND WHY IT IS GONE
// ---------------------------------------------------------------------------
// This file used to implement a SECOND, independent audit logger: its own
// HMAC-SHA256 signature per entry, its own prevHash chain, its own sequence
// counter, and its own verifier (VerifyAuditChain). The 2026-02-21 closure of
// POA&M P-003 cited that verifier as evidence that the audit log was validated.
//
// Three defects, each independently fatal to that claim:
//
//  1. IT DID NOT WRITE TO A FILE. The only construction site,
//     cmd/serve/main.go:566, passed log.Default(). Every record this logger
//     produced went to STDERR. Nothing was persisted, so there was no log for
//     VerifyAuditChain to verify.
//
//  2. THE KEY WAS RANDOM PER PROCESS. NewAuthAuditLogger generated a fresh
//     32-byte key with crypto/rand on every start and warned about it. Even had
//     the records reached a file, the key that signed them was discarded at
//     exit, so nothing was verifiable across a restart -- which is the only
//     time anyone would want to verify it.
//
//  3. THE VERIFIER HAD ZERO NON-TEST CALLERS. VerifyAuditChain was exercised
//     only by this package's own tests, against lines those tests had just
//     produced. It validated a format that never reached disk.
//
// ---------------------------------------------------------------------------
// REMOVED RATHER THAN WIRED UP. THE ARGUMENT.
// ---------------------------------------------------------------------------
// The tempting fix is to give this logger a file and a persistent key. That is
// the wrong fix, and the repository already contains the finding that says so:
// P0-29 found two audit loggers writing the same file with only one of them
// chained, deleted ~2,700 lines of parallel copies, and settled on "one logger,
// one format, every record chained". Wiring this one up properly would rebuild
// exactly what that item tore down, and would do it in a package that cannot
// see the audit chain state.
//
// The evidence that it should not exist, measured 2026-08-24:
//
//   - 14 LogEvent call sites; 12 are UNREACHABLE. NewMFAService and
//     NewOAuthService have zero non-test callers, and cmd/serve/main.go:949-958
//     passes nil for both. Only apikeys.go:208 and :313 ever fire.
//   - 4 of its 5 methods (LogAuthLogin, LogSessionEvent, LogTokenEvent,
//     SetHMACKey) had zero non-test callers.
//   - 19 of its 29 event constants had zero references outside this file.
//   - FOUR of those constants collided EXACTLY with strings internal/security
//     already writes -- AUTH_LOGOUT, AUTH_LOCKOUT, AUTH_UNLOCK, SESSION_TIMEOUT
//     -- plus near-misses (SESSION_CREATE here vs SESSION_CREATED there) that
//     would fragment any query over the log.
//   - internal/security already logs login, logout, MFA, lockout and session
//     events through a live, HMAC-chained, capacity-managed writer.
//
// The only event family with no counterpart in internal/security is API key
// create/revoke -- the two live call sites. So what survives is exactly that:
// an adapter that carries those two events into the real chained log.
//
// ---------------------------------------------------------------------------
// WHY THE ADAPTER KEEPS THE OLD SIGNATURE
// ---------------------------------------------------------------------------
// LogEvent keeps its exact parameter list, so all 14 call sites are untouched
// by this change. That is deliberate: the defect was where the records WENT,
// not how they were described, and rewriting 14 call sites would bury a
// one-line behavioural fix inside a diff nobody can review. The 12 unreachable
// sites are left in place for the same reason -- deleting the dead MFA and
// OAuth services is a separate decision from fixing where audit records land,
// and merging the two would make both harder to reason about.
//
// FAILS CLOSED. NewAuthAuditLogger returns an error when handed a nil sink,
// and cmd/serve treats that as fatal. There is no fallback to stderr and no
// silent no-op logger: an auth audit path that cannot reach the chained log is
// a process that must not serve traffic. That is the whole lesson of the three
// defects above -- every one of them was a fallback that looked like it worked.

package auth

import (
	"fmt"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// AUTH AUDIT EVENT TYPE CONSTANTS
//
// Only the constants with live references survive. The 19 deleted ones had zero
// references outside this file and its test, and four of them duplicated
// strings internal/security already writes -- keeping them would have preserved
// a vocabulary that guarantees two spellings for one event.
const (
	EventAuthLoginSuccess = "AUTH_LOGIN_SUCCESS"

	EventMFAEnrollStart    = "MFA_ENROLL_START"
	EventMFAEnrollComplete = "MFA_ENROLL_COMPLETE"
	EventMFAVerifySuccess  = "MFA_VERIFY_SUCCESS"
	EventMFAVerifyFailure  = "MFA_VERIFY_FAILURE"
	EventMFADisable        = "MFA_DISABLE"
	EventMFABackupCodeUsed = "MFA_BACKUP_CODE_USED"

	EventAPIKeyCreate = "API_KEY_CREATE"
	EventAPIKeyRevoke = "API_KEY_REVOKE"
)

// AuthAuditLogger carries auth events into the process-wide chained audit log.
//
// It holds no key, no sequence counter and no hash chain of its own. Those
// belong to internal/security.AuditLogger, which owns the single audit file and
// its HMAC chain; a second copy of them here is what P0-41 removed.
type AuthAuditLogger struct {
	sink *security.AuditLogger
}

// NewAuthAuditLogger builds the adapter over the process audit logger.
//
// A nil sink is an error rather than a no-op logger. The predecessor accepted
// any io.Writer and was handed stderr, which is precisely how auth audit
// records stopped being audit records without anyone noticing; there is no
// value of this parameter that should be allowed to mean "discard the audit
// trail and carry on".
func NewAuthAuditLogger(sink *security.AuditLogger) (*AuthAuditLogger, error) {
	if sink == nil {
		return nil, fmt.Errorf(
			"auth audit logger requires the process audit logger, got nil.\n" +
				"  Auth events (API key create/revoke) are AU-2 audit records and must enter the\n" +
				"  HMAC chain that cmd/serve installs at startup via security.SetGlobalAuditLogger.\n" +
				"  There is deliberately no stderr fallback: writing them to stderr under a\n" +
				"  per-process random key is the defect P0-41 removed, and it looked like it\n" +
				"  worked for months.")
	}
	return &AuthAuditLogger{sink: sink}, nil
}

// LogEvent records one auth event in the chained audit log.
//
// The signature is unchanged from the removed implementation so that existing
// call sites need no edit. ipAddress has no dedicated field on the audit record
// and is carried in metadata under "ip", which is the same shape
// internal/security/audit_tools.go uses to bridge foreign parameters onto an
// AuditEvent.
//
// The error from the sink is deliberately not returned: LogEvent has always
// been fire-and-forget at its call sites, and the audit logger already applies
// this product's AU-5 policy internally -- halt-on-failure defaults to true, so
// a write that must stop the process stops it there rather than depending on
// fourteen callers to check a value none of them checks today. Changing that
// contract is a separate change from fixing where the records go.
func (a *AuthAuditLogger) LogEvent(eventType, userID, sessionID, ipAddress string, success bool, metadata map[string]string) {
	if a == nil || a.sink == nil {
		return
	}

	md := make(map[string]string, len(metadata)+1)
	for k, v := range metadata {
		md[k] = v
	}
	if ipAddress != "" {
		md["ip"] = ipAddress
	}
	if len(md) == 0 {
		md = nil
	}

	_ = a.sink.Log(security.AuditEvent{
		EventType: eventType,
		UserID:    userID,
		SessionID: sessionID,
		Success:   success,
		Metadata:  md,
	})
}
