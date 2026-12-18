# Contributing to RigRun

Welcome. RigRun is a local-first, multi-platform AI chat application: a Go
backend and an Electron/Next.js desktop app. The Flutter mobile app lives in
its own repository: [thornveil-ai/rigrun-mobile](https://github.com/thornveil-ai/rigrun-mobile).

**Every command in this document was run on a Windows machine on 2026-08-23 and
its real output recorded.** Where something exits non-zero on a clean checkout,
that is stated with the number, because a contributor who hits an unexplained
red gate assumes they broke it. Where a command could not be verified, that is
stated too.

---

## Code of Conduct

We are committed to a welcoming, harassment-free community. By participating you
agree to treat others with respect.

---

## Repository layout

```
rigrun/
├── go-server/          # Go backend — HTTP server, routing, auth, audit (75 packages)
├── rigrun-desktop/     # Electron + Next.js desktop app
│   └── packages/       # shared TS packages (npm workspace)
└── docs/               # published docs (most of docs/ is gitignored; see .gitignore)
```

**There is no root `package.json`.** Every npm command in this document runs
from `rigrun-desktop/`, and every Go command from `go-server/`. Running `npm` at
the repo root fails with "no such file".

The three stacks are independent. You can contribute to one without installing
the toolchains for the others.

> **Mobile has moved.** `rigrun_mobile/` was split into its own repository,
> [thornveil-ai/rigrun-mobile](https://github.com/thornveil-ai/rigrun-mobile)
> (AGPL-3.0-or-later, coming-soon beta). Nothing about the mobile app is built,
> tested or released from this repository any more, and its CI runs there. The
> reason for the split was not tidiness: the mobile app depended on a
> non-commercial package (`flutter_llama`, NativeMindNONC) that cannot be
> distributed under the AGPL, and its release workflows shared the `v*` tag
> namespace with the desktop release lane.

---

## Prerequisites, with the versions that actually work

| Stack | Tool | Version | Notes |
|---|---|---|---|
| Backend | Go | **1.24.1+** | `go-server/go.mod` declares `go 1.24.1`, `toolchain go1.24.12` |
| Desktop | Node.js | **20+** | CI pins 20; 25.x also works locally |
| Desktop | npm | 10+ | |

### Go: an older `go` on your PATH is fine

`go-server/go.mod` carries a `toolchain go1.24.12` directive. With the default
`GOTOOLCHAIN=auto`, Go downloads and uses that toolchain automatically even when
your installed Go is older. Verified: the machine used to write this has
`go1.22.5` on PATH, and inside `go-server/` `go version` reports `go1.24.12`.

If you have set `GOTOOLCHAIN=local`, unset it or the build fails on a version
error.

### Windows: it is `py`, not `python`

Helper scripts and most ad-hoc tooling assume Python. On Windows the launcher is
`py`:

```
$ python --version
bash: python: command not found

$ py --version
Python 3.12.8
```

Use `py` (and `py -m pip`). This is not a preference — on a standard Windows
install `python` genuinely is not on PATH.

### Mobile toolchain: not needed here

The Flutter/fvm setup that used to be documented here moved with the app to
[thornveil-ai/rigrun-mobile](https://github.com/thornveil-ai/rigrun-mobile),
where the version is pinned in-tree by a tracked `.fvmrc` (3.44.4) that CI
reads directly. You do not need a Flutter toolchain to contribute to this
repository.

---

## Backend (Go)

```bash
cd go-server

go build ./...        # ~7s, 75 packages
go vet ./...
go test ./...
```

### Two things that will surprise you

**1. The test suite is hermetic, and a new test package must opt in.**

Every test package redirects `HOME`/`USERPROFILE` to a temp directory via
`internal/testhome`. This exists because a test run once wrote real
`~/.rigrun/lockout_state.json` counters and locked the maintainer out of his own
account.

If you add a **new test package**, add a `hermetic_home_test.go` to it:

```go
package yourpackage

import "github.com/thornveil-ai/rigrun/internal/testhome"

func init() { testhome.Isolate() }
```

There are 68 of these files today, including in packages that plainly do not
need one. That is deliberate: deciding per package which ones "touch the home
directory" is exactly the reasoning that failed the first time. You will find
out immediately if you forget — `TestEveryTestPackageIsolatesHome` in
`internal/testhome` fails when a new test package appears without it.

**2. `internal/orchestrator` is slow.**

```
$ go test -count=1 ./internal/orchestrator/
ok   github.com/thornveil-ai/rigrun/internal/orchestrator   366.066s
```

**Just over six minutes**, and it is not hung. Go caches passing results, so a
second run returns `(cached)` instantly — use `-count=1` when you want a real
run.

While iterating, test only the package you are changing:

```bash
go test -count=1 ./internal/auth/
```

> CI runs `go test -v -timeout 5m ./...`. Since `internal/orchestrator` alone
> takes ~6m6s on a developer machine, that timeout is tighter than the suite it
> guards. A CI timeout on the Go job is a known infrastructure issue, not
> necessarily your change.

---

## Desktop (Electron + Next.js)

```bash
cd rigrun-desktop

npm ci --legacy-peer-deps    # what CI uses; plain `npm ci` can fail on peer deps
npm run dev                  # Next dev on :3456 + Electron
```

### `npm run check` is the gate — not `npm run lint`

```bash
npm run check
```

Runs **every gate**, all of them, every time, and prints a table. It does not
short-circuit on the first failure — that is the point. A red lint used to hide
a green typecheck and several hundred passing tests.

The gate list is `GATES` in `rigrun-desktop/scripts/check.mjs`, and it grows —
twice on the day this paragraph was written. This page said "five gates" until
2026-09-15, by which point the array was more than three times that. The
README's figure is now DERIVED from the array and gated by
`node .github/scripts/check-readme-counts.mjs`, so take the count from there or
from the array itself, never from a sentence someone typed.

Real output, captured 2026-09-15 on a development branch:

```
  PASS  orphans       1s   a module no product entry point can reach
  PASS  wiring        5s   an SSE event with no consumer, a consumer with no producer, or a switch that discards silently
  PASS  addresses     0s   an address the server reports, computed by the client instead
  PASS  specs         5s   a spec file no runner collects or TWO do, or a locator with no markup
  PASS  spec-assertions    0s   a test with no reachable assertion, or one that asserts its own fixture
  PASS  e2e-writes    0s   a Playwright dev server that could write into a real backend
  PASS  i18n          1s   a hardcoded user-facing string, or a t() key that does not resolve
  PASS  claims        0s   a user-facing string asserting an accreditation RigRun does not hold
  PASS  homework      0s   a user-facing string sending the reader to a terminal, a file, a website or another app
  PASS  public-claims    0s   a public document describing a capability the launch ledger does not call PROVEN
  PASS  mocks         0s   a test double that hand-lists a module the real one keeps growing
  PASS  long-call     2s   a client deadline inherited from the transport against an endpoint the server budgets longer for
  PASS  lint         20s   a new lint error, or any crash-class rule
  PASS  typecheck     2s   a type error in the app or the Electron main process
  PASS  typecheck:electron    1s   a type error in the Electron main/preload tsconfig
  PASS  typecheck:electron-tests    1s   a type error in the Electron main-process TESTS, which the ship tsconfig no longer sees
  PASS  test         92s   a failing unit test

check: all 17 gates passed.
```

**`npm run check` exits 0.** Verified — that table is the run, not a sketch of
one. The block it replaced showed five gates and an 11-second test step, and had
drifted far enough that a contributor comparing their own output to it would
reasonably conclude something was broken.

**Your run will show more rows than that capture**, and that is expected rather
than a discrepancy: a `secrets` gate landed a few hours after it, so a current
run prints eighteen. **Compare the verdict, not the row count** — the count is
derived in the README and the array is the list.

One known non-hermetic test to be aware of before you go hunting:
`electron/main/__tests__/backend-port.test.ts` reads the real machine's port
state, so its "spawns on the RESOLVED port" case fails on a box where **port
8096 is already bound** (Rolling Memory's default) and passes on one where it is
not. Both outcomes were observed on the same tree an hour apart. If that is your
only red, check `netstat` before you check your diff.

**`npm run lint` exits 1** — and that is expected:

```
$ npm run lint
✖ 193 problems (68 errors, 125 warnings)
EXIT=1
```

Those 68 errors are a recorded baseline, not new breakage. `npm run lint` is raw
`eslint .` and knows nothing about the baseline, so it stays red until the last
one is fixed. **Use `npm run check`.** Do not "fix" a red `npm run lint` on the
assumption that you caused it.

### How the lint baseline works

`eslint-baseline.json` records the known errors per file, and
`scripts/lint-gate.mjs` fails on anything *new*. **Read the count from
`totalErrors` in that file, not from prose** — it was 68 on 2026-09-15, and this
page said 85 for long enough that the baseline had shrunk by 17 underneath the
sentence. Two rules:

1. **The baseline can only shrink.** If you fix errors, regenerate it:
   ```bash
   npm run lint:baseline
   ```
   Leaving a fixed error in the baseline is how a baseline silently absorbs
   improvements and stops meaning anything. The gate rejects an increase.
2. **Some rules are never baseline-able.** `react-hooks/rules-of-hooks` is at
   zero and must stay there, baseline or not. It is a crash-class rule.

The 125 warnings are not gated.

### Two source trees, and `@/*` resolves to both

This is the most confusing thing about the desktop app.

```jsonc
// tsconfig.json
"@/*": ["./src/*", "./apps/desktop/src/*"]
```

| Tree | Files | What lives there |
|---|---|---|
| `rigrun-desktop/src/` | 25 `.ts`/`.tsx` | The **Next.js App Router root** — `src/app/layout.tsx`, `src/app/page.tsx`, providers, a few hooks |
| `rigrun-desktop/apps/desktop/src/` | 237 `.ts`/`.tsx` | Almost everything else — components, `lib/`, features |

So `@/lib/api` resolves to `apps/desktop/src/lib/api`, while `@/app/page`
resolves to `src/app/page`. Both are "the desktop source".

**`./src/*` is listed first, so it wins.** There are **zero** colliding paths
between the two trees today. Keep it that way: if you create `src/lib/api.ts`
while `apps/desktop/src/lib/api.ts` exists, every `@/lib/api` import silently
switches to your new file and nothing errors.

Before adding a file, check whether the same relative path exists in the other
tree. When in doubt put new components in `apps/desktop/src/` — that is where
the bulk of the app is — and reserve `src/` for App Router entry points.

`packages/*` is a real npm workspace, imported as `@rigrun/shared`,
`@rigrun/auth` and friends — not via `@/`.

### Running two dev servers at once

`next dev` takes an exclusive lock at `<distDir>/dev/lock`. To run a second
instance, override the dist dir:

```bash
NEXT_DIST_DIR=.next-scratch npm run dev
```

---

## Mobile (Flutter)

Not in this repository. See
[thornveil-ai/rigrun-mobile](https://github.com/thornveil-ai/rigrun-mobile).

---

## Code style

### Go
- `gofmt` (enforced), `go vet` clean.
- New test packages need `hermetic_home_test.go`. See above.

### TypeScript
- Strict mode.
- Functional React components with hooks; Zustand for state.
- No `console.log` in production paths.

### All languages

Every source file carries an SPDX header:

```
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
```

> That identifier is not optional and not a matter of taste: it is what makes a
> single copied file carry its licence with it. `.github/scripts/check-licence.mjs`
> fails CI if any tracked file declares a different one. Do not bulk-rewrite
> headers inside a feature PR — the conversion already happened, in its own pass.

- **No hardcoded secrets, API keys, credentials, or URLs.** Use configuration
  and environment variables. This is enforced by review and by history scanning.
- Classification-sensitive content must respect the routing rules.
- Security-critical code requires test coverage.

---

## About the ids in code comments

Comments and test names cite ids of the form `P0-<number>`, `FINISH.md` rows and "wave N".
They come from a private development log kept while the project was built with AI
coding agents under one maintainer's direction. That log is not published. The ids
are kept so that related changes can be found with a search. New contributions do
not need them.

## Submitting changes

### 1. Fork and branch

```bash
git clone https://github.com/<your-username>/rigrun.git
cd rigrun
git checkout -b feat/my-change
```

Branch naming: `fix/…`, `feat/…`, `chore/…`.

### 2. Pre-submission checklist

**Backend:**
- [ ] `go build ./...` clean
- [ ] `go vet ./...` clean
- [ ] `go test -count=1 ./<packages you touched>/` passes
- [ ] Any new test package has `hermetic_home_test.go`

**Desktop:**
- [ ] `npm run check` reports **all gates passed** (exit 0)
- [ ] If you fixed lint errors, ran `npm run lint:baseline` and committed the smaller baseline
- [ ] New files are in the correct one of the two source trees, and collide with nothing in the other

**All:**
- [ ] SPDX header on every new file
- [ ] No secrets, keys, or hardcoded URLs
- [ ] Any code you did not write yourself is identified in the PR description
      (see [Licensing and contributions](#licensing-and-contributions))

### 3. Open a pull request

Include **what** changed and **why**, **how to test it**, and any breaking
changes or migration notes.

**Then sign the CLA.** A bot will comment on the pull request asking you to, and
`CLA signed` must be green before anything merges — see
[Licensing and contributions](#licensing-and-contributions) below. Read section 8
of [`CLA.md`](CLA.md) first if you are employed, contributing for an
organisation, or a US Government employee.

---

## Reporting bugs

Open an issue at <https://github.com/thornveil-ai/rigrun/issues> with your OS,
the toolchain versions you used, reproduction steps, expected vs actual
behaviour, and logs or screenshots with sensitive data redacted.

For larger features, open an issue to discuss before investing significant time.

---

## Security

If you find a security vulnerability, **do not open a public issue.** Report it
through the **[Security tab](https://github.com/thornveil-ai/rigrun/security)**
(*Report a vulnerability*), which is private to the maintainers.

**[SECURITY.md](SECURITY.md)** is the full policy: what is in scope, what is
not, how long a reply should take, and the coordinated-disclosure terms. Read
the scope section before reporting — model output quality, and prompt injection
that only changes what the model *says*, are normal issues rather than security
reports.

Do not send vulnerabilities to `licensing@thornveil.ai`; that inbox handles the
CLA and licensing, and a report sent there will be delayed.

---

## Licensing and contributions

### You must sign the CLA. Nothing merges without it.

**RigRun is licensed under the GNU Affero General Public License v3.0 or later,
and that is the only licence it is offered under.** No paid tier, no commercial
edition. Your contribution ships to everyone under the AGPL, same as the rest.

The CLA exists so that one party can keep licensing every line — which is what
makes it possible to move to a later AGPL version, to enforce the AGPL against
someone ignoring it, and to grant an exception if that is ever genuinely needed,
without tracking down everyone who ever sent a patch. Thornveil has no commercial
offering and is not looking for one; section 3 of the CLA states the commitment
that keeps RigRun open-source-licensed for as long as it is published.

**Read [`CLA.md`](CLA.md).** It is short and it takes nothing from you: you keep
your copyright, and you keep every right to use, sell, or relicense your own
contribution however you want, to anyone. You are granting Thornveil a licence,
not ownership.

Signing takes one comment:

1. Open your pull request as normal.
2. A bot comments with a link to `CLA.md` and the sentence to post.
3. Reply on the pull request with **exactly**:

   > I have read the RigRun Contributor License Agreement and I hereby accept its terms.

4. The `CLA signed` check turns green. You sign once; it covers every future
   pull request.

`CLA signed` gates merges to `main`: a pull request without a signature cannot be
merged, by you or by a maintainer. Every commit author in the pull request must
have signed, so if you used `Co-authored-by:`, your co-author needs to sign too.

**Read section 8 of `CLA.md` before signing if any of these apply to you:**

- Your employment agreement assigns your work to your employer — most do. You may
  need a written waiver, or your employer may need to sign as an entity.
- You are contributing as part of your job. Sign as an entity, not as an
  individual: email `licensing@thornveil.ai`.
- You are a US Government officer or employee and wrote the code as part of your
  official duties. Under 17 U.S.C. §105 that work has no US copyright and the
  individual signature is the wrong instrument. Email first.
- The contribution touches export-controlled, ITAR, or classified subject matter.
  Do not submit it. Email first.

If you are submitting code you did not write — a vendored dependency, a snippet
from another project, or AI-generated code that reproduces a recognisable work —
say so in the pull request description. Section 7 of `CLA.md` covers how. Flagged
third-party code is routine; unflagged third-party code is the problem.

Questions about any of this: `licensing@thornveil.ai`.

---


Thank you for helping build a private, secure, local-first AI assistant.
