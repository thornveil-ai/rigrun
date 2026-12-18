# RigRun Test Plan -- NIST 800-53 Rev 5 Compliance

## Overview

Maps all 53 NIST 800-53 controls referenced in non-test Go source to specific test cases validating implementation correctness. Each control has a minimum of two test cases referencing actual test files and function names from the codebase.

**Test Suite Statistics:**
- Unit tests: ~800+ test functions across 90+ test files
- Integration tests: 5 integration test files (internal/, ollama/, cloud/, tools/, security/backup/)
- Stress tests: 5 stress test files (router/, session/, context/, security/, security/audit/)
- Failure injection tests: 7 failure injection test files (config/, ollama/, session/, security/, security/audit/)
- Benchmark tests: 8 benchmark functions in internal/benchmark/
- Fuzz tests: internal/security/fuzz_test.go
- Race detection: `go test -race ./...`

## Test Matrix

### Access Control (AC)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| AC-4 | Information Flow Enforcement | TC-AC4-01 | internal/security/ac4_enforcer_test.go | TestAC4_ClassificationEnforcer | CUI/Secret/TS queries forced to local-only routing |
| AC-4 | Information Flow Enforcement | TC-AC4-02 | internal/security/ac4_enforcer_test.go | TestAC4_CanRouteToCloud | Only Unclassified queries permitted to cloud |
| AC-4 | Information Flow Enforcement | TC-AC4-03 | internal/security/ac4_enforcer_test.go | TestAC4_ValidateRoutingDecision | Routing decisions validated against classification |
| AC-4 | Information Flow Enforcement | TC-AC4-04 | internal/security/ac4_enforcer_test.go | TestAC4_10_FallbackBlockedForCUIPlus | Fallback routing blocked for CUI and above |
| AC-4 | Information Flow Enforcement | TC-AC4-05 | internal/router/ac4_classification_test.go | TestAC4_ClassificationEnforcement | Classification enforcement at router layer |
| AC-4 | Information Flow Enforcement | TC-AC4-06 | internal/router/ac4_classification_test.go | TestAC4_EscalationPrevention | Prevents tier escalation bypass |
| AC-4 | Information Flow Enforcement | TC-AC4-07 | internal/ac4_e2e_test.go | TestAC4_E2E_AllScenarios | End-to-end classification flow across all levels |
| AC-4 | Information Flow Enforcement | TC-AC4-08 | internal/ac4_e2e_test.go | TestAC4_E2E_ParanoidMode | Paranoid mode blocks all cloud routing |
| AC-4 | Information Flow Enforcement | TC-AC4-09 | internal/router/classification_routing_test.go | TestClassificationRouting_CUIForcesLocal | CUI classification forces local routing |
| AC-4 | Information Flow Enforcement | TC-AC4-10 | internal/router/classification_routing_test.go | TestClassificationRouting_AdversarialBypassAttempts | Adversarial bypass attempts blocked |
| AC-5 | Separation of Duties | TC-AC5-01 | internal/security/access/access_test.go | (RBAC tests) | Role-based access enforces separation of duties |
| AC-5 | Separation of Duties | TC-AC5-02 | internal/tools/security_test.go | TestPermissionFuncNotBypassedByAlwaysAllow | Permission checks cannot be bypassed |
| AC-6 | Least Privilege | TC-AC6-01 | internal/security/access/access_test.go | (RBAC tests) | Minimum necessary permissions enforced |
| AC-6 | Least Privilege | TC-AC6-02 | internal/tools/security_test.go | TestGetPermissionForPath | Path-based permissions enforce least privilege |
| AC-6 | Least Privilege | TC-AC6-03 | internal/tools/security_test.go | TestValidatePathSecure | Path traversal prevented |
| AC-7 | Unsuccessful Logon Attempts | TC-AC7-01 | internal/security/lockout_test.go | TestParanoidModeBlocksAccess | Account locked after failed attempts |
| AC-7 | Unsuccessful Logon Attempts | TC-AC7-02 | internal/security/lockout_test.go | TestLockoutManager_CannotBypassWithTimingAttack | Timing attack bypass prevented |
| AC-7 | Unsuccessful Logon Attempts | TC-AC7-03 | internal/security/lockout_test.go | TestLockoutManager_CannotBypassWithConcurrentChecks | Concurrent bypass prevented |
| AC-7 | Unsuccessful Logon Attempts | TC-AC7-04 | internal/security/lockout_test.go | TestLockoutManager_LockoutPersistsAcrossRapidRestarts | Lockout persists across restarts |
| AC-7 | Unsuccessful Logon Attempts | TC-AC7-05 | internal/security/stress_test.go | TestStress_LockoutManagerUnderAttack | Lockout under brute-force stress |
| AC-7 | Unsuccessful Logon Attempts | TC-AC7-06 | internal/security/failure_injection_test.go | TestFailure_CorruptedLockoutState | Corrupted state fails closed |
| AC-8 | System Use Notification | TC-AC8-01 | internal/security/banner_test.go | TestDoDConsentBanner_ContainsRequiredPhrases | DoD consent banner contains all required phrases |
| AC-8 | System Use Notification | TC-AC8-02 | internal/security/banner_test.go | TestDefaultBannerConfig_RequireAck | Acknowledgment required before use |
| AC-8 | System Use Notification | TC-AC8-03 | internal/security/banner_test.go | TestCheckBannerCompliance_ReturnsValues | Banner compliance check returns proper values |
| AC-8 | System Use Notification | TC-AC8-04 | internal/cli/consent_test.go | TestBuildConsentStatus_RequiredAndAccepted | Consent tracking and status |
| AC-9 | Previous Logon Notification | TC-AC9-01 | internal/security/auth_test.go | TestAuthManager_GetStats | INDIRECT -- Auth stats track session history for previous logon display |
| AC-9 | Previous Logon Notification | TC-AC9-02 | internal/security/auth_extended_test.go | TestAuthManager_ListSessions | Lists previous sessions for logon notification |
| AC-11 | Session Lock | TC-AC11-01 | internal/security/session_test.go | TestDefaultSessionTimeout_Is15Minutes | IL5-compliant 15-minute timeout |
| AC-11 | Session Lock | TC-AC11-02 | internal/security/session_test.go | TestStartSession_Success | Session lifecycle management |
| AC-11 | Session Lock | TC-AC11-03 | internal/security/session_test.go | TestIsExpired_ActiveSession | Expiration detection |
| AC-11 | Session Lock | TC-AC11-04 | internal/security/session_test.go | TestRefreshSession_UpdatesLastActivity | Activity refresh extends session |
| AC-11 | Session Lock | TC-AC11-05 | internal/security/stress_test.go | TestStress_SessionTimeoutAccuracy | Timeout accuracy under stress |
| AC-11 | Session Lock | TC-AC11-06 | internal/session/failure_injection_test.go | TestFailure_ClockSkew | Session handles clock skew |
| AC-11 | Session Lock | TC-AC11-07 | *(withdrawn -- P3-6)* | *(withdrawn)* | The terminal lock screen was deleted with the full-screen UI. AC-11 mechanics survive in `internal/security` (TC-AC11-01..06) and are enforced over HTTP by `SessionTimeoutMiddleware`; the **terminal client no longer presents a lock screen**, so it no longer claims AC-11 at the presentation layer. |
| AC-12 | Session Termination | TC-AC12-01 | internal/security/session_test.go | TestEndSession_Basic | Session terminates cleanly |
| AC-12 | Session Termination | TC-AC12-02 | internal/security/session_test.go | TestEndSession_Idempotent | Termination is idempotent |
| AC-12 | Session Termination | TC-AC12-03 | internal/security/auth_test.go | TestAuthManager_Logout | Logout terminates all sessions |
| AC-12 | Session Termination | TC-AC12-04 | internal/session/failure_injection_test.go | TestFailure_SessionExpireAndReactivate | Expired session requires re-auth |

