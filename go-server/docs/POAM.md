# Plan of Action and Milestones (POA&M) -- RigRun

**Document Classification:** UNCLASSIFIED. **Not CUI, and not marked as such.**
This document carried a CUI banner (the words UNCLASSIFIED and CUI separated
by a double slash) until 2026-08-25 (P0-60). It is written out that way rather
than reproduced verbatim so that a scan for real markings does not match this
note -- the same convention STIG_CHECKLIST.md uses for dead test names.
The marking had no basis and was removed. CUI is a designation applied under
32 CFR 2002 / DoDI 5200.48 to information a law, regulation or government-wide
policy requires be safeguarded; it is not a document style. Nothing here meets
that bar: RigRun is a commercial product of a private company, this is a
self-assessment of it, there is no contract, no government system, no ISSO or
Authorizing Official has reviewed it (P-018 below records that such a review
has *not* happened), and the file contains no controlled technical
information, no contract data and no PII. It is a tracked file in a repository
being published under AGPL-3.0. A false CUI marking devalues real ones and
misleads anyone who has to handle the file, which is why it is gone rather
than quietly left in place. The word "CUI" still appears below where it names
a *classification level the product routes on* -- that is the product's
subject matter, not a marking on this document.
**System Name:** RigRun -- Classification-Aware AI Chat Application
**Version:** 0.4.0-remediated
**Date:** 2026-04-04
**Author:** Thornveil LLC

---

## Status Legend

| Status | Description |
|--------|-------------|
| COMPLETED | Remediation fully implemented and verified |
| IN PROGRESS | Work underway, expected completion date set |
| PLANNED | Scheduled but not yet started |
| ACCEPTED RISK | Risk accepted by authorizing official with justification |

---

## COMPLETED Remediation Items

These items have been fully remediated and verified. They are retained for audit trail purposes.

### P-001: MFA Disabled by Default (CRITICAL)

| Field | Value |
|-------|-------|
| **NIST Control** | IA-2(1) |
| **Severity** | CRITICAL |
| **Status** | COMPLETED |
| **Date Identified** | 2026-02-20 |
| **Date Remediated** | 2026-02-21 |
| **Description** | MFA was disabled by default (`MFAEnabled: false`, `MFARequired: false`), violating IL5 requirements for mandatory multi-factor authentication. |
| **Remediation** | Changed defaults to `MFAEnabled: true`, `MFARequired: true`. Added `DeploymentProfile` system (development/production/il5). IL5 profile rejects `MFAEnabled: false` at startup via `ValidateSecurityProfile()`. |
| **Evidence** | `internal/config/config.go` (defaults), `internal/auth/config.go` (`EnableMFA: true`), `internal/config/config_test.go` (14 tests including 7 sub-tests for deployment profiles). All 2,463+ Go tests pass. |
| **Verification** | `go test -race ./internal/config/...` -- 14 config tests pass |

### P-002: Classification Routing Bypass (CRITICAL)

| Field | Value |
|-------|-------|
| **NIST Control** | AC-4 |
| **Severity** | CRITICAL |
| **Status** | COMPLETED |
| **Date Identified** | 2026-02-20 |
| **Date Remediated** | 2026-02-21 |
| **Description** | `Classification` field was a bare `string` type with no validation, allowing bypass via malformed input (e.g., sending "INVALID_LEVEL" would not be rejected). |
| **Remediation** | Defined `ClassificationLevel` typed enum in `routing_handlers.go` with canonical values (UNCLASSIFIED, CUI, FOUO, SECRET, TOP_SECRET). Added `IsValidClassification()` validation function. Invalid levels return HTTP 400 Bad Request. |
| **Evidence** | `internal/server/routingapi/service.go` (typed enum + validation), 16 classification tests pass. Re-pointed 2026-08-24 (P0-41) from the deleted internal/server/routing_handlers.go and verified by reading: `ClassificationLevel` at line 130, `ValidClassificationLevels` at 141-147, `IsValidClassification()` at 150. |
| **Verification** | Send `"classification": "INVALID"` to `/v1/routing/decide` -- returns 400 |

### P-003: Audit Log Tamper Detection (CRITICAL)

