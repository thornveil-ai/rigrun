# System Security Plan (SSP) -- RigRun AI Assistant

**Document Classification:** UNCLASSIFIED. **Not CUI.** This document carried a
CUI banner (the words UNCLASSIFIED and CUI separated by a double slash) until
2026-08-25 (P0-60); it is spelled out rather than reproduced so a scan for real
markings does not match this note. The marking had no basis -- CUI is applied
under 32 CFR 2002 / DoDI 5200.48 to information a law, regulation or
government-wide policy requires be safeguarded, and this is a private company's
self-assessment of its own commercial product, with no contract, no government
system, no ATO and no ISSO or Authorizing Official review. This file is
currently excluded from the repository by `go-server/.gitignore`, so removing
the marking changes nothing a stranger sees today -- it is removed so that the
falsehood does not return with the file if that exclusion is ever lifted
(FINISH.md P0-44).
**System Name:** RigRun -- Classification-Aware AI Chat Application
**Version:** 0.3.1-remediated
**Date:** 2026-02-21
**Author:** Thornveil LLC
**Authorizing Official:** [TBD -- Designated Approving Authority]

---

## 1. System Identification

| Field | Value |
|-------|-------|
| **System Name** | RigRun |
| **System Type** | Major Application (MA) |
| **Impact Level** | IL5 (CUI / FOUO / SECRET-capable) |
| **FIPS Category** | Moderate Confidentiality, Moderate Integrity, Low Availability |
| **Deployment** | On-premises (NIPR/SIPR/air-gapped) + Electron desktop |
| **Operating System** | Windows 10/11, Linux (RHEL 8+, Ubuntu 22.04+), macOS 13+ |
| **Primary Language** | Go 1.24+ (backend), TypeScript/React (desktop frontend) |
| **Database** | SQLite (Go TUI), IndexedDB (Electron desktop) |
| **Network Interfaces** | localhost:8787 (API), localhost:11434 (Ollama), HTTPS outbound (OpenRouter) |

### 1.1 System Purpose

RigRun is a classification-aware AI chat application that routes user queries through a tiered inference pipeline (cache, local Ollama models, cloud LLMs) based on data sensitivity classification. It enforces information flow controls (AC-4) to prevent classified or CUI data from exiting the local network boundary, while providing cost-optimized access to cloud AI capabilities for unclassified queries.

### 1.2 System Boundary

The authorization boundary encompasses:
- **Go TUI/API backend** (`go-server/`): HTTP server, routing engine, security controls, audit system
- **Electron desktop frontend** (`rigrun-desktop/`): React UI, IndexedDB storage, IPC bridge
- **Local inference runtime**: Ollama (localhost:11434) -- managed separately but within boundary
- **Configuration stores**: TOML config files, encrypted audit logs, cached responses

External to the authorization boundary:
- OpenRouter API (cloud LLM provider) -- treated as untrusted external service
- Operating system and hardware
- Network infrastructure

---

## 2. Security Control Implementation

### 2.1 Access Control (AC)

#### AC-4: Information Flow Enforcement

**Implementation Status:** IMPLEMENTED

RigRun enforces classification-based information flow controls as the **first gate** in query routing, before complexity analysis.

| Classification | Routing | Cloud Access |
|---------------|---------|-------------|
| UNCLASSIFIED | Cache / Local / Cloud | Permitted |
| CUI | Cache / Local only | BLOCKED |
| FOUO | Cache / Local only | BLOCKED |
| SECRET | Local only | BLOCKED |
| TOP_SECRET | DENIED (requires separate system) | BLOCKED |

**Evidence:**
- `internal/server/routingapi/service.go`: `ClassificationLevel` typed enum with validation. Re-pointed 2026-08-24 (P0-41) from the deleted internal/server/routing_handlers.go, and verified by reading: line 130 declares the typed string enum, lines 141-147 the canonical `ValidClassificationLevels` set, and `IsValidClassification()` at line 150 rejects anything outside it at the API boundary -- which is the validation the row claims.
- `internal/security/classification.go`: Classification detection and enforcement
- `internal/security/ac4_enforcer_test.go`: End-to-end classification boundary tests
- `internal/router/`: Classification check precedes complexity routing
- Invalid classification levels return HTTP 400 (prevents bypass via malformed input)