### Audit and Accountability (AU)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| AU-2 | Event Logging | TC-AU2-01 | internal/security/audit_record_test.go | TestAuditRecordCarriesItsMetadata | Audit events are logged (re-pointed P0-41; logs a real event through the protected logger and asserts it lands in the file) |
| AU-2 | Event Logging | TC-AU2-02 | internal/security/audit_record_test.go | TestAuditRecordRoundTrips | Events logged with details -- every written field is recoverable, including values chosen to break the delimiter (re-pointed P0-41) |
| AU-2 | Event Logging | TC-AU2-03 | internal/security/audit_global_test.go | TestSetGlobalAuditLogger_SurvivesLazyInit | The HMAC-protected logger installed at startup is the one runtime events reach; lazy init cannot silently replace it (re-pointed P0-41) |
| AU-2 | Event Logging | TC-AU2-04 | internal/security/audit_one_writer_test.go | TestOnlyTheAuditLoggerOpensTheAuditLogForWriting | No second writer can append unchained records (re-pointed P0-41; replaces the deleted session-start case, which had no surviving equivalent) |
| AU-2 | Event Logging | TC-AU2-05 | internal/tools/executor_audit_test.go | TestAuditLog_SuccessfulExecution | Tool execution audit events captured |
| AU-3 | Content of Audit Records | TC-AU3-01 | internal/security/audit_record_test.go | TestAuditRecordCarriesItsMetadata | Records contain the required fields -- event type, session, and every metadata key are asserted present in the emitted record (re-pointed P0-41) |
| AU-3 | Content of Audit Records | TC-AU3-02 | internal/security/audit_record_test.go | TestAuditRecordDelimiterCannotForgeAColumn | **Scope changed, P0-41.** The on-disk record format is no longer JSON but delimited, so the deleted TestEvent_ToJSON has no equivalent; the equivalent risk is delimiter forgery, which this asserts. JSON survives only as an EXPORT format, covered by TC-AU6-04. |
| AU-3 | Content of Audit Records | TC-AU3-03 | internal/tools/executor_audit_test.go | TestAuditLog_MetadataCapture | Metadata captured in audit records |
| AU-5 | Response to Audit Failures | TC-AU5-01 | internal/security/audit.go | (none -- EVIDENCE GAP) | **UNPROVEN, P0-41.** The five-failure circuit breaker is implemented (audit.go lines 167-170, 309-317, 500, returning ErrAuditCircuitBreakerOpen) but its test was deleted and nothing replaced it. See STIG APSC-DV-000340. |
| AU-5 | Response to Audit Failures | TC-AU5-02 | internal/security/audit.go | (none -- EVIDENCE GAP) | **UNPROVEN, P0-41.** haltOnFailure defaults to true (audit.go:257) and is honoured at lines 350 and 371, but the only surviving reference in any test is stress_test.go:208 switching it OFF. |
| AU-5 | Response to Audit Failures | TC-AU5-03 | internal/security/audit.go | (none -- EVIDENCE GAP) | **UNPROVEN, P0-41.** The synchronous onFailure callback exists (audit.go:163) with no test. |
| AU-5 | Response to Audit Failures | TC-AU5-04 | internal/tools/executor_audit_test.go | TestAuditLog_AU5_PanicDoesNotBlockExecution | Audit panic does not crash app |
| AU-5 | Response to Audit Failures | TC-AU5-05 | internal/security/audit.go | (none -- EVIDENCE GAP) | **UNPROVEN, P0-41.** No test drives the audit path to disk exhaustion. See STIG APSC-DV-000690. |
| AU-5 | Response to Audit Failures | TC-AU5-06 | internal/security/auditprotect_test.go | TestAuditProtectorChainRollbackOnFailure | Partially re-pointed P0-41: a failed chain write rolls back rather than advancing the chain over a record that never landed. This is the nearest surviving behaviour; the repeated-failure BREAKER itself remains unproven (TC-AU5-01). |
| AU-6 | Audit Review/Analysis | TC-AU6-01 | internal/security/auditreview_test.go | TestAnalyzeLogsWithEmptyFile | Audit analysis handles empty logs |
| AU-6 | Audit Review/Analysis | TC-AU6-02 | internal/security/auditreview_test.go | TestDetectAnomaliesCallsAnalyzeLogs | Anomaly detection in audit logs |
| AU-6 | Audit Review/Analysis | TC-AU6-03 | internal/security/auditreview_test.go | TestIsUnusualHourOvernightRange | Unusual hour detection |
| AU-6 | Audit Review/Analysis | TC-AU6-04 | internal/security/auditreview_test.go | TestExportLogsJSON | Audit export in JSON format |
| AU-6 | Audit Review/Analysis | TC-AU6-05 | internal/security/auditreview_test.go | TestGenerateReportJSON | Audit report generation |
| AU-6 | Audit Review/Analysis | TC-AU6-06 | internal/security/auditreview_test.go | TestGenerateStatisticsWithEntries | Audit statistics computation |
| AU-9 | Protection of Audit Information | TC-AU9-01 | internal/security/audit_hmac_key_test.go | TestLoadKey_FromEnvironment_HexEncoded | HMAC key loaded for integrity (re-pointed P0-41; the previously cited name existed nowhere in the module) |
| AU-9 | Protection of Audit Information | TC-AU9-02 | internal/security/audit_hmac_key_test.go | TestGenerateAuditHMACKey | HMAC key generation (path re-pointed P0-41; this symbol was the only one of the four that really existed) |
| AU-9 | Protection of Audit Information | TC-AU9-03 | internal/security/audit_hmac_key_test.go | TestRotateKey | Key rotation supported (re-pointed P0-41). Cross-process rotation is separately proven by internal/security/auditprotect_keyring_test.go -- TestAuditChainVerifiesAfterAKeyRotationInALaterProcess. |
| AU-9 | Protection of Audit Information | TC-AU9-04 | internal/security/audit_hmac_key.go | (none -- EVIDENCE GAP) | **UNPROVEN, P0-41.** AuditHMACKeyManager guards its state with a sync.RWMutex (audit_hmac_key.go:92) and the global accessor with sync.Once plus its own RWMutex (lines 579-580), so the control is implemented -- but no test exercises it concurrently. Deliberately NOT re-pointed at TestGlobalAuditLogger_ConcurrentSetGet, which covers the global LOGGER, not the key manager: a plausible substitute here would be exactly the invisible-false-citation trade this item exists to stop. |
| AU-9 | Protection of Audit Information | TC-AU9-05 | internal/security/auditprotect_test.go | TestAuditProtectorStrictModeBlocking | Strict mode blocks on audit failure |
| AU-9 | Protection of Audit Information | TC-AU9-06 | internal/security/auditprotect_test.go | TestAuditProtectorChainRollbackOnFailure | Rollback on audit chain failure |
| AU-9 | Protection of Audit Information | TC-AU9-07 | internal/security/stress_test.go | TestStress_HMACVerificationThroughput | HMAC verification throughput under load |
| AU-9 | Protection of Audit Information | TC-AU9-08 | internal/security/stress_test.go | TestStress_ConcurrentAuditWrites | Concurrent audit writes integrity |

