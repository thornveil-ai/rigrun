// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// audit_failure_notify.go - FINISH.md P0-220, AU-5 (Response to Audit
// Processing Failures).
//
// haltOnFailure defaults true and circuitBreakerThreshold defaults to 5, so the
// ENFORCEMENT half of AU-5 has always been live: when the audit log stops
// accepting writes, auditFailed is set and audited operations are refused. The
// NOTIFICATION half was not. SetOnFailure existed, was exported, and was called
// from nowhere in the tree, so l.onFailure stayed nil and handleFailureLocked
// returned (nil, nil) every time. The one event that says "the audit log itself
// is failing" reached a stderr line and nothing else.
//
// WHERE THE ALERT GOES, AND WHY NOT THE OBVIOUS PLACE.
//
// It cannot go to the audit log: that is the thing that is broken. It cannot
// usefully go only to stderr either -- handleFailureLocked already writes
// there, and on the packaged desktop nobody reads it. So the notifier writes to
// two destinations that do not depend on the audit writer:
//
//  1. A SIDECAR ALERT FILE next to the audit log, opened fresh for each alert
//     with its own handle, appended and closed. It shares a directory with the
//     audit log, so a full disk or a revoked ACL can take both; it does not
//     share the writer, the rotation, the HMAC chain or the circuit breaker,
//     which is what actually fails in practice.
//
//  2. AN INCIDENT via IncidentManager, which writes a separate file and carries
//     the IR-4 auto-response the operator configured. Severity is `high` for a
//     single write failure and `critical` once the circuit breaker has OPENED,
//     because those are different facts: one write failed, versus the audit
//     system has failed. Escalating every write failure to critical would fire
//     the configured critical action (read_only by default) five times over on
//     the way to the breaker opening, and the third one would force a shutdown
//     via CriticalThreshold. The breaker is the right trigger for that.
//
// If BOTH fail there is nothing further this process can do, and it says so on
// stderr with a distinct marker rather than returning quietly.
//
// REENTRANCY IS NOT OPTIONAL HERE. IncidentManager.Report calls AuditLogEvent
// while holding its own mutex. During an audit failure that write fails too,
// which calls this notifier, which calls Report, which deadlocks on
// IncidentManager.mu -- and before it deadlocks it recurses. The guard below is
// what makes the second destination safe to use at all.

package security

import (
	"fmt"
	"os"
	"path/filepath"
	"sync/atomic"
	"time"
)

// AuditFailureAlertFile is the sidecar file name written next to the audit log
// when the audit log itself cannot be written.
const AuditFailureAlertFile = "audit-failure.alert"

// auditNotifyInFlight stops the notifier re-entering itself through the audit
// write that IncidentManager.Report performs.
var auditNotifyInFlight atomic.Bool

// InstallAuditFailureNotifier wires the AU-5 failure callback on l.
//
// It refuses a nil logger rather than silently doing nothing: a caller that
// believes it has installed alerting and has not is exactly the state this file
// exists to end.
func InstallAuditFailureNotifier(l *AuditLogger) error {
	if l == nil {
		return fmt.Errorf("AU-5: cannot install the audit failure notifier on a nil logger")
	}

	alertPath := filepath.Join(filepath.Dir(l.Path()), AuditFailureAlertFile)

	l.SetOnFailure(func(err error) {
		notifyAuditFailure(alertPath, l.IsCircuitBreakerOpen(), err)
	})

	return nil
}

// notifyAuditFailure delivers one AU-5 alert to every destination that does not
// depend on the audit writer.
func notifyAuditFailure(alertPath string, breakerOpen bool, cause error) {
	if !auditNotifyInFlight.CompareAndSwap(false, true) {
		// Already delivering an alert; this failure is the delivery itself
		// failing. Say so on stderr and unwind rather than recursing.
		fmt.Fprintf(os.Stderr, "[AU-5 ALERT NESTED] an audit write failed while delivering an "+
			"audit-failure alert: %v\n", cause)
		return
	}
	defer auditNotifyInFlight.Store(false)

	severity := SeverityHigh
	state := "write failure"
	if breakerOpen {
		severity = SeverityCritical
		state = "circuit breaker OPEN - the audit system has failed"
	}

	description := fmt.Sprintf("AU-5: the audit log could not be written (%s): %v", state, cause)

	sidecarErr := appendAuditFailureAlert(alertPath, severity, description)

	var incidentErr error
	if _, err := GlobalIncidentManager().Report(severity, CategoryIntegrity, description); err != nil {
		incidentErr = err
	}

	if sidecarErr != nil && incidentErr != nil {
		fmt.Fprintf(os.Stderr, "[AU-5 ALERT UNDELIVERABLE] %s\n"+
			"  sidecar %s: %v\n  incident record: %v\n"+
			"  No destination accepted this alert. The audit log is failing and nothing is recording it.\n",
			description, alertPath, sidecarErr, incidentErr)
	}
}

// appendAuditFailureAlert writes one line to the sidecar alert file, using a
// handle of its own that is opened and closed within this call.
func appendAuditFailureAlert(path, severity, description string) error {
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer f.Close()

	line := fmt.Sprintf("%s\t%s\t%s\n", time.Now().UTC().Format(time.RFC3339Nano), severity, description)
	if _, err := f.WriteString(line); err != nil {
		return err
	}
	return f.Sync()
}
