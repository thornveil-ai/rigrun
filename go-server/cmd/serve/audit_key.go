// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// audit_key.go - FINISH.md P0-63(1): the server provisions its own AU-9 key.
//
// WHAT THE README USED TO TEACH, AND WHY IT COULD NOT WORK
// -------------------------------------------------------
// Quick Start said:
//
//	export RIGRUN_AUDIT_HMAC_KEY=$(openssl rand -hex 32)
//	./rigrun-server -no-auth -port 8787
//
// and nothing persisted the variable. The second session therefore signs with a
// DIFFERENT key, and because an env-var key is never entered in the retired-key
// ring (internal/security/audit_key_ring.go — only RotateKey writes that), every
// record from session one then reports:
//
//	CRITICAL: audit-log line 1 fails its content signature under every retained
//	key — the record was modified or forged without the HMAC key
//
// Reproduced exactly: one `rigrun-server` run under key A, then `rigrun audit
// verify-integrity` under key B, [FAIL], exit 6. A documented workflow whose
// second use accuses its own evidence of forgery is worse than an undocumented
// one, because the operator believes it.
//
// WHY GENERATING A KEY HERE IS NOT A WEAKENING OF AU-9
// ----------------------------------------------------
// AU-9's rule in this codebase is "no hardcoded or deterministic fallback key"
// — audit_hmac_key.go refuses to invent one, and it is right to. This is not
// that. It is 32 bytes from crypto/rand, written owner-only, ONCE, and then
// loaded on every later start through the key-file source that already exists
// (LoadKey priority 3). The key is persistent and secret; what it replaces is a
// key that was secret and EPHEMERAL, which is the property that broke the chain.
//
// It is also what the product already does. The packaged desktop app persists a
// key in its encrypted store and hands it to this binary
// (rigrun-desktop/electron/main/backend-process.ts, getOrCreateAuditHmacKey), so
// every shipped install has had a durable key all along. The only broken
// workflow was the one the README taught, and the reason it was broken is that
// the server relied on a wrapper for something it can do itself.
//
// PRECEDENCE IS UNCHANGED, AND DELIBERATELY SO
// --------------------------------------------
// Anything the operator configured wins and this file does nothing:
// RIGRUN_AUDIT_HMAC_KEY, RIGRUN_AUDIT_HMAC_KEY_FILE, or an existing key file in
// the audit directory. Generation happens only when there is NOTHING — a fresh
// install — which is the only case in which there is no history to orphan.
//
// FAILS CLOSED. A key that cannot be written, or cannot be proven owner-only,
// is returned as an error and cmd/serve refuses to start, exactly as it already
// does when no key can be loaded. There is no degraded mode in which the server
// runs with an unprotected audit log.
package main

import (
	"crypto/rand"
	"fmt"
	"os"
	"path/filepath"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// auditKeyOrigin describes where the key for this run came from, for the
// startup log. An operator reading "generated" on a machine that has run before
// is looking at a moved or deleted key file, and that is worth being able to see.
type auditKeyOrigin string

const (
	auditKeyFromEnv       auditKeyOrigin = "environment"
	auditKeyFromEnvFile   auditKeyOrigin = "key file (RIGRUN_AUDIT_HMAC_KEY_FILE)"
	auditKeyFromDiskFile  auditKeyOrigin = "existing key file"
	auditKeyFreshlyMinted auditKeyOrigin = "generated (first run)"
)

// ensureAuditHMACKey guarantees that a durable AU-9 signing key exists for the
// audit log at auditLogPath, generating one only when nothing is configured.
//
// It does not return the key. Loading remains entirely
// internal/security.AuditHMACKeyManager's job — duplicating the read here would
// give the process two answers to "which key is this" and a way for them to
// disagree. This function's whole contract is "after this returns nil, LoadKey
// will find something".
func ensureAuditHMACKey(auditLogPath string) (auditKeyOrigin, error) {
	if os.Getenv(security.AuditHMACKeyEnvVar) != "" {
		return auditKeyFromEnv, nil
	}
	if os.Getenv(security.AuditHMACKeyFileEnvVar) != "" {
		return auditKeyFromEnvFile, nil
	}

	keyDir := filepath.Dir(auditLogPath)
	keyPath := filepath.Join(keyDir, security.HMACKeyFileName)

	switch _, err := os.Stat(keyPath); {
	case err == nil:
		return auditKeyFromDiskFile, nil
	case !os.IsNotExist(err):
		// Present but unreadable is not "absent". Generating over it would
		// orphan every record it signed.
		return "", fmt.Errorf("AU-9: audit key file %s cannot be examined: %w", keyPath, err)
	}

	if err := os.MkdirAll(keyDir, 0o700); err != nil {
		return "", fmt.Errorf("AU-9: audit key directory %s cannot be created: %w", keyDir, err)
	}

	// Raw bytes, not hex: loadFromFile reads the file's contents AS the key and
	// measures them against MinHMACKeyLength. A hex-encoded 32-byte key would
	// be accepted here as a 64-byte one and would not be the same key the env
	// var spells, which is a difference nobody would find twice.
	key := make([]byte, security.MinHMACKeyLength)
	if _, err := rand.Read(key); err != nil {
		return "", fmt.Errorf("AU-9: cannot generate an audit HMAC key: %w", err)
	}

	// O_EXCL: two servers starting at once must not both believe they minted
	// the key and write different ones over each other. The loser re-stats.
	f, err := os.OpenFile(keyPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		if os.IsExist(err) {
			return auditKeyFromDiskFile, nil
		}
		return "", fmt.Errorf("AU-9: audit key file %s cannot be created: %w", keyPath, err)
	}
	if _, err := f.Write(key); err != nil {
		f.Close()
		return "", fmt.Errorf("AU-9: audit key file %s cannot be written: %w", keyPath, err)
	}
	if err := f.Close(); err != nil {
		return "", fmt.Errorf("AU-9: audit key file %s cannot be closed: %w", keyPath, err)
	}

	// Harden after the write that created it, and treat a failure as fatal:
	// a signing key another principal can read is a key anyone can forge the
	// chain with, which is the whole thing AU-9 buys.
	if err := security.SecureKeyFile(keyPath); err != nil {
		return "", fmt.Errorf("AU-9: audit key file %s cannot be made owner-only: %w", keyPath, err)
	}

	return auditKeyFreshlyMinted, nil
}