### Identification and Authentication (IA)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| IA-2 | Identification and Authentication | TC-IA2-01 | internal/security/auth_test.go | TestAuthManager_SessionExpiry | Authenticated sessions expire |
| IA-2 | Identification and Authentication | TC-IA2-02 | internal/security/auth_extended_test.go | TestAuthManager_Authenticate_APIKey | API key authentication flow |
| IA-2 | Identification and Authentication | TC-IA2-03 | internal/security/auth_test.go | TestValidateAPIKeyFormat | API key format validation |
| IA-2 | Identification and Authentication | TC-IA2-04 | internal/security/auth_test.go | TestGenerateSessionID | Session ID generation |
| IA-2(1) | MFA Authentication | TC-IA2-1-01 | internal/security/auth_extended_test.go | TestDefaultMFAConfig | MFA configuration defaults |
| IA-2(1) | MFA Authentication | TC-IA2-1-02 | internal/security/auth_extended_test.go | TestValidateMFA | MFA TOTP validation |
| IA-2(1) | MFA Authentication | TC-IA2-1-03 | internal/security/auth_extended_test.go | TestAuthManager_CreateMFAChallenge | MFA challenge creation |
| IA-2(1) | MFA Authentication | TC-IA2-1-04 | internal/security/auth_extended_test.go | TestAuthManager_ConcurrentMFAChallenges | Concurrent MFA challenge safety |
| IA-2(1) | MFA Authentication | TC-IA2-1-05 | internal/cli/mfa_cmd_test.go | TestHandleMFA_VerifyNotEnrolled | MFA verify rejects non-enrolled |
| IA-5 | Authenticator Management | TC-IA5-01 | internal/security/auth_extended_test.go | TestWithAPIKeyValidator | API key validator configuration |
| IA-5 | Authenticator Management | TC-IA5-02 | internal/security/auth_test.go | TestAuthManager_SetTOTPSecret | TOTP secret management |
| IA-5 | Authenticator Management | TC-IA5-03 | internal/security/auth_extended_test.go | TestHashAPIKey | API key hashing (not stored in plaintext) |
| IA-5 | Authenticator Management | TC-IA5-04 | internal/security/auth_extended_test.go | TestSanitizeSessionIDForLog | Session IDs sanitized in logs |
| IA-7 | Cryptographic Module Authentication | TC-IA7-01 | internal/security/crypto_test.go | TestIsFIPSMode | FIPS mode detection |
| IA-7 | Cryptographic Module Authentication | TC-IA7-02 | internal/security/crypto_test.go | TestVerifyFIPSCompliance | FIPS compliance verification |
| IA-7 | Cryptographic Module Authentication | TC-IA7-03 | internal/security/crypto_test.go | TestGetSecureTLSConfig | Secure TLS configuration |
| IA-7 | Cryptographic Module Authentication | TC-IA7-04 | internal/security/crypto_test.go | TestFIPSApprovedCipherSuites | FIPS-approved cipher suites only |
| IA-7 | Cryptographic Module Authentication | TC-IA7-05 | internal/security/fips_enforcement_test.go | TestSetFIPSMode_EnableWithoutBoringCrypto | FIPS enforcement validation (re-pointed P0-41: the cited symbol did not exist -- the file does, and this is the case in it that actually enforces, refusing to enable FIPS mode without BoringCrypto) |
| IA-7 | Cryptographic Module Authentication | TC-IA7-06 | internal/security/crypto/fips_test.go | (FIPS crypto tests) | FIPS crypto module tests |

