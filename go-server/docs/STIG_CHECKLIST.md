# RigRun STIG Checklist -- Application Security and Development (V5R3)

## Overview

Assessment of the RigRun TUI application against the DISA Application Security and Development STIG (V5R3). This checklist covers all major STIG categories relevant to the application.

**Assessment Date:** 2026-01-31
**Application:** RigRun TUI v0.3.0-wired
**Assessor:** Automated analysis from codebase review

## Status Legend

| Status | Description |
|--------|-------------|
| COMPLIANT | Fully meets the STIG requirement with evidence |
| PARTIAL | Partially meets the requirement; remediation planned |
| EVIDENCE GAP | The control is implemented in code, but no test exercises it. Not counted as compliant: an assessor is owed a demonstration, not an assurance. |
| N/A | Not applicable with justification |

<!-- evidence-gate:ignore-start -->
> **Evidence-pointer warning, added 2026-08-24.** Many rows below cite
> `internal/security/audit/logger_test.go`, `internal/security/audit/hmac_test.go`
> or `internal/security/audit/failure_injection_test.go`. **Those files no longer
> exist** -- the audit code consolidated and they were removed (P0-29). A COMPLIANT
> row whose evidence path is dead has not been re-verified, whatever the row says.
> They are deliberately left in place rather than re-pointed at a plausible
> substitute: guessing a replacement path would turn a visibly dead citation into
> an invisible false one. Re-verify before presenting this checklist to an
> assessor.
>
> **Update, Wave 19B (P0-41).** Every row named in that warning has now been
> triaged one of three ways -- re-pointed to a file that was READ and confirmed
> to demonstrate the control, downgraded where no such file exists, or left
> marked as a gap. The three dead paths above survive only in this paragraph,
> which is excluded from `.github/scripts/check-evidence.mjs` by an explicit
> ignore marker. That gate now fails CI on any evidence pointer whose file is
> missing OR whose cited symbol does not exist, so this class of rot cannot
> return silently.
<!-- evidence-gate:ignore-end -->

---

## Authentication and Access Control

| STIG ID | Title | Status | Evidence |
|---------|-------|--------|----------|
| APSC-DV-000010 | Remove test code before release | COMPLIANT | Build tags and `_test.go` suffix ensure test code excluded from production binaries per Go convention. Test files are never compiled into release builds. |
| APSC-DV-000060 | Use TLS 1.2 minimum | COMPLIANT | `internal/security/transport.go` enforces a **TLS 1.2** floor (`MinTLSVersion`), which is exactly this requirement. `TestGetTLSConfig_MinVersion` and `TestMinTLSVersionConstant` assert equality with `DocumentedTLSFloor`, so they fail if the floor drops **or** is raised without updating this row. (Corrected 2026-08-24, P0-51: this row previously read "enforces TLS 1.3 minimum" and cited these same two tests, whose assertions were `< tls.VersionTLS12` and could not tell 1.2 from 1.3.) |
| APSC-DV-000070 | Implement user authentication | COMPLIANT | `internal/security/auth.go` and `internal/security/auth_extended_test.go` implement API key and MFA (TOTP) authentication. `TestAuthManager_Authenticate_APIKey` validates. |
| APSC-DV-000080 | Enforce account lockout | COMPLIANT | `internal/security/access/lockout.go` implements account lockout after failed attempts. `TestParanoidModeBlocksAccess`, `TestLockoutManager_CannotBypassWithTimingAttack` validate. |
| APSC-DV-000090 | Use MFA for privileged accounts | COMPLIANT | `internal/security/mfa_enrollment.go` implements TOTP MFA. `TestValidateMFA`, `TestAuthManager_CreateMFAChallenge` validate. Configurable via `mfa_required` setting. |
| APSC-DV-000100 | Display consent banner before access | COMPLIANT | `internal/security/banner.go` displays DoD consent banner (AC-8). `TestDoDConsentBanner_ContainsRequiredPhrases` validates required legal phrases. State machine enforces `StateConsent` before `StateChat`. |
| APSC-DV-000110 | Enforce session timeout | COMPLIANT | `internal/security/session.go` enforces 15-minute IL5 session timeout (AC-11). `TestDefaultSessionTimeout_Is15Minutes` validates. `TestStress_SessionTimeoutAccuracy` validates under load. |
| APSC-DV-000120 | Implement session termination | COMPLIANT | `internal/security/session.go` handles session termination (AC-12). `TestEndSession_Basic`, `TestAuthManager_Logout` validate. |
| APSC-DV-000130 | Implement RBAC | COMPLIANT | `internal/security/access/rbac.go` implements role-based access control (AC-5, AC-6). `internal/security/access/access_test.go` validates. |
| APSC-DV-000140 | Protect session identifiers | COMPLIANT | `TestGenerateSessionID` validates cryptographic session ID generation. `TestSanitizeSessionIDForLog` ensures IDs are masked in logs. `TestRotateSessionID_Success` validates rotation. |
| APSC-DV-000150 | Implement previous logon notification | COMPLIANT | `internal/security/previous_logon.go` implements AC-9. `TestAuthManager_GetStats` tracks session history for display. |