#### AC-5 / AC-6: Separation of Duties / Least Privilege

**Implementation Status:** IMPLEMENTED

- `internal/security/access/rbac.go`: Role-based access control with 4 roles (viewer, user, admin, security_officer)
- `internal/security/access/access_test.go`: Validates role permissions and separation
- Admin-locked config fields prevent user override of security settings

#### AC-7: Unsuccessful Logon Attempts

**Implementation Status:** IMPLEMENTED

- `internal/security/access/lockout.go`: Account lockout after configurable failed attempts
- Timing-attack-resistant comparison (`TestLockoutManager_CannotBypassWithTimingAttack`)
- Progressive lockout with exponential backoff

#### AC-8: System Use Notification

**Implementation Status:** IMPLEMENTED

- `internal/security/banner.go`: DoD consent banner displayed before access
- `TestDoDConsentBanner_ContainsRequiredPhrases` validates required legal text
- State machine enforces `StateConsent` before `StateChat` (cannot bypass)

#### AC-9: Previous Logon Notification

**Implementation Status:** IMPLEMENTED

- `internal/security/previous_logon.go`: Tracks and displays previous session info
- `TestAuthManager_GetStats` validates session history tracking

#### AC-11 / AC-12: Session Lock / Session Termination

**Implementation Status:** IMPLEMENTED

- `internal/security/session.go`: 15-minute IL5 session timeout
- Configurable with min/max bounds (prevents insecure values)
- `TestDefaultSessionTimeout_Is15Minutes`, `TestEndSession_Basic` validate
- Session ID rotation on re-authentication

### 2.2 Audit and Accountability (AU)

#### AU-2 / AU-3: Audit Events / Content of Audit Records

**Implementation Status:** IMPLEMENTED

30+ auditable event types including:
- Authentication (login, logout, MFA challenge, lockout)
- Query processing (routing decisions, model selection, tool calls)
- Session lifecycle (start, timeout, lock, terminate)
- Configuration changes
- Security incidents
- Classification enforcement decisions

Each record includes: timestamp, session ID, user ID, event type, severity, outcome, metadata map.

**Evidence:**
- `internal/security/audit.go`: structured audit logging (`AuditLogger`)
- `internal/security/auditprotect.go`: HMAC integrity protection
- `internal/security/audit_linesig_test.go`, `audit_record_test.go`,
  `audit_coverage_test.go`, `audit_writeguard_test.go`

<!-- evidence-gate:ignore-start -->
> **Stale evidence pointers, corrected 2026-08-24.** This list previously cited
> `internal/security/audit/logger.go`, `internal/security/audit/logger_test.go`
> and `internal/security/audit/hmac.go`. **None of those files exist** — they
> were removed when the audit code consolidated (P0-29). The same three paths
> are still cited by roughly a dozen rows in `docs/STIG_CHECKLIST.md` and
> `docs/TEST_PLAN.md`; those rows have **not** been re-pointed here, because
> substituting a plausible replacement path without re-verifying what each named
> test now covers would replace a dead citation with a false one. Treat every
> `internal/security/audit/{logger,hmac,failure_injection,protect,middleware,stress}*`
> citation in this documentation set as unverified until re-checked.
>
> **Superseded by Wave 19B (P0-41), same day.** Those rows have now been triaged
> individually in `docs/STIG_CHECKLIST.md` and `docs/TEST_PLAN.md`: each was either
> re-pointed to a file that was READ and confirmed to demonstrate the control, or
> downgraded to an explicit evidence gap where no such file exists. Three controls
> came out downgraded rather than repaired -- AU-5 / APSC-DV-000340 (audit failure
> handling), APSC-DV-000490 (configuration auditing) and APSC-DV-000350's size-trigger
> half -- because the implementations survive but their tests do not. The paragraph
> above is retained as the audit trail and is excluded from
> `.github/scripts/check-evidence.mjs` by an explicit ignore marker; every other
> pointer in this document is now machine-checked on each CI run, for both file
> existence and cited-symbol existence.
<!-- evidence-gate:ignore-end -->