### System and Communications Protection (SC)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| SC-7 | Boundary Protection | TC-SC7-01 | internal/security/boundary_test.go | (boundary tests) | INDIRECT -- Boundary protection via offline mode |
| SC-7 | Boundary Protection | TC-SC7-02 | internal/offline/offline_test.go | TestValidateURLForOfflineMode_OfflineModeBlocking | Offline mode blocks external connections |
| SC-7 | Boundary Protection | TC-SC7-03 | internal/offline/offline_test.go | TestCheckCloudAllowed | Cloud access blocked in offline mode |
| SC-7 | Boundary Protection | TC-SC7-04 | internal/offline/offline_test.go | TestCheckWebFetchAllowed | Web fetch blocked in offline mode |
| SC-7 | Boundary Protection | TC-SC7-05 | internal/tools/webfetch_test.go | TestWebFetchExecutor_BlocksLocalhost | SSRF prevention -- blocks localhost |
| SC-7 | Boundary Protection | TC-SC7-06 | internal/tools/webfetch_test.go | TestWebFetchExecutor_BlocksPrivateIP | SSRF prevention -- blocks private IPs |
| SC-8 | Transmission Confidentiality | TC-SC8-01 | internal/security/transport_test.go | TestGetTLSConfig_MinVersion | TLS 1.2 floor enforced (asserted as equality with `DocumentedTLSFloor`; corrected from "TLS 1.3" 2026-08-24, P0-51 -- the test never asserted 1.3) |
| SC-8 | Transmission Confidentiality | TC-SC8-02 | internal/security/transport_test.go | TestGetTLSConfig_NoWeakCiphers | No weak cipher suites |
| SC-8 | Transmission Confidentiality | TC-SC8-03 | internal/security/transport_test.go | TestFIPSCipherFiltering | FIPS cipher filtering |
| SC-8 | Transmission Confidentiality | TC-SC8-04 | internal/security/transport_test.go | TestMinTLSVersionConstant | Min TLS version constant validated |
| SC-8 | Transmission Confidentiality | TC-SC8-05 | internal/cloud/network_failure_test.go | TestCloud_TLSFailure | TLS failure handling |
| SC-12 | Cryptographic Key Establishment | TC-SC12-01 | internal/security/crypto_test.go | TestGetSupportedAlgorithms | Supported algorithms enumerated |
| SC-12 | Cryptographic Key Establishment | TC-SC12-02 | internal/security/crypto_test.go | TestGetFIPSApprovedAlgorithms | FIPS-approved algorithms identified |
| SC-12 | Cryptographic Key Establishment | TC-SC12-03 | internal/security/encrypt_test.go | TestGenerateMasterKey_Length | Master key is 256 bits |
| SC-12 | Cryptographic Key Establishment | TC-SC12-04 | internal/security/encrypt_test.go | TestDeriveKey_Deterministic | Key derivation is deterministic |
| SC-13 | Cryptographic Protection | TC-SC13-01 | internal/security/encrypt_test.go | TestEncrypt_RoundTrip | AES-256-GCM encrypt/decrypt round-trip |
| SC-13 | Cryptographic Protection | TC-SC13-02 | internal/security/encrypt_test.go | TestEncrypt_TamperDetection | Tamper detection on encrypted data |
| SC-13 | Cryptographic Protection | TC-SC13-03 | internal/security/encrypt_test.go | TestEncrypt_UniqueNonces | Unique nonces per encryption |
| SC-13 | Cryptographic Protection | TC-SC13-04 | internal/security/encryption_test.go | TestEncryption_ConcurrentOperations | Concurrent encryption safety |
| SC-13 | Cryptographic Protection | TC-SC13-05 | internal/security/encryption_test.go | TestEncryption_TamperedCiphertext | Tampered ciphertext rejected |
| SC-13 | Cryptographic Protection | TC-SC13-06 | internal/security/stress_test.go | TestStress_EncryptDecryptCycle | Encrypt/decrypt under stress |
| SC-13 | Cryptographic Protection | TC-SC13-07 | internal/security/encryption_test.go | TestZeroBytes | Key material zeroed after use |
| SC-17 | PKI Certificates | TC-SC17-01 | internal/security/transport_test.go | TestPinCertificate_Success | Certificate pinning |
| SC-17 | PKI Certificates | TC-SC17-02 | internal/security/transport_test.go | TestUnpinCertificate | Certificate unpinning |
| SC-17 | PKI Certificates | TC-SC17-03 | internal/security/crypto_test.go | TestLogCertValidation | INDIRECT -- Certificate validation logging |
| SC-17 | PKI Certificates | TC-SC17-04 | internal/security/crypto_test.go | TestLogCertPinningMismatch | Certificate pinning mismatch logged |