## Session Management

| STIG ID | Title | Status | Evidence |
|---------|-------|--------|----------|
| APSC-DV-000160 | Generate unique session IDs | COMPLIANT | `internal/security/session.go` generates cryptographic session IDs. `TestStartSession_UniqueIDs` validates uniqueness. `TestGenerateSessionID_Concurrent` validates under concurrency. |
| APSC-DV-000170 | Invalidate sessions on logout | COMPLIANT | `TestAuthManager_Logout` and `TestEndSession_Basic` validate session invalidation. `TestEndSession_Idempotent` ensures no double-free. |
| APSC-DV-000180 | Set session timeout | COMPLIANT | 15-minute timeout per IL5 requirements. Configurable with min/max bounds. `TestNewSessionManager_ClampBelowMin`, `TestNewSessionManager_ClampAboveMax` validate bounds. |
| APSC-DV-000190 | Rotate session IDs | COMPLIANT | `TestRotateSessionID_Success` validates session ID rotation. `TestAuthManager_SessionRotation` validates rotation on re-auth. |
| APSC-DV-000200 | Protect session data in transit | COMPLIANT | TLS with a 1.2 floor and a 1.3 maximum for all external communications; modern peers negotiate 1.3. `internal/security/transport.go` provides secure transport. `TestGetSecureTransport_NotNil` validates that the transport exists; the floor itself is asserted by `TestGetTLSConfig_MinVersion`. |
| APSC-DV-000210 | Prevent concurrent sessions | COMPLIANT | `TestAuthManager_ConcurrentSessions` validates concurrent session handling. Session manager tracks active sessions with mutex protection. |

## Input Validation

| STIG ID | Title | Status | Evidence |
|---------|-------|--------|----------|
| APSC-DV-000220 | Validate all input | COMPLIANT | `internal/tools/security_test.go` -- `TestValidatePathSecure` (115 cases), `TestValidateCommandSecure` (352+ cases). `internal/tools/bash_test.go` -- 50+ injection prevention tests. |
| APSC-DV-000230 | Prevent command injection | COMPLIANT | `internal/tools/bash_test.go` -- `TestBlockSemicolonInjection`, `TestBlockPipeInjection`, `TestBlockDollarParenSubstitution`, `TestBlockEvalCommand`, `TestBlockNullByteInjection`, `TestBlockHexEscapeObfuscation`. |
| APSC-DV-000240 | Prevent path traversal | COMPLIANT | `internal/tools/security_test.go` -- `TestValidatePathSecure`, `TestIsPathWithinDir`, `TestHasPrefixBypassPrevention`. `internal/security/backup_test.go` -- `TestExtractArchive_PathTraversalRejection`, `TestValidateArchivePath_Traversal`. |
| APSC-DV-000250 | Prevent XSS | **EVIDENCE GAP** | Both cited tests were deleted with the terminal UI in P3-6 (`internal/export/bugfix_test.go` -- `TestXSSVulnerabilityFix`; `internal/ui/chat/utils_test.go` -- `TestWrapTextNoInjection`, `TestFormatFunctionsNoHTMLInjection`). The control itself moved to the HTTP boundary -- `internal/server/middleware.go:652-661` sets `X-Content-Type-Options: nosniff`, `X-XSS-Protection: 1; mode=block` and `Content-Security-Policy: default-src 'self'` -- but **no test asserts those headers**. Recording the gap rather than reclassifying the row: the code is there, the proof is not. Owed: a middleware test asserting the three headers on a served response. <!-- evidence-gate:ignore-line --> |
| APSC-DV-000260 | Prevent SQL injection | N/A | Application uses SQLite via modernc.org/sqlite with parameterized queries. No raw SQL string concatenation. |
| APSC-DV-000270 | Validate file uploads | COMPLIANT | `internal/tools/read_test.go` -- `TestReadExecutor_BinaryFile`, `TestReadExecutor_FileTooLarge`, `TestReadExecutor_SensitiveFile`. `internal/tools/write_test.go` -- `TestWriteExecutor_ContentTooLarge`, `TestWriteExecutor_SensitiveFile`. |
| APSC-DV-000280 | Sanitize output | COMPLIANT | Re-pointed 2026-08-24 (P0-41): the redactor was never deleted, only moved. `PatternRedactor` and `RedactSecrets` now live in `internal/security/audit.go` (types at lines 74-96, `RedactSecrets` at line 1045). Evidence read and confirmed to exercise them: `internal/integration_test.go` -- `TestSecretRedaction` asserts six secret classes (OpenAI `sk-`, bearer/JWT, `password=`, OpenRouter, GitHub `ghp_`, AWS `AKIA`) are replaced by `[..._REDACTED]` markers; `internal/security/fuzz_test.go` -- `FuzzRedactSecrets`. `internal/security/spillage_test.go` -- `TestNormalizeForDetection`. `TestMaskAPIKey` in multiple files. |
| APSC-DV-000290 | Prevent SSRF | COMPLIANT | `internal/tools/webfetch_test.go` -- `TestWebFetchExecutor_BlocksLocalhost`, `TestWebFetchExecutor_BlocksMetadata`, `TestWebFetchExecutor_BlocksPrivateIP`, `TestWebFetchExecutor_IsBlockedIP`. |
| APSC-DV-000300 | Validate URL schemes | COMPLIANT | `internal/tools/webfetch_test.go` -- `TestWebFetchExecutor_InvalidScheme`, `TestWebFetchExecutor_ValidateURL_HTTPS`, `TestWebFetchExecutor_ValidateURL_UpgradesHTTP`. `internal/offline/offline_test.go` -- `TestValidateURLForOfflineMode_SchemeValidation`. |