#### AU-5: Response to Audit Processing Failures

**Implementation Status:** IMPLEMENTED, **UNPROVEN** (downgraded 2026-08-24, P0-41)

- Circuit breaker pattern: graceful degradation on audit system failure -- implemented at
  `internal/security/audit.go` lines 167-170, 309-317 and 500, opening after five consecutive
  failures and returning `ErrAuditCircuitBreakerOpen`
- `halt_on_failure` mode for IL5: stops processing if audit unavailable -- defaults to **true**
  (`internal/security/audit.go:257`) and is honoured at lines 350 and 371
- **No test validates either.** The two tests previously cited here were deleted with the old
  audit package under P0-29 and nothing replaced them; the only surviving reference to the
  mechanism in any test is `internal/security/stress_test.go:208`, which switches
  `SetHaltOnFailure(false)` OFF so an unrelated test can run. That is not evidence for it.
  The nearest surviving behavioural test is `internal/security/auditprotect_test.go` --
  `TestAuditProtectorChainRollbackOnFailure`, which covers chain rollback, not the breaker.
  See STIG APSC-DV-000340 and TEST_PLAN TC-AU5-01..03, -05.

#### AU-9: Protection of Audit Information

**Implementation Status:** IMPLEMENTED FOR RECORDS WRITTEN ON OR AFTER 2026-08-23; NOT RETROACTIVE

The security audit log (`~/.rigrun/audit.log`, `internal/security/auditprotect.go`):

- HMAC-SHA256 chain integrity. A chain-linked record's suffix (` | CHAIN=<hex>`)
  is simultaneously its per-line content signature and its chain `EventHash`, so
  the chain can be re-derived from the log file alone (`VerifyChainAgainstLog`).
- `VerifyLogLineSignatures` detects modification and key-less forgery of any
  record that carries a marker.
- **Scope, stated because an assessor would otherwise assume the file is
  covered:** chain-linked signing landed 2026-08-23. Records written before that
  date carry no integrity marker and cannot be verified by any means; no key
  material would change that. Measured on the reference install 2026-08-24:
  31,643 records in the ACTIVE log, of which 6 carry `CHAIN=`, 199 carry the legacy `SIG=`, and
  **31,438 (99.4%) carry no marker at all.** Widened 2026-08-24 under P0-42: that
  counted ONE file. The same directory holds twelve rotated archives, and audit
  records in an archive are still audit records. Across all 13 files --
  1,685,379 records -- only 241 carry any marker: **0.014% covered, 99.986%
  unmarked.** The active log is 1.9% of the corpus. Both numbers are now
  produced separately (`MeasureAuditCoverage` for one file,
  `MeasureAuditCorpus` for the whole set) so that a claim must name its
  surface rather than inherit the flattering one by default.

  **Surface boundary.** Every audit figure in this SSP describes the GO SERVER
  audit corpus. The Flutter mobile application keeps its own audit log with an
  independent integrity implementation; it is a separate surface, it has not
  been measured, and no number in this document covers it. See P0-42.

  Historical records were deliberately
  **not** back-signed — signing them under a present-day key would produce the
  appearance of integrity for records whose integrity is unknown, which is worse
  than an admitted gap. `rigrun audit verify-integrity` now reports the
  proportion (`internal/security/audit_coverage.go`), so this figure can be
  re-measured rather than taken from this document.
- Three records (lines 31460-31462) verify under an HMAC key published in this
  repository; they are classified `UNTRUSTED` and excluded from the verified
  count. See `internal/security/audit_writeguard.go` and P0-35.
