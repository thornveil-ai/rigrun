<!-- Copyright (c) 2024-2026 Jesse Morgan -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- ref-absent: audit/V2_ELECTRON.md — named below in order to say it is NOT in the
     repository and why (FINISH.md P0-279). This document is the part a reader of the
     product's CSP needs; the corpus itself stays unpublished. -->

# ADR 0003 - Content-Security-Policy and transport risk acceptances

**Status:** ACCEPTED. These are the live acceptances for the policy the
shipping desktop app builds in `electron/main/window.ts`.

**Date:** 2026-09-21 (moved here; the acceptances themselves are dated by the
ledger rows they carry - P0-249, P0-269, P0-1680)
**Decision owner:** Jesse Morgan
**Applies to:** `rigrun-desktop/electron/main/window.ts` `buildCspPolicy()`
**Gated by:** `electron/main/__tests__/p0-269-csp-risk-acceptance.test.ts`,
`electron/main/__tests__/p0-1680-the-cleartext-connect-src.test.ts`,
`electron/main/__tests__/shell-security-controls.test.ts`

---

## WHY THIS DOCUMENT EXISTS, AND WHY IT IS HERE RATHER THAN WHERE IT WAS WRITTEN

Eight tracked files - two of them production source, six of them tests -
carried a comment telling the reader that the reasoning behind a security
control they were about to change lived in `audit/V2_ELECTRON.md`. That path
is not in the repository and by policy cannot be: the February-2026 desktop
audit corpus is untracked (`rigrun-desktop/.gitignore:98`) and is entry 3 of
`.github/scripts/check-private-material.mjs`'s KEEP-PRIVATE manifest, held
there pending the owner's posture call in FINISH.md P0-279. So every reader
who followed that instruction found nothing, and `check-dangling-refs.mjs`
reported it thirteen times.

Neither of the obvious moves is right. Publishing the corpus is the decision
P0-279 exists to hold open - it is 176 self-assessed findings, ~125 of which
its own disposition calls "unproven, not clean". Deleting the citations throws
away the measurement that the production CSP string depends on.

**The third option is that these three sections were never part of the audit.**
P0-249, P0-269 and P0-1680 are first-party adjudications this project wrote
*later*, into the audit document because that is where the finding they answer
sat. They are risk acceptances for a shipping control, and P0-279's first
consequence - the one it says needs no decision at all - is that *"a risk
acceptance nobody can diff is also a risk acceptance nobody can restore."*
So they move to where the control is. Nothing from the audit's own findings
moves with them; where one is referenced below it is referenced by its
identifier (`HIGH-03`, `ELEC-HIGH03`, `F-NET-01`), not by a path.

**What is NOT here.** The 176 findings, their severities, their evidence, and
the disposition that grades them. Those remain unpublished pending P0-279.

**Self-assessed.** No external assessment has been performed on this policy
and none is implied. That sentence is repeated at the end of each acceptance
below because each one has to carry it on its own.

---


<a id="p0-249"></a>
### `frame-src 'none'` — what the control costs (FINISH.md P0-249)

**A control that removes a feature says so.** The audit's PASSED-CHECKS table recorded
`frame-src 'none'` as a security PASS and said nothing about what it takes
away. It takes away the in-app PDF preview, and that was shipped as a dead
`<iframe>` in `features/chat/components/content-panel-file.tsx` rather than as
a stated limitation.

Measured, not inferred, against the byte-exact policy returned by
`buildCspPolicy(false, [])`:

- Real Chromium under that header: *"Framing 'blob:http://127.0.0.1:60010/...'
  violates the following Content Security Policy directive: frame-src 'none'.
  The request has been blocked."* So the object-URL repair that fixed every
  `<img>` (P0-241 / P3-403) does **not** reach an `<iframe>`.
- `srcdoc` iframes are **unaffected** — measured under the same header, an
  `<iframe srcdoc sandbox="allow-scripts">` loads normally. The artifact HTML
  preview, the React component preview and the HTML panel all use `srcdoc` and
  none of them is broken by this directive. **Exactly one feature is removed.**