| Field | Value |
|-------|-------|
| **NIST Control** | AU-9 |
| **Severity** | CRITICAL |
| **Status** | REOPENED 2026-08-24 — PARTIAL. Closed 2026-02-21 on a remediation that does not cover the security audit log. |
| **Date Identified** | 2026-02-20 |
| **Date Remediated** | 2026-02-21 (partial — see Residual Risk) |
| **Description** | Audit logs were plain text with no hash chain or sequence numbers. An attacker with file access could modify, delete, or insert log entries undetected. |
| **Remediation** | 2026-02-21: added HMAC-SHA256 chain integrity to `AuthAuditLogger` (`seqNo`, `prevHash`, `HMAC(prevHash + currentEntry, key)`) plus a `VerifyAuditChain()` function. 2026-08-23: added chain-linked signing to the security audit log itself — a record's ` \| CHAIN=<hex>` suffix is both its content signature and its chain `EventHash`, so `VerifyChainAgainstLog` can re-derive the chain from `~/.rigrun/audit.log` alone. 2026-08-25 (P0-58): **deletion is now actually detected, and actually checked.** `VerifyChainAgainstLog` had ONE non-test caller and it was not `rigrun audit verify-integrity` -- that command ran only `VerifyLogIntegrity` (which walks `audit_chain.json` against itself and never opens the log) and `VerifyLogLineSignatures` (which verifies lines that are present and cannot speak for one that is not), so it printed `[PASS]` and exited 0 over an audit.log truncated to zero bytes. It now calls `VerifyChainAgainstLog`; that function no longer returns clean when the log holds no chain-linked records; `AuditLogger.VerifyIntegrity` no longer short-circuits on a zero-byte file; and a new `accountForDeletedRecords` requires every chain entry marked `hash_scheme: line-hmac-v1` to still have a record on disk (active log or a rotated archive beside it) whose bytes HMAC to its `EventHash`, counting OCCURRENCES so that deleting one of two byte-identical records is still a finding. |
| **Evidence** | `internal/security/auditprotect.go` (`VerifyChainAgainstLog`, `VerifyLogLineSignatures`), `internal/security/audit_coverage.go` (coverage reporting), `internal/security/audit_writeguard.go` (P0-35 prevention), tests in `internal/security/audit_linesig_test.go`, `audit_record_test.go`, `audit_coverage_test.go`, `audit_writeguard_test.go`. P0-58: `internal/security/audit_deletion_test.go` (deleting a unique record, one of a byte-identical duplicate pair, the first record, and truncation to zero bytes all fail; rotation and legacy-only installs do not false-alarm; a forged archive record cannot cover a deletion) and `internal/cli/audit_deletion_exit_test.go` (the COMMAND fails and exits non-zero, which is the part that was missing). Legacy: `internal/auth/audit_events.go` + its 16 tests. |
| **Verification** | `go test ./internal/security/...` |
| **Residual Risk (open)** | Six items, verified 2026-08-24 and 2026-08-25. (The count read "three" while five were listed, and item (6) -- undetectable deletion -- was absent entirely while three shipped documents claimed deletion was detected.) **(1) Not retroactive.** Chain-linked signing began 2026-08-23. On the reference install the log holds 31,627 records: 6 `CHAIN=`, 183 legacy `SIG=`, **31,438 (99.4%) with no integrity marker at all**. Those records are permanently unverifiable and were deliberately not back-signed, because signing them under a present-day key would manufacture the appearance of integrity. **(2) The 2026-02-21 remediation was cited against the wrong subsystem.** `AuthAuditLogger`'s only construction site in the product (`cmd/serve/main.go:566`) passes `log.Default()`, so its entries go to stderr and not to any file; that constructor generates a random HMAC key per process start; and `VerifyAuditChain()` has zero non-test callers. "Validates entire log file" was not true of it. **(3) Three contaminated records.** Lines 31460-31462 verify under an HMAC key published in this repository (P0-35). They are reported as `UNTRUSTED` and excluded from the verified count rather than removed, because the log is append-only. **(4) The coverage figure above measured one file out of thirteen (added 2026-08-24, P0-42).** **Surface: the Go-server audit corpus.** Measured 2026-08-24 against read-only copies of the reference profile: 13 files (1 active log + 12 rotated archives), 1,685,379 records, of which 6 are chain-linked and 235 carry the legacy `SIG=` -- **0.014% marked, 99.986% unmarked**. The active log alone is 31,643 records at 0.6% marked, and is only **1.9% of the corpus**, so the previously published 99.4% figure described one fiftieth of the audit records on disk. Eleven of the twelve archives carry zero markers; all 36 marked archive records are in audit_20260816_231309.log. See `internal/security/audit_coverage.go` -- `MeasureAuditCorpus`. **This number covers the Go server only.** The Flutter mobile app maintains a separate audit log with its own integrity implementation, which is NOT measured here and is NOT covered by any figure in this document (P0-42). **(5) The AuthAuditLogger defect in (2) is now fixed (P0-41).** That subsystem was REMOVED rather than repaired: its 12 unreachable call sites, its duplicate event vocabulary (four constants collided exactly with strings `internal/security` already writes), its per-process random key and its uncalled `VerifyAuditChain` are gone. What remains is a thin adapter carrying the only two live events -- API key create and revoke -- into the one chained audit log, and it fails closed rather than falling back to stderr. `cmd/serve/main.go` now passes the process audit logger and treats a failure as fatal. Evidence: `internal/auth/audit_events.go`, `internal/auth/audit_events_test.go` -- `TestAuthAuditEventReachesTheAuditLogFile`, `TestNewAuthAuditLoggerFailsClosedOnNilSink`, `TestAPIKeyLifecycleIsAudited`. **(6) DELETION DETECTION IS BOUNDED, AND UNTIL 2026-08-25 IT DID NOT EXIST AT ALL.** Reproduced that day on a scratch profile: deleting a unique record, deleting either half of a duplicated pair, deleting the first record, and truncating audit.log to ZERO BYTES each produced `[PASS] Audit chain intact (HMAC-linked + witness) and line signatures valid` and exit 0, with `audit_chain.json` and `audit_witness.txt` untouched beside the erased file. Modification was caught correctly throughout -- so editing a record was reported and erasing it was not, which is backwards: deletion is the cheaper attack and it removes the evidence rather than replacing it. Three shipped documents claimed otherwise (`README.md` AU-9, `docs/compliance/CAPABILITY-SHEET.md`, `docs/compliance/CLAIMS-EVIDENCE.md`) and this row cited `VerifyChainAgainstLog` -- the function that returned clean on an empty file and that the verify command never called. Fixed as described in Remediation. **What is now covered:** every record whose chain entry carries `hash_scheme: line-hmac-v1`, which is every record written by this build forward. Its deletion is a CRITICAL finding naming the chain index and timestamp, and the command exits non-zero. **What is NOT covered, and cannot be:** records that never entered the chain -- legacy `SIG=` records and unsigned records. Nothing independent of the log ever recorded that they existed, so nothing can notice they are gone. On the reference profile that is the whole file: measured 2026-08-25 against a read-only copy, all 287 chain entries predate re-derivable EventHashes, so `verify-integrity` reports `ADVISORY: 287 chain entr(ies) predate re-derivable EventHashes, so the deletion of their records cannot be detected; 0 entr(ies) can`. **The install that exists today has zero deletion coverage**, and gains it only for records written after the live writers are rebuilt -- the same not-retroactive constraint as item (1), and for the same reason: back-filling the marker under today's key would manufacture the appearance of an attestation that was never made. The accounting looks in the active log, in rotated siblings (`audit_<stamp>.log`), and in `<dir>/archive/` where `rigrun audit archive` moves them, so neither rotation nor archival false-alarms -- verified by `TestRotatedRecordsAreNotMistakenForDeletedOnes` and `TestArchivedRecordsAreNotMistakenForDeletedOnes`. A further bounded gap remains: if an operator deletes an archived file out of band, its chain entries will read as missing, because the chain does not rotate or prune with the log (see the scalability note in `auditprotect.go`). That is the right direction to be wrong in -- it over-reports rather than under-reports -- but it is a false alarm and it is why the finding names the chain index and timestamp rather than just a count. |

