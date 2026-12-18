Design notes. Not an assessment.

# RigRun — Capability Sheet

**Privacy-first, classification-aware AI chat that runs on your hardware.**
Desktop and terminal today; mobile is a coming-soon beta in its own repository
and is not in any app store. Local by architecture; cloud only by explicit,
priced choice.

Every security figure on this page is **self-assessed** and re-derivable from
the repository. There is no ATO and no third-party assessment of any kind; see
the Status section for what that means.

---

## The problem

Frontier AI chat assistants are cloud-only. For CUI and classified work that
is a non-starter — the data cannot leave the enclave, and "trust us" is not a
control. Teams either do without modern AI assistance or route sensitive text
to a commercial API and hope.

## What RigRun does

Runs a professional-grade AI chat application **on your own GPU**, with the
security posture the mission actually requires enforced **in code, in the
request path** — not described in a policy PDF.

| Capability | What it means | Proof |
|---|---|---|
| **Classification-aware routing** | CUI+ content is hard-blocked from cloud models; classification is decided server-side so a client cannot downgrade it | Enforced on every completion; the block is written to the audit log in real time, and -- since 2026-08-23 -- into a tamper-evident hash chain. Tamper-evident audit logging is the platform capability; this is not a claim that the whole log file is tamper-evident. See the next row |
| **Tamper-evident audit (AU-9)** | Every security event written on or after 2026-08-23 enters an HMAC hash chain with an external witness; the verifier detects **modified, forged, reordered and deleted** log entries, and reports what proportion of the log it covers. Read the deletion claim narrowly, because until 2026-08-25 it was simply false: `rigrun audit verify-integrity` printed `[PASS]` and exited 0 over an audit.log truncated to **zero bytes**, because it never called the one function that compares the log to the chain (P0-58). Deletion detection now works, and it works only for records whose chain entry is marked `hash_scheme: line-hmac-v1` -- records written by this build forward. A record that never entered the chain cannot be missed by anything, because nothing independent of the log ever recorded that it existed; on the reference install that is **every** record, and the command says so in as many words (`0 entr(ies) can`). Records predating that date carry no integrity marker. **State the coverage honestly, because it is small:** on the reference install (measured 2026-08-24) 99.3% of the 31,660-record active log is unmarked, and across the full 13-file corpus -- the audit records actually on disk -- **99.985% of 1,685,395 records are unmarked**. The active log is 1.9% of the corpus. Not retroactive, and deliberately not back-signed: re-signing history under today's key would manufacture the appearance of integrity rather than the fact of it | Live-demonstrable: a blocked request appears in `audit_chain.json` as you watch; `rigrun audit verify-integrity` prints the active-log coverage figure AND the whole-corpus figure (active log + rotated archives) under separate headings, and **exits non-zero** when the chain is broken. Both halves of this cell were stale and were corrected 2026-08-25 while fixing P0-58, because they were checked by running the command: the corpus measurement is called from `handleAuditVerifyIntegrity` (`MeasureAuditCorpus`, wired under P0-47) and an erased log exits **6**, not 0 -- verified on a scratch profile for record deletion, duplicate-pair deletion, first-record deletion, zero-byte truncation and record modification. A capability sheet that understates the product is the same defect as one that overstates it: both mean the sheet was not run against the build |
| **Local semantic memory** | Cross-conversation recall, entirely on-premise — the cloud products' best feature without the data leaving your machine | **Partly demonstrable, and the useful half is the part that is not yet proven.** `GET /health` reports the memory layer's state, and the DISABLED state is proven in a packaged build: the app draws a banner reading *"Memory layer offline — chat is using the direct backend. Conversation context is limited to this turn."* The ENABLED direction — store a fact in one chat, recall it by question in another — has **not** been observed end to end in a packaged build, so do not demo it as though it had. This row said "Store a fact in one chat, recall it by question in another" as its proof until 2026-09-15 |
| **Incident kill switch (IR-4)** | At a critical threshold the server flips read-only and can shut down gracefully, preserving the audit trail | Atomic flag checked on every mutating request |
| **On-device inference** | Local models by default; explicit, cost-visible cloud escape hatch when you choose it | Runs fully offline once a model is downloaded |
| **NIST 800-53 baseline** | Every figure below is derived by `node .github/scripts/check-nist-counts.mjs`, which fails CI if a published number stops reproducing. **11** controls the running server proves per request; **53** control IDs referenced in non-test Go source across 16 families (a reference is a mention, not an implementation), **43** of them inside `internal/security/`. The mobile figures this row used to carry -- 44 enumerated, 15 verified -- derived from a Dart file that is a separate repository as of FINISH.md P5-9, so nothing here can reproduce them and they are no longer published from this repository. Not a certification. | [COMPLIANCE-NIST-800-53.md] |

## Status

- Windows installer -- **unsigned**, because no code-signing certificate is
  configured (`Get-AuthenticodeSignature` on the built `.exe` returns
  `NotSigned`); static-export web + Electron desktop; Flutter
  mobile (a coming-soon beta in its own repository, not in any app store); Go
  backend (66 test packages, 4,698 test functions — re-derive with
  `git ls-files '*_test.go' | xargs grep -hoE '^func Test[A-Za-z0-9_]*' | wc -l`
  from `go-server/`; this line read "63 test packages, 3,400+" until 2026-09-15).
- Deployment profiles from single-user loopback to auth-ON enterprise.
- **No ATO, and no application for one is in progress.** This bullet read
  "ATO pending" until 2026-09-20 (P0-1772); "pending" says a package is before
  an Authorizing Official awaiting a decision, and none is. The posture is
  **self-assessed**: controls are implemented and tracked in
  `docs/compliance/COMPLIANCE-NIST-800-53.md` and `go-server/docs/STIG_CHECKLIST.md`, both
  of which state their own scope, and no third party has assessed any of it.
  No FedRAMP authorization, no DISA provisional authorization, no FIPS 140-2
  validation certificate, no STIG review by an assessor. We say so here because
  a pilot conversation that opens on an overstated posture ends badly for both
  sides.

---

_Full evidence: `docs/compliance/CLAIMS-EVIDENCE.md`. Thornveil LLC — licensing@thornveil.ai._