- Relaxing the directive to `frame-src blob:` does **not** restore the
  feature. Headless Chromium permits the frame and never fires `load`; real
  Electron 40, in one hidden `BrowserWindow` carrying this app's own
  `webPreferences`, **wedges its main process** framing a `blob:` PDF — with
  `plugins: false` and with `plugins: true` — while an otherwise identical
  control run that omits only the PDF frame evaluates and exits 0. Electron
  does not enable the Chromium PDF viewer by default, so the frame degrades to
  a download, and this app installs no `will-download` handler (P0-160).

So the control is kept, the `<iframe>` is deleted, and the panel now states
that RigRun does not preview PDFs and points at the Download button, which
works. The only route to an in-app preview that relaxes no control is
rendering to a `<canvas>` with pdf.js; that is a dependency decision and is
not taken here.

Separately: the `<iframe src={data.url}>` could not have worked even with an
open `frame-src`, because `data.url` is a bearer-token-protected backend URL
and an `<iframe>` cannot send an `Authorization` header — P0-241 in a tag the
P0-241 sweep did not cover.
<a id="p0-269"></a>
### `'unsafe-inline'` — adjudicated on the merits, and given a reference that exists (FINISH.md P0-269)

**What was wrong, twice.** The audit's PASSED-CHECKS table recorded `Prod CSP has no 'unsafe-inline'
/ 'unsafe-eval' | PASS` while the production policy carried `'unsafe-inline'` on
BOTH `script-src` and `style-src`. Wave 47 split that into a PASS for
`unsafe-eval` and a FAIL for `unsafe-inline`. **The worse half was the
justification**: `buildCspPolicy`'s comment called the allowance "a known risk
acceptance (ELEC-CSP01, ELEC-MED03)", and

- **`ELEC-CSP01` is defined nowhere in this repository.** Not a row in
  `V2_TRIAGE.md`, not a finding in any other audit document, not a constant in
  any source file. Since this section it also appears in exactly two places —
  here, and in `buildCspPolicy`'s comment — both of them recording that it
  resolves to nothing. `p0-269-csp-risk-acceptance.test.ts` distinguishes those
  two mentions from a live citation per LINE, because its first version did not
  and could be defeated by this very paragraph.
- **`ELEC-MED03` is `V2_TRIAGE.md:208` — *"Window state restore lacks display
  bounds validation"*.** An unrelated finding about `screen.getAllDisplays()`.

That is a control counted as satisfied by the presence of a citation, which is
P3-358's defect arriving in an audit document. **A cited risk acceptance is one
that exists.** This section is the acceptance; `buildCspPolicy`'s comment now
points here and names nothing else.

#### THE MEASUREMENT

Instrument: the exported production bundle in `out/` (5 HTML pages, `output:
'export'`), served over HTTP with the byte-exact policy `buildCspPolicy(false,
[])` returns, with `app:` substituted by the serving origin because a plain
static server cannot register the custom scheme. **`'unsafe-inline'` is the only
variable across the three runs.** Real Chromium, console violations counted,
2026-09-13.

| run | `script-src` | `style-src` | violations on `/` | app state |
|---|---|---|---|---|
| baseline (the shipped policy) | `'unsafe-inline'` | `'unsafe-inline'` | **0** | renders |
| style tightened | `'unsafe-inline'` | — | **7**, all inline-style | renders |
| both tightened | — | — | **14** (7 style, 6 script, 1 downstream) | **dead — stuck on "Loading..."** |

#### `script-src`: THE ALLOWANCE IS CURRENTLY CORRECT

The 6 blocked scripts are Next.js App Router flight payloads
(`self.__next_f.push([1,"…"])`) carrying the RSC tree. Blocking them does not
degrade the app; it stops it. The accessibility snapshot under the strict policy
is the entire page:

```
- link "Skip to content"
- generic: Loading...
```

Across all 5 exported pages there are **28 inline `<script>` blocks, 13 distinct
SHA-256 hashes**.

**The comment's stated reason — "no server to mint nonces" — is true but
incomplete, and the incompleteness matters.** Chromium's own violation message
offers a hash for each inline script, and hashes need no server. Two real routes
exist and neither is a policy edit:

1. **Build-time hashes.** Emit the 13 `'sha256-…'` values as a build artefact
   and have `buildCspPolicy` read them at runtime. The obstacle is not the
   count: these payloads embed the per-build id (`wWay5bv5420AB8X2AVWyQ` in the
   bundle measured), so **every hash changes on every build**, and a literal
   list in `window.ts` would be stale the moment it was written. It has to be
   generated by the build and gated, or it is a worse lie than the allowance.
2. **A per-load nonce from the `app:` handler.** `index.ts:128` already
   constructs the `Response` itself, so it could rewrite the HTML and stamp a
   nonce on each inline script. The cost is that the nonce must also reach
   `onHeadersReceived`, which is where the CSP header is set — one per-load
   value shared across two interceptors.

**Decision: the `script-src 'unsafe-inline'` allowance STANDS.** Route 1 is the
one to take, and it is a build-system change rather than a security-review
action.

#### `style-src`: A WEAKER REASON, AND A CLOSEABLE ONE

**Hashes do not help here, and Chromium says so inside the violation itself:**
*"Note that hashes do not apply to event handlers, style attributes and
javascript: navigations unless the `'unsafe-hashes'` keyword is present."* The
script route does not transfer.

But the obstacle is far smaller than it looks. The renderer contains **2,357
`style={{…}}` props across 136 files** and **not one of them produced a
violation** — React applies those through the CSSOM
(`node.style.setProperty`), which CSP does not govern. What is blocked is only
what the STATIC EXPORT wrote into markup: **7 `style=` attributes on `/`, 43
across all 5 pages.**

Those 7 are the app shell's ground and its primary button
(`background-color:var(--c-bg-primary);color:var(--c-text-primary)`,
`background-color:var(--c-accent);color:var(--c-bg-primary)`,
`display:contents;opacity:0`, …), so blocking them is a visible first-paint
defect rather than a dead app — which is why this is a different finding from
the script one and must not be collapsed back into it.

**Decision: the `style-src 'unsafe-inline'` allowance STANDS FOR NOW, and is
recorded as CLOSEABLE.** Moving 43 attributes out of server-rendered markup and
into the stylesheet is bounded renderer work with no build-system dependency and
no need for `'unsafe-hashes'` — the weakest keyword in the policy would then be
gone. It is not done here because it touches shell components in another lane,
and because doing it in the same change as the adjudication would leave nobody
having checked the adjudication.

#### WHAT THIS ACCEPTANCE COVERS

- **Scope**: the PRODUCTION policy only. The dev policy additionally carries
  `'unsafe-eval'` and nothing here covers it.
- **Residual risk**: injected markup in the renderer would execute. The
  mitigations are real but partial, and are named rather than assumed:
  `object-src 'none'`, `frame-src 'none'`, `base-uri` and `form-action` pinned,
  `contextIsolation` on, `sandbox: true`, `nodeIntegration: false`, and — the
  one that bounds exfiltration — the `connect-src` allowlist `buildCspPolicy`
  builds from the configured backend origin rather than opening it.
- **What would invalidate it**: leaving `output: 'export'`, or the arrival of a
  build step that can emit script hashes. Either makes route 1 nearly free, and
  this acceptance should be revisited in the same change.
- **Self-assessed.** No external assessment has been performed on this policy
  and none is implied.


---

<a id="p0-1680"></a>
### The cleartext `connect-src` -- adjudicated, and `upgrade-insecure-requests` MEASURED AND REFUSED (FINISH.md P0-1680)

**What was wrong.** The audit's `HIGH-03` (also written `ELEC-HIGH03`) recorded the production
`connect-src` as a HIGH cleartext finding and offered two fixes. It was then
listed on the August disposition's *"Verified already fixed"* table, crediting a
function called `buildBackendOrigins` -- and `git log --all -S buildBackendOrigins`
returns nothing, so that function has never existed in any commit. The real one,
`readBackendOriginsFromPrefs`, has no `isDev` branch and did not close anything.
**The finding was never fixed and never properly accepted; it was cleared by a
citation.** That is [P0-269](#p0-269)'s defect arriving one document later, which
is why this section exists rather than a corrected table cell.

**And the test standing in for it was vacuous.** `shell-security-controls.test.ts`
asserted `expect(prod).not.toContain('localhost')` and `not.toContain('ws://')`
against `buildCspPolicy(false, [])`. The product's call is
`buildCspPolicy(isDev, readBackendOriginsFromPrefs())`, and that resolver never
returns `[]`. Both assertions were true of an input nobody constructs and FALSE
of the policy that ships. That half is not a judgement call and is fixed
regardless of the decision below: see
`electron/main/__tests__/p0-1680-the-cleartext-connect-src.test.ts`, which
refuses an empty origin list rather than accepting one.

#### THE POLICY, AS THE PRODUCT BUILDS IT

Obtained by CALLING `buildCspPolicy(false, readBackendOriginsFromPrefs())` with
no preference written -- a fresh install -- rather than by reading the source:

```
connect-src 'self' app:
  http://localhost:8787  ws://localhost:8787
  http://127.0.0.1:8787  ws://127.0.0.1:8787
  http://localhost:8096  ws://localhost:8096
  http://127.0.0.1:8096  ws://127.0.0.1:8096