### P-004: Kill Switch Not Automated (CRITICAL)

| Field | Value |
|-------|-------|
| **NIST Control** | IR-4 |
| **Severity** | CRITICAL |
| **Status** | COMPLETED |
| **Date Identified** | 2026-02-20 |
| **Date Remediated** | 2026-02-21 |
| **Description** | `IncidentManager` tracked incidents but CRITICAL incidents did not trigger automatic response. Manual intervention was required for all severity levels. |
| **Remediation** | Added `IncidentAutoResponse` config with `evaluateAutoResponse()`. CRITICAL incidents: force-terminate sessions + transition to read-only. 3+ CRITICAL in 5min: full service shutdown via `ShutdownChan()`. HIGH incidents: configurable session termination. HMAC-signed webhook notifications for external SIEM integration. |
| **Evidence** | `internal/security/incident.go` (auto-response), `internal/security/incident_test.go` (12 tests: CRITICAL->read-only, threshold->shutdown, webhook HMAC, concurrent reporting). |
| **Verification** | `go test -race ./internal/security/...` -- all security tests pass |

### P-005: Certificate Pinning Empty (CRITICAL)

| Field | Value |
|-------|-------|
| **NIST Control** | SC-13 |
| **Severity** | CRITICAL |
| **Status** | COMPLETED |
| **Date Identified** | 2026-02-20 |
| **Date Remediated** | 2026-02-21 |
| **Description** | `PINNED_FINGERPRINTS` was an empty Set in production Electron build. Backend connections fell back to CA-only validation, vulnerable to MITM with a rogue CA certificate. |
| **Remediation** | Implemented `loadPinnedFingerprints()` that reads `RIGRUN_CERT_PINS` env var (comma-separated SHA-256 fingerprints). Production mode blocks all remote connections when no pins configured. Development mode allows localhost without pinning. Multiple fingerprints support certificate rotation. |
| **Evidence** | `electron/main/cert-pinning.ts` (full implementation). Both `tsc --noEmit` checks pass clean. |
| **Verification** | Set `RIGRUN_CERT_PINS` env var with wrong fingerprint -- connection rejected |

### P-006: IndexedDB Encryption Not Enforced (CRITICAL)

| Field | Value |
|-------|-------|
| **NIST Control** | SC-28 (Protection of Information at Rest) |
| **Severity** | CRITICAL |
| **Status** | COMPLETED |
| **Date Identified** | 2026-02-20 |
| **Date Remediated** | 2026-02-21 |
| **Description** | Encryption key was generated and stored in OS keychain, but IndexedDB writes were not enforced through the encryption layer. CUI conversation content was stored in plaintext. |
| **Remediation** | Wrapped all IndexedDB operations through `EncryptedStorage` layer with `maybeEncrypt()`/`maybeDecrypt()`. Added `bootStorage()` orchestration that refuses to open DB without encryption key. Created v002 data migration to encrypt existing plaintext records. `encryptionRequired` flag prevents plaintext fallback. |
| **Evidence** | `packages/storage/src/database.ts` (enforced encryption), `packages/storage/src/migrations/v002_encrypt_existing.ts` (data migration). Both `tsc --noEmit` checks pass. |
| **Verification** | Startup refuses DB access without encryption key available |

### P-007: Code Signing Not Configured (HIGH)

