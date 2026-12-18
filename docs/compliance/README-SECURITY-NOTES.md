Design notes. Not an assessment.

# RigRun Security & Control Design Notes

RigRun is built with federal controls in mind; not assessed or certified.

This document holds the self-assessed control-mapping notes moved out of `docs/README-REFERENCE.md` under the compliance carve-out (`docs/OPEN-WORK.md`). For the full control baseline notes and claims register, see [COMPLIANCE-NIST-800-53.md](COMPLIANCE-NIST-800-53.md) and [CLAIMS-EVIDENCE.md](CLAIMS-EVIDENCE.md).

## The posture, stated before the numbers

**This is a self-assessment.** No third party has assessed RigRun against
anything. There is no ATO, no FedRAMP authorization, no DISA provisional
authorization, no FIPS 140-2 validation certificate and no STIG review by an
assessor. Nothing on this page is an accreditation, and no word on it should be
read as one. `docs/compliance/COMPLIANCE-NIST-800-53.md` says the same thing in its own
voice, and the desktop app's own Security row states it is built with federal
controls in mind and not assessed or certified.

What the product *can* offer is narrower and better: numbers that reproduce.

| Figure | What it counts | Re-derive it with |
|--------|----------------|-------------------|
| **11** | Controls the running server **evaluates on every request**, returning the evidence behind each verdict. This is the number to lead with, because it is the only one measured from a running system rather than from source text. | `node .github/scripts/check-nist-counts.mjs` → `server_runtime_verified`, or ask your own install: `GET /v1/admin/security/compliance` |
| **53** | Distinct control IDs **referenced** in non-test Go source, across 16 families. A reference is a mention — including a narrative comment. **This is an upper bound on design intent and must never be read as "implemented".** | `node .github/scripts/check-nist-counts.mjs` → `go_source_referenced` |
| **43** | Of those, the ones referenced inside `internal/security/` alone. | same command → `security_package_referenced` |
| **39** | Of those, the ones also named in a Go test. Generous: some such tests assert only that a package comment mentions the control. | same command → `go_source_and_test` |

Run the command and it prints all six derivations with their definitions;
`--list` prints the control IDs in each set. Every one of these figures is
**gated**: if a number published anywhere in this repository stops reproducing
from source, CI fails. That gate is the point. The figure that leads is an
editorial choice; a figure that cannot drift is an engineering one.