```

**Eight origins, not six.** The row that opened this quoted six and omitted the
`127.0.0.1:8096` pair; both loopback spellings are emitted for both ports
because CSP treats `localhost` and `127.0.0.1` as different origins. 8787 is the
backend, 8096 the Rolling Memory alias, and both numbers MOVE -- they are
derived from `getBackendBaseUrl()` and `getRollingAliasPort()` rather than
written down (P0-205). There is no `upgrade-insecure-requests` anywhere.

#### `upgrade-insecure-requests`: MEASURED, AND IT IS THE WRONG FIX

HIGH-03's fallback recommendation is *"At minimum, add
upgrade-insecure-requests"*. Nobody had measured what that directive does to
the three backend shapes this product supports. Measured in real Chromium
(Playwright 1.58.2), one page served under the production policy's shape, three
`fetch` calls, every request recorded SERVER-SIDE by the URL the server saw --
`scripts/csp-uir-probe.mjs`, runnable both ways:

| target | directive ABSENT | directive PRESENT |
|---|---|---|
| `http://127.0.0.1:<port>` | reached, 200 | **reached, 200** |
| `http://localhost:<port>` | reached, 200 | **reached, 200** |
| `http://<lan-ip>:<port>` (Shared mode) | reached, 200 | **BLOCKED** |