| Field | Value |
|-------|-------|
| **NIST Control** | SI-7 |
| **Severity** | HIGH |
| **Status** | REOPENED 2026-08-25 (P0-60) -- closed 2026-02-21 on a configuration change that does not produce a signed artifact. |
| **Date Identified** | 2026-02-20 |
| **Date Remediated** | Not remediated. The 2026-02-21 entry is withdrawn (see Correction). |
| **Description** | electron-builder.yml had no signing configuration for Windows or macOS builds. Nothing signs release artifacts, so a user cannot distinguish a genuine RigRun installer from a modified one, and Windows SmartScreen warns on every install. |
| **Remediation** | **Owed, and it is not a documentation task.** It requires an actual code-signing certificate (FINISH.md P5-16). Until one exists, the honest statement is that builds are unsigned: `.github/workflows/release.yml` states that absent `CSC_LINK` the workflow produces unsigned artifacts, and that is the path every build has taken. |
| **Correction (2026-08-25)** | The closed-out remediation read: "Added Windows Authenticode signing config (EV cert via env vars RIGRUN_WIN_CERT_FILE, RIGRUN_WIN_CERT_PASSWORD)". Two things were wrong. (1) **Those environment variables do not exist.** They appear nowhere in the tree except in that sentence; electron-builder reads `CSC_LINK` and `CSC_KEY_PASSWORD`. (2) **Configuration is not signing.** What electron-builder.yml actually carries is `win.signtoolOptions.signingHashAlgorithms: [sha256]`, which selects a digest IF signing happens and does not cause it. The Verification field read "electron-builder.yml validated syntactically" -- a YAML syntax check closing a code-signing item. This row is the upstream source of the false "Signed Windows installer / LIVE" claim in docs/CLAIMS-EVIDENCE.md and of the COMPLIANT grade on STIG APSC-DV-000650; both are corrected, and the shared root cause is analysed in docs/CLAIMS-EVIDENCE.md under "How an unverified claim reached a LIVE grade". |
| **Evidence** | electron-builder.yml carries a `signtoolOptions` block and no certificate. There is no .pfx or .p12 in the repository. |
| **Verification** | Run `Get-AuthenticodeSignature` against any built artifact. Measured 2026-08-25 on rigrun-desktop/release/RigRun-0.2.0-win-x64.exe (170,320,504 bytes): `Status: NotSigned`, `SignatureType: None`. The same result on the bundled rigrun-server.exe and on every other .exe in the tree. This row may be closed when that command prints `Valid`. |

### P-008: npm Vulnerabilities (HIGH)

| Field | Value |
|-------|-------|
| **NIST Control** | RA-5 |
| **Severity** | HIGH |
| **Status** | REOPENED 2026-08-25 (P0-64) -- TRIAGED. The advisory count is not zero and will not be; what changed is that every critical and high is now classified by reachability instead of counted. |
| **Date Identified** | 2026-02-20 |
| **Date Remediated** | Not closed. Triaged 2026-08-25; one item needs an owner decision (see Reachable finding). |
| **Description** | `npm audit` in `rigrun-desktop/` reports **57 vulnerabilities: 4 critical, 38 high, 13 moderate, 2 low** (measured 2026-08-25 from the tracked lockfile). The 2026-02-21 closure recorded "ran npm audit fix" against "reduced vulnerability count" -- a remediation with no number and a verification with no threshold, which is unfalsifiable and was therefore never going to catch this. |
| **The four criticals, and why none is reachable from shipped code** | Established by `npm ls`, which prints the actual dependency path. **`vitest` 4.0.x** (Vitest UI server can read and execute arbitrary files) -- a devDependency; the UI server is a test-run feature and is not in any packaged artifact. **`concurrently` 9.2.1 and its `shell-quote`** -- a devDependency used only by the `dev` npm script to run Next and Electron side by side. **`tar` 7.5.9** (hardlink and symlink path traversal) -- reached only via `electron-builder -> app-builder-lib`, a build-time packaging tool. All four are dev or build tooling. None is imported by renderer, preload or main-process code, and none is present in the packaged app. That is a statement about who can attack whom: exploiting any of these requires already being able to feed input to this repository's build or test run, which is a supply-chain position, not a position a RigRun user is in. |
| **On the four this item was originally raised against** | The finding named "electron itself, axios SSRF, form-data CRLF, shell-quote". Re-measured, only shell-quote is still graded critical; the advisory database moved between the finding and this triage, which is normal and is why a bare count is a poor control. `axios` and `form-data` arrive only through `wait-on`, a devDependency. `electron` is a devDependency by convention but IS the shipped runtime, so it was checked properly rather than dismissed: of its advisories the two named exploit paths, `app.moveToApplicationsFolder` and `executeJavaScript`, are **never called anywhere in this repository**, and the fix (40.10.6) is not semver-major. It was not applied here, and the reason is recorded below. |
| **Reachable finding -- needs a decision** | **`xlsx` 0.18.5 is a production dependency, is reachable from user data, and has no fix on npm.** `apps/desktop/src/features/chat/components/content-panel-file.tsx` calls `XLSX.read(buffer, {type: 'array'})` on the bytes of a spreadsheet the user opens in the content panel. Its two advisories are prototype pollution and ReDoS, and both occur during that parse; the `DOMPurify.sanitize()` on the next line guards the rendered HTML against XSS and does nothing for either. npm reports "No fix available" because the registry copy of SheetJS is frozen at 0.18.5 -- the versions that fix these (0.19.3 and 0.20.2) are published only from the vendor's own CDN, which was confirmed reachable (HTTP 200) on 2026-08-25. That fix is **not** applied unilaterally because it changes a production dependency from a registry package to a URL tarball, which alters the supply-chain posture of a security product, makes `npm ci` depend on a non-npm host, and -- the part that decides it -- removes the package from `npm audit` visibility entirely. Making a known vulnerability invisible to the scanner is the wrong shape of fix for a repository whose current defect is claims that look verified and are not. Owner decision: accept, vendor from the CDN, or drop the spreadsheet preview. |
| **Why no blanket upgrade** | `npm audit fix --force` on this lockfile is a known hazard here: Wave 23B measured that regenerating it produces 543 version changes against 1 carried forward. A targeted `electron@40.10.6` bump was tried and measured on 2026-08-25 and then reverted -- it produced 4 version changes (electron, @electron/get 2.0.3 to 5.1.0, undici 7.22.0 to 7.29.0, and an fs-extra **downgrade** 8.1.0 to 7.0.1) but **added 35 packages**, including new build-chain dependencies (`electron-winstaller`, `postject`, `@electron/windows-sign`, `electron-builder-squirrel-windows`). Adding 35 packages of new build-tool surface to fix advisories in build tooling is not a security improvement, and it is not a change to make inside a documentation wave. The lockfile is unchanged by this triage. |
| **Evidence** | Reachability was established by reading call sites, not by trusting the dependency tree: `grep` for `moveToApplicationsFolder` and `executeJavaScript` across all four source roots (`electron/`, `src/`, `apps/`, `packages/`) returns nothing; `xlsx` is imported at `apps/desktop/src/features/chat/components/content-panel-file.tsx`. Note that `rigrun-desktop` has **two** source roots and only the 240-file `apps/desktop/src/` tree uses `xlsx` -- a search of `src/` alone finds no importer and would have wrongly cleared it. |
| **Verification** | `cd rigrun-desktop && npm audit` for the counts; `npm ls tar`, `npm ls shell-quote`, `npm ls axios`, `npm ls form-data` for the paths that make the dev-only classification checkable rather than assertable. |