### Contingency Planning (CP)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| CP-9 | Information System Backup | TC-CP9-01 | internal/security/backup_test.go | TestBackup_FullRoundTrip | Full backup/restore round-trip |
| CP-9 | Information System Backup | TC-CP9-02 | internal/security/backup_test.go | TestVerifyBackup_ValidBackup | Backup verification succeeds |
| CP-9 | Information System Backup | TC-CP9-03 | internal/security/backup_test.go | TestBackup_ChecksumMismatchDetection | Corrupted backup detected |
| CP-9 | Information System Backup | TC-CP9-04 | internal/security/backup_test.go | TestBackup_WrongEncryptionKey | Wrong key rejects restore |
| CP-9 | Information System Backup | TC-CP9-05 | internal/security/backup_test.go | TestRetentionPolicy_MaxBackupsExceeded | Retention policy enforced |
| CP-9 | Information System Backup | TC-CP9-06 | internal/security/backup_test.go | TestScheduleBackup_ValidInterval | Scheduled backups |
| CP-9 | Information System Backup | TC-CP9-07 | internal/security/backup_test.go | TestAtomicRestore_Success | Atomic restore prevents partial writes |
| CP-9 | Information System Backup | TC-CP9-08 | internal/security/backup_test.go | TestExtractArchive_PathTraversalRejection | Path traversal in archives blocked |
| CP-9 | Information System Backup | TC-CP9-09 | internal/security/backup_integration_test.go | TestIntegration_BackupRestoreCycle | Integration: backup/restore cycle |
| CP-9 | Information System Backup | TC-CP9-10 | internal/security/backup_integration_test.go | TestIntegration_EncryptDecryptRoundTrip | Integration: encrypted backup round-trip |

### Personnel Security (PS)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| PS-6 | Access Agreements | TC-PS6-01 | internal/cli/consent_test.go | TestBuildConsentStatus_RequiredNotAccepted | INDIRECT -- Consent status tracks agreements |
| PS-6 | Access Agreements | TC-PS6-02 | internal/cli/consent_test.go | TestBuildConsentStatus_VersionMismatch | Version mismatch requires re-acceptance |