With the directive present the server saw three requests instead of four, and
the console carried:

```
Connecting to 'https://100.64.0.7:<port>/probe-lan' violates the following
Content Security Policy directive: "connect-src 'self' app: ... http://100.64.0.7:<port> ..."
```

> The tailnet address in the console quotation above is substituted. The
> measurement was taken against a real peer; `100.64.0.7` stands in for it,
> from the synthetic range this repository uses for exactly this purpose
> (FINISH.md P0-151, P0-2502). A documentation address from RFC 5737 would
> be wrong here -- the client rejects those, so the quoted behaviour would
> stop reproducing. Nothing else in the block is edited.

**Two conclusions, and they point the same way.** `localhost` and `127.0.0.1`
are **potentially-trustworthy** origins, so Chromium does not upgrade them: the
directive is a **no-op for the exact case HIGH-03 was written about**. And it
DOES upgrade a LAN address, rewriting `http://<lan-ip>` to `https://<lan-ip>`,
which the same `connect-src` then blocks -- so adding it buys zero transport
protection on loopback and **breaks Shared mode**, a deployment the CSP's whole
dynamic half exists to serve. A CSP violation is console-only, so the user would
get a dead app and no sentence naming a cause.

**Decision: `upgrade-insecure-requests` is REFUSED**, on the measurement rather
than on preference. The probe is kept so the refusal can be re-checked when
Chromium's upgrade rules change, which is the only thing that would reopen it.