### P-009: Error Telemetry Missing (HIGH)

| Field | Value |
|-------|-------|
| **NIST Control** | SI-11 (Error Handling) |
| **Severity** | HIGH |
| **Status** | COMPLETED |
| **Date Identified** | 2026-02-20 |
| **Date Remediated** | 2026-02-21 |
| **Description** | Frontend ErrorBoundary caught crashes but had no backend endpoint to report them. Crash data was lost. |
| **Remediation** | Added `POST /v1/telemetry/error` endpoint in Go backend. Receives crash reports (message, stack trace, component stack, URL, severity), stores locally with server-side metadata (user ID, timestamp, remote address). Capped at 1000 entries to prevent memory exhaustion. |
| **Evidence** | `internal/server/metrics_handlers.go` (handler), `internal/server/server.go` (route registration). Re-pointed 2026-08-24 (P0-41) from the deleted internal/server/telemetry_handlers.go and verified by reading: `TelemetryErrorRequest` at line 21 and `handleTelemetryError` at line 95 serve `POST /v1/telemetry/error`, which is the handler this row claims. `go build ./...` passes clean. |
| **Verification** | `POST /v1/telemetry/error` with `{"message": "test"}` -- returns `{"received": true}` |

### P-010: Dual License for Defense Procurement (HIGH)

| Field | Value |
|-------|-------|
| **NIST Control** | N/A (Contractual) |
| **Severity** | HIGH |
| **Status** | COMPLETED |
| **Date Identified** | 2026-02-20 |
| **Date Remediated** | 2026-02-21 |
| **Description** | Outbound licence is GNU AGPL-3.0-or-later, applied uniformly across the repository (one licence, no dual-licensing offering). |
| **Remediation** | Converted to AGPL-3.0-or-later 2026-08-24 (FINISH.md P5-1). `LICENSE` carries the verbatim AGPL text; every source file carries `SPDX-License-Identifier: AGPL-3.0-or-later`; enforced by `.github/scripts/check-licence.mjs` in CI. |
| **Evidence** | `LICENSE` (verbatim AGPL-3.0), `NOTICE`, `CLA.md`, `.github/scripts/check-licence.mjs` (CI gate) |

### P-010a: Tool Executor AllowAll Callback (HIGH) -- 50-Persona Review DH-3

| Field | Value |
|-------|-------|
| **NIST Control** | AC-6 (Least Privilege) |
| **Severity** | HIGH |
| **Status** | REMEDIATED |
| **Date Identified** | 2026-04-04 |
| **Date Remediated** | 2026-04-04 |
| **Description** | `AllowAllCallback()` was set in `server.go` NewServer(), bypassing risk-level checks on tool execution. High-risk and critical-risk tools (file writes, shell commands) executed without permission gating. |
| **Remediation** | Changed to `ConfirmHighRiskCallback()` which denies tools with RiskLevel >= RiskHigh. Low-risk (read-only) tools still auto-approved for API use. |
| **Evidence** | `internal/server/server.go` line 331, `internal/tools/executor.go` (ConfirmHighRiskCallback definition) |

### P-010b: Refresh Token TTL 7 Days (HIGH) -- 50-Persona Review DH-5