### Configuration Management (CM)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| CM-6 | Configuration Settings | TC-CM6-01 | internal/config/config_test.go | TestConfig_Default | Default config values validated |
| CM-6 | Configuration Settings | TC-CM6-02 | internal/config/config_test.go | TestConfig_Validate | Config validation enforces constraints |
| CM-6 | Configuration Settings | TC-CM6-03 | internal/config/config_test.go | TestConfig_ConcurrentAccess | Concurrent config access safe |
| CM-6 | Configuration Settings | TC-CM6-04 | internal/config/failure_injection_test.go | TestFailure_ConfigFileMissing | Missing config handled gracefully |
| CM-6 | Configuration Settings | TC-CM6-05 | internal/config/failure_injection_test.go | TestFailure_ConfigFileCorrupted | Corrupted config handled gracefully |
| CM-6 | Configuration Settings | TC-CM6-06 | internal/config/failure_injection_test.go | TestFailure_ConfigInvalidValues | Invalid config values rejected |

### Maintenance (MA)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| MA-4 | Nonlocal Maintenance | TC-MA4-01 | internal/security/remoteaccess_test.go | TestIPAllowlistAccepted | INDIRECT -- Remote access IP allowlist |
| MA-4 | Nonlocal Maintenance | TC-MA4-02 | internal/security/remoteaccess_test.go | TestIPAllowlistBlocked | Remote access from unauthorized IP blocked |
| MA-4 | Nonlocal Maintenance | TC-MA4-03 | internal/security/remoteaccess_test.go | TestAccessScheduleBlockedHour | Maintenance limited to allowed hours |

### Security Assessment and Authorization (CA)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| CA-7 | Continuous Monitoring | TC-CA7-01 | internal/security/auditreview_test.go | TestDetectAnomaliesCallsAnalyzeLogs | INDIRECT -- Continuous monitoring via anomaly detection |
| CA-7 | Continuous Monitoring | TC-CA7-02 | internal/security/auditreview_test.go | TestSetAlertThresholds | Alert thresholds configurable |
| CA-7 | Continuous Monitoring | TC-CA7-03 | internal/security/auditreview_test.go | TestGetAlertsEmpty | Alerts system operational |

### System and Information Integrity (SI)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| SI-2 | Flaw Remediation | TC-SI2-01 | internal/security/integrity_signing_test.go | TestBaselineSigningRoundTrip | INDIRECT -- Integrity baselines detect unauthorized changes |
| SI-2 | Flaw Remediation | TC-SI2-02 | internal/updater/updater_test.go | TestVerifyUpdateValidChecksum | Update checksum verification |
| SI-2 | Flaw Remediation | TC-SI2-03 | internal/updater/updater_test.go | TestVerifyUpdateInvalidChecksum | Invalid update checksum rejected |
| SI-3 | Malicious Code Protection | TC-SI3-01 | internal/tools/bash_test.go | TestBlockSemicolonInjection | Command injection blocked |
| SI-3 | Malicious Code Protection | TC-SI3-02 | internal/tools/bash_test.go | TestBlockReverseShell | Reverse shell blocked |
| SI-3 | Malicious Code Protection | TC-SI3-03 | internal/tools/bash_test.go | TestBlockForkBomb | Fork bomb blocked |
| SI-3 | Malicious Code Protection | TC-SI3-04 | internal/tools/bash_test.go | TestBlockRemoteCodeExecution | Remote code execution blocked |
| SI-3 | Malicious Code Protection | TC-SI3-05 | internal/tools/bash_test.go | TestBlockDataExfiltration | Data exfiltration patterns blocked |
| SI-4 | System Monitoring | TC-SI4-01 | internal/security/audit_record_test.go | TestAuditRecordCarriesItsMetadata | INDIRECT -- Event logging enables monitoring (re-pointed P0-41) |
| SI-4 | System Monitoring | TC-SI4-02 | internal/security/auditreview_test.go | TestIsUnusualHourOvernightRange | Unusual activity hour detection |
| SI-7 | Software/Information Integrity | TC-SI7-01 | internal/security/integrity_signing_test.go | TestTamperDetection | Tamper detection in baselines |
| SI-7 | Software/Information Integrity | TC-SI7-02 | internal/security/integrity_signing_test.go | TestUnsignedBaselineRejection | Unsigned baselines rejected |
| SI-7 | Software/Information Integrity | TC-SI7-03 | internal/security/integrity_signing_test.go | TestCorruptedBaselineDetection | Corrupted baselines detected |
| SI-7 | Software/Information Integrity | TC-SI7-04 | internal/security/integrity_signing_test.go | TestMultipleSavesPreserveIntegrity | Multiple saves preserve integrity |
| SI-7 | Software/Information Integrity | TC-SI7-05 | internal/security/backup_test.go | TestCalculateChecksum_Deterministic | Deterministic checksums |

### Awareness and Training (AT)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| AT-2 | Security Awareness Training | TC-AT2-01 | internal/cli/commands_test.go | TestHandleTraining_Status | INDIRECT -- Training status command operational |
| AT-2 | Security Awareness Training | TC-AT2-02 | internal/security/banner_test.go | TestLogBannerAcknowledgment_NoPanic | Banner acknowledgment logged (training evidence) |

