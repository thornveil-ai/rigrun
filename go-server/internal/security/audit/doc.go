// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package audit holds the audit RECORD, the audit REVIEWER, and the file
// permission primitives. It does not write the audit log.
//
// # There is one writer, and it is not here (P0-29)
//
// This package used to contain a second, complete audit logger --
// audit.Logger, with its own globals, its own rotation, its own capacity
// checks -- appending to the same ~/.rigrun/audit.log as
// security.AuditLogger. Seventeen production call sites reached it. It had no
// protector and no way to attach one, so every record it wrote landed in the
// chained file OUTSIDE the HMAC chain: 3,002 records on the real machine that
// no verification can ever cover.
//
// Two loggers on one file is not a duplication to tidy up later. It makes
// "audit.log is chained" false in a way no test of either logger can see,
// because each one is correct about its own records. The only fix is for there
// to be one writer, so the second has been deleted rather than deprecated:
//
//   - Logger, NewLogger, the package-level Log/LogEvent/LogQuery helpers, the
//     global logger, and the HTTP middleware that used it: removed.
//   - protect.go (Protector) and hmac.go (HMACKeyManager): removed. They were
//     near-line-for-line copies of security.AuditProtector and
//     security.AuditHMACKeyManager with zero callers -- a second implementation
//     of the tamper-evidence, free to drift from the one actually running.
//
// Writing an audit record now means security.AuditLog / security.AuditLogEvent,
// or auditid.LogEvent when the record should carry the requesting user (AU-3).
// Those reach the one logger that has a protector attached, so every record
// written from here on is in the chain.
//
// # What is left, and why each piece stays
//
// Event is the RECORD as the Reviewer holds it, not a logger. The format
// itself -- columns, escaping, signature suffix -- is in
// internal/security/auditrecord, which is what both this package and
// internal/security read and write it with (P0-31). This type adds ActorType,
// which is not a column: it is set by callers holding an Event in memory, and
// a record parsed off disk never carries one.
//
// Reviewer (review.go) reads and analyses the log. It never writes it.
//
// SecureFile / SecureDir / VerifyFileSecurity / VerifyDirSecurity
// (fileperm*.go, dirperm*.go) are the owner-only enforcement used across the
// whole security package. They live here because the audit files were the first
// thing that needed them, and they are why most of the tree imports this
// package.
//
// # NIST 800-53 controls this package participates in
//
//   - AU-3: Content of Audit Records -- the record format is
//     internal/security/auditrecord; this package parses with it.
//   - AU-6: Audit Review, Analysis, and Reporting -- Reviewer.
//   - AU-9: Protection of Audit Information -- the permission primitives. The
//     HMAC chain itself lives in internal/security/auditprotect.go.
package audit