| Field | Value |
|-------|-------|
| **NIST Control** | AC-12, IA-11 |
| **Severity** | HIGH |
| **Status** | REMEDIATED |
| **Date Identified** | 2026-04-04 |
| **Date Remediated** | 2026-04-04 |
| **Description** | Refresh token TTL was set to 7 days across 3 locations (config default, JWT default, main.go). IL5 requires shorter session windows to limit token theft exposure. |
| **Remediation** | Reduced RefreshTokenTTL and RefreshTokenMaxAge from `7 * 24 * time.Hour` to `24 * time.Hour` in `cmd/serve/main.go`, `internal/auth/jwt.go`, and `internal/auth/config.go`. |
| **Evidence** | All 3 files updated; `oauth_test.go` already used 24h. |

### P-010c: MFA Default Not Required (HIGH) -- 50-Persona Review EH-1

| Field | Value |
|-------|-------|
| **NIST Control** | IA-2(1) |
| **Severity** | HIGH |
| **Status** | REMEDIATED |
| **Date Identified** | 2026-04-04 |
| **Date Remediated** | 2026-04-04 |
| **Description** | `DefaultMFAConfig()` returned `Required: false`. While `WithMFAEnabled()` overrode this, any code path using `DefaultMFAConfig()` directly (e.g., `GetMFAConfig()` fallback) would not enforce MFA. |
| **Remediation** | Changed `Required: false` to `Required: true` in `DefaultMFAConfig()`. Updated corresponding test assertion. |
| **Evidence** | `internal/security/auth.go` line 115, `internal/security/auth_extended_test.go` |

### P-010d: Shell Injection in Sandbox File Write (CRITICAL) -- 50-Persona Review H-6

| Field | Value |
|-------|-------|
| **NIST Control** | SI-10 (Information Input Validation) |
| **Severity** | CRITICAL |
| **Status** | REMEDIATED |
| **Date Identified** | 2026-04-04 |
| **Date Remediated** | 2026-04-04 |
| **Description** | `writeFileToContainer()` in `internal/sandbox/manager.go` (path corrected 2026-08-24, P0-41: the `internal/` prefix was missing, so the citation did not resolve; the function is real, at line 462) passed the multipart filename into a shell command (`sh -c "cat > '$path'"`) with only single-quote escaping. Filenames containing backticks, `$()`, or newlines could inject arbitrary shell commands inside the container. |
| **Remediation** | Applied `filepath.Base()` to extract filename, then stripped all characters except `[a-zA-Z0-9._-]` via `strings.Map()`. Empty/invalid filenames rejected. Defense-in-depth single-quote escaping retained. |
| **Evidence** | `internal/sandbox/manager.go` writeFileToContainer function |

### P-010e: Path Traversal in Sandbox Download (CRITICAL) -- 50-Persona Review H-5

| Field | Value |
|-------|-------|
| **NIST Control** | AC-4 (Information Flow Enforcement) |
| **Severity** | CRITICAL |
| **Status** | REMEDIATED |
| **Date Identified** | 2026-04-04 |
| **Date Remediated** | 2026-04-04 |
| **Description** | `handleSandboxDownloadFile()` checked for `..` and `/` but did not block URL-encoded traversal sequences (`%2e%2e%2f`). Also lacked `filepath.Clean()` + prefix verification to catch edge cases. |
| **Remediation** | Added percent-encoding rejection, `filepath.Clean()` normalization, and `strings.HasPrefix()` check to verify resolved path stays within sandbox workspace root. |
| **Evidence** | `internal/server/sandboxapi/service.go` handleSandboxDownloadFile |

### P-010f: Stream Buffer Cleanup Goroutine Leak (HIGH) -- 50-Persona Review H-31

| Field | Value |
|-------|-------|
| **NIST Control** | SI-17 (Fail-Safe Procedures) |
| **Severity** | HIGH |
| **Status** | REMEDIATED |
| **Date Identified** | 2026-04-04 |
| **Date Remediated** | 2026-04-04 |
| **Description** | `bufCleanupCancel` was created with `context.WithCancel()` but immediately discarded with `_ = bufCleanupCancel`. The cleanup goroutine would run indefinitely after server shutdown, leaking memory. |
| **Remediation** | Stored `bufCleanupCancel` in new `Server.streamBufferCancel` field. Added cancel call at the start of `Shutdown()`. |
| **Evidence** | `internal/server/server.go` Start() and Shutdown() methods |

### P-010g: HTTP Body Not Reset on Retry (HIGH) -- 50-Persona Review H-27

| Field | Value |
|-------|-------|
| **NIST Control** | SC-8 (Transmission Confidentiality and Integrity) |
| **Severity** | HIGH |
| **Status** | REMEDIATED |
| **Date Identified** | 2026-04-04 |
| **Date Remediated** | 2026-04-04 |
| **Description** | In `llamacpp_client.go` `doJSON()`, `bytes.NewReader(body)` was created before the retry loop. After the first attempt consumed the reader, subsequent retries would send an empty body, causing silent failures. |
| **Remediation** | Moved `http.NewRequestWithContext()` and `bytes.NewReader()` inside the retry loop so each attempt gets a fresh reader. |
| **Evidence** | `internal/backend/llamacpp_client.go` doJSON function |

### P-010h: TOCTOU Race in Task Queue (HIGH) -- 50-Persona Review H-28