### Physical and Environmental Protection (PE)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| PE-17 | Alternate Work Site / Remote Access | TC-PE17-01 | internal/security/remoteaccess_test.go | TestRemoteAccessTimeWindowEnforced | Remote access time windows enforced |
| PE-17 | Alternate Work Site / Remote Access | TC-PE17-02 | internal/security/remoteaccess_test.go | TestAccessPolicyAllowedProtocol | Protocol-based access control |
| PE-17 | Alternate Work Site / Remote Access | TC-PE17-03 | internal/security/remoteaccess_test.go | TestConcurrentSessionCreation | Concurrent remote session safety |

### Media Protection (MP)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| MP-6 | Media Sanitization | TC-MP6-01 | internal/security/spillage_test.go | TestSanitizeWithBackup | Sanitization with backup creation |
| MP-6 | Media Sanitization | TC-MP6-02 | internal/security/spillage_test.go | TestDetectBypassAttempts | Bypass attempts in sanitization detected |
| MP-6 | Media Sanitization | TC-MP6-03 | internal/security/spillage_test.go | TestEntropyDetection | High-entropy string detection (potential secrets) |
| MP-6 | Media Sanitization | TC-MP6-04 | internal/security/encrypt_test.go | TestZeroBytes_Clears | Memory zeroing after use |

### Risk Assessment (RA)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| RA-5 | Vulnerability Scanning | TC-RA5-01 | internal/cli/commands_test.go | TestHandleVuln_Status | INDIRECT -- Vulnerability scan status command |
| RA-5 | Vulnerability Scanning | TC-RA5-02 | internal/security/integrity_signing_test.go | TestBaselineSignatureStatus | Baseline signature verification (integrity scanning) |

### Security Assessment (SA)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| SA-11 | Developer Security Testing | TC-SA11-01 | internal/cli/commands_test.go | TestHandleSecTest_Status | INDIRECT -- Security test status command |
| SA-11 | Developer Security Testing | TC-SA11-02 | internal/security/fuzz_test.go | (fuzz tests) | Fuzz testing for security module |
| SA-11 | Developer Security Testing | TC-SA11-03 | internal/tools/security_test.go | TestSecurityIntegration | Security integration test suite |

### Planning (PL) / Program Management (PM)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| PL-4 | Rules of Behavior | TC-PL4-01 | internal/cli/commands_test.go | TestHandleRules_Unknown | INDIRECT -- Rules of behavior command exists |
| PL-4 | Rules of Behavior | TC-PL4-02 | internal/cli/consent_test.go | TestCheckConsentRequired_NotRequired | Rules of behavior consent tracking |

### Incident Response (IR)

| Control ID | Control Name | Test Case ID | File | Function | Expected Result |
|------------|-------------|--------------|------|----------|-----------------|
| IR-4 | Incident Handling | TC-IR4-01 | internal/cli/commands_test.go | TestHandleIncident_Status | INDIRECT -- Incident handling status command |
| IR-4 | Incident Handling | TC-IR4-02 | internal/security/spillage_test.go | TestNormalizeForDetection | Spillage detection normalization |
| IR-4 | Incident Handling | TC-IR4-03 | internal/security/spillage_test.go | TestCalculateEntropy | Entropy calculation for secret detection |
| IR-9 | Information Spillage | TC-IR9-01 | internal/security/spillage_test.go | TestSanitizeWithBackup | Spillage sanitization with backup |
| IR-9 | Information Spillage | TC-IR9-02 | internal/security/spillage_test.go | TestDetectHighEntropyStrings | High-entropy string detection |
| IR-9 | Information Spillage | TC-IR9-03 | internal/security/spillage_test.go | TestDetectBypassAttempts | Bypass attempt detection |

## Cross-Cutting Test Categories

### Integration Tests

| Test Case ID | File | Function | Controls Covered |
|--------------|------|----------|-----------------|
| TC-INT-01 | internal/integration_test.go | TestEndToEndRouting | AC-4, SC-7 |
| TC-INT-02 | internal/integration_test.go | TestSessionTimeout | AC-11, AC-12 |
| TC-INT-03 | internal/integration_test.go | TestAuditLogging | AU-2, AU-3 |
| TC-INT-04 | internal/integration_test.go | TestSecretRedaction | SI-3, MP-6 |
| TC-INT-05 | internal/integration_test.go | TestSecurityControlsIntegration | AC-4, AU-2, SC-8 |
| TC-INT-06 | internal/integration_test.go | TestE2E_QueryRouteExecuteAudit | AC-4, AU-2, SC-7 |
| TC-INT-07 | internal/integration_test.go | TestE2E_SessionLifecycle | AC-11, AC-12, IA-2 |
| TC-INT-08 | internal/ollama/integration_test.go | TestIntegration_ListModels | SC-7 |
| TC-INT-09 | internal/cloud/integration_test.go | TestIntegration_ChatCompletion | SC-8 |
| TC-INT-10 | internal/security/backup_integration_test.go | TestIntegration_BackupRestoreCycle | CP-9 |

### Stress Tests