- Encrypted audit logs at rest (`encrypt_audit = true`).

The auth-event chain (`internal/auth/audit_events.go`) is a **separate and much
weaker** mechanism and must not be cited as evidence for the above:

- It emits `[AUDIT] seq=N ... hmac=HEX` lines through a `*log.Logger`. Its only
  construction site in the product is `cmd/serve/main.go:566`, which passes
  `log.Default()` — so the lines go to **stderr**, not to a file. There is no
  "log file" for `VerifyAuditChain()` to validate.
- That constructor (`NewAuthAuditLogger`) generates a **random HMAC key on every
  process start** and logs a warning saying so, so the chain does not survive a
  restart.
- `VerifyAuditChain()` has **zero non-test callers** (verified 2026-08-24). Its
  16 tests exercise it; nothing else does.

Correcting the previous text: this section claimed "`VerifyAuditChain()`
validates entire log file integrity", which was wrong twice over — there is no
file, and nothing calls it.

### 2.3 Identification and Authentication (IA)

#### IA-2: Identification and Authentication

**Implementation Status:** IMPLEMENTED

- API key authentication (`internal/security/auth.go`)
- Username/password authentication with secure hashing
- Session-based identity tracking

#### IA-2(1): Multi-Factor Authentication

**Implementation Status:** IMPLEMENTED

- TOTP MFA via `internal/security/mfa_enrollment.go`
- **MFA enabled and required by default** (changed from disabled)
- `DeploymentProfile` system: development / production / il5
- IL5 profile: MFA cannot be disabled (`ValidateSecurityProfile()` rejects `MFAEnabled: false`)
- `internal/config/config.go`: `MFAEnabled: true`, `MFARequired: true` defaults
- 14 config tests validate deployment profile behavior

#### IA-5: Authenticator Management

**Implementation Status:** IMPLEMENTED

- TOTP secret generation and secure storage
- Session ID generation using cryptographic random
- API key generation with sufficient entropy

#### IA-7: Cryptographic Module Authentication

**Implementation Status:** IMPLEMENTED

- `internal/security/crypto.go`: Wraps all crypto operations
- FIPS 140-2 validated module (BoringCrypto) when built with `GOEXPERIMENT=boringcrypto`
- Runtime detection: `IsFIPSAvailable()`, `IsFIPSMode()`
- Build tags: `fips_boring.go` / `fips_notboring.go`

### 2.4 System and Communications Protection (SC)

#### SC-7: Boundary Protection

**Implementation Status:** IMPLEMENTED

- `internal/security/boundary.go`: Network boundary enforcement
- `internal/offline/`: Offline mode blocks all external connections
- Paranoid mode: blocks cloud even on NIPR
- HMAC-signed boundary policies

#### SC-8: Transmission Confidentiality

**Implementation Status:** IMPLEMENTED

- TLS enforced for all external communications with a **TLS 1.2 floor** and a TLS 1.3 maximum (`internal/security/transport.go`, `MinTLSVersion`/`PreferredTLSVersion`); modern peers negotiate 1.3. `GET /v1/admin/security/pki` reports the version actually negotiated on the requesting connection rather than a configured value
- Configurable minimum TLS version (IL5 requires 1.3)
- Connection timeouts prevent hung connections

#### SC-12: Cryptographic Key Establishment

**Implementation Status:** IMPLEMENTED

- PBKDF2-SHA256 key derivation
- HKDF for key expansion
- Unique nonces per encryption operation
- Key zeroing after use (`TestZeroBytes_Clears`)

#### SC-13: Cryptographic Protection

**Implementation Status:** IMPLEMENTED

- AES-256-GCM for data at rest (config, cache, audit logs)
- HMAC-SHA256 for integrity verification
- FIPS-approved algorithms enforced in FIPS mode
- Certificate pinning for backend identity verification (`electron/main/cert-pinning.ts`)
  - Production: SHA-256 fingerprints from `RIGRUN_CERT_PINS` env var
  - Remote connections blocked without configured pins
  - Localhost allowed with CA-only validation in development

