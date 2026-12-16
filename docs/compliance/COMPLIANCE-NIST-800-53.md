Design notes. Not an assessment.

# NIST SP 800-53 Controls Tracked by rigrun

> **READ THIS FIRST — the source of truth for this document is in another**
> **repository, and this document is currently UNGATED.**
>
> Every mobile figure below (**44** enumerated, **15** verified, **29** without
> logic) derives from one file: `lib/features/security/widgets/nist_control_list.dart`.
> That file left this repository with the mobile split (FINISH.md P5-9) and now
> lives in [thornveil-ai/rigrun-mobile](https://github.com/thornveil-ai/rigrun-mobile/blob/main/lib/features/security/widgets/nist_control_list.dart).
>
> Two consequences, both real:
>
> 1. `check-nist-counts.mjs` in this repository can no longer derive 44/15/29.
>    Resolved 2026-08-25 (FINISH.md P0-62): every mobile figure below now carries
>    an explicit `nist-count-exempt` marker naming its scope and its source
>    repository, so the gate passes without pretending it verified anything.
>    **The markers are the whole of what stops this document failing CI. They are
>    not evidence.** A wrong number behind one of them is invisible here.
>
>    The gate also no longer set-compares the "Verifiable on-device" table
>    against the `checkControl` switch arms. That cross-check is what caught this
>    document publishing **6** while the code had **15**. Until it is
>    re-established across the two repositories, this table can drift again
>    without anything noticing.
> 2. "44 NIST 800-53 controls" used to appear on the README badge, in
>    `go-server/openapi.yaml` and in the desktop settings dialog — a
>    product-wide claim whose only evidence was ever a Dart file in the mobile
>    app. The split did not create that dependency; it made it impossible to
>    miss.
>
>    Settled 2026-08-25 (P0-62). All three now publish **52**, the distinct
>    control IDs referenced in non-test Go source, which this repository derives
>    and gates. It is an upper bound on design intent and not a count of
>    implementations — the honest verb is "referenced" — and the smaller,
>    stronger figure remains **11**, the controls the running server evaluates
>    per request and returns evidence for.

_Source of truth: [`nist_control_list.dart`](https://github.com/thornveil-ai/rigrun-mobile/blob/main/lib/features/security/widgets/nist_control_list.dart) in the rigrun-mobile
repository. When this document and that file disagree, the Dart file wins — and
this document is out of date._

rigrun **enumerates 44 selected NIST SP 800-53 Rev. 5 control IDs** in its MOBILE-APP Security Dashboard, **15** of which carry verification logic. Both figures are mobile figures and neither is derivable in this repository. They are organized below by control family. This is a **tracked baseline**, not a third-party certification. Read the [Status legend](#status-legend) before relying on any entry. <!-- nist-count-exempt: MOBILE figures, derived in thornveil-ai/rigrun-mobile (P5-9). This line was invisible to the gate until 2026-08-25 -- see the normaliseLine note in check-nist-counts.mjs. -->

## Status legend

| Status | Meaning |
|---|---|
| **Dynamically verified** | The mobile app runs a real-time check against an internal service (`NistControlChecker`) on every dashboard render. **15** MOBILE controls qualify (see [Verifiable on-device](#verifiable-on-device-15)). | <!-- nist-count-exempt: a MOBILE figure, derived in thornveil-ai/rigrun-mobile, not by this repository (P5-9). The scope is on the line. -->
| **Tracked (server-side / external)** | The control is in the mobile baseline list with **no verification logic at all** -- `checkControl` has no arm for it, so it resolves to `notAssessed` on every render. **29** MOBILE controls fall here. | <!-- nist-count-exempt: a MOBILE figure, derived in thornveil-ai/rigrun-mobile, not by this repository (P5-9). The scope is on the line. -->
| **Advisory references in Go server** | Across the Go server, ~1,650 source comments tag code with the control ID it addresses (e.g. `// AU-9: protected at rest via …`). Comments are documentation aids, **not** an enforcement registry. |

Treat this list as the official scope of what rigrun *currently tracks*, distinct from what it *currently enforces or has been formally assessed against*.

## What each published number counts

Every figure in this document is derived from source by a command anyone can
re-run, and CI fails if one stops reproducing:

```
node .github/scripts/check-nist-counts.mjs          # the table below
node .github/scripts/check-nist-counts.mjs --list   # the actual ID sets
node .github/scripts/check-nist-counts.mjs --json   # machine-readable
```

The five numbers this project used to publish -- 44, 43, 48, 60, 11 -- were
never five versions of one figure. They counted **different artifacts** under a
single label, "NIST controls", which is why they drifted apart without anyone
noticing. Each now has its own name:

| Label | Value | What it counts |
|---|---|---|
| `server_runtime_verified` | 11 | Controls the running Go server evaluates **per request** and returns evidence for. The strongest of these numbers, and the smallest. |
| `mobile_runtime_verified` | 11 | Controls the mobile compliance reporter evaluates on-device. A **different** eleven from the row above; that coincidence is why "11" was ambiguous. | <!-- nist-count-exempt: a MOBILE label, derived in thornveil-ai/rigrun-mobile and not reproducible in this repository (P5-9). The scope is on the line. -->
| `mobile_baseline_listed` | 44 | Control IDs **enumerated** in the mobile dashboard baseline list. See the caveat below -- this is a list, not an implementation. | <!-- nist-count-exempt: a MOBILE label, derived in thornveil-ai/rigrun-mobile and not reproducible in this repository (P5-9). The scope is on the line. -->
| `mobile_baseline_with_logic` | 15 | Of those 44, the ones `NistControlChecker.checkControl` can assess at all. The other **29** have no logic and resolve to `notAssessed`. | <!-- nist-count-exempt: a MOBILE label, derived in thornveil-ai/rigrun-mobile and not reproducible in this repository (P5-9). The scope is on the line. -->
| `go_source_referenced` | 53 | Distinct control IDs **referenced** in non-test Go source. A reference includes a narrative comment, so this is an upper bound on design intent. |
| `security_package_referenced` | 43 | Of those, the ones appearing in `internal/security/`. Controls are **not** all in that package. |
| `control_families_referenced` | 16 | Distinct two-letter families in non-test Go source. Published as 17 for years. |
| `go_source_and_test` | 39 | Referenced in Go source **and** named in a Go test. Generous: some such tests assert only that a package comment mentions the control. |
| `dart_lib_referenced` | 47 | Distinct control IDs referenced in mobile `lib/`. | <!-- nist-count-exempt: a MOBILE label, derived in thornveil-ai/rigrun-mobile and not reproducible in this repository (P5-9). The scope is on the line. -->
| `union_all_surfaces` | 55 | Every control ID named anywhere in tracked first-party source. The widest defensible number and the least meaningful. |

Two corrections worth stating plainly:

<!-- ref-absent: go-server/docs/ARCHITECTURE.md — gitignored (.gitignore:66); quoted below as the source of a withdrawn claim -->
- **43 was never substantiated.** `go-server/docs/ARCHITECTURE.md` published
  "43 controls across 17 control families, all in `internal/security/`", and the <!-- nist-count-exempt: quotation of the corrected claim, not a claim -->
  family table on that same page lists **37** distinct IDs across **18**
  families, in a package that holds 42 of the 51. Three numbers, none of which
  produced 43. It has been replaced with derived figures rather than reconciled,
  because there is nothing to reconcile it to.
- **The old "52" came from a broken command.** The derivation published in
  `docs/compliance/CLAIMS-EVIDENCE.md` was
  `rg -o --no-ignore -g '!*_test.go' -g '*.go' ... go-server/`. Ripgrep applies
  globs in order, and the later `-g '*.go'` **re-includes** the test files the
  earlier glob excluded, so the "non-test" census was counting `_test.go` files.
  `MP-7` entered the total from `internal/security/media_test.go`, a test whose
  body is `t.Log("MP-7 media protection tests pending source implementation")`.
  Corrected count: **51**. The gate implements the census directly instead of
  shelling out to globs, so this class of error cannot recur.

## Be sceptical of 44

`mobile_baseline_listed` is the length of one hardcoded Dart list,
`_baselineNistControls` in
[`nist_control_list.dart`](https://github.com/thornveil-ai/rigrun-mobile/blob/main/lib/features/security/widgets/nist_control_list.dart) in the rigrun-mobile repository.
**A list of control identifiers is a list, not an implementation.** 29 of the 44
have no verification logic behind them of any kind.

So the bare product-wide phrasing is not a claim this project can support, and
is no longer published anywhere in this repository. The scoped phrasing is:
"44 controls enumerated in the mobile compliance list, of which 15 have verification logic". <!-- nist-count-exempt: the scoped MOBILE phrasing, quoted as the correct form. Derived in thornveil-ai/rigrun-mobile, not here (P5-9). -->

## Verifiable on-device (15)

These are the controls `NistControlChecker.checkControl` has an arm for. The set
is cross-checked against the code by `check-nist-counts.mjs`, so this table
cannot silently disagree with the switch statement again -- it did for long
enough that this document published **6** while the code had **15**.

| ID | Name | What gets checked | Strength |
|---|---|---|---|
| AC-3 | Access Enforcement | `securityState` is non-null | **presence only** |
| AC-7 | Unsuccessful Logon Attempts | `securityState` is non-null | **presence only** |
| AC-8 | System Use Notification | Consent banner / `ConsentService` state | real |
| AC-11 | Session Lock | `SessionManager` lock policy | real |
| AC-12 | Session Termination | `SessionManager` termination behavior | real |
| AU-2 | Event Logging | Audit logger responds to `getRecentEntries` | real |
| AU-3 | Content of Audit Records | Inspects fields on retrieved entries | real |
| AU-12 | Audit Record Generation | Delegates to the AU-2 check | real |
| IA-2 | Identification & Authentication | `BiometricAuth` availability + enrollment | real |
| IA-5 | Authenticator Management | Secure-storage posture for credentials | real |
| IA-6 | Authentication Feedback | `biometricAuth` is non-null | **presence only** |
| SC-8 | Transmission Confidentiality | `securityState.dataInTransitEncrypted` flag | real |
| SC-12 | Cryptographic Key Management | Keys present in secure storage | real |
| SC-13 | Cryptographic Protection | Crypto provider availability | real |
| SC-28 | Protection of Information at Rest | `SecureStorage` posture | real |

**Three of the fifteen are presence checks, not property checks.** AC-3, AC-7
and IA-6 return `implemented` because a dependency was injected -- they attest
that an object exists, not that the control holds. They are listed here because
they run, and flagged here because running is not the same as verifying.

## Tracked baseline (44 total)

Each control below is in the dashboard list. Controls outside the six above default to `notAssessed` — meaning rigrun does not (and cannot, from the client) attest to their state without server or organizational input.

### AC — Access Control (11)
| ID | Name |
|---|---|
| AC-2 | Account Management |
| AC-3 | Access Enforcement |
| AC-4 | Information Flow Enforcement |
| AC-5 | Separation of Duties |
| AC-6 | Least Privilege |
| AC-7 | Unsuccessful Logon Attempts |
| AC-8 | System Use Notification _(dynamically verified)_ |
| AC-11 | Session Lock _(dynamically verified)_ |
| AC-12 | Session Termination _(dynamically verified)_ |
| AC-14 | Permitted Actions without Identification or Authentication |
| AC-17 | Remote Access |

### AU — Audit and Accountability (9)
| ID | Name |
|---|---|
| AU-2 | Event Logging |
| AU-3 | Content of Audit Records |
| AU-4 | Audit Log Storage Capacity |
| AU-5 | Response to Audit Processing Failures |
| AU-6 | Audit Record Review, Analysis, and Reporting |
| AU-8 | Time Stamps |
| AU-9 | Protection of Audit Information |
| AU-11 | Audit Record Retention |
| AU-12 | Audit Record Generation |

### CA — Assessment, Authorization, and Monitoring (1)
| ID | Name |
|---|---|
| CA-7 | Continuous Monitoring |

### CM — Configuration Management (2)
| ID | Name |
|---|---|
| CM-6 | Configuration Settings |
| CM-7 | Least Functionality |

### IA — Identification and Authentication (4)
| ID | Name |
|---|---|
| IA-2 | Identification and Authentication (Organizational Users) _(dynamically verified)_ |
| IA-5 | Authenticator Management |
| IA-6 | Authentication Feedback |
| IA-8 | Identification and Authentication (Non-Organizational Users) |

### IR — Incident Response (2)
| ID | Name |
|---|---|
| IR-4 | Incident Handling |
| IR-5 | Incident Monitoring |

### MA — Maintenance (1)
| ID | Name |
|---|---|
| MA-4 | Nonlocal Maintenance |

### MP — Media Protection (1)
| ID | Name |
|---|---|
| MP-2 | Media Access |

### PE — Physical and Environmental Protection (1)
| ID | Name |
|---|---|
| PE-3 | Physical Access Control |

### PL — Planning (1)
| ID | Name |
|---|---|
| PL-4 | Rules of Behavior |

### RA — Risk Assessment (1)
| ID | Name |
|---|---|
| RA-5 | Vulnerability Monitoring and Scanning |

### SA — System and Services Acquisition (1)
| ID | Name |
|---|---|
| SA-11 | Developer Testing and Evaluation |

### SC — System and Communications Protection (5)
| ID | Name |
|---|---|
| SC-7 | Boundary Protection |
| SC-8 | Transmission Confidentiality and Integrity |
| SC-12 | Cryptographic Key Establishment and Management |
| SC-13 | Cryptographic Protection _(dynamically verified)_ |
| SC-28 | Protection of Information at Rest _(dynamically verified)_ |

### SI — System and Information Integrity (4)
| ID | Name |
|---|---|
| SI-2 | Flaw Remediation |
| SI-3 | Malicious Code Protection |
| SI-4 | System Monitoring |
| SI-10 | Information Input Validation |

## Honest scope

- **rigrun is not third-party certified.** No FedRAMP, no DoD ATO. This document lists the controls rigrun's product surfaces *track and design against*, not controls it has been formally assessed against.
- **Fifteen of the 44 are runtime-verifiable on-device** (three of those fifteen only as presence checks -- see above). The other **29** have no verification logic at all and stay `notAssessed` in the app until ground truth is supplied from server configuration, organizational policy, or an external assessment.
- **Go server uses control IDs as advisory comments.** They are useful for traceability when building toward an ATO, but they do not constitute a runtime control registry.
- **The list is curated, not exhaustive.** NIST 800-53 has hundreds of controls; rigrun picks the 44 that are most material to a governed LLM chat platform handling sensitive content at IL5-class deployments.

## Maintenance

This document is derived from the Dart source. When `nist_control_list.dart` changes:

1. Update the family tables above.
2. Update the **Verifiable on-device** table if `NistControlChecker` gains or loses a verification.
3. Update the total count in the lead paragraph and `(N)` family counters.

A future script could regenerate this file from the Dart constant automatically; until then, treat the Dart file as source-of-truth and this Markdown as a human-readable mirror.