## Error Handling and Logging

| STIG ID | Title | Status | Evidence |
|---------|-------|--------|----------|
| APSC-DV-000310 | Do not expose sensitive data in errors | COMPLIANT | `internal/cli/errors_test.go` -- structured error types with controlled messages. `TestMaskIfSecret` in `internal/cli/helpers_test.go`. `TestSanitizeSessionIDForLog` masks session IDs. |
| APSC-DV-000320 | Log security-relevant events | COMPLIANT | Re-pointed 2026-08-24 (P0-41). Evidence read and confirmed to write and read back real events through the live logger: `internal/security/audit_record_test.go` -- `TestAuditRecordCarriesItsMetadata` (logs an `AC4_BLOCK` event and asserts event type, session, and every metadata key are present in the emitted record), `TestAuditRecordRoundTrips` (every written field recovers, including values chosen to break the delimiter). `internal/security/audit_global_test.go` -- `TestSetGlobalAuditLogger_SurvivesLazyInit` proves the HMAC-protected logger installed by `cmd/serve` is the one runtime events actually reach. `internal/security/audit_one_writer_test.go` -- `TestOnlyTheAuditLoggerOpensTheAuditLogForWriting`. |
| APSC-DV-000330 | Protect audit logs from tampering | PARTIAL (records written on or after 2026-08-23) | Scope: chain-linked signing landed 2026-08-23; on the reference install 31,438 of 31,643 records in the ACTIVE log (99.4%) predate it and carry no integrity marker. **Surface: the Go-server audit corpus.** Measured 2026-08-24 against read-only copies of the reference profile: 13 files (1 active log + 12 rotated archives), 1,685,379 records, of which 6 are chain-linked and 235 carry the legacy `SIG=` -- **0.014% marked, 99.986% unmarked**. Re-measured independently later the same day under P0-11 and the figures had already moved: 1,685,395 records, 6 chain-linked, 251 legacy `SIG=` -- 0.015% marked, **99.985% unmarked**. The 16 records the active log gained in between all carried the LEGACY marker, which this source tree no longer writes, because pre-change server processes are still running. Both readings are correct for their moment; neither is a running total. If another document quotes a figure a hair different from this one, that is why -- reproduce it rather than reconcile it. The active log alone is 31,643 records at 0.6% marked, and is only **1.9% of the corpus**, so the previously published 99.4% figure described one fiftieth of the audit records on disk. Eleven of the twelve archives carry zero markers; all 36 marked archive records are in audit_20260816_231309.log. See `internal/security/audit_coverage.go` -- `MeasureAuditCorpus`. **This number covers the Go server only.** The Flutter mobile app maintains a separate audit log with its own integrity implementation, which is NOT measured here and is NOT covered by any figure in this document (P0-42). Not back-signed by design -- see docs/POAM.md P-003 Residual Risk and internal/security/audit_coverage.go. `internal/security/audit_hmac_key_test.go` -- HMAC key management (`TestLoadKey_FromEnvironment_HexEncoded`, `TestGenerateAuditHMACKey`, `TestRotateKey`); `internal/security/audit_linesig_test.go` and `audit_record_test.go` -- per-line and chain-linked integrity; `audit_coverage_test.go` -- coverage reporting; `audit_writeguard_test.go` -- development-write prevention. (Evidence corrected in two passes on 2026-08-24. First the PATH: the cited internal/security/audit/hmac_test.go no longer exists. Then, under P0-41, the SYMBOLS: that re-point had carried the names TestHMACKeyManager_LoadKey_FromEnvVar and TestHMACKeyManager_RotateKey across from the deleted file, and neither existed anywhere in the module -- a live path citing phantom tests, which reads to an assessor as verified and is not. Dead names are written here without backticks because they are being described, not cited; `.github/scripts/check-evidence.mjs` treats a backticked name as a claim and now fails CI on both classes.) `internal/security/auditprotect_test.go` validates strict mode. |
| APSC-DV-000340 | Handle audit system failures | **EVIDENCE GAP** | Downgraded 2026-08-24 (P0-41). The mechanism is fully implemented -- `internal/security/audit.go` holds `onFailure` (line 163), `haltOnFailure` defaulting to **true** (line 257), and a five-failure circuit breaker (lines 167-170, 309-317, 500) that returns `ErrAuditCircuitBreakerOpen` -- but all four cited tests were deleted with the old audit package and **nothing replaced them**. The only surviving reference is `internal/security/stress_test.go:208`, which calls `SetHaltOnFailure(false)` to switch the behaviour OFF so an unrelated test can run; that is not evidence for it. Searched for a replacement and there is none. Recording the gap rather than re-pointing at a plausible substitute: the code is there, the proof is not. Owed: a test that forces a write failure and asserts the halt, the callback, and the breaker opening at the threshold. |
| APSC-DV-000350 | Implement audit log rotation | PARTIAL (rotation proven; size trigger unproven) | Re-pointed and narrowed 2026-08-24 (P0-41). Evidence read: `internal/security/audit_fileperm_test.go` -- `TestAuditLoggerRotationProducesOwnerOnlyFiles` calls `logger.Rotate()` between two logged events and asserts both the archive and the freshly created log, so rotation itself is demonstrated end to end; `internal/security/auditprotect_archive_perm_test.go` -- `TestArchivedAuditLogsAreOwnerOnly`. What is NOT demonstrated: the deleted TestLogger_SetMaxSize / TestLogger_CheckCapacity covered the SIZE THRESHOLD that triggers rotation automatically, and no surviving test exercises it -- every rotation in the suite is called explicitly. The 12 archives on the reference install are all within 384 bytes of 10 MiB, which is consistent with a working size trigger but is an observation, not a test. Owed: a test that drives the logger past the threshold and asserts rotation happens unprompted. |
| APSC-DV-000360 | Include required fields in audit records | COMPLIANT | Re-pointed 2026-08-24 (P0-41). The record type moved to `internal/security/auditrecord/record.go` (`Event`, carrying Timestamp, EventType, SessionID, UserID, Success, Error and Metadata). Evidence read and confirmed to assert those fields on real emitted records: `internal/security/audit_record_test.go` -- `TestAuditRecordCarriesItsMetadata`, `TestAuditRecordRoundTrips`, `TestAuditRecordDelimiterCannotForgeAColumn` (a metadata value containing the field delimiter cannot fabricate a column), `TestAuditRecordWithoutMetadataIsByteIdenticalToTheLegacyFormat`. |
| APSC-DV-000370 | Support audit export formats | COMPLIANT | `internal/security/auditreview_test.go` -- `TestExportLogsJSON`, `TestExportLogsCSV`, `TestExportLogsSyslog`, `TestExportLogsCEF`. Four export formats supported. |

