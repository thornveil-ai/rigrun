// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"errors"
	"fmt"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// AC-4 enforcer construction for the HTTP path (P0-8).
//
// routeRequest built its enforcer as NewClassificationEnforcer(nil, ...). The
// enforcer's block path is logAC4BlockWithParams, whose first statement is
// `if auditLogger == nil { return }` -- so on the HTTP path every AC-4 block
// produced exactly one artefact: a log.Printf line on stderr. Stderr is not in
// the HMAC chain, is not covered by VerifyIntegrity, is not owner-only, and is
// not retained. The control was being enforced and not recorded, which is half
// of AC-4: "enforce approved authorizations for controlling the flow of
// information" is auditable or it is an assertion.
//
// The TUI path was already correct (internal/ui/chat/model.go builds its
// enforcer with NewClassificationEnforcerGlobal), which is why this went
// unnoticed: the control looked wired because one of its two callers was.
//
// The logger is resolved per call rather than captured on the Server, because
// the process-wide logger is installed by cmd/serve AFTER some constructors
// run and can be replaced (SetGlobalAuditLogger). Capturing it at construction
// is the exact mistake main.go's ordering comment warns about: a component
// that grabbed the lazily-created unprotected instance keeps it forever, and
// its events never enter the chain.

// errAC4AuditUnavailable is returned when an AC-4 decision cannot be recorded.
var errAC4AuditUnavailable = errors.New("AC-4: the audit record cannot be written")

// ac4Enforcer returns a classification enforcer bound to the process-wide
// tamper-evident audit logger, or an error if that logger cannot record.
//
// FAIL CLOSED, deliberately: there is no path here that returns an enforcer
// with a nil logger. An AC-4 decision that cannot be audited is not an AC-4
// decision, and the caller is expected to deny the flow rather than take it
// unrecorded. Callers must not "fall back" to log.Printf -- that is the defect
// this replaces.
func ac4Enforcer(sessionID string) (*security.ClassificationEnforcer, error) {
	if !security.GlobalAuditLoggerHealthy() {
		return nil, fmt.Errorf("%w: audit logger failed to initialise: %v",
			errAC4AuditUnavailable, security.GlobalAuditLoggerError())
	}
	logger := security.GlobalAuditLogger()
	switch {
	case logger == nil:
		return nil, fmt.Errorf("%w: no audit logger is installed", errAC4AuditUnavailable)
	case !logger.IsEnabled():
		return nil, fmt.Errorf("%w: the audit logger is disabled", errAC4AuditUnavailable)
	case logger.HasAuditFailed():
		return nil, fmt.Errorf("%w: the audit logger is in a failed state: %v",
			errAC4AuditUnavailable, logger.GetLastFailure())
	case logger.IsCircuitBreakerOpen():
		return nil, fmt.Errorf("%w: the audit circuit breaker is open after %d write failures",
			errAC4AuditUnavailable, logger.GetFailureCount())
	}
	// Tamper-evidence itself (the HMAC protector) is attached to this logger by
	// cmd/serve, which log.Fatalf's when it cannot be -- so a running binary
	// either has a protected logger or is not running. Re-checking it here
	// would duplicate that gate; what this function is responsible for is that
	// the enforcer is never handed a nil.
	enforcer, err := security.NewClassificationEnforcer(logger, sessionID)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", errAC4AuditUnavailable, err)
	}
	return enforcer, nil
}