**On "44".** RigRun previously published "44 NIST 800-53 controls", a figure now
retired, including on this page. It enumerated a hardcoded array in the Flutter
app, and the only correct form it ever had was the scoped one:
44 controls listed in the mobile compliance baseline, of which 15 carry verification logic and 29 resolve to "not assessed". <!-- nist-count-exempt: the scoped MOBILE phrasing, quoted as the retired form it should have taken. Derived in thornveil-ai/rigrun-mobile, not here (P5-9). -->
It described the mobile
product, never this one, and the mobile app is [its own
repository](https://github.com/thornveil-ai/rigrun-mobile) now, so nothing here
can reproduce it. It is not published from this repository any more. If you have
seen it quoted about RigRun's *server* or *desktop*, that quote was wrong.

## What the server proves per request

These eleven are re-evaluated on every call to
`GET /v1/admin/security/compliance`, and each verdict carries its evidence. On a
default desktop install four of them come back **not enforced**, and the
endpoint says exactly why — which is the useful thing about it:

| Control | Name | Default desktop install |
|---------|------|-------------------------|
| AU-2 | Audit logging | **enforced** |
| AC-12 | Session timeout | **enforced** — `idle sessions terminate after 30m0s` |
| IA-2 | JWT authentication | **enforced** |
| SC-5 | Rate limiting | **enforced** |
| RA-2 | Data classification | **enforced** |
| AC-7 | Lockout protection | **enforced** |
| SC-18 | Secure headers | **enforced** |
| SC-8 | Transport encryption | **not enforced** — the desktop backend listens on loopback over plain HTTP; set `RIGRUN_TLS=1` (or `RIGRUN_TLS_CERT` + `RIGRUN_TLS_KEY`) to change that |
| SC-28 | Encryption at rest | **not enforced** — no key is loaded by default, so conversation files are stored in the clear |
| IA-2(1) | Multi-factor authentication | **not enforced** — the routes are registered, but no MFA service is wired behind them |
| AC-3 | Role-based access control | **not enforced** — no HTTP route consults an RBAC engine; authorization is a static scope-claim comparison |

The endpoint reports `"level": "UNACCREDITED"` and `"compliant": false` on that
install, and it is meant to. A compliance endpoint that answers "yes" regardless
is worth nothing.

## Designed against — the wider control set

The table below is the set of controls RigRun was **designed against**. It is
narrative, not a measurement: read it as design intent and use the eleven above,
or the derivation command, for anything you need to rely on.

### Access Control (AC)

| Control | Title | Implementation |
|---------|-------|----------------|
| AC-3 | Access Enforcement | Role-based access control (admin/operator/user) |
| AC-5 | Separation of Duties | Distinct role permissions, no privilege overlap |
| AC-6 | Least Privilege | Minimal default permissions, explicit escalation |
| AC-7 | Unsuccessful Logon Attempts | 3 attempts -> 15-minute lockout |
| AC-8 | System Use Notification | Optional consent banner on launch (DoD posture build) |
| AC-12 | Session Termination | Configurable idle timeout, **30 minutes by default**, valid range 15-30 min. The running server prints `AC-12 \| session idle timeout ENFORCED \| window=…` at startup and reports it at `GET /v1/admin/security/compliance`. This row said "default 15 min" until 2026-08-26; the default in `internal/config/config.go` has been 1800 seconds |
| AC-17 | Remote Access | JWT authentication with refresh rotation |

### Audit & Accountability (AU)

| Control | Title | Implementation |
|---------|-------|----------------|
| AU-2 | Audit Events | All queries, auth events, tool calls logged |
| AU-3 | Content of Audit Records | Timestamp, user, action, result, classification |
| AU-5 | Response to Failures | Alert on audit system failure. **Evidence gap:** the circuit breaker and `haltOnFailure` are implemented, but no test exercises them -- STIG `APSC-DV-000340` is marked EVIDENCE GAP for this reason. Implemented, not demonstrated |
| AU-6 | Audit Review | Structured log export for SIEM integration |
| AU-9 | Protection of Audit Info | HMAC tamper detection on every log entry written on or after 2026-08-23, when chain-linked signing landed -- modification, forgery, reordering, and (since 2026-08-25) **deletion**. The deletion half is new and the previous wording oversold it: `rigrun audit verify-integrity` returned `[PASS]` and exit 0 on an audit.log truncated to zero bytes, because it never called the check that compares the log against `audit_chain.json` (P0-58). It does now, and deletion of any chain-attested record is a CRITICAL finding naming the chain entry. That guarantee reaches exactly the records that are in the chain, which is the same set the coverage figures below describe -- a record with no integrity marker cannot be noticed missing either. Records written before that date carry no integrity marker and cannot be verified; on the reference install that is 31,439 of 31,660 records (99.3%) of the **active** log. Across the full 13-file corpus on that install -- active log plus 12 rotated archives -- it is 1,685,138 of 1,685,395 records (**99.985%**): the active log is only 1.9% of the audit records on disk. `rigrun audit verify-integrity` now reports **both** proportions -- the active log and the whole corpus, under separate headings, because widening what the older figure counted would have silently changed the meaning of a number already published. It also **exits non-zero** when the chain is broken, so it can be wired into CI; until 2026-08-24 it printed `[FAIL]` and exited 0. Re-measured 2026-08-24 against a read-only copy of the reference install: 31,672 active records, 1,685,408 corpus records, 99.984% of the corpus unmarked. The figures move because the log is live |
| AU-11 | Audit Record Retention | Configurable retention. Audit records are HMAC-signed (AU-9) rather than encrypted; see SC-28 for what "at rest" actually means on a default install |

### Identification & Authentication (IA)

| Control | Title | Implementation |
|---------|-------|----------------|
| IA-2 | User Identification | Email/password, enforced per request. **MFA is NOT part of this row** — it was listed here until 2026-09-19 and contradicted [IA-2(1)](#what-the-server-proves-per-request) four sections above, which has said "not enforced" since the correction. The TOTP code is written and tested, and three things stop it being a feature: `main.go` passes `nil` for the MFA service, so enrolment answers `503`; enrolment sets `MFAEnabled` on a `PersistableUser` while login reads `auth.User.MFAEnabled` from a different store nothing writes; and `MFAStoreData` holds **one** TOTP secret for the whole server, so a second user's enrolment replaces the first user's second factor. The last two are schema, not wiring. See `go-server/internal/auth/p0_1161_mfa_is_a_feature_not_a_wireup_test.go`, which measures all three |
| IA-7 | Cryptographic Authentication | PKI/CAC certificate support |

### System & Communications Protection (SC)

| Control | Title | Implementation |
|---------|-------|----------------|
| SC-7 | Boundary Protection | **The transport-level boundary is NOT enforced, and this row said it was.** `BoundaryProtection` and its allow/deny policy are real and `rigrun boundary` renders them, but the only thing that can BLOCK an outbound connection is `BoundaryTransport`, installed by `EnforceTransport`, whose sole caller is `MonitorConnections` -- **which has no callers at all** (`internal/security/boundary.go:1008`, registered dormant under P0-148). `BoundaryStats.TransportEnforced` reports this truthfully at runtime, so nothing in the product claims otherwise; this table did. Three measured blockers stand in the way and none is an allow-list entry: the enforcement point covers `internal/llm` and `internal/updater` but **not** `internal/cloud`, `internal/tools/web.go` or `internal/discovery/probe.go`, all of which set their own `Transport` -- so switching it on fails closed on local egress and stays fail-open on the third-party egress SC-7 exists for; part of the legitimate destination set is **unbounded by design** (`web_fetch` reaches whatever URL the user or model names), which a process-wide host list cannot express; and the shipped default policy denies a tailnet or LAN model server, `api.github.com`, `registry.ollama.ai`, every search backend and port 80, pinned by `TestDefaultAllowListCannotCoverTheProductsRealEgress`. **What IS enforced, and is a different control:** the classification egress ceiling refuses a tool's outbound call when the conversation's marking exceeds what that destination may carry (`EGRESS_BLOCKED ... reason=ac4_ceiling`, `internal/tools`), and air-gapped operation refuses egress wholesale. Those are AC-4 and a deployment mode, not boundary protection at the transport |
| SC-8 | Transmission Confidentiality | **TLS 1.2 floor**, TLS 1.3 maximum (`internal/security/transport.go`, `MinTLSVersion`/`PreferredTLSVersion`), so a modern peer negotiates 1.3 but 1.2 is what the product guarantees. Reconciled 2026-08-24 (P0-51) -- the three figures that used to disagree now come from one constant, `TestGetTLSConfig_MinVersion` fails if it moves, and `.github/scripts/check-tls-floor.mjs` fails if any document states a different one. `GET /v1/admin/security/pki` reports the version **actually negotiated** on the caller connection instead of a literal |
| SC-12 | Key Management | Secure key derivation (PBKDF2, 600K iterations) |
| SC-13 | Cryptographic Protection | FIPS-approved cryptographic algorithms (AES-256-GCM, SHA-256, PBKDF2) |
| SC-17 | PKI Certificates | Certificate pinning on every mobile **RigRun backend** connection. Five unpinned client constructions were found across P3-12 (three) and P0-48 (two); all five now call `applyPinning`, and release builds throw if a credential-bearing client is not actually pinned. A test enumerates every `Dio` construction in `lib/` and fails on an unpinned one, so this is enforced rather than reviewed. **One documented exception:** a remote Ollama server is an endpoint the operator chose, not a RigRun host, so it gets scheme enforcement and default chain validation, not pinning. Shipped pins are placeholders in any case; real fingerprints are installed per-deployment |
| SC-28 | Protection at Rest | AES-256-GCM is implemented (`internal/security/encrypt.go`, `mfa_store.go`, `chat/export_encrypted.go`) but **is not on by default**: no master key is created on a fresh install, so `GET /v1/admin/security/compliance` reports SC-28 unenforced with `no key has been loaded, so data at rest is stored in the clear`. This row said "AES-256-GCM encryption for all stored data" until 2026-08-26. The credential and API-key stores carry a `.key` file each, but those are HMAC-SHA256 **integrity** keys — tamper-evident, not confidential |

### Contingency Planning (CP)

| Control | Title | Implementation |
|---------|-------|----------------|
| CP-9 | System Backup | Encrypted backup with integrity verification |
| CP-10 | System Recovery | Verified restore with audit trail |

### System & Information Integrity (SI)

| Control | Title | Implementation |
|---------|-------|----------------|
| SI-7 | Software Integrity | Binary and data verification checks |