## Cryptography

| STIG ID | Title | Status | Evidence |
|---------|-------|--------|----------|
| APSC-DV-000380 | Use FIPS 140-2 validated cryptography | PARTIAL (capability proven; the shipped build is not it) | Downgraded 2026-09-20 under P0-1773. **The row was COMPLIANT and the shipped product does not meet it.** Validation is a certificate issued to a named cryptographic module, and Go acquires one only under `GOEXPERIMENT=boringcrypto`, which links BoringSSL (certificate #4407, held by Google, not by this project). **No build this project ships uses it.** `rigrun-desktop/package.json` `build:backend:win|mac|linux` and `.github/workflows/release.yml:349,352` all run a plain `go build`; `.github/workflows/ci.yml:511` states the position in its own words -- "Default release binaries remain non-Boring; this is the opt-in lane." Re-derive it: `go tool nm <binary> \| grep -c _Cfunc__goboringcrypto_` returns a non-zero count on the CI FIPS artifact and **0** on the backend binary in `rigrun-desktop/resources/backend/`. What IS proven, and is why this is PARTIAL rather than a gap: the FIPS build lane exists, runs on every CI push, and `ci.yml:534-543` fails the build if the resulting binary links no BoringCrypto symbols -- so "a FIPS-capable build lane exists and works" is backed by CI. Evidence for the lane and the runtime detection: `internal/security/crypto.go`; `fips_boring.go`/`fips_notboring.go` build tags; `TestIsFIPSMode`, `TestVerifyFIPSCompliance`, `TestFIPSApprovedCipherSuites`; `scripts/build_fips.sh`. `docs/POAM.md` P-016 is the remediation and has recorded the same gap since it was written -- **this checklist and that POA&M contradicted each other on one control for as long as both existed**, which is the part worth remembering. |
| APSC-DV-000390 | Use AES-256 for encryption at rest | COMPLIANT | `internal/security/encrypt.go` implements AES-256-GCM. `TestEncrypt_RoundTrip`, `TestEncrypt_TamperDetection`, `TestEncryptionConstants` (verifies 256-bit key). |
| APSC-DV-000400 | Protect cryptographic keys | COMPLIANT | `TestGenerateMasterKey_Unique` ensures unique keys. `TestZeroBytes_Clears` validates key zeroing. `TestDeriveKey_Deterministic` validates PBKDF2 derivation. (TestHMACKeyManager_Close removed 2026-08-24 under P0-41: it did not exist anywhere in the module. Key-material cleanup is covered by `TestZeroBytes_Clears`, already cited for APSC-DV-000610; audit-key load failure is covered by `internal/security/auditprotect_keyring_test.go` -- `TestAuditKeyLoadFailsClosedOnACorruptRetiredRing`.) |
| APSC-DV-000410 | Use approved cipher suites | COMPLIANT | `internal/security/transport_test.go` -- `TestGetApprovedCipherSuites_NoWeakCiphers`, `TestWeakCipherSuites_ContainsKnownWeak`. `internal/security/crypto_test.go` -- `TestFIPSApprovedCipherSuites`. |
| APSC-DV-000420 | Use TLS 1.2 or higher | COMPLIANT | `internal/security/transport.go` enforces TLS 1.2 as the floor, which **meets** this requirement; it does not exceed it. `TestGetTLSConfig_MinVersion` asserts the floor and `TestPreferredTLSVersionConstant` asserts `PreferredTLSVersion == tls.VersionTLS13`. (Corrected 2026-08-24, P0-51: previously claimed "enforces TLS 1.3 (exceeds requirement)".) |
| APSC-DV-000430 | Generate unique nonces | COMPLIANT | `internal/security/encrypt_test.go` -- `TestEncrypt_UniqueNonces`. `internal/security/encryption_test.go` -- `TestEncryption_NonceUniqueness`, `TestEncryption_ConcurrentNonceUniqueness`. |
| APSC-DV-000440 | Protect data integrity | PARTIAL | HMAC protection for audit records written on or after 2026-08-23 (99.4% of the reference ACTIVE log predates it, and 99.986% of the whole 13-file audit corpus does; see APSC-DV-000330 and P0-42). AES-GCM authenticated encryption. `TestEncrypt_TamperDetection`, `TestEncryption_TamperedCiphertext`, `TestEncryption_TamperedNonce` validate. |
| APSC-DV-000450 | Implement key rotation | COMPLIANT | Re-pointed 2026-08-24 (P0-41). Evidence read and confirmed to rotate a real key and then verify records signed under the OLD one: `internal/security/audit_hmac_key_test.go` -- `TestRotateKey`; `internal/security/auditprotect_keyring_test.go` -- `TestAuditChainVerifiesAfterAKeyRotationInALaterProcess`, `TestAuditChainStillFailsOnAnEditedEntryAfterRotation` (rotation does not become a way to launder a tampered record) and `TestAuditKeyRotationRefusesWhenTheOutgoingKeyCannotBeRetained` (fails closed rather than orphaning old records); `internal/security/audit_linesig_test.go` -- `TestAuditLineSignatures_KeyRotation`. `TestAuthManager_SessionRotation` for session key rotation. |

## Configuration Management

| STIG ID | Title | Status | Evidence |
|---------|-------|--------|----------|
| APSC-DV-000460 | Use secure default configuration | COMPLIANT | `internal/config/config_test.go` -- `TestConfig_Default` validates secure defaults. Session timeout defaults to 15 minutes. Audit enabled by default. |
| APSC-DV-000470 | Validate configuration values | COMPLIANT | `internal/config/config_test.go` -- `TestConfig_Validate` (312+ test cases). `internal/config/failure_injection_test.go` -- `TestFailure_ConfigInvalidValues`. |
| APSC-DV-000480 | Protect configuration files | COMPLIANT | Configuration cascade with secure defaults. `TestConfig_ConcurrentAccess` ensures thread safety. Environment variable overrides for sensitive values (OPENROUTER_API_KEY). |
| APSC-DV-000490 | Support configuration auditing | **EVIDENCE GAP** | Downgraded 2026-08-24 (P0-41). `internal/security/configmgmt.go` exists and tracks configuration changes, but the cited TestLogger_LogEvent was deleted with the old audit package and **`internal/security/configmgmt.go` has no test file at all** -- there is no `configmgmt_test.go` in the tree. Nothing anywhere asserts that a configuration change produces an audit record. Recording the gap rather than substituting a generic audit test, which would prove the logger works without proving this control uses it. Owed: a test that mutates configuration through `configmgmt` and asserts the resulting record reaches the audit log. |
| APSC-DV-000500 | Implement configuration baselines | COMPLIANT | `internal/security/integrity_signing_test.go` -- `TestBaselineSigningRoundTrip`, `TestBaselineSignatureStatus`, `TestMigrationFromUnsignedBaseline`. Signed baselines detect configuration drift. |

## Network Security

| STIG ID | Title | Status | Evidence |
|---------|-------|--------|----------|
| APSC-DV-000510 | Implement network boundary protection | COMPLIANT | `internal/offline/offline_test.go` -- offline mode restricts to localhost. `TestValidateURLForOfflineMode_OfflineModeBlocking`, `TestCheckCloudAllowed`, `TestCheckNetworkAllowed`. `internal/security/boundary.go` enforces boundaries. |
| APSC-DV-000520 | Control outbound connections | COMPLIANT | Classification-based routing (AC-4) prevents classified data from leaving local network. Offline mode blocks all external. Paranoid mode blocks cloud. `TestAC4_E2E_ParanoidMode` validates. |
| APSC-DV-000530 | Implement certificate validation | COMPLIANT | `internal/security/transport_test.go` -- `TestPinCertificate_Success`, `TestGetPinnedCertificates_Empty`. `internal/security/crypto_test.go` -- `TestLogCertValidation`, `TestLogCertPinningMismatch`. |
| APSC-DV-000540 | Protect against MITM attacks | COMPLIANT | TLS (1.2 floor, 1.3 maximum), certificate pinning, and FIPS-approved cipher suites. `TestGetTLSConfig_HasCipherSuites`, `TestGetSecureTransport_TLSHandshakeTimeout` validate timeouts. |
| APSC-DV-000550 | Restrict remote access | COMPLIANT | `internal/security/remoteaccess_test.go` -- `TestIPAllowlistAccepted`, `TestIPAllowlistBlocked`, `TestAccessScheduleBlockedHour`, `TestRemoteAccessTimeWindowEnforced`. IP allowlist + time windows. |
| APSC-DV-000560 | Implement connection timeouts | COMPLIANT | `internal/security/transport_test.go` -- `TestTransportTimeouts_Reasonable`, `TestDefaultDialTimeoutConstant`, `TestDefaultHandshakeTimeoutConstant`. Dial and handshake timeouts configured. |

## Data Protection

| STIG ID | Title | Status | Evidence |
|---------|-------|--------|----------|
| APSC-DV-000570 | Encrypt sensitive data at rest | COMPLIANT | `internal/security/encrypt.go` -- AES-256-GCM encryption. `TestEncryptFile_RoundTrip`, `TestEncryption_FileRoundTrip`. `TestEncryption_ConfigField` encrypts sensitive config fields. |
| APSC-DV-000580 | Encrypt data in transit | COMPLIANT | TLS for all external communications, 1.2 floor / 1.3 maximum. `internal/security/transport.go`. Classified data restricted to local only (AC-4). |
| APSC-DV-000590 | Implement data classification | COMPLIANT | `internal/security/classification_test.go` -- `TestClassificationLevel_String`, `TestParseClassification`, `TestValidateClassification`, `TestClassification_IsClassified`, `TestGetAPIHeaders`, `TestRenderPortionMarking`. Full classification taxonomy. |
| APSC-DV-000600 | Redact sensitive data in logs | COMPLIANT | Re-pointed 2026-08-24 (P0-41), same relocation as APSC-DV-000280: `RedactSecrets` is `internal/security/audit.go:1045`, in the audit package itself. Evidence read: `internal/integration_test.go` -- `TestSecretRedaction` (six secret classes replaced by `[..._REDACTED]`); `internal/security/fuzz_test.go` -- `FuzzRedactSecrets`. API keys masked in all outputs. `TestMaskAPIKey` in `internal/cli/auth_cmd_test.go`. |
| APSC-DV-000610 | Implement secure deletion | COMPLIANT | `internal/security/encrypt_test.go` -- `TestZeroBytes_Clears`. `internal/security/encryption_test.go` -- `TestZeroBytes`. `internal/security/spillage_test.go` -- `TestSanitizeWithBackup`. Key material zeroed after use. |
| APSC-DV-000620 | Prevent data spillage | COMPLIANT | `internal/security/spillage_test.go` -- `TestDetectBypassAttempts`, `TestEntropyDetection`, `TestSanitizeWithBackup`, `TestDetectHighEntropyStrings`. Entropy-based secret detection with sanitization. |

## Application Integrity

| STIG ID | Title | Status | Evidence |
|---------|-------|--------|----------|
| APSC-DV-000630 | Verify software integrity | COMPLIANT | `internal/security/integrity_signing_test.go` -- `TestBaselineSigningRoundTrip`, `TestTamperDetection`, `TestCorruptedBaselineDetection`. Signed baselines with Ed25519. |
| APSC-DV-000640 | Verify update integrity | COMPLIANT | `internal/updater/updater_test.go` -- `TestVerifyUpdateValidChecksum`, `TestVerifyUpdateInvalidChecksum`, `TestVerifyUpdateCaseInsensitive`. SHA-256 checksum verification for updates. |
| APSC-DV-000650 | Sign release artifacts | EVIDENCE GAP | Downgraded 2026-08-25 (P0-60). `scripts/sign-windows.ps1`, `scripts/sign-linux.sh` and `scripts/sign-macos.sh` exist and would sign a binary given a certificate thumbprint -- but **no release artifact has ever been passed through them**. Nothing invokes them except `scripts/build-msi.ps1`; no code-signing certificate is configured anywhere in the tree (no .pfx, no .p12, no CSC_LINK); and Get-AuthenticodeSignature on every .exe in the tree, including the desktop installer under rigrun-desktop/release/ and the bundled rigrun-server.exe, returns NotSigned / None. The previous COMPLIANT grade recorded that a signing CAPABILITY exists as though a signing OUTCOME had been achieved -- the same category error analysed in docs/compliance/CLAIMS-EVIDENCE.md under "How an unverified claim reached a LIVE grade". Closing this needs a real certificate (FINISH.md P5-16), not a documentation change. |
| APSC-DV-000660 | Implement build reproducibility | PARTIAL | Go modules with `go.sum` ensure dependency integrity. FIPS builds via `scripts/build_fips.sh`. Cross-compilation via Makefile. Full reproducibility tooling not yet implemented. |

## Concurrency and Resource Management

| STIG ID | Title | Status | Evidence |
|---------|-------|--------|----------|
| APSC-DV-000670 | Prevent race conditions | COMPLIANT | Race detector enabled: `go test -race ./...`. `internal/concurrency_test.go` -- `TestConcurrency_AllComponentsUnderLoad` (9 concurrent component test). Mutex protection throughout security modules. |
| APSC-DV-000680 | Implement resource limits | COMPLIANT | `internal/tools/bash_test.go` -- `TestTimeoutEnforcement`, `TestOutputTruncation`, `TestBlockCommandLengthExceeded`. `internal/tools/read_test.go` -- `TestReadExecutor_FileTooLarge`. Connection limits, query size limits enforced. |
| APSC-DV-000690 | Handle resource exhaustion | PARTIAL (retry proven; disk-exhaustion unproven) | Narrowed 2026-08-24 (P0-41). Surviving evidence, read and confirmed: `internal/security/auditprotect_test.go` -- `TestAuditProtectorRetryBehavior`, `TestAuditProtectorChainRollbackOnFailure` (a failed chain write rolls back rather than advancing the chain over a record that never landed). What is NOT demonstrated: the cited TestFailure_DiskFullAuditLog was deleted and nothing replaced it, so no test drives the audit path to disk exhaustion. Shares an owed test with APSC-DV-000340. |

---

## Summary

| Category | Compliant | Partial | Evidence Gap | N/A | Total |
|----------|-----------|---------|--------------|-----|-------|
| Authentication and Access Control | 11 | 0 | 0 | 0 | 11 |
| Session Management | 6 | 0 | 0 | 0 | 6 |
| Input Validation | 7 | 0 | 1 | 1 | 9 |
| Error Handling and Logging | 4 | 2 | 1 | 0 | 7 |
| Cryptography | 6 | 2 | 0 | 0 | 8 |
| Configuration Management | 4 | 0 | 1 | 0 | 5 |
| Network Security | 6 | 0 | 0 | 0 | 6 |
| Data Protection | 6 | 0 | 0 | 0 | 6 |
| Application Integrity | 2 | 1 | 1 | 0 | 4 |
| Concurrency and Resource Management | 2 | 1 | 0 | 0 | 3 |
| **Total** | **54** | **6** | **4** | **1** | **65** |

**Compliance Rate: 84.4% fully compliant (54 of 64 applicable).**

Recounted 2026-08-24 under P0-11, again 2026-08-25 under P0-60 when
`APSC-DV-000650` was downgraded from COMPLIANT to EVIDENCE GAP, and again
2026-09-20 under P0-1773 when `APSC-DV-000380` (FIPS 140-2 validated
cryptography) went COMPLIANT to PARTIAL because no build this project ships
is a BoringCrypto build. **This is a self-assessment.** The "Assessor" line
at the top of this file says what it is -- automated analysis from a codebase
review -- and no third party has assessed any row here. COMPLIANT in the
legend below means "this review found evidence", not "an assessor agreed".
The arithmetic, so it can be checked rather than believed:

- The checklist contains **65** assessment rows, `APSC-DV-000010` and
  `APSC-DV-000060` through `APSC-DV-000690` in steps of 10. (Three IDs appear a
  second time in the Remediation Items table below; those are not assessment
  rows and are not counted twice.)
- **1** row is N/A with justification (`APSC-DV-000260`, no raw SQL), leaving
  **64** applicable.
- Of those 64: **54** COMPLIANT + **6** PARTIAL + **4** EVIDENCE GAP = 64.
- 54 / 64 = 0.84375 = **84.4%**.
- PARTIAL: `APSC-DV-000330`, `-000350`, `-000380`, `-000440`, `-000660`,
  `-000690`.
  EVIDENCE GAP: `APSC-DV-000250`, `-000340`, `-000490`, `-000650`.

To re-derive the counts from this file rather than trusting the table:

```sh
grep -o '^| APSC-DV-[0-9]* | [^|]* | [^|]* |' go-server/docs/STIG_CHECKLIST.md   | awk -F'|' '{gsub(/\*\*/,"",$4); gsub(/^ +| +$/,"",$4); print $4}'   | sed 's/ (.*//' | sort | uniq -c
```

**Why the previous figure was wrong in two separate ways.** The superseded
footer read "95.3% fully compliant (61/64 applicable); 3 PARTIAL", and it was
stale for the reason it admitted and for one it did not.

1. *Stated.* It predated five downgrades made on 2026-08-24. Under P0-42,
   `APSC-DV-000330` and `APSC-DV-000440` went COMPLIANT to PARTIAL because they
   rested on an audit-integrity claim covering only records written on or after
   2026-08-23. Under P0-41, `APSC-DV-000340` and `APSC-DV-000490` went to
   EVIDENCE GAP (implementation present, no test) and `APSC-DV-000350` and
   `APSC-DV-000690` to PARTIAL, after their evidence was re-verified rather
   than re-pointed.
2. *Unstated, and the more instructive of the two.* The old table had **no
   EVIDENCE GAP column**, so a row that was neither compliant nor partial had
   nowhere to go and was silently counted as compliant. The Input Validation
   line read `8 | 0 | 1 | 9` — 8 compliant plus 1 N/A across 9 rows, leaving no
   cell for `APSC-DV-000250`, which has carried EVIDENCE GAP in the body since
   P3-6 deleted both of its cited tests. The 61 was therefore already
   overstated by one before any of this week's downgrades landed. A summary
   table whose columns cannot express every status the body uses will round in
   the flattering direction every time; the column now exists.

See docs/POAM.md P-003.

### Remediation Items

| STIG ID | Issue | Priority | Remediation |
|---------|-------|----------|-------------|
| APSC-DV-000660 | Build reproducibility not fully automated | LOW | Implement reproducible build pipeline with Nix or Docker-based hermetic builds |
| APSC-DV-000330 | Audit-log tamper protection covers only records written on or after 2026-08-23; 99.4% of the reference log predates it and carries no integrity marker | MEDIUM | Accepted, not remediated. Back-signing historical records under a present-day key would manufacture the appearance of integrity for records whose integrity is unknown. The verifier now reports the uncovered proportion (`internal/security/audit_coverage.go`) so the gap is stated rather than hidden. **Corrected 2026-08-24 (P0-42):** the residual risk is larger than this row said in two ways. First, the figure covered only the active log; across the full 13-file corpus 99.986% of 1,685,379 records carry no marker. Second, "coverage rises naturally as new records accumulate" is not established -- the four records the reference log gained on 2026-08-24 all carried the LEGACY marker this source tree does not write, because pre-change server processes are still running. Coverage is a live measurement, not a countdown. |
| APSC-DV-000440 | Same scope limit as APSC-DV-000330 for the audit-record half of this control | MEDIUM | As above. The AES-GCM half of this control is unaffected and remains fully met. |

---

**Last Updated:** 2026-01-31
**Version:** 1.0
**Assessed By:** Automated codebase analysis
**Next Review:** 2026-04-30