| Field | Value |
|-------|-------|
| **NIST Control** | SC-4 (Information in Shared System Resources) |
| **Severity** | HIGH |
| **Status** | REMEDIATED |
| **Date Identified** | 2026-04-04 |
| **Date Remediated** | 2026-04-04 |
| **Description** | A task could be cancelled between `Queued()` returning it and `executeTask()` running. The runner would still mark it running and execute it despite the cancel. |
| **Remediation** | Added `task.GetStatus() == TaskStatusCanceled` check at the top of `executeTask()` before `MarkRunning()`. |
| **Evidence** | **DEAD -- subsystem removed.** Marked 2026-08-24 (P0-41). The cited internal/tasks/runner.go does not exist, there is no internal/tasks/ package at all, and no function named `executeTask` survives anywhere in the module. Searched and found no successor, so this is NOT re-pointed: the remediation described above was real when written, but the code it was applied to has since been deleted and there is nothing left to cite. The item is retained for the audit trail with its evidence explicitly marked dead rather than silently pointed at a plausible substitute. |

### P-010i: Duplicate AC-4 Enforcement Logic (MEDIUM) -- 50-Persona Review AH-11

| Field | Value |
|-------|-------|
| **NIST Control** | AC-4 |
| **Severity** | MEDIUM |
| **Status** | REMEDIATED |
| **Date Identified** | 2026-04-04 |
| **Date Remediated** | 2026-04-04 |
| **Description** | `routeRequest()` had an inline `classification >= security.ClassificationCUI` check that duplicated the logic in `ClassificationEnforcer.EnforceRouting()`. This created divergence risk where one path could be updated without the other. |
| **Remediation** | Replaced the inline check with a call to `security.NewClassificationEnforcer().EnforceRouting()`, consolidating all AC-4 routing enforcement through the single canonical enforcer. |
| **Evidence** | `internal/server/server.go` routeRequest function |

---

## IN PROGRESS Remediation Items

### P-011: Frontend Unit Test Coverage (MEDIUM)

| Field | Value |
|-------|-------|
| **NIST Control** | SA-11 (Developer Testing) |
| **Severity** | MEDIUM |
| **Status** | IN PROGRESS |
| **Target Date** | 2026-Q2 |
| **Description** | Frontend test coverage is approximately 2%. Vitest configuration and priority unit tests being created. |
| **Remediation Plan** | Create `vitest.config.ts`, write tests for `conversationStore.ts`, `useStreamingChat.ts`, `classification-guard.ts`, `store-registry.ts`. Target: 30% coverage minimum. |
| **Responsible** | Development team |

### P-012: Go Pricing Package Tests (MEDIUM)

| Field | Value |
|-------|-------|
| **NIST Control** | SA-11 |
| **Severity** | MEDIUM |
| **Status** | IN PROGRESS |
| **Target Date** | 2026-Q2 |
| **Description** | `internal/pricing/` package has no dedicated tests. Cost calculations and pricing table logic untested. |
| **Remediation Plan** | Create `pricing_test.go` with tests for DefaultPricingTable, cost calculations, edge cases. |
| **Responsible** | Development team |

### P-013: CI/CD Pipeline (MEDIUM)

| Field | Value |
|-------|-------|
| **NIST Control** | CM-3 (Configuration Change Control), SA-11 |
| **Severity** | MEDIUM |
| **Status** | IN PROGRESS |
| **Target Date** | 2026-Q2 |
| **Description** | No automated CI/CD pipeline. Tests and builds run manually. |
| **Remediation Plan** | Create `.github/workflows/ci.yml` with: install, lint, typecheck, unit test, build, e2e test. Go backend: `go test -race ./...` + `go vet ./...`. Branch protection rules. |
| **Responsible** | Development team |

### P-014: Production Deployment Artifacts (MEDIUM)

| Field | Value |
|-------|-------|
| **NIST Control** | CM-2 (Baseline Configuration) |
| **Severity** | MEDIUM |
| **Status** | IN PROGRESS |
| **Target Date** | 2026-Q2 |
| **Description** | No production Dockerfile or systemd unit file for Linux deployments. |
| **Remediation Plan** | Create multi-stage `Dockerfile.production` (build + distroless runtime). Create `systemd/rigrun.service` with restart policy, logging, capability restrictions, non-root user. |
| **Responsible** | Development team |

---

## PLANNED Remediation Items

### P-015: Build Reproducibility (LOW)

| Field | Value |
|-------|-------|
| **NIST Control** | SA-10 (Developer Configuration Management) |
| **Severity** | LOW |
| **Status** | PLANNED |
| **Target Date** | 2026-Q2 |
| **Description** | Build process is not fully reproducible. Go modules with `go.sum` provide dependency integrity, but hermetic builds not yet implemented. |
| **Remediation Plan** | Implement reproducible build pipeline using Nix or Docker-based hermetic builds. |

### P-016: FIPS 140-2 Formal Validation (LOW)