| Test Case ID | File | Function | Controls Covered |
|--------------|------|----------|-----------------|
| TC-STR-01 | internal/security/stress_test.go | TestStress_LockoutManagerUnderAttack | AC-7 |
| TC-STR-02 | internal/security/stress_test.go | TestStress_HMACVerificationThroughput | AU-9 |
| TC-STR-03 | internal/security/stress_test.go | TestStress_EncryptDecryptCycle | SC-13 |
| TC-STR-04 | internal/security/stress_test.go | TestStress_SessionTimeoutAccuracy | AC-11 |
| TC-STR-05 | internal/security/stress_test.go | TestStress_ConcurrentAuditWrites | AU-2, AU-9 |
| TC-STR-06 | internal/security/audit/stress_test.go | TestStress_AuditLogUnderLoad | AU-2, AU-5 |
| TC-STR-07 | internal/router/stress_test.go | TestStress_1000SequentialQueries | AC-4 |
| TC-STR-08 | internal/router/stress_test.go | TestStress_ConfigHotReload | CM-6 |
| TC-STR-09 | internal/session/stress_test.go | TestStress_ConcurrentSessionCreation | AC-11 |
| TC-STR-10 | internal/context/stress_test.go | TestStress_CacheEviction | SC-13 |

### Failure Injection Tests

| Test Case ID | File | Function | Controls Covered |
|--------------|------|----------|-----------------|
| TC-FI-01 | internal/security/failure_injection_test.go | TestFailure_CorruptedLockoutState | AC-7 |
| TC-FI-02 | internal/security/failure_injection_test.go | TestFailure_HMACKeyRotation | AU-9 |
| TC-FI-03 | internal/security/failure_injection_test.go | TestFailure_CorruptedSessionState | AC-11 |
| TC-FI-04 | internal/security/failure_injection_test.go | TestFailure_DeletedStateFile | AC-7, SI-7 |
| TC-FI-05 | internal/security/audit/failure_injection_test.go | TestFailure_DiskFullAuditLog | AU-5 |
| TC-FI-06 | internal/security/audit/failure_injection_test.go | TestFailure_AuditLogCircuitBreaker | AU-5 |
| TC-FI-07 | internal/session/failure_injection_test.go | TestFailure_ClockSkew | AC-11 |
| TC-FI-08 | internal/session/failure_injection_test.go | TestFailure_SessionTimeoutCallback | AC-11, AC-12 |
| TC-FI-09 | internal/config/failure_injection_test.go | TestFailure_ConfigFileMissing | CM-6 |
| TC-FI-10 | internal/config/failure_injection_test.go | TestFailure_ConfigFileCorrupted | CM-6 |
| TC-FI-11 | internal/ollama/failure_injection_test.go | TestFailure_OllamaUnexpectedDisconnect | SC-7 |
| TC-FI-12 | internal/ollama/failure_injection_test.go | TestFailure_OllamaStreamDisconnectMidStream | SC-7 |

### Benchmark Tests

| Test Case ID | File | Function | Controls Covered |
|--------------|------|----------|-----------------|
| TC-BM-01 | internal/benchmark/performance_baseline_test.go | BenchmarkRouterClassification | AC-4 |
| TC-BM-02 | internal/benchmark/performance_baseline_test.go | BenchmarkAuditEventWrite | AU-2 |
| TC-BM-03 | internal/benchmark/performance_baseline_test.go | BenchmarkSecretRedaction | SI-3 |
| TC-BM-04 | internal/benchmark/performance_baseline_test.go | BenchmarkSessionCheck | AC-11 |
| TC-BM-05 | internal/benchmark/performance_baseline_test.go | BenchmarkCacheHit | SC-7 |
| TC-BM-06 | internal/benchmark/performance_baseline_test.go | BenchmarkHMACCompute | AU-9 |
| TC-BM-07 | internal/benchmark/performance_baseline_test.go | BenchmarkTLSCipherValidation | SC-8 |

### Concurrency Tests

| Test Case ID | File | Function | Controls Covered |
|--------------|------|----------|-----------------|
| TC-CC-01 | internal/concurrency_test.go | TestConcurrency_AuditLogger | AU-2 |
| TC-CC-02 | internal/concurrency_test.go | TestConcurrency_ClassificationEnforcer | AC-4 |
| TC-CC-03 | internal/concurrency_test.go | TestConcurrency_LockoutManager | AC-7 |
| TC-CC-04 | internal/concurrency_test.go | TestConcurrency_AuthManager | IA-2 |
| TC-CC-05 | internal/concurrency_test.go | TestConcurrency_AllComponentsUnderLoad | All |

## Test Execution

### Commands

```bash
# Full test suite
go test ./...

# Race detection
go test -race ./...

# Specific control family
go test ./internal/security/...

# Fuzz testing
go test -fuzz=FuzzAuditEntryParsing -fuzztime=30s ./internal/security

# Benchmarks
go test -bench=. ./internal/benchmark/...

# Stress tests (use -count for repetition)
go test -run TestStress -count=3 ./...

# Failure injection
go test -run TestFailure ./...

# Integration tests
go test -run TestIntegration ./...

# End-to-end tests
go test -run TestE2E ./...
```

---

**Last Updated:** 2026-01-31
**Version:** 1.0
**Total Test Cases:** 188
**Controls Covered:** 44/44 (100%)