#### THE LOOPBACK CLEARTEXT: CORRECT, AND IT AGREES WITH A POSTURE ALREADY TAKEN

HIGH-03's primary fix is to move the Go backend to HTTPS on loopback. **That
decision has already been made, in the other direction, with its reasoning
written down** -- `go-server/internal/server/tls.go` (FINISH.md P0-5):

> TLS is available, and off by default. The default deployment is a single-user
> desktop bound to loopback [...] Forcing a self-signed certificate onto that
> deployment would make every client -- the Electron app, the Flutter app,
> curl, the health probe -- carry a "skip verification" switch, and a
> verification switch that ships in the off position stays off when the
> deployment later moves off loopback. That is a worse posture than plaintext
> loopback, which is at least honest about offering no transport protection.

TLS is one environment variable away (`RIGRUN_TLS=1`, or `RIGRUN_TLS_CERT` +
`RIGRUN_TLS_KEY`), and a half-configured pair refuses to start rather than
serving plaintext. `electron/main/cert-pinning.ts` is the client half and
deliberately does **not** apply remote-host pins to loopback, for the same
reason.

So the renderer permitting `http://127.0.0.1` and `http://localhost` is the CSP
**agreeing with the server it launched**, not an independent lapse. A
`connect-src` that named only `https://` would refuse the backend this process
starts, on every machine, by default.

**Decision: the loopback cleartext STANDS**, and it is recorded here rather
than left to be re-discovered. It is not a *finding* the product declined to
fix; it is the renderer half of an adjudicated transport posture.

#### THE RESIDUAL, WHICH IS A REAL ONE AND IS NOT LOOPBACK

`readBackendOriginsFromPrefs` also admits whatever `backend_url` holds, through
`addOrigin`, which accepts any `http:` **or** `https:` URL. Settings ->
Backend saves that preference with no scheme check
(`settings-backend-tab.tsx handleSave`). So a user who configures a Remote or
Shared backend as `http://<lan-host>:8787` gets a production CSP that permits
**cleartext to another machine**, and nothing in this document or the Go
server's posture covers that case -- the P0-5 reasoning is explicitly about a
loopback deployment.

**This is NOT fixed by tightening the CSP.** The CSP is derived from the user's
own configuration; refusing there produces a console-only block and an app that
silently will not talk to the backend its own Settings page accepted. The place
to refuse cleartext-to-a-remote-host is the **configuration validator**, where a
refusal can say why. Filed as `P3-1950`.

#### WHAT THIS ACCEPTANCE COVERS

- **Scope**: the PRODUCTION policy's `connect-src` only. `'unsafe-inline'` is a
  different finding with a different acceptance -- [P0-269](#p0-269) -- and the
  two must not be merged.
- **Residual risk**: traffic between the renderer and a loopback backend is
  readable by another process on the same machine that can already capture
  loopback, which on Windows requires administrative privilege. NIST SP 800-171
  3.13.8 is not met to the letter on that path; it is met by configuration
  (`RIGRUN_TLS`) rather than by default, and the default is stated rather than
  implied. The non-loopback case above is NOT covered -- it is open, and named.
- **What would invalidate it**: (a) the backend ceasing to be loopback-by-
  default, (b) Chromium changing which origins it treats as
  potentially-trustworthy, which would make `upgrade-insecure-requests` mean
  something here, or (c) `RIGRUN_TLS` becoming the default, which makes the
  whole question moot. Re-run `scripts/csp-uir-probe.mjs` for (b).
- **Self-assessed.** No external assessment has been performed on this policy
  and none is implied.