#### SC-17: Public Key Infrastructure Certificates

**Implementation Status:** IMPLEMENTED

- `internal/security/pki.go`: PKI certificate operations
- Certificate validation and pinning
- TLS (1.2 floor, 1.3 maximum) with approved cipher suites

### 2.5 Incident Response (IR)

#### IR-4: Incident Handling

**Implementation Status:** IMPLEMENTED

- `internal/security/incident.go`: 5-level incident severity (LOW through CRITICAL)
- Automated incident response:
  - CRITICAL incidents: force-terminate sessions, transition to read-only mode
  - 3+ CRITICAL in 5 minutes: full service shutdown
  - HIGH incidents: configurable session termination
- HMAC-signed webhook notifications for external SIEM integration
- `ShutdownChan()` for graceful shutdown coordination
- 12 dedicated tests validate auto-response behavior

#### IR-9: Information Spillage Response

**Implementation Status:** IMPLEMENTED

- `internal/security/spillage.go`: Content scanning for classified markers
- Entropy-based secret detection
- Automated sanitization with backup
- `TestDetectBypassAttempts`, `TestEntropyDetection` validate

### 2.6 System and Information Integrity (SI)

#### SI-3: Malicious Code Protection

**Implementation Status:** IMPLEMENTED

- `internal/security/vulnscan.go`: Vulnerability scanning integration
- Input validation across all tools (352+ injection prevention test cases)
- Path traversal prevention, command injection blocking

#### SI-7: Software, Firmware, and Information Integrity

**Implementation Status:** IMPLEMENTED

- `internal/security/integrity.go`: Ed25519-signed baselines
- Binary and configuration integrity verification at startup
- `TestBaselineSigningRoundTrip`, `TestTamperDetection` validate
- Signed configuration baselines detect drift

### 2.7 Configuration Management (CM)

#### CM-3: Configuration Change Control

**Implementation Status:** IMPLEMENTED

- `internal/security/configmgmt.go`: Configuration change tracking
- Admin-locked fields prevent unauthorized modification
- Configuration cascade with secure defaults
- 312+ config validation test cases

### 2.8 Contingency Planning (CP)

#### CP-9: System Backup

**Implementation Status:** IMPLEMENTED

- `internal/security/backup.go`: Encrypted backups of config, audit, cache
- Archive integrity validation (prevents path traversal in restoration)
- `TestExtractArchive_PathTraversalRejection` validates

### 2.9 Risk Assessment (RA)

#### RA-5: Vulnerability Monitoring and Scanning

**Implementation Status:** IMPLEMENTED

- `internal/security/vulnscan.go`: Automated vulnerability assessment
- Go dependency scanning via `go vet ./...`
- npm audit for frontend dependencies
- Race condition detection: `go test -race ./...`

### 2.10 Personnel Security (PS) / Physical and Environmental (PE)

#### PS-6: Access Agreements

**Implementation Status:** IMPLEMENTED

- `internal/security/agreements.go`: Access agreement tracking

#### PE-17: Alternate Work Site

**Implementation Status:** IMPLEMENTED

- `internal/security/remoteaccess.go`: Remote access controls
- IP allowlist + time-window enforcement
- `TestIPAllowlistAccepted`, `TestAccessScheduleBlockedHour` validate

### 2.11 Desktop Frontend Security

#### IndexedDB Encryption at Rest (STOR-F80)

**Implementation Status:** IMPLEMENTED

- `packages/storage/src/encrypted-storage.ts`: AES-256-GCM encryption for all IndexedDB stores
- Encryption key derived from OS keychain via Electron's `safeStorage` API
- `bootStorage()` orchestration: refuses to open DB if encryption unavailable
- Data migration v002: encrypts all pre-existing plaintext records
- Stores encrypted: conversations, messages, pendingMessages

