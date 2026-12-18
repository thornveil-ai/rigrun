Design notes. Not an assessment.

# Claims → Evidence

_Every load-bearing capability claim RigRun makes, graded by how it was
verified and where the code lives. Grades: **LIVE** = exercised end-to-end
against a running build with the artifact noted; **CODE** = enforced in the
request path, verified by reading the registered route/handler chain;
**TRACKED** = implemented surface exists but not independently verified;
**CORRECTED** = a previous claim we found to be inflated and fixed._

_Last full verification pass: **2026-08-24 (P0-11)**, reconciling every
remaining claim in the tree against measured behaviour. Where this pass could
only read the code, it says so. Where it ran the thing, it quotes the output.
The prior pass was 2026-07-04, branch `fix/dumb-user-audit-sweep` (PR #46),
after a 15-finding adversarial review and burn-down. Counts below are measured,
not aspirational._

## Security & routing

| Claim | Grade | Evidence |
|---|---|---|
| CUI+ content never routes to cloud (AC-4); server-side classification a client header cannot downgrade | **LIVE** | `internal/router/router.go` (classification gate is the first routing check, `CLASSIFICATION_BLOCK` audit emit); `internal/server/server.go` `EnforceRouting` forces TierLocal; live audit entries observed during verification. **Reproduce:** `cd go-server && go test ./internal/router/ -run TestAC4_ -count=1` (run 2026-08-25: ok, 1.168s). |
| Runtime audit events enter an HMAC-chained tamper-evident log (AU-9) — **for records written on or after 2026-08-23** | **LIVE, scoped by date** | Fixed 2026-07-03: the protected logger was previously built but never installed (and the setter itself had a lazy-init bug). Now installed first in `cmd/serve/main.go`; proof: 6 failed logins on a clean instance → 6 entries in `audit_chain.json` + witness hashes. Regression + concurrency tests in `internal/security/audit_global_test.go`. **Scope — read this before quoting the claim:** chain-linked signing (`CHAIN=`, re-derivable from the log file alone) landed 2026-08-23. Records written before that date are not covered by it and never will be. Measured independently on the real profile 2026-08-24 (P0-11), **and this table previously stated only the first of these two numbers**. Active `~/.rigrun/audit.log`: 31,660 records, of which 6 carry `CHAIN=`, 215 carry the legacy `SIG=`, and 31,439 carry no integrity marker at all — **99.3% of the active file is unverifiable by any means**. Across the **full 13-file corpus** (active log + 12 rotated archives, the audit records actually on disk): **1,685,395 records, 6 chain-linked, 251 legacy-signed, 1,685,138 unmarked — 99.985% unverifiable.** The active log is **1.9%** of the corpus, so every coverage figure this project published before 2026-08-24 described one fiftieth of its own audit trail. All 251 legacy markers sit in just two files (215 active, 36 in `audit_20260816_231309.log`); eleven of the twelve archives carry zero. That is a benign cause (the feature is newer than the log) and a real limitation. No migration was performed: re-signing historical records under today's key would manufacture the appearance of integrity rather than the fact of it. `rigrun audit verify-integrity` prints both proportions (`internal/security/audit_coverage.go`), so neither number has to be taken on trust from this table. **Both limits found under P0-11 by running the command are now closed (P0-47, 2026-08-24):** (a) it reported the **active log only** — `MeasureAuditCorpus` was implemented and tested and had zero non-test callers, so no shipped command printed the corpus figure. It is now called, and the corpus number prints under its own heading **beside** the active-log number, not instead of it. (b) it **exited 0 when it failed** — it printed `[FAIL] Audit log integrity chain is BROKEN` with 253 invalid-chain entries and 3 CRITICAL forged-line findings and returned exit status 0. A broken chain now returns a `VerificationFailedError` and the process exits non-zero, in the human path and in `--json`. **Re-measured 2026-08-24 by running the fixed binary against a read-only copy of the real profile** (`HOME` redirected; the production log is never written by a test or an agent): active log 31,672 records / 6 chain-linked / 227 legacy `SIG=` / 31,439 unmarked (99.3% unverifiable); corpus 13 files, **1,685,408 records, 6 chain-linked, 263 legacy-signed, 1,685,139 unmarked — 99.984% unverifiable**; the active log is **1.9%** of the corpus. These differ slightly from the P0-11 figures above because the log is live and still growing — that is the point of it being a measurement rather than a constant. 270 findings printed; exit status **1**. This command may now be cited as an automated control. **Reproduce:** `rigrun audit verify-integrity` against a read-only copy of the profile; it prints both the active-log and corpus proportions and exits non-zero on a broken chain. |
| Three records in the production audit log are untrusted, and are reported as such (P0-35) | **LIVE** | Lines 31460-31462 of the real `~/.rigrun/audit.log` (`SERVER_STARTUP`, port 8899, 2026-08-23 01:55-02:01) verify under the audit HMAC key published in `internal/security/audit_linesig_test.go:20` — confirmed 2026-08-24 by recomputing HMAC-SHA256 over a read-only copy; no other record in the file does. They were written by an agent smoke-testing the live `cmd/serve` binary against the real profile. They are **not** edited or removed — the log is append-only. Instead `VerifyLogLineSignatures` and `MeasureAuditCoverage` classify any record verifying under a published key as `UNTRUSTED`, exclude it from the verified count, and fail the check. The classification keys on the record's own bytes, so it survives log rotation; line numbers would not. **Reproduce:** `cd go-server && go test ./internal/security/ -run TestAuditLineSignatures -count=1` for the classification logic; the three-record measurement itself is reproduced by running `rigrun audit verify-integrity` over a read-only copy of `~/.rigrun/audit.log`. |
| A development build cannot write the production audit log by accident (P0-35 prevention) | **LIVE** | `internal/security/audit_writeguard.go`. `NewAuditLogger` refuses a production audit path from a binary running out of a source checkout, or out of `go run`'s temp build directory, unless `RIGRUN_ALLOW_DEV_AUDIT_WRITE=1`; `NewAuditProtector` refuses a published HMAC key on a production path with **no** override. Both are FATAL in `cmd/serve`. Verified end-to-end 2026-08-24: `go run ./cmd/serve` against a production-classified home exits 1 and creates no file at all. The desktop dev launcher (`rigrun-desktop/electron/main/backend-process.ts`) sets the opt-in because dogfooding the product is the legitimate case; an agent running the binary from a shell does not inherit it. **Reproduce:** `cd go-server && go test ./internal/security/ -count=1` — the two tests that carry this claim are `TestDevelopmentRunCannotWriteProductionAuditLog` and `TestPublishedKeyCannotSignProductionLog` (run 2026-08-25: ok, 2.181s). |
| Audit-log content integrity — per-line signatures (AU-9) | **LIVE** | Every audit line carries an HMAC over its content (`\| SIG=<hex>`). `VerifyLogLineSignatures` + `audit verify` detect modification of any signed line and any line forged without the HMAC key; robust to rotation/retention/live-race (each line self-verifies). Test `internal/security/audit_linesig_test.go` proves content-tamper and key-less forgery are caught. Honest scope, two parts. **Which attacks:** this + the chain (ordering/linkage) cover modification and forgery. Deletion is covered separately and was NOT covered when this row first claimed it: "remains attested by the chain + witness" was written of a verifier that returned clean on an empty file and of a command that never ran it, and on 2026-08-25 deleting a unique record, deleting either half of a byte-identical pair, deleting the first record, and truncating the log to zero bytes each produced `[PASS]` and exit 0 with the chain and witness untouched beside it. It is now true, with a stated boundary: `accountForDeletedRecords` requires every chain entry marked `hash_scheme: line-hmac-v1` to still have a record on disk -- in the active log or a rotated archive -- whose bytes HMAC to its `EventHash`, counting occurrences so one of a duplicated pair cannot vouch for both, and refusing to count an archive record whose signature does not verify. A record with no chain entry (legacy `SIG=`, or unsigned) is outside that guarantee and always will be. Tests: `internal/security/audit_deletion_test.go`, `internal/cli/audit_deletion_exit_test.go`. **Which records:** only records that carry a marker — **221 of 31,660 on the active log (0.7%), and 257 of 1,685,395 across the whole corpus (0.015%)**, remeasured 2026-08-24. A per-line signature says nothing about a line that has none. (A prior count-based coverage heuristic was tried and removed 2026-07-05 — it detected neither and false-alarmed on rotation; this replaces it soundly.) **Reproduce:** `cd go-server && go test ./internal/security/ ./internal/cli/ -count=1` covers the line-signature, deletion-accounting and non-zero-exit tests named above. |
| Server refuses to start without the audit chain | **LIVE** | Missing/invalid `RIGRUN_AUDIT_HMAC_KEY` or failed logger construction is FATAL (`cmd/serve/main.go`); observed live. **Reproduce:** `cd go-server && RIGRUN_AUDIT_HMAC_KEY= go run ./cmd/serve` — exits non-zero and binds nothing. |
| Unauthenticated dev mode cannot be exposed beyond loopback by accident (AC-3 guardrail) | **LIVE** | `-no-auth` + non-loopback bind FATALs unless `RIGRUN_ALLOW_NOAUTH_NONLOCAL` is set; verified: `127.0.0.2` starts (real loopback), `0.0.0.0` refuses, override starts with warning. **Reproduce:** `cd go-server && go run ./cmd/serve -no-auth -addr 0.0.0.0:8787` FATALs; the same command with `-addr 127.0.0.2:8787` starts. |
| Docker sandbox network policy follows classification (bridge for UNCLASS, `--network none` for CUI) | **CODE** | `internal/sandbox/security.go`, applied in `manager.go`; routes registered via `sandboxapi` |
| Account lockout (AC-7), admin-scope RBAC — **and MFA, which this row used to claim and no longer does** | **CODE/LIVE for lockout and scope gating; MFA is NOT a capability** | Lockout exercised live (AUTH_LOCKOUT audit events during AU-9 verification); admin routes return 401 unauthenticated (observed live). **The MFA half of this row was wrong and is withdrawn (P0-1161, 2026-09-19).** It said "TOTP MFA (IA-2) — MFA routes in `authapi/service.go`", which is true of the ROUTES and says nothing about the feature; the README's own IA-2(1) row has read "not enforced" since the earlier correction, so this table and that one disagreed. **An account with MFA enabled cannot sign in from the desktop, and no account can have it enabled.** Measured end to end: (1) `cmd/serve/main.go` passes `nil` for `mfaService`, so enrol/confirm answer `503 MFA service is not configured on this server` — `NewMFAService` has exactly one occurrence in non-test Go source, its own definition; (2) the persistable user store is never populated with the accounts the desktop signs in as, so enrol would answer `401 User Not Found` even with the service constructed; (3) `ConfirmEnrollment` sets `MFAEnabled` on a `*PersistableUser` while `handleLogin` branches on `*auth.User.MFAEnabled` — a different type in a different store that **nothing in non-test source ever sets to true**; (4) `security.MFAStoreData` holds **one** `TOTPSecret` for the whole server, so a second user's enrolment replaces the first user's second factor, and afterwards the first user's account verifies against the second user's authenticator; (5) the desktop posts `{username, password}` only — `mfa_code` never goes on the wire — `LoginForm` clears the password from state before the code is typed, `useAuth.submitMFA` dispatches into a reducer with no caller so the Verify button is inert, and `MFARequiredResponse.mfa_token` is neither populated nor read. Items 3 and 4 are **schema**, not wiring. **The decision is therefore to declare, not to build**: half an MFA flow produces a login that looks protected and is not, which is worse than the honest 503. **Reproduce:** `cd go-server && go test ./internal/auth/ -run 'TestTheMFASecretIsGlobalSoASecondEnrolmentReplacesTheFirst\|TestNothingSetsTheLoginPathsMFAFlag\|TestNewLoginUsersNeverHaveMFAEnabled' -count=1 -v` — the first RUNS the shared-secret failure rather than describing it, and the second fails on the commit that sets the login flag without wiring the desktop first. Lockout and scope gating: `cd go-server && go test ./internal/auth/... -count=1`. |
| Incident kill switch: read-only mode + graceful shutdown at CRITICAL (IR-4) | **CODE** | `internal/security/incident.go` — atomic read-only flag, threshold trigger. Severity taxonomy is low/medium/high/critical (README previously showed a five-level table that did not exist in code — **CORRECTED** 2026-07-03) |
| FIPS-validated cryptography | **TRACKED, honestly scoped** | Algorithms are the FIPS family (AES-256-GCM, PBKDF2-600k). A BoringCrypto build lane exists (`GOEXPERIMENT=boringcrypto`) but is not the default build and no released binary to date was built with it. `RIGRUN_FIPS_MODE=true` correctly refuses to run on a non-Boring binary. Do not claim "FIPS validated" for default builds |
| Mobile TLS certificate pinning | **LIVE for RigRun backends; one named exemption** | **Do not state this as "pinning on all backend connections".** Under P3-12 the pin comparison was found to live in `HttpClient.badCertificateCallback`, which only fires *after* default chain validation has already failed — so a mis-issued certificate chaining to a trusted CA was never pin-checked, which is the attack pinning exists to stop. It now lives in `IOHttpClientAdapter.validateCertificate` (`lib/core/security/certificate_pinning.dart`, `buildPinnedAdapter`), which sees the leaf on every successful handshake. Three request paths that attached only the audit-logging interceptor to a bare `Dio()` — cloud inference, memory search, server config — now call `applyPinning`; verified 2026-08-24 at `services/inference/cloud_inference.dart:89` (plus a fail-closed `isPinned` guard at :99), `features/memory/providers/memory_search_provider.dart:199` and `features/settings/server_config.dart:58`. **A fourth was missed and is now fixed (P0-48, 2026-08-24):** `lib/core/router/inference_router.dart` constructed a bare `Dio` for `backendBaseUrl` and attached a bearer-JWT interceptor to it; it now takes a `CertificatePinningService`, calls `applyPinning` **before** the auth interceptor, and throws in release builds if the client is not pinned. Auditing the whole of `lib/` at the same time found two more: `services/api/api_client.dart` (`_dio = pinnedDio ?? Dio()` — the fallback was unpinned and also sends a bearer token) and its two reachable callers in `features/settings/backend_server_config.dart`, which never passed a pinned client and were probing a user-entered backend URL over default OS trust. Both fixed. **The class is now closed by enforcement, not by review:** `test/core/security/dio_pinning_lint_test.dart` enumerates every `Dio(` construction in `lib/` and fails unless each is pinned or carries a `PINNING-EXEMPT:` marker whose file is registered in a literal list inside the test, so a fifth cannot appear silently. **One exemption, and it is a real remaining gap:** `services/inference/ollama_inference.dart` — `serverUrl` is an endpoint the operator chose, RigRun pins are RigRun certificates, and this client can carry an operator-supplied bearer token, so a REMOTE Ollama server is protected by scheme enforcement and default chain validation only. Closing that needs an operator-supplied pin, which is a feature. So: true for RigRun backend connections, **false for a remote Ollama endpoint** — do not state it unqualified. Separately, shipped pins remain placeholders — real fingerprints are installed per-deployment, and release builds FATAL on placeholder pins. **Reproduce:** `cd rigrun_mobile && fvm.bat flutter test test/core/security/` (the pinning lint and adapter tests; mobile is on Flutter 3.44 via fvm). |
| NIST 800-53 control coverage | **TRACKED, and each number now named** | Resolved 2026-08-24 (P0-52). The five published totals were never five versions of one figure -- they counted different artifacts under one label. Each now has a distinct name and a derivation, and `.github/scripts/check-nist-counts.mjs` fails CI if any published number stops reproducing: **11** proven per request by the running server (`GET /v1/admin/security/compliance`), **53** control IDs referenced in non-test Go source across 16 families, **43** of those in `internal/security/`, **39** referenced in both source and a test, **55** across every first-party Go surface. Re-derived 2026-08-25 (P0-62): three of those figures moved by exactly one when `MP-6` entered non-test Go source with the P0-53 wipe manifest -- 51 to 52, 42 to 43, 15 families to 16 -- and the docs were not renumbered in the same commit, so `check-nist-counts.mjs` went red at HEAD. That is the gate doing precisely the job it was built for, caught working. The mobile figures previously carried here (44 enumerated, 15 verified, 29 unverified, 11 on-device, 47 in `lib/`, 66 across every surface) derived from Dart sources that left with the mobile split (P5-9); no derivation in this repository reproduces them, so they are no longer published here and must be re-derived in `rigrun-mobile` before being cited again. Run `node .github/scripts/check-nist-counts.mjs` for the table, `--list` for the ID sets. Three prior figures are retired rather than reconciled: **48** and **60** had drifted; **43** was never substantiated by its own evidence; and the **52** published here on 2026-08-24 was an artifact of a ripgrep glob-ordering bug that re-included `_test.go` files -- corrected to **51**. None of these is a certification; ATO pending. See [COMPLIANCE-NIST-800-53.md](COMPLIANCE-NIST-800-53.md) |

| API-key scopes narrow what a key can do | **LIVE, and it was not before 2026-09-19** | **The panel offered a vocabulary the server could not grant (P0-1160).** `APIKeyManager.tsx` listed `chat:read`, `chat:write`, `models:read`, `files:read`, `files:write`. Not one is a scope this product has ever had: no route gate consults any of them (`RequireScope`/`RequireScopeOrAdmin` consult `admin`, `apikeys`, `files`, `tools`) and no login mints any of them (`handleLogin` sets `Perms` to `["read","write"]`). `claims.Perms` is **one** wire field and three disjoint vocabularies were being written into it. It failed in both directions: a non-administrator who ticked **any** box got 403, and ticking **none** silently minted a key carrying `read` and `write` — broader than anything the checkboxes named — with nothing on screen saying so. An **administrator** ticking a box got 201 and a key that reads as narrowed and opens nothing, because the administrator bypass never asked whether the scope existed. Now: `auth.GrantableScopes` (`go-server/internal/auth/scopes.go`) is the single declaration; `authorizeRequestedScopes` refuses a non-member **for everyone, administrators included**, naming the scopes the server can grant; the panel offers a declared subset of that vocabulary; and the empty-selection case states in the UI that the key will inherit the account's own scopes. **This was the `check-contract-enums` shape with the enum UNREGISTERED, so the gate built for exactly this class said nothing** — it is registered now as `apikey.scope`, with a Go source and a gated TSX subset. **Reproduce:** `node .github/scripts/check-contract-enums.mjs` (the vocabulary and its one permitted copy); `cd go-server && go test ./internal/server/authapi/ -run 'Scope\|Administrator' -count=1` and `go test ./internal/auth/ -run Grantable -count=1` (the latter reads every `RequireScope*` call in the tree and fails when a gate names a scope no key can be minted with). |

## Product capabilities

| Claim | Grade | Evidence |
|---|---|---|
| Conversation deep links (`/c/{id}`) across dev, packaged Electron, and static-web deployments | **LIVE** | Virtual client-side route; hard loads covered by dev rewrite, `app://` handler, and build-time 404.html SPA fallback (`scripts/spa-fallback.mjs`). Verified: dev hard-load renders conversation; static-export hydration preserves the pathname (measured, no URL normalization); back/forward, delete-repair, and 404-rollback exercised in a real browser. **Reproduce:** `cd rigrun-desktop && npm run build`, then confirm `out/404.html` exists — that file is the SPA fallback the static-web deep link depends on. The dev and `app://` paths are exercised by `npm run e2e`. |
| Cross-conversation semantic memory ("Rolling Memory"), fully local | **LIVE** | Embeddings via local Ollama `nomic-embed-text` (US-origin), vector store on disk, classification-filtered retrieval, fail-open on embed outage. Proof: fact stored in conversation A (`MEMORY_WRITEBACK_OK`), retrieved by natural-language question in a new conversation — model answered the stored number (`MEMORY_INJECT_OK`). Similarity floor 0.65 chosen from measured score distributions; operators disable processing with `RIGRUN_MEMORY_DISABLE` (1/true/yes/on) **No repro command:** this one needs a running Ollama with `nomic-embed-text` pulled and a live model, so it is a manual procedure, not a command — store a fact in one conversation, open a new conversation, ask for it, and look for `MEMORY_WRITEBACK_OK` then `MEMORY_INJECT_OK` in the server log. Stated here rather than dressed up as automation. **Scope, added 2026-09-15:** that procedure was run in a DEVELOPMENT setup, which is what LIVE means in this file. It has not been driven in the packaged build, where only the DISABLED direction is proven (the app draws an honest "Memory layer offline" banner). Do not restate this row as a packaged capability, and do not put it in a demo script — `docs/compliance/CAPABILITY-SHEET.md` used to, and was corrected the same day. |
| Streaming chat with thinking, artifacts, web search injection, response cache | **LIVE** | Exercised end-to-end against local model during verification; SSE path in `internal/server/server.go`, renderer in `useStreamingChat`. **No repro command:** exercised by hand against a local model during verification. There is no single command that demonstrates streaming, thinking, artifacts and search injection together, and inventing one for this cell would be the same error this file is trying to stop. |
| Windows installer is produced **unsigned** unless a certificate is configured | **CORRECTED** | This row read "Signed Windows installer / **LIVE**" until 2026-08-25, and the signing half of it was false. `Get-AuthenticodeSignature` on the exact artifact it cited returns `Status: NotSigned, SignatureType: None` -- and so does every other `.exe` in the tree, including the bundled `rigrun-server.exe`. No `.pfx` or `.p12` exists in the repo, and `.github/workflows/release.yml:45-47` says plainly that absent `CSC_LINK` the workflow produces unsigned artifacts. What `electron-builder.yml` carries is `win.signtoolOptions.signingHashAlgorithms: [sha256]`, which selects a digest **if** signing happens; it does not cause signing. Re-grade only when a real certificate exists (FINISH.md P5-16) and the command below prints `Valid`. **Reproduce:** `Get-AuthenticodeSignature rigrun-desktop/release/RigRun-0.2.0-win-x64.exe` (run 2026-08-25: `NotSigned` / `None`). |
| Packaged desktop app boots, registers `app://`, coexists with a running backend | **LIVE** | The half of the former "signed installer" row that was actually exercised: `RigRun-0.2.0-win-x64.exe` installs, the packaged app launches, the `app://` protocol handler registers, and it starts alongside an already-running backend. Nothing here depends on signing. Note the artifact lives under `rigrun-desktop/release/`, which is **gitignored** -- a stranger cloning this repo cannot check it, which is part of why the signing claim survived (see "How an unverified claim reached a LIVE grade" below). **Reproduce:** `cd rigrun-desktop && npm run build && npx electron-builder --win` produces the installer under `release/`; install it and launch. Note that signing is NOT part of what this row claims — see the CORRECTED row above. |
| Capabilities settings are wired or labeled | **LIVE** | Web Search and Code Execution defaults genuinely feed the composer (verified by flipping stored values and observing composer state). All unwired toggles carry a visible "Preview — not wired" note; Connectors tab carries a banner stating no data sync occurs (**CORRECTED** 2026-07-04 — previously silent no-ops) **Reproduce:** `cd rigrun-desktop && npx vitest run` covers the composer wiring; the 'Preview — not wired' labels and the Connectors banner are visible in Settings and were confirmed by reading the rendered UI, not by a test. |
| Release-blocking documentation-evidence gate | **LIVE** | `.github/scripts/check-evidence.mjs`, run in `ci.yml` and `release.yml`. Fails CI on any evidence pointer in the compliance docs whose file is missing **or whose cited symbol does not exist** — symbol-level checking was load-bearing, because a file-existence-only gate stays green on a row re-pointed at a live file with stale test names. Run 2026-08-25 IN A WORKING TREE: `352 path(s) and 376 symbol(s) verified across 4 of 4 compliance docs`. **That is not the CI figure and this row used to quote it as though it were** (P0-62). Three of the four documents are gitignored by `go-server/.gitignore`, so a CI checkout contains only `POAM.md` and the same gate verifies `36 path(s) and 30 symbol(s) across 1 of 4` -- about a tenth -- and it printed the identical green `OK` for both. It now prints `PARTIAL` and exits non-zero unless the caller acknowledges the absence by count; `ci.yml` passes `--accept-partial=3`, which is a ceiling a fourth missing document would break. What CI enforces is the 36. Whether those three documents should be tracked is P0-44, below. **Reproduce:** `node .github/scripts/check-evidence.mjs` (a partial run exits non-zero). |
| Licence consistency gate | **LIVE** | `.github/scripts/check-licence.mjs`. Run 2026-08-27: exit 0, `AGPL-3.0-or-later everywhere: 1774 tracked file(s) scanned, 1631 SPDX identifier(s), 2 verbatim licence copies, 7 manifest(s)`, and RULE 6 confirms the deleted commercial-licence file is absent and unreferenced -- a rule this very row tripped on first draft, by naming that file, which is the gate working as intended. **This row's own claim was FALSE TWICE, and both times the gate said clean.** It graded the gate LIVE on "no doc in it claims a proprietary or dual licence" while (a) four tracked files declared the repo proprietary in plain English -- RULE 1 matched only the SPDX token, so prose sailed past it (FINISH.md P3-195, fixed in wave 35H) -- and (b) this line read clean while `.github/workflows/cla.yml:70` previously told every first-time contributor "RigRun is dual-licensed (AGPL-3.0 plus a commercial licence)", which P5-19 settled against and which the widened RULE 1 still could not see, because every pattern it had keyed on a licence being GRANTED and none on one being DESCRIBED (wave 36H). Sentence corrected, `dual-licensed` added to RULE 1, and the figures above re-derived rather than left at the 2026-08-24 run. The tree is AGPL-3.0-or-later, and the claim is now one the gate can perceive. **Reproduce:** `node .github/scripts/check-licence.mjs`. |
| Packaging and version gates | **LIVE** | `check-packaging.mjs` (run 2026-08-24: exit 0, `1 extraResources entry, 12 asset path(s) verified`) and `check-versions.mjs` (exit 0, `6 declarations at 0.2.0, 22 -X target(s) resolve`). `check-backend-binary.mjs` and `check-release-version.mjs` are release-only and were **not** exercised in this pass — they are not claimed as verified here. **Reproduce:** `node .github/scripts/check-packaging.mjs && node .github/scripts/check-versions.mjs`. |
| Client/server contract gate | **LIVE** | `.github/scripts/check-contract-enums.mjs`, run in `ci.yml` and picked up automatically by the fresh-clone gates lane. Run 2026-08-27: exit 0, `every wire vocabulary has one source and no silent copy` -- 6 vocabularies read from Go, 17 registered copies checked (openapi.yaml, `internal/storage`, `internal/config`, `@rigrun/shared`), 305 enum-shaped literals scanned across 1,584 tracked files for an unregistered eighth copy, and the runtime enum module compared byte for byte against the spec it is generated from. It is a gate on a DEFECT CLASS rather than an instance: eleven waves fixed copies of one vocabulary disagreeing with another (P3-126 casing, P0-99 mis-mapping, P3-158 membership, P1-33 tier ids). **What it does NOT cover is written at the top of the script**, above the rules -- string enums only, no object shapes, no field presence, no dataflow, and only the vocabularies registered in it. **Falsified in both directions:** each of its six rules was broken deliberately and each went red with the offending declaration named (details in the wave notes); a gate that has not been shown to fail is not evidence. **Reproduce:** `node .github/scripts/check-contract-enums.mjs`. |
| Test suite | **LIVE** | **Re-counted 2026-09-15: Go 4,698 test functions across 66 packages, 1,389 Vitest cases, 206 Playwright E2E tests — 6,293 in this repository.** These figures are gated: `node .github/scripts/check-readme-counts.mjs` re-derives every one from the tree and fails the build if the README stops matching, so they cannot go stale again silently. **The figures this row used to carry had done exactly that** — "Go 3,409+ test functions (63 pkgs), desktop 550 Vitest cases (41 suites, all green), 148 Playwright specs, mobile 2,408 + 337 cases", statically counted 2026-07-04 and wrong by 1,289 Go functions by the time anyone re-read them; the mobile figures belong to a repository this one no longer contains. An earlier README total of 6,474 Go tests was unsupported and **CORRECTED** 2026-07-03. **The Playwright suites ran in NO automated lane until 2026-08-25** (P0-59) -- measured that day, `npm run e2e` collects and passes 115 tests in 1.5 minutes: nothing in `.github/workflows/` mentioned playwright, e2e, reachability or qa, so a statically-counted suite was being cited as evidence while nothing had ever executed it in CI. `.github/workflows/e2e.yml` now runs the feature suite on every push and the reachability crawl and QA dead-control pass nightly, and `check-fresh-clone.mjs` RULE 4 fails the build if a tracked `playwright*.config.ts` has no workflow. `spec:gate` and `i18n:gate` were in the same position and are now steps in `ci.yml`. **Reproduce:** `cd go-server && go test ./... -count=1`; `cd rigrun-desktop && npx vitest run`; `cd rigrun-desktop && npm run e2e`. |

## Standing corrections log

Honesty compounds only if the corrections stay visible:

- 2026-07-03 — README carried three contradictory test totals; replaced with measured counts.
- 2026-07-03 — "Audit HMAC chain protection enabled (AU-9)" startup log overstated coverage (protected logger never installed; setter had a latent lazy-init bug). Fixed, regression-tested, live-proven.
- 2026-07-03 — Five-level incident table in README did not match code; rewritten to the real severity model.
- 2026-07-03 — "Rolling Memory" marketing preceded the feature; the pipeline is now constructed, tuned, and live-proven (see above).
- 2026-07-04 — Capability toggles and Connectors were UI with no runtime effect; wired the real ones, labeled the rest Preview.
- 2026-07-04 — `PENTAGON_TEST_REPORT.md` figures predate ~70 commits and include unverifiable per-package counts; superseded by the measured baseline (see Phase 2 test-baseline doc).
- 2026-08-23 — Mobile certificate pinning **did not pin** on three request paths, one of which (cloud inference) carries conversation content and a bearer API key. The pin check sat in `badCertificateCallback`, which only fires after chain validation has already failed, so a mis-issued certificate from a trusted CA was never checked. Moved to `validateCertificate`; the three paths now call `applyPinning`. A **fourth path remains unpinned** — see the row above.
- 2026-08-23 — Firebase was auto-initialising at process start on mobile via `FirebaseInitProvider`, so a build documenting itself as air-gapped contacted Google on launch, outside any `RoutingEnforcer` decision and before the user had consented to anything. Firebase is now absent from the build: verified 2026-08-24 — no `firebase_*` dependency in `pubspec.yaml`, no `google-services.json` anywhere in the tree, the `com.google.gms.google-services` plugin is not applied, and no Dart file imports `package:firebase`.
- 2026-08-24 (P0-11) — The AU-9 coverage figure this project had published since the feature landed described **the active audit log only, 1.9% of the audit records on disk**. Restated against the full 13-file corpus: 99.985%, not 99.4%, of records carry no integrity marker.
- 2026-08-24 (P0-11) — `rigrun audit verify-integrity` **exits 0 when it fails**. Found by running it, not reading it. **Fixed 2026-08-24 (P0-47)**: a broken chain now exits non-zero. The same sweep found 22 further CLI handlers with the identical defect — see item 10 below.
- 2026-08-24 (P0-11) — The STIG compliance rate was recounted from the rows rather than carried forward: **95.3% (61/64) → 87.5% (56/64)**. The old summary table had no EVIDENCE GAP column, so a row that was neither compliant nor partial was silently counted as compliant; the 61 was already overstated by one before this week's downgrades. Arithmetic shown in `go-server/docs/STIG_CHECKLIST.md`.
- 2026-08-24 (P0-11) — "No telemetry, no data collection, no phone-home — **ever**" (README) was false for the packaged desktop build, which checks GitHub Releases for updates at launch and on an interval unless `RIGRUN_UPDATER_DISABLED=1` is set. That is opt-out, and on by default. Reworded rather than defended.
- 2026-08-24 (P0-11) — "IL5-Compliant" shipped in the mobile login screen, the desktop login form, the desktop onboarding header and the OpenAPI description, and "FIPS 140-2 validated" shipped in the mobile security dashboard. The repository had **already** twice written down that both claims are false (`settings-dialog.tsx`, `cmd/installer/main.go`, both citing `COMPLIANCE-NIST-800-53.md:136`). They survived because nobody checked the other sites. Corrected to the wording those two precedents established.
- 2026-08-24 (P0-11) — `SYSTEM_SECURITY_PLAN.md` listed audit-log integrity as a **Continuous / Automated** control implemented by `VerifyAuditChain()`. That function has zero non-test callers, so the control ran never. Restated as manual and on demand.
- 2026-08-25 (P0-60) — **"Signed Windows installer" was graded LIVE against an unsigned file.** `Get-AuthenticodeSignature` on the exact `.exe` this table cited returns `NotSigned`. Every `.exe` in the tree is unsigned, including the bundled backend. Corrected above; the root cause is analysed in the section that follows, because the grading process let it through and that is the larger defect.

## How an unverified claim reached a LIVE grade

_Written for P0-60, because the correction above is worth less than the reason
it was needed. **LIVE** is defined at the top of this file as "exercised
end-to-end against a running build with the artifact noted". The signing claim
met the letter of that and was still false._

**1. The claim was read off the build configuration, not off the artifact.**
`electron-builder.yml` carries `win.signtoolOptions.signingHashAlgorithms:
[sha256]`. That is where the phrase "signtool sha256" in the old evidence cell
came from. It selects a digest algorithm *if* signing happens. It does not
cause signing, and electron-builder skips signing entirely when `CSC_LINK` is
absent -- which `.github/workflows/release.yml:45-47` states in as many words.
Config expresses intent; the grade asserted outcome. Nobody ran the one command
that distinguishes them.

**2. A row is graded as a unit, but its evidence is a list of independent
facts.** The old cell asserted four things: signtool sha256 on the app, on the
uninstaller, on the bundled backend, and that the packaged app boots, registers
`app://` and coexists with a running backend. The last three were genuinely
exercised. The first three were never checked. One unverified clause sat in a
row of verified observations and inherited that row's grade. That is the
mechanism, and it is not specific to signing: **any row whose evidence cell
contains more than one claim can launder a grade this way.**

**3. The same category error had already been made twice upstream, and each
time it hardened.** `go-server/docs/POAM.md` P-007 "Code Signing Not
Configured" is marked **COMPLETED**, and its Verification field reads
"`electron-builder.yml` validated syntactically" -- a YAML syntax check closing
a signing item. `go-server/docs/STIG_CHECKLIST.md` APSC-DV-000650 "Sign release
artifacts" is marked **COMPLIANT** on the grounds that `scripts/sign-windows.ps1`,
`scripts/sign-linux.sh` and `scripts/sign-macos.sh` "provide platform-specific
code signing" -- those scripts are real and would sign given a certificate
thumbprint, but no release artifact has ever been passed through them and
nothing calls them except `build-msi.ps1`. Capability-exists was recorded as
outcome-achieved at three separate altitudes, and the LIVE grade here was the
third and most confident restatement of the same mistake.

**4. The cited artifact is unreachable from a clone.** `rigrun-desktop/release/`
is gitignored. A reader who wanted to check `RigRun-0.2.0-win-x64.exe` could not
obtain it. The evidence was unfalsifiable-by-clone, so the grade rested entirely
on the good faith of whoever wrote it -- and no reviewer downstream could have
caught it by reading.

**5. A reviewer did flag the row, and still did not run the command.**
An earlier version audit already listed this row under "Corrections owed", diagnosing
it as "evidence of a local build, not a release" and proposing "downgrade to
**TRACKED** or name the release it can be downloaded from". Both proposed
remedies leave the falsehood standing, because the file is not signed in any
build, local or released. Even the correction was reasoned from documents
rather than from the artifact.

**What this implies for the gates.** `claims-gate.mjs` catches unearned
*accreditation vocabulary* -- a claim word near an authority's name. It cannot
catch this, because "signed installer" names no authority. `check-evidence.mjs`
verifies that a cited path exists and a cited symbol is in it; it passed
APSC-DV-000650 correctly, because those three scripts do exist. Both gates
check that a claim is *well-formed*. Neither checks that anyone *ran anything*.
The gap they share is the one this claim fell through: **a LIVE grade citing an
artifact had no obligation to name a command that reproduces its evidence.**

### The Reproduce obligation

Every row in this file graded **LIVE** must carry, in its evidence cell, either
a `**Reproduce:**` sentence naming a command a reader can run, or an explicit
`**No repro command:**` statement of why no such command exists. `claims:gate`
enforces this mechanically (rule C, `scripts/claims-gate.mjs`). The check is
deliberately shallow -- it verifies that a command was *offered*, not that it
passes, because whether a command actually demonstrates a control is a human
judgement and a gate that pretended otherwise would be the same error one level
up. What it removes is the ability to grade something LIVE without stating how
anyone else could see it.


## Claims this pass could NOT resolve

Listed rather than quietly dropped. Each was verified to be a real problem; none
is fixed by this pass, and none should be cited as working.

1. **Three of the four compliance documents are not in the repository, and tracked documents cite them anyway.** `go-server/docs/STIG_CHECKLIST.md`, `go-server/docs/SYSTEM_SECURITY_PLAN.md`, `go-server/docs/TEST_PLAN.md` and `PENTAGON_TEST_REPORT.md` are all excluded by `.gitignore` (verified 2026-08-24 with `git ls-files`; `PENTAGON_TEST_REPORT.md` is named explicitly at `.gitignore:203`, the rest fall outside the `/docs/*` and `go-server/docs` allowlists). A fresh clone of `go-server/docs/` contains eight files, and the STIG checklist, the SSP and the test plan are not among them. **This means the STIG recount performed under P0-11 does not ship** — it exists only on the authoring machine. It also means `docs/compliance/CLAIMS-EVIDENCE.md` (this file) and `go-server/docs/POAM.md` — both tracked, both in a stranger's clone — cite documents that stranger cannot open. Keeping the STIG posture private may well be the right call, but then the public documents must stop pointing at it as if it were readable. Not fixed here: `.gitignore` belongs to another wave in flight, and the decision (publish them, or de-cite them) is the owner's. **This is the single finding most likely to be tripped over by the acceptance test, because it is what a stranger hits first.**
2. ~~**`lib/core/router/inference_router.dart:316` sends a bearer JWT over an unpinned client.**~~ **FIXED 2026-08-24 (P0-48).** `InferenceRouter` now takes a `CertificatePinningService`, calls `applyPinning` on its own client before the auth interceptor is attached, and throws in release builds if the client is not pinned. Reviewing the rest of `lib/` while fixing it found **two more** unpinned constructions that Wave 20B had also missed: `services/api/api_client.dart:566` (`_dio = pinnedDio ?? Dio()` -- the fallback was unpinned and also sends a bearer token; reached by both connection-test call sites in `features/settings/backend_server_config.dart`, which never passed a pinned client). Both are fixed. Four manual fixes for one mistake is a pattern, so the class is now closed by enforcement rather than by review: `test/core/security/dio_pinning_lint_test.dart` enumerates **every** `Dio(` construction in `lib/` and fails unless each one is pinned or carries a `PINNING-EXEMPT:` marker whose file is registered in a literal list inside the test. One exemption exists: `services/inference/ollama_inference.dart`, because `serverUrl` is an endpoint the operator chose and RigRun pins are RigRun certificates -- a **remaining** gap for a remote Ollama server with an auth token, named rather than closed. So "certificate pinning on all backend connections" is now true for RigRun backends and false for a remote Ollama endpoint.
3. ~~**`rigrun audit verify-integrity` returns exit 0 on failure**~~ **FIXED 2026-08-24 (P0-47).** A broken chain now returns a `VerificationFailedError` and the process exits non-zero, in the human path and in `--json` alike. Verified against a read-only copy of the real profile: 270 findings printed, exit status 1. Regression tests in `internal/cli/audit_integrity_exit_test.go`, including one that compiles the binary and reads the real exit code rather than trusting that a non-nil error becomes a non-zero exit. Sweeping the rest of the CLI for the same defect found **22 more handlers** that print a compliance verdict and return nil; three were fixed with this item (`audit verify`, `doctor --json`, and the `doctor`/`status`/`config`/`setup`/`cache` dispatch in `main.go`, which discarded the handler error outright), and the remaining 19 are listed in item 10 below. This command may now be cited as an automated control.
4. ~~**The corpus coverage number has no shipped caller.**~~ **FIXED 2026-08-24 (P0-47).** `rigrun audit verify-integrity` now calls `MeasureAuditCorpus` and prints the corpus figure under its own heading, **beside** the active-log figure rather than replacing it. The two headings read "Integrity Coverage (active log)" and "Integrity Coverage (whole corpus, active log + rotated archives)", and `--json` gained a `corpus` object alongside `coverage`. Widening what the existing `COVERAGE:` line counts was deliberately rejected: silently changing what a published figure measures is the defect class this phase exists to close.
5. ~~**The NIST control count is published as five different numbers.**~~
   **RESOLVED 2026-08-24 (P0-52).** Wave 23A enumerated all 33 sites and
   correctly declined to pick a value, because the counts describe *different
   artifacts*. That distinction was the finding, and it is what the fix is built
   on: these were never five wrong versions of one number, they were several
   different numbers wearing the same label.

   **Each number now has its own name, its own definition and its own
   derivation**, published in
   [COMPLIANCE-NIST-800-53.md](COMPLIANCE-NIST-800-53.md) and computed by
   `node .github/scripts/check-nist-counts.mjs` (`--list` for the ID sets,
   `--json` for machine use). Six of them derive in THIS repository and are
   gated here, both as free text and as an exact substring at each site that
   publishes them: `server_runtime_verified` 11,
   `go_source_referenced` 53, `security_package_referenced` 43,
   `control_families_referenced` 16, `go_source_and_test` 39,
   `union_all_surfaces` 55. Five more were derived here until the mobile split
   (P5-9) and now belong to `thornveil-ai/rigrun-mobile`, the only tree that can
   reproduce them; they are named for continuity and are not published figures
   of this build:
   `mobile_runtime_verified` 11, `mobile_baseline_listed` 44, <!-- nist-count-exempt: MOBILE labels, derived in thornveil-ai/rigrun-mobile and not reproducible in this repository (P5-9). The scope is on the line. -->
   `mobile_baseline_with_logic` 15, `mobile_baseline_without_logic` 29, <!-- nist-count-exempt: MOBILE labels, derived in thornveil-ai/rigrun-mobile and not reproducible in this repository (P5-9). The scope is on the line. -->
   `dart_lib_referenced` 47. <!-- nist-count-exempt: a MOBILE label, derived in thornveil-ai/rigrun-mobile and not reproducible in this repository (P5-9). The scope is on the line. -->

   (This sentence said "Ten labels" and then listed eleven, from the day it was
   written until 2026-09-20. It is the smallest example in this file of the
   thing the entry is about: a published count with no derivation behind it does
   not survive being read twice, and nothing was checking it, because the number
   stood next to the word "labels" and every gate here was looking for the word
   "controls".)

   **The gate is the fix.** `check-nist-counts.mjs` runs in CI. It derives every
   figure from source, then scans the published surface -- README, the compliance
   docs, the capability sheet, OpenAPI, DEVREF, the architecture and deployment
   documents, and the mobile app's own strings -- and fails if any published
   number is one no derivation produces. It also compares the *set* of on-device
   verified controls against the `checkControl` switch arms, because a table with
   the right total and the wrong members is still wrong. Audit reports, stage
   planning documents and test sources are excluded by name, each with a stated
   reason, since a silent exclusion is indistinguishable from an oversight.

   **Four findings beyond the enumeration**, all of which the gate now prevents:

   - **The published derivation command was itself broken.** This file previously
     published `rg -o --no-ignore -g '!*_test.go' -g '*.go' "$PAT" go-server/` as
     the reproducible measurement for the Go count. Ripgrep applies globs in
     order, so the later `-g '*.go'` **re-includes** the `_test.go` files the
     earlier glob excluded, and the "non-test" census was silently counting test
     files. `MP-7` entered the total from `internal/security/media_test.go` --
     whose entire body is
     `t.Log("MP-7 media protection tests pending source implementation")`, a test
     that asserts nothing. **The correct figure is 51, not 52**, and 37, not 38.
     The gate implements the census directly instead of shelling out to globs.
   - **43 was never substantiated in any dimension.** `ARCHITECTURE.md` published
     "43 controls across 17 control families, all in `internal/security/`" (a quotation of the retired claim, not a claim). Its
     own family table lists **37** distinct IDs across **18** families, and the
     package holds **42** of the 51. Three numbers, none of them 43, and "all in
     one package" was false independently of the arithmetic.
   - **The "6 dynamically verified" figure was stale by nine.** The code has 15
     `checkControl` arms. Worse, **three of the fifteen -- AC-3, AC-7, IA-6 --
     return `implemented` because a dependency is non-null**: they attest that an
     object was injected, not that the control holds. Documented as
     "presence only" rather than counted as verification.
   - **`README.md` named `AC-2` among the controls `--no-auth` disables**, and
     `AC-2` appears in no non-test Go file. The same sentence also named `IA-7`,
     which *is* in Go source but is **not** in the 44-control baseline list -- so
     "7 of 44" was wrong in both directions at once. Corrected to the six that
     are both implemented server-side and in the baseline.

   **And 44 is a list, not an implementation.** `mobile_baseline_listed` is the
   length of one hardcoded Dart array. 29 of its 44 entries have no verification
   logic of any kind. The docs now say so in those words, and
   `mobile_baseline_without_logic` exists as a published figure specifically so
   that 44 can never again be quoted without its denominator.

   **Nothing here required the owner's judgement**, because every value is now a
   measurement of a named artifact rather than a claim about "controls". The one
   thing still needing a decision is **marketing voice, not arithmetic**: which of
   these ten figures leads the README and the capability sheet. The defensible
   pair is 11 (proven per request) and 44-of-which-15 (enumerated with logic);
   51 is a reference count and should never be used to mean "implemented".
   `docs/ai2c-white-paper.tex:128` and `docs/ai2c-talking-points.tex:54` still
   say "44 NIST 800-53 security controls implemented and tested" -- both are <!-- nist-count-exempt: this line QUOTES the AI2C proposal wording in order to report it as wrong. The scan sees 44 here because the sentence has to contain it; the qualifier that makes it historical sits on the next line, which a line-based gate cannot see. P0-123. -->
   gitignored so neither ships, but they may already have been **submitted**, so
   they are flagged here rather than edited (same reasoning as item 7).

6. ~~**The TLS floor is published as three different values.**~~
   **RESOLVED 2026-08-24 (P0-51). The floor is TLS 1.2, everywhere, and it is
   now asserted, gated and observed.**

   **The decision, and why.** 1.2 is what every constant, every config default
   and every test in the tree already enforces. Raising the constant to 1.3 would
   have made the marketing true at the cost of refusing every TLS 1.2-only peer
   -- older clients, TLS-terminating middleboxes -- in exchange for nothing
   measurable, since `MaxVersion` is already 1.3 and any modern peer negotiates
   1.3 today. `config.Validate` deliberately accepts `TLS1.3`, so an operator who
   needs a 1.3-only posture already has one; hardcoding 1.3 would have removed
   that choice rather than added safety. A claim that matches the code is worth
   more than a claim that sounds better.

   **A correction to the earlier census.** It named
   `deploy/configs/config-secret.toml` as "the single exception" where 1.3 is the
   floor. **That file does not exist** -- not tracked, not untracked, not
   ignored, nowhere in the repository (verified 2026-08-24). There was never an
   exception. `go-server/docs/FIPS_VALIDATION.md` published a "SECRET minimum" row citing
   it, which is now marked as not shipped.

   **Three pieces of work, matching the three halves of the defect:**

   - **The API stopped asserting and started observing.**
     `internal/server/admin_handlers.go` hardcoded `TLSVersion: "TLS 1.3"` into
     the `/v1/admin/security/pki` response without ever looking at the
     connection. It now reports `tls.VersionName(r.TLS.Version)` -- the version
     actually negotiated -- and `"none (plaintext HTTP)"` when the request did
     not arrive over TLS, which is the shipped default. The configured floor
     moved to a separate `tls_min_version` field derived from
     `security.MinTLSVersion`, because an observation and a policy answer
     different questions and conflating them was the defect.
     `internal/server/pki_tls_observed_test.go` drives a **real TLS handshake at
     both 1.2 and 1.3** and compares the reported string to what the client saw
     negotiated; any literal fails one of the two subtests, including the
     honest-sounding `"TLS 1.2"`.
   - **The cited test now asserts the floor.**
     `TestGetTLSConfig_MinVersion` asserted `cfg.MinVersion < tls.VersionTLS12`
     -- a floor under the floor, which passes at 1.2 and at 1.3 alike and so
     could never distinguish the two. It now asserts equality with a new
     `DocumentedTLSFloor` constant, and fails if the floor drops **or** is raised
     without updating what is published. Verified in both directions by breaking
     it deliberately. `TestMinTLSVersionConstant` and
     `TestPreferredTLSVersionConstant` had the same weakness --
     `PreferredTLSVersion < tls.VersionTLS12` would have passed with the
     preferred version silently lowered to 1.2 -- and are now exact.
   - **A gate reads the documentation.**
     `.github/scripts/check-tls-floor.mjs` derives the floor from
     `MinTLSVersion`, cross-checks it against `DocumentedTLSFloor` and the config
     defaults, and fails if any document or user-facing string states a different
     floor -- distinguishing floor claims from legitimate mentions of 1.3 as the
     maximum, the preferred version, or a negotiated result. It also fails on any
     literal TLS version assigned into a response struct anywhere in
     `internal/server`, which is the exact mechanism of this defect.
     `check-evidence.mjs` could not have caught this: it verifies that a cited
     symbol *exists*, and `TestGetTLSConfig_MinVersion` did exist.

   **The mobile self-contradiction is gone.** `security_dashboard_screen.dart`
   previously said "TLS 1.3 enforced" while `compliance_reporter.dart` rendered
   "TLS 1.2+ is enforced in production" from a hardcoded `'1.2'` whose comment
   claimed it was "Configured in http client". Neither was true: there is no
   `SecurityContext`, no `minimumTlsVersion` and no `supportedProtocols` anywhere
   in `lib/`, so the app sets **no** TLS floor and observes no negotiated
   version. Both now say what the app actually does -- HTTPS with certificate
   pinning, version negotiated by the platform TLS stack -- in the code, in the
   SC-8 detail, in `security_tlsEnforced` across all five locales, and in
   `PRIVACY_POLICY.md`. The mobile audit report at
   <!-- ref-absent: rigrun_mobile/audit/security/security_dashboard_screen_AUDIT.md — left with the P5-9 mobile split; cited as the historical record of the finding -->
   `rigrun_mobile/audit/security/security_dashboard_screen_AUDIT.md:368` had
   already flagged this as "TLS 1.3 Claim is Unverified"; as with the IL5 claims,
   the repository had written the finding down and nobody acted on it.

   **One more contract found while fixing this.** `components.schemas.PkiStatus`
   in `openapi.yaml` described a response this handler has never sent: it
   *required* `cipher_suite`, `certificate_expiry` and `key_rotation_due`, none
   of which it emits, and omitted `enabled`, `cert_valid` and `cert_expiry`,
   which it does. Corrected and pinned by
   `TestPkiStatusSchemaMatchesTheHandler`, following the P3-16 precedent.

7. **`docs/ai2c-white-paper.tex` and `docs/ai2c-talking-points.tex` carry unscoped claims** — "tamper-evident audit logging" with no coverage context, and "44 NIST 800-53 security controls implemented **and tested**" when two of them are EVIDENCE GAP precisely because no test exists. These are submitted-proposal artifacts; this pass did not edit them, because changing the text of a document that may already have been submitted is a decision for the person who signed it. <!-- nist-count-exempt: this line QUOTES the AI2C proposal wording in order to report it as wrong. The scan sees 44 here because the sentence has to contain it; the qualifier that makes it historical sits on the next line, which a line-based gate cannot see. P0-123. -->
8. **`rigrun-desktop/.../features/sidebar/settings-privacy-tab.tsx:172` claims "FIPS 140-2 validated modules"** — same defect as the mobile dashboard, left untouched because that directory belongs to another wave in flight. It needs the same correction.
9. **The mobile AU-9 compliance reporter reports CAT I PASS** with `'Audit log integrity verified via hash chain'` and no coverage proportion (`rigrun_mobile/lib/core/audit/compliance_reporter.dart`), over a surface `STIG_CHECKLIST.md` explicitly says no published figure covers. The Go server learned to print the marked proportion on PASS for exactly this reason; the mobile reporter has not.

10. ~~**Nineteen more CLI commands print a compliance verdict and exit 0.**~~ **FIXED 2026-08-24 (P0-50).** Found by the P0-47 sweep (2026-08-24) after `audit verify-integrity` was fixed; the mechanism is identical in every case — the handler prints `[FAIL]` or `NON-COMPLIANT`, then `return nil`, and `main.go` exits 0. Three were fixed with P0-47 (`audit verify`, `doctor --json`, and the `main.go` dispatch that discarded the `doctor`/`status`/`config`/`setup`/`cache` handler errors outright); the rest are listed here rather than fixed, because changing the exit status of nineteen commands at once is a release decision, not a bug fix.

    **How it was fixed, and why not command by command.** Fixing nineteen handlers by hand produces a twentieth, because the defect is an *omission* and an omission is invisible in review — every one of these handlers computed its verdict correctly and printed it correctly. So the fix is a ledger, `internal/cli/verdict.go`: a failure verdict is recorded at the moment it is produced (`FailBadge` for a marker in a row, `FailPrintln`/`FailPrintf` for a whole verdict line, `RecordFailure` for a verdict that is a count or a `--json` field rather than a word), and `main.go`'s `exitOnError` treats a nil error from a handler as a claim to be checked rather than a fact — if the ledger is non-empty the process still exits non-zero. No handler has to remember, and a command added next month inherits it.

    Two tests hold it. `internal/cli/verdict_gate_test.go` parses the package and fails if a failure-verdict marker string is produced anywhere except through the ledger, unless the site carries a `FAIL-OPEN-EXEMPT:` comment with its reasoning inline (the shape Wave 23A used for `PINNING-EXEMPT:`); it was verified by writing a twentieth instance, which it caught, naming both offending lines. `internal/cli/verdict_commands_test.go` runs every one of these commands that can run unattended and asserts the invariant against what each actually printed: *if the output contains a failure verdict, the command must not report success*. `internal/cli/vulnscan_exit_test.go` compiles the binary and reads the real exit code, because between a ledger entry and a process exit status sits `main.go`, which is exactly where `rigrun doctor` was broken while `doctor.go` was right.

    **`vulnscan` was done first and needed more than the marker rule.** Nothing in its output ever says FAIL: the verdict is a *number*, and a number only becomes a verdict when someone decides what counts as too many. `recordVulnScanVerdict` makes that decision explicit — CRITICAL and HIGH fail, MEDIUM and below do not — and records it before the human/`--json` fork, so both modes agree. `rigrun vuln scan --config` against a config containing a hardcoded credential now prints CFG-001 and exits **6**, verified by compiling the binary and reading the status.

    **Two displays were corrected rather than exempted.** `training report` and `configmgmt check` printed the words "Non-Compliant: 0" on a *passing* run. Both were accurate as headings and both were initially given exemptions; the exemptions were withdrawn and the rows made conditional instead, because output that says NON-COMPLIANT when nothing is non-compliant is ambiguous to a human and to anything grepping it. The runtime test above is what surfaced this — the source gate was satisfied by the exemption.

    **The exit-code decision.** `exitOnError` hardcoded `os.Exit(1)`, so the eight categorised codes in `internal/cli/errors.go` were unreachable while the documentation described them as distinguishable. The two honest options were to wire `GetExitCode` through or to delete the categories. It is wired through: a compliance check that ran and failed now exits **6** (`ExitSecurityError`), a bad argument 2, a missing resource 7, anything uncategorised 1. That is a behavioural change for anyone scripting the CLI, which is affordable exactly once — before the CLI is public.

    **What this does not guarantee.** The gate recognises failure by the vocabulary this CLI uses today (`[FAIL]`, `[CRITICAL]`, `FAILED`, `NON-COMPLIANT`). A command that invents a new way to say "broken" prints a failure the gate has never heard of. The marker list is the boundary of the guarantee, not a proof about all future wording.

    The census as it was found follows.

    | Command | File | Verdict printed at | `return nil` |
    |---|---|---|---|
    | `verify all` | `internal/cli/verify_cmd.go` | 304 "Some integrity checks FAILED" | 344 |
    | `verify binary` | `internal/cli/verify_cmd.go` | 404 | 423 |
    | `verify config` | `internal/cli/verify_cmd.go` | 449 | 473 |
    | `verify audit` | `internal/cli/verify_cmd.go` | 492 | 510 |
    | `verify checksum` | `internal/cli/verify_cmd.go` | 571 "Some checksums failed verification" | 576 |
    | `audit capacity` | `internal/cli/audit_cmd.go` | 1238 `[CRITICAL]` (AU-5, ≥90% full) | 1271 |
    | `crypto verify` | `internal/cli/crypto_cmd.go` | 391 "FIPS Compliance: Non-Compliant" | 424 |
    | `configmgmt check` | `internal/cli/configmgmt_cmd.go` | 292 "N non-compliant settings" | 330 |
    | `sectest run/static/deps/fuzz` | `internal/cli/sectest_cmd.go` | 613 "Security tests FAILED" | 273, 292, 311, 335, 461 |
    | `transport verify` | `internal/cli/transport_cmd.go` | 326, 368 "Status: FAILED" | 329, 372 |
    | `transport status` | `internal/cli/transport_cmd.go` | 282 "AC-17 Status: NON-COMPLIANT" | 295 |
    | `training status` | `internal/cli/training_cmd.go` | 285 "NON-COMPLIANT" (AT-2/AT-3) | 304 |
    | `training report` | `internal/cli/training_cmd.go` | 597, 630 | 653 |
    | `boundary status` | `internal/cli/boundary_cmd.go` | 249 "Default Allow (Non-Compliant)" | 278 |
    | `boundary policy` | `internal/cli/boundary_cmd.go` | 303 | 363 |
    | `auth status` | `internal/cli/auth_cmd.go` | 332 "NON-COMPLIANT" (IA-2) | 349 |
    | `lockout status` | `internal/cli/lockout_cmd.go` | 237 "NON-COMPLIANT" (AC-7) | 253 |
    | `rbac status` | `internal/cli/rbac_cmd.go` | 270, 277 "NON-COMPLIANT" (AC-5, AC-6) | 294 |
    | `vulnscan` | `internal/cli/vulnscan_cmd.go` | 320 (collected scan failures) | 334; JSON twin 382 — **also exits 0 when CRITICAL vulnerabilities are found** |

    Two more of the same shape are **unreachable**, so they are latent rather than live: `agreements check` (`agreements_cmd.go:519,526` → 533) and `rules status` (`agreements_cmd.go:813,815` → 822). `CmdAgreements` and `CmdRules` are declared in `cli.go:48,50` and never produced by `Parse` or dispatched in `main.go`.

    Two judgement calls, recorded so they are not mistaken for oversights. Both SURVIVED P0-50 and now carry a registered `FAIL-OPEN-EXEMPT:` comment stating the reasoning at the site, which the gate requires to be at least a sentence long and fails if it ever stops exempting anything. `internal/cli/preflight.go:70` prints `[FAIL]` for an SI-7 integrity failure and then prints "Continuing startup" and returns 0 — fail-open **by explicit design** (see the comment at lines 53-57), which means a modified binary or config prints one line and proceeds into every command. And `internal/cli/intel_cmd.go:402,426,451,471` substitutes `Status: "failed"` stubs and returns `(report, nil)` unconditionally, so a report in which every module failed still exits 0; that is operational fail-open, not a compliance verdict.

    Separately (FIXED 2026-08-24, P0-50 — see above): `exitOnError` in `main.go:168` hardcoded `os.Exit(1)` and did **not** call `GetExitCode`, so the eight categorised exit codes in `internal/cli/errors.go` are unreachable from the CLI. Every failure is exit 1. That is not wrong — 1 is non-zero — but the categories are documented as if a caller could distinguish them, and no caller can.