| Field | Value |
|-------|-------|
| **NIST Control** | SC-13, IA-7 |
| **Severity** | LOW |
| **Status** | PLANNED |
| **Target Date** | 2026-Q3 |
| **Description** | Go's BoringCrypto holds FIPS 140-2 certificate #4407 -- held by Google, not by this project. RigRun can be BUILT against it (`GOEXPERIMENT=boringcrypto`, proven on every CI push by a lane that fails if the binary links no BoringCrypto symbols), but **no build this project ships is that build**: the desktop backend and every release binary are produced by a plain `go build`, and `go tool nm` finds zero `_Cfunc__goboringcrypto_` symbols in them. So there are two gaps, not one -- the module is not separately validated, AND the shipped artifact does not inherit the library validation either. Amended 2026-09-20 (P0-1773); the previous wording read "RigRun uses it correctly", which is true of the opt-in lane and not of anything a user receives. |
| **Remediation Plan** | If required by ATO: engage FIPS testing lab for module validation. Alternative: document BoringCrypto inheritance claim in SSP. |

### P-017: External Penetration Test (MEDIUM)

| Field | Value |
|-------|-------|
| **NIST Control** | CA-8 (Penetration Testing) |
| **Severity** | MEDIUM |
| **Status** | PLANNED |
| **Target Date** | 2026-Q2 |
| **Description** | No external penetration test has been conducted. Internal testing covers 1,061+ security test cases but external validation is required for ATO. |
| **Remediation Plan** | Engage third-party penetration testing firm. Scope: API endpoints, authentication flows, classification enforcement, tool execution sandbox. |

### P-018: SSP Formal Review (MEDIUM)

| Field | Value |
|-------|-------|
| **NIST Control** | PL-2 (Security Plans) |
| **Severity** | MEDIUM |
| **Status** | PLANNED |
| **Target Date** | 2026-Q2 |
| **Description** | SSP requires formal review by Information System Security Officer (ISSO) and signature by Authorizing Official (AO). |
| **Remediation Plan** | Submit SSP to designated ISSO for review. Address findings. Obtain AO signature. |

### P-019: ATO Package Submission (HIGH)

| Field | Value |
|-------|-------|
| **NIST Control** | CA-6 (Authorization) |
| **Severity** | HIGH |
| **Status** | PLANNED |
| **Target Date** | 2026-Q3 |
| **Description** | Authorization to Operate (ATO) has not been granted. Required for production deployment on DoD networks. |
| **Remediation Plan** | Compile ATO package: SSP (this document), POA&M (this document), STIG checklist (`docs/STIG_CHECKLIST.md`), FIPS validation evidence (`docs/FIPS_VALIDATION.md`), penetration test report, continuous monitoring plan. Submit to authorizing official. |

---

## Summary

| Status | Count | CRITICAL | HIGH | MEDIUM | LOW |
|--------|-------|----------|------|--------|-----|
| COMPLETED/REMEDIATED | 16 | 7 | 6 | 1 | 1 |
| IN PROGRESS | 6 | 1 | 1 | 4 | 0 |
| PLANNED | 6 | 0 | 2 | 3 | 1 |
| **Total** | **28** | **8** | **9** | **8** | **2** |

Recounted 2026-08-25 (P0-60). Two rows in this file say REOPENED in their
Status and were still being counted as COMPLETED, which is the same defect as
grading an unsigned file LIVE -- a status nobody reconciled against the
tally. **P-003** (audit-log tamper detection, CRITICAL) has read "REOPENED
2026-08-24 -- PARTIAL" since that date and now counts as IN PROGRESS.
**P-007** (code signing, HIGH) was reopened today and now counts as PLANNED,
because closing it needs a certificate rather than work. **P-008** (npm
vulnerabilities, HIGH) was reopened today under P0-64 and counts as IN
PROGRESS: it was closed in 2026 on "reduced vulnerability count", and the
count today is 57 with 4 critical. Column sums are unchanged and still
reconcile: 16+6+6 = 28; CRITICAL 7+1 = 8; HIGH 6+1+2 = 9; MEDIUM 1+4+3 = 8;
LOW 1+0+1 = 2.

### Risk Posture

- **7 of 8 CRITICAL findings remediated.** The open one is P-003, audit-log tamper detection, PARTIAL since 2026-08-24: deletion coverage exists only for records written after the fix and is zero on the install that exists today. The previous line here read "All 8 CRITICAL findings remediated -- no open CRITICAL items" and was false from the moment P-003 reopened.
- **6 of 9 HIGH findings remediated.** The three open are the ATO (process, not technical), P-007 code signing (needs a certificate), and P-008 npm advisories (triaged 2026-08-25: 4 critical, all dev or build tooling, none reachable from shipped code; one production-reachable high, `xlsx`, needs an owner decision).
- **4 MEDIUM items in progress** -- target completion 2026-Q2
- **9 new findings from 50-persona review panel (2026-04-04)** -- all remediated same day
- **STIG compliance rate: 84.4%** (54 of 64 applicable rows COMPLIANT). Corrected again 2026-09-20 under P0-1773: `APSC-DV-000380` went COMPLIANT to PARTIAL, because P-016 below and that checklist row had asserted opposite things about FIPS validation for as long as both documents existed. Previously corrected 2026-08-25: this line read **97.5%** and reproduced from nothing -- the checklist's own count was 87.5% before today and 95.3% before 2026-08-24, so 97.5% did not match any figure the checklist ever carried. Do not quote it from here; the count and the arithmetic that produces it live in `docs/STIG_CHECKLIST.md`, which is the file to re-derive it from.

---

**Prepared By:** Thornveil LLC
**Date:** 2026-04-04
**Next Review:** 2026-05-04
**Classification:** UNCLASSIFIED (not CUI -- see the header note)