#### Electron Process Isolation

**Implementation Status:** IMPLEMENTED

- Context isolation enabled (no direct Node.js access from renderer)
- IPC bridge for storage encryption key management
- Certificate pinning via `setCertificateVerifyProc`

---

## 3. Test Evidence Summary

| Category | Tests | Key Files |
|----------|-------|-----------|
| Security controls | 1,061+ | `internal/security/**/*_test.go` |
| Input validation | 352+ | `internal/tools/security_test.go`, `bash_test.go` |
| Authentication | 73+ | `internal/auth/`, `internal/security/auth_test.go`, `internal/security/auth_extended_test.go` |
| Audit integrity | 50+ | `internal/security/audit_record_test.go`, `internal/security/audit_hmac_key_test.go`, `internal/security/auditprotect_test.go`, `internal/security/auditprotect_keyring_test.go` (re-pointed P0-41; the `security/audit/` directory no longer holds these) |
| Classification | 30+ | `internal/security/classification_test.go`, `internal/security/ac4_enforcer_test.go` |
| Incident response | 12 | `internal/security/incident_test.go` |
| Config validation | 312+ | `internal/config/config_test.go` |
| Concurrency (race) | 9+ | `internal/concurrency_test.go` |
| **Total Go tests** | **2,463+** | `go test -race ./...` |
| Frontend TypeScript | Clean | `tsc --noEmit` (0 errors) |

---

## 4. Deployment Configurations

Three pre-built deployment profiles:

| Profile | Config File | MFA | FIPS | Cloud | Offline | Audit |
|---------|-----------|-----|------|-------|---------|-------|
| UNCLASSIFIED | `config-unclassified.toml` | Optional | Off | Enabled | Off | Standard |
| CUI | `config-cui.toml` | Required | ON | Restricted | Off | HMAC-signed |
| SECRET/IL5 | `config-secret.toml` | Required | ON | BLOCKED | ON | HMAC + halt-on-failure |

---

## 5. Interconnections

| # | System | Protocol | Direction | Data | Classification |
|---|--------|----------|-----------|------|---------------|
| 1 | Ollama | HTTP | Bidirectional | LLM queries/responses | Up to SECRET |
| 2 | OpenRouter | HTTPS/TLS 1.2+ | Outbound | UNCLASSIFIED queries only | UNCLASSIFIED |
| 3 | Desktop UI | IPC/localhost | Bidirectional | User input, AI responses | Up to SECRET |
| 4 | Audit Log | File I/O | Write | Security events | UNCLASSIFIED |
| 5 | SIEM (optional) | HTTPS webhook | Outbound | Incident alerts (HMAC-signed) | UNCLASSIFIED |

---

## 6. Continuous Monitoring Strategy

| Activity | Frequency | Tool | Evidence |
|----------|-----------|------|----------|
| Automated test suite | Every commit | `go test -race ./...` | CI/CD pipeline |
| Dependency scan | Weekly | `go vet`, `npm audit` | CI/CD artifact |
| STIG compliance check | Quarterly | `docs/STIG_CHECKLIST.md` | Manual review |
| Penetration testing | Annually | External assessor | Report on file |
| Audit log integrity | **Not scheduled** | `VerifyAuditChain()` is invoked only by tests; `rigrun audit verify-integrity` is the operator-run check | **Manual, on demand** |
| Configuration drift | Continuous | SI-7 baseline check | Startup verification |
| Incident monitoring | Continuous | IR-4 auto-response | Real-time |

---

## 7. Plan of Action and Milestones (POA&M) Reference

See `docs/POAM.md` for detailed tracking of remaining remediation items.

---

**Prepared By:** Thornveil LLC
**Date:** 2026-02-21
**Classification:** UNCLASSIFIED (not CUI -- see the header note)
**Distribution:** Unrestricted. The previous line read "Authorized personnel
only", which paired with the removed CUI banner to imply a handling caveat that
no authority ever imposed.
