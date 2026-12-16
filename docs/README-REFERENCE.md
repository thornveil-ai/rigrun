# RigRun

> Professional AI chat that runs on your hardware. Your AI. Your data. Your rules.
> **v0.3.0** — free, AGPL-3.0-or-later, no subscription, no account.

[![License](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue)](../LICENSE)
[![Go](https://img.shields.io/badge/Go-1.24+-00ADD8.svg?logo=go&logoColor=white)](../go-server/go.mod)
[![Electron](https://img.shields.io/badge/Electron-40-2B2E3A.svg?logo=electron&logoColor=9FEAF9)](../rigrun-desktop/package.json)
[![Flutter](https://img.shields.io/badge/Flutter-3.44.4-02569B.svg?logo=flutter)](https://github.com/thornveil-ai/rigrun-mobile)
[![Tests](https://img.shields.io/badge/tests-9%2C756%20in%20this%20repo-success)](#test-suite)
[![Public companion](https://img.shields.io/badge/public%20companion-rigrun--overview-blue)](https://github.com/thornveil-ai/rigrun-overview)

---

<p align="center"><em>Professional AI chat with research, artifacts, and code execution — desktop and terminal today, mobile in beta</em></p>

---

RigRun is a professional AI chat application that runs **on your hardware first**. A native desktop app (Windows and Linux; macOS gets the backend server only), a Go backend, and intelligent three-tier query routing. It costs nothing and there is no account to create. The mobile app is a **coming-soon beta** in [its own repository](https://github.com/thornveil-ai/rigrun-mobile) and is not in any app store; this page describes the desktop product unless it says otherwise.

RigRun is built with federal controls in mind; not assessed or certified. See [Security & Data Retention](#security--data-retention) and the unassessed design notes in [docs/compliance/README-SECURITY-NOTES.md](compliance/README-SECURITY-NOTES.md) for the control-mapping notes and runtime self-check endpoint (`GET /v1/admin/security/compliance`).

Your GPU handles the work. Your data stays on your machine. When you need frontier models, you choose to route to cloud — and you see exactly what it costs.

**The core principle**: Privacy isn't a feature toggle. It's the default architecture. Every query runs locally unless you explicitly decide otherwise.

---

## What's New

_Version numbers in this repository are gated: `node .github/scripts/check-versions.mjs`
derives the product version from `rigrun-desktop/package.json` and fails if any of
the six declarations disagrees. This heading used to read "v0.9 (February 2026)",
which matched none of them._

| Feature | What It Does |
|---------|-------------|
| **Vision & Image Analysis** | Attach images to chat, multi-image conversations, vision model detection |
| **Agentic Tool Use** | Multi-step tool calling with progress tracking and approval flow |
| **Artifacts** | Versioned code/documents/diagrams with side panel and streaming creation |
| **Projects & Workspaces** | Color-coded workspaces with classification floors and context documents |
| **Deep Research** | Multi-wave research with credibility scoring and PDF report generation |
| **Code Interpreter** | Docker-sandboxed execution with classification-aware security policy |
| **Local Image Generation** | ComfyUI/SD WebUI integration with progress tracking and gallery |

Plus: **9,756 tests in this repository** (see [Test Suite](#test-suite) for the breakdown and the command that counts each figure) and trade-secret-grade IP across 4 subsystems (admin-gated review).

**Not every row above is finished, and the ones that are not say so where they
are described.** Deep Research, Code Interpreter and Local Image Generation each
need a service RigRun does not install for you, and each has a named defect open
against it; Agentic Tool Use's *build* mode additionally needs a funded cloud
account. The [Features](#features) section states the limit under each one. This
table is what the product is for, not a claim that every cell is done.

---

## Table of Contents

1. [Install](#install)
2. [Build from Source](#build-from-source)
3. [Why RigRun](#why-rigrun)
4. [Features](#features)
5. [Platforms](#platforms)
6. [How Routing Works](#how-routing-works)
7. [Security & Compliance](#security--compliance)
8. [Architecture](#architecture)
9. [Test Suite](#test-suite)
10. [Configuration](#configuration)
11. [Tech Stack](#tech-stack)
12. [Contributing](#contributing)
13. [License](#license)

---

## Install

Grab a build from the [latest release](https://github.com/thornveil-ai/rigrun/releases/latest).
Nothing to sign up for, nothing to activate.

| Platform | What you get | File |
|----------|--------------|------|
| **Windows 10/11 (x64)** | Desktop app, backend bundled inside | `RigRun-<version>-win-x64.exe` (NSIS installer); standalone server at `rigrun-server-windows-amd64.exe` |
| **Linux (x64 / arm64)** | Desktop app, backend bundled inside | `RigRun-<version>-linux-x64.AppImage` or `.deb`; standalone server at `rigrun-server-linux-amd64` / `-arm64` |
| **macOS (Intel / Apple Silicon)** | **Backend server only — no desktop app** | `rigrun-server-darwin-amd64` / `rigrun-server-darwin-arm64` |
| **Any platform, from source** | Everything | [Build from Source](#build-from-source) |

### Read this before you run it

**Every RigRun binary is unsigned.** Code signing certificates cost money this
project does not spend — the entire launch budget is $45, and it went on the
copyright registration. That is a normal thing for an open-source project to do
and an abnormal thing to stay quiet about, so:

**Windows — SmartScreen will stop you.** You will see *"Windows protected your
PC — Microsoft Defender SmartScreen prevented an unrecognised app from
starting."* There is no Run button on that dialog until you click **More info**,
and then **Run anyway**. This is what an unsigned installer looks like; it is
not evidence of malware, and it is also not evidence of the opposite. Verify the
checksum first (below) and decide for yourself.

**macOS — there is no RigRun desktop app.** Shipping one means notarizing it,
notarizing means an Apple Developer Program membership at $99/year, and Apple's
fee waiver excludes sole proprietors. A *partially* signed Electron bundle is
worse than none: macOS refuses to load the Electron Framework on a Team ID
mismatch and "Open Anyway" does not rescue it, so the release deliberately
builds no `.dmg` at all rather than one that bricks on first launch
(`.github/workflows/release.yml`, the commented-out `mac` matrix entry, keeps
every signing gate in place for the day the $99 is spent).

What macOS does get is the Go backend server, cross-compiled for both
architectures. (Only the server — the administration CLI is a second binary and
the release does not publish it; build it from a clone with
`cd go-server && go build -o rigrun .`.) Download the server with `curl` rather
than a browser: files fetched by `curl` are not quarantined, so Gatekeeper never
prompts.

```bash
curl -fsSLO https://github.com/thornveil-ai/rigrun/releases/latest/download/rigrun-server-darwin-arm64
chmod +x rigrun-server-darwin-arm64
./rigrun-server-darwin-arm64 -port 8787
```

If you download it through Safari or Chrome instead, macOS attaches a quarantine
flag and refuses to run it; clear it with
`xattr -d com.apple.quarantine rigrun-server-darwin-arm64`.

From a clone, [`install.sh`](../install.sh) does the same thing and puts the binary
on your `PATH`: `sh install.sh`. It asks the release which assets it actually
publishes rather than guessing a filename, and if none matches your platform it
says so and prints the build-from-source path. **There is deliberately no
`curl … | sh` one-liner** — that would need a domain, and `rigrun.dev` does not
resolve.

> **There is no Homebrew tap.** `brew tap thornveil-ai/rigrun` does not resolve
> and neither does any other spelling — all four candidates were checked and
> every one 404s. A tap is the natural home for the macOS build and this line
> gets replaced with a `brew install` when one exists. Until then, promising one
> would be the same lie in a politer voice.

### Verify what you downloaded

Every release publishes `checksums-sha256.txt` covering every installer and
binary in it.

```bash
# macOS / Linux
curl -fsSLO https://github.com/thornveil-ai/rigrun/releases/latest/download/checksums-sha256.txt
sha256sum -c checksums-sha256.txt --ignore-missing
```

```powershell
# Windows PowerShell
Get-FileHash .\RigRun-0.3.0-win-x64.exe -Algorithm SHA256
# compare the hash to the matching line in checksums-sha256.txt
```

Releases also carry **build provenance attestations**, which prove a file was
produced by this repository's release workflow from a specific commit:

```bash
gh attestation verify RigRun-0.3.0-win-x64.exe --repo thornveil-ai/rigrun
```

Be clear about what that buys you: it is supply-chain provenance, and it removes
**zero** SmartScreen warnings. Sigstore's root of trust is not in the Microsoft
Trusted Root Program, so Windows has never heard of it. Attestations tell you
where a file came from; only a code-signing certificate tells Windows to stop
warning about it, and RigRun does not have one.

### After installing

RigRun needs a model, and **the app fetches one for you** — you do not need a
terminal for this. First launch walks you through an Engine step and a Model
step: if Ollama is missing, the Engine step downloads the official installer,
verifies its signature and refuses if that check fails; the Model step then
prices the download, warns you if the drive is short, shows real progress, and
resumes where it left off if you close the app mid-way. The desktop app starts
and manages its own backend, so there is nothing else to run.

Two honest exceptions to that:

- **Downloading a model later, from Settings → Models, does not work.** That
  tab's Download button abandons any download that takes longer than about
  30 seconds, so a multi-gigabyte model never finishes there. Until that is
  fixed, use the first-run Model step, or pull it outside RigRun:
  `ollama pull gemma4:12b`.
- **RigRun does not install Docker, ComfyUI or SearxNG.** Those gate Code
  Interpreter, Local Image Generation and Deep Research respectively, and each
  is a separate install you make yourself — see [Configuration](#configuration).
  Everything else in the app works without them.

---

## Build from Source

> Building or testing from source? Read **[CONTRIBUTING.md](../CONTRIBUTING.md)**
> first. It documents the things this Quick Start glosses over and that will
> otherwise cost you an hour each: Flutter must be 3.44.4 via `fvm`, Windows
> uses `py` not `python`, the desktop app has two source trees that `@/*`
> resolves across, `npm run lint` exits 1 on a recorded baseline (use
> `npm run check`), and `go test ./internal/orchestrator/` legitimately takes
> six minutes.

### Backend (Go)

```bash
cd go-server
go build -o rigrun-server ./cmd/serve
RIGRUN_ALLOW_DEV_AUDIT_WRITE=1 ./rigrun-server -no-auth -port 8787
```

The server generates its own AU-9 audit signing key the first time it starts and
keeps it in `~/.rigrun/.audit_hmac_key`, owner-only. There is nothing to export
and nothing to remember: the same key signs every later session, so the audit
chain verifies across restarts.

> **Why `RIGRUN_ALLOW_DEV_AUDIT_WRITE=1`.** A binary built inside a RigRun
> source checkout refuses by default to open a real profile at all — not just
> its audit log — because an agent smoke-testing a dev build against the live
> profile is how forgeable records got into it twice in one day. Setting the
> variable says "this dev build IS my install", which is what a from-source
> setup means. **The name is narrower than what it now permits**: it is kept for
> compatibility with every script and doc that already sets it, and it grants
> the whole profile. If you are only testing, redirect the profile instead and
> leave the guard on:
>
> ```bash
> HOME=/tmp/rigrun-test USERPROFILE=/tmp/rigrun-test RIGRUN_DATA_DIR=/tmp/rigrun-test/.rigrun \
>   ./rigrun-server -no-auth -port 8798
> ```
>
> A second instance needs its own port **and** its own profile. Two servers
> sharing `~/.rigrun` is not an error you will be shown; it is two applications
> writing one conversation store.
>
> The server prints `Profile root: …` as one of its first lines, and it will
> **refuse to start** rather than guess — if it cannot establish which profile
> it owns, or if something asks it for a second, different one mid-run, it stops
> with the reason. That is one guard at one place (`envutil.DataDir`) rather
> than a rule per subsystem.

### Administration CLI (audit, consent, compliance)

`rigrun audit`, `rigrun verify`, `rigrun consent` and the rest are a **different
binary** from the server, built from the module root. `rigrun-server` serves
HTTP and nothing else — it will refuse a subcommand rather than ignore it.

```bash
cd go-server
go build -o rigrun .
RIGRUN_ALLOW_DEV_AUDIT_WRITE=1 ./rigrun consent accept          # AC-8, once per profile
RIGRUN_ALLOW_DEV_AUDIT_WRITE=1 ./rigrun audit verify-integrity  # AU-9
```

`consent accept` is required once before any gated command when the optional startup
controls (AC-8, SI-7, SC-28) run for every invocation, and will otherwise stop
you with the remedy printed.

### Desktop

```bash
cd rigrun-desktop
npm install
npm run dev   # Electron app + dev UI; expects the backend on :8787
```

> The packaged desktop app **bundles and auto-starts** the Go backend — the
> manual backend step above is only for a from-source dev setup. See
> `npm run dist:all` to build an installer.

#### Pointing the dev UI at a different backend

`npm run dev` uses `:8787`. To run a second RigRun against a second backend —
which you must do if a copy is already running, because otherwise both write the
same profile — start the dev server with `RIGRUN_SERVER_URL` and its own
`NEXT_DIST_DIR` (`next dev` takes an exclusive lock on its build directory):

```bash
cd rigrun-desktop
RIGRUN_SERVER_URL=http://127.0.0.1:8799 NEXT_DIST_DIR=.next-alt npx next dev --webpack -p 3462
```

PowerShell:

```powershell
cd rigrun-desktop
$env:RIGRUN_SERVER_URL = 'http://127.0.0.1:8799'
$env:NEXT_DIST_DIR = '.next-alt'
npx next dev --webpack -p 3462
```

The variable is authoritative. In the browser the UI addresses its own origin
and the dev server's proxy decides where each call goes, so a UI started this
way reaches `:8799` **or it fails** — it will not fall back to `:8787` and quietly
show you the other instance's conversations. (`RIGRUN_SERVER_URL`, not
`RIGRUN_BACKEND_URL`: that one tells the *server* where its inference engine is.)

> Any `next dev` run with a non-default `NEXT_DIST_DIR` rewrites the tracked
> `next-env.d.ts` to reference that directory. It is Next.js doing it, not you;
> `git checkout -- rigrun-desktop/next-env.d.ts` when you are finished.

### Mobile

The Flutter app lives in its own repository:
**[thornveil-ai/rigrun-mobile](https://github.com/thornveil-ai/rigrun-mobile)**.
It is a coming-soon beta and is not published to any app store yet. Build
instructions, the Flutter 3.44.4 pin and the release process are in that
repository's README.

All apps work with [Ollama](https://ollama.ai) running locally. Install Ollama, pull a model (`ollama pull gemma4:12b`), start chatting.

---

## Why RigRun

Every AI chat app sends your data to someone else's servers. Every month, the subscription bills stack up. Every secure facility, every flight, every spotty connection — you're cut off from your tools.

RigRun inverts the equation.

### The Subscription Problem

| Service | Monthly | Your Data | Offline | Secure Facilities |
|---------|---------|-----------|---------|-------------------|
| ChatGPT Plus | $20 | Sent to OpenAI | No | No |
| Claude Pro | $20 | Sent to cloud | No | No |
| GitHub Copilot | $10-19 | Sent to GitHub | No | No |
| Cursor | $20 | Cloud-dependent | No | No |
| **RigRun** | **$0** | **Stays on device** | **Yes** | **Yes** |

For the rare cases where you need frontier models, RigRun routes through [OpenRouter](https://openrouter.ai) — pay per query, typically **$1-5/month** for heavy users instead of $50-80 in subscriptions.

### vs. Running Ollama Directly

Ollama gives you local inference. RigRun gives you a complete application on top of it:

| Feature | Raw Ollama CLI | RigRun |
|---------|----------------|--------|
| Native mobile app | No | **Coming-soon beta** — [its own repository](https://github.com/thornveil-ai/rigrun-mobile), not in any app store |
| Native desktop app | No | **Yes** (Windows and Linux; macOS gets the server only) |
| Conversation history | Manual | **Automatic with search** |
| Smart model routing | None | **On-device -> Ollama -> Cloud** |
| Cloud fallback | None | **OpenRouter (100+ models)** |
| Cost tracking | None | **Per-query and cumulative** |
| Vision / image chat | None | **Multi-image conversations** |
| Tool use / agents | None | **Multi-step with progress** |
| Artifacts | None | **Versioned code/docs/diagrams** |
| Project workspaces | None | **Classification-floor workspaces** |
| Deep research | None | **Multi-wave with PDF reports** — needs SearxNG, and Docker for the PDF |
| Code execution | None | **Docker-sandboxed interpreter** — needs Docker, which RigRun does not install |
| Image generation | None | **ComfyUI/SD WebUI** — needs one of those running; RigRun does not install either |
| Classification guard | None | **CUI content blocked from cloud** |
| Security compliance | None | **11 controls proven per request**, 52 referenced in source |
| MFA / biometric lock | None | **Not on desktop.** The TOTP routes are registered and the service behind them is never constructed, so enrollment answers `503 MFA service is not configured`. Biometric unlock is mobile-only. See [IA-2(1)](#what-the-server-proves-per-request) |

### Who Is This For

**Developers who value privacy.** Your code is your competitive advantage. Every query to cloud AI services sends your proprietary logic, architecture decisions, and business context to servers you don't control. RigRun keeps it local.

**Teams in secure environments.** SCIFs, classified networks, air-gapped systems, VPN-restricted corporate networks. RigRun with a local model works with zero network access.

**Anyone tired of subscriptions.** Your GPU is sitting idle while you pay $20/month for rate-limited cloud access. RigRun puts your hardware to work — free, unlimited, no rate limits.

---

## Features

### Core Chat Experience

- Full streaming responses with syntax highlighting, LaTeX math (KaTeX), and Mermaid diagrams
- Extended thinking with depth control: Quick (surface-level), Standard (balanced), Deep (thorough)
- Speculative streaming for instant-feel response initiation
- Auto-titling based on conversation content
- Conversation search, folders, pinning, export (Markdown/JSON)
- Keyboard-first design: Ctrl+N, Ctrl+K, Ctrl+Enter, Ctrl+Shift+Enter

### Vision & Image Analysis

- Attach PNG, JPEG, WebP, GIF images directly in chat
- Multi-image conversations with horizontal thumbnail strip
- Automatic vision-capable model detection with capability badges
- Image downscaling for optimal LLM processing (max 2048px)

### Agentic Tool Use

- Multi-step tool calling with real-time progress indicators
- Tool approval flow for sensitive operations
- Collapsible tool call blocks showing input, output, timing
- Cancel execution mid-flight with graceful cleanup
- Configurable tool registry with per-tool enablement

> **Two further modes ship in the composer's ＋ menu and neither is finished.**
> **Build (agentic)** plans and executes a multi-step build; its planner — the
> "architect" — is a **cloud** model, so on a local-only install the first step
> answers `412 no architect model configured`, and pointing it at a local model
> instead has not yet produced a plan within its planning budget. **It therefore
> needs a funded OpenRouter account to do anything at all**, which nothing in the
> app currently tells you. **Code Mode** opens and accepts a task, and plan
> generation currently returns `400 … backend returned an empty completion` on a
> small local model. Both are present because the surfaces around them are being
> proven; treat them as unfinished, not as features.

### Artifacts System

- Create and iterate on code, documents, Mermaid diagrams, and HTML
- Versioned artifacts with full history navigation
- Side panel with syntax highlighting, copy, download, fullscreen
- Streaming creation with shimmer animation feedback
- Inline artifact cards in chat messages

### Projects & Workspaces

- Color-coded project cards with icon customization
- Classification floor enforcement per project (CUI projects can't create UNCLASSIFIED chats)
- Custom instructions and system prompt prefixes injected into every conversation
- Context documents uploaded and attached to project scope
- Project-scoped conversation filtering in sidebar

### Deep Research

- LLM-driven research strategy planning with decomposed questions
- Multi-wave search execution via SearxNG + Brave
- Source credibility scoring: domain tier (40%) + recency (30%) + cross-references (30%)
- LaTeX-to-PDF report generation via Docker (pdflatex)
- Credibility badges (High / Medium / Low) per source
- Follow-up question generation for research continuation

> **Beta, and it needs two things you supply.** Search needs a SearxNG instance
> ([Configuration](#searxng-research)) and the PDF needs Docker with a TeX image;
> without them the pipeline runs against the Brave HTML fallback and the PDF
> button reports a failure rather than producing a file. A full run has been
> driven end to end, and the report panel **loses its contents when the app is
> reloaded** — the run is not lost, the rendered report is. Export the report
> before reloading.

### Code Interpreter

- Docker-sandboxed Python and JavaScript execution
- Classification-aware security: UNCLASSIFIED gets network, CUI gets air-gapped (`--network none`)
- SECRET and above: execution blocked entirely (fail-closed)
- Code validation: blocks reverse shells, base64 exploits, dangerous imports
- Terminal-style output with stdout/stderr separation
- Output file handling with download support

> **Beta, and it requires Docker, which RigRun deliberately does not install.**
> Docker Desktop needs WSL2 or Hyper-V, a reboot and its own licence acceptance,
> so RigRun will not run that install for you — install it yourself and RigRun
> uses it. The isolation is real and has been exercised with the daemon both
> reachable and unreachable; what is **not** finished is the reporting: the
> output block does not yet tell you which of those two happened, so a result
> does not state whether your code ran inside a container or was refused.

### Local Image Generation

- ComfyUI and Stable Diffusion WebUI provider support
- Real-time progress with step counter and percentage bar
- Resolution presets (512x512 through 1536x1536)
- Full parameter control: steps, CFG scale, sampler, seed, batch size
- Gallery view with metadata display (model, dimensions, timing)

> **Beta, and it needs a ComfyUI or SD WebUI server you run yourself**
> ([Configuration](#comfyui-image-generation)); RigRun installs neither.
> Generation and the gallery work; the **parameters shown beside an image
> restored from history are reconstructed defaults, not the ones that produced
> it.** Do not read them as a record of the generation.

---

## Platforms

### Go Backend

The server powering both desktop and mobile clients.

| Component | Details |
|-----------|---------|
| **HTTP/SSE server** | Real-time streaming with Server-Sent Events |
| **File-based storage** | JSON files — no database required, easy backup |
| **Ollama integration** | Local LLM inference with model management |
| **OpenRouter** | Cloud fallback with 100+ models and cost tracking |
| **SearxNG search** | Privacy-respecting metasearch for research pipeline |
| **Brave fallback** | HTML scraping when SearxNG is unavailable |
| **PDF generation** | LaTeX compilation via Docker (texlive) |
| **Docker sandbox** | Classification-aware code execution |
| **ComfyUI bridge** | WebSocket integration for image generation |

**Path:** [`go-server/`](../go-server/) — **5,217 test functions** in 837 files across 66 packages
(`git ls-files '*_test.go' | xargs grep -hoE '^func Test[A-Za-z0-9_]*' | wc -l`, from `go-server/`)

### Desktop (Electron)

| Feature | Details |
|---------|---------|
| **Chat interface** | Streaming with syntax highlighting, LaTeX, Mermaid |
| **Vision** | Multi-image conversations with thumbnail strip |
| **Tool use** | Agentic progress pills, collapsible tool blocks |
| **Artifacts** | Versioned side panel with code/docs/diagrams |
| **Projects** | Dashboard grid with classification badges |
| **Research** | Pipeline visualization with credibility scoring |
| **Code interpreter** | Terminal-style output blocks |
| **Image generation** | Prompt panel with parameter controls and gallery |
| **Keyboard-first** | Ctrl+N, Ctrl+K, Ctrl+Enter, 20+ shortcuts |
| **Security** | CSP, context isolation, certificate pinning. **Not** encrypted storage: see SC-28 below — encryption at rest is implemented but off unless you configure a key |

**Path:** [`rigrun-desktop/`](../rigrun-desktop/) — **4,333 Vitest cases** across 562 files + **206 Playwright E2E tests** across 26 spec files

### Mobile (Flutter)

On-device llama.cpp inference, remote Ollama, OpenRouter, smart routing, cost
tracking, a hard classification gate that stops CUI reaching a cloud provider,
MFA and biometric unlock.

**Repository:** [thornveil-ai/rigrun-mobile](https://github.com/thornveil-ai/rigrun-mobile)
— split out of this monorepo, AGPL-3.0-or-later, coming-soon beta.

---

## How Routing Works

Every query flows through a three-tier routing pipeline. Classification check is a hard architectural gate, not a policy layer.

```mermaid
graph LR
    Query[User query] --> Classify{Classify<br/>CUI / Secret / etc.}
    Classify -->|UNCLASS or cleared| Router{Routing mode}
    Classify -->|CUI or higher| Local[Hard-block cloud<br/>route to local only]
    Router -->|local| OnDevice[On-device<br/>llama.cpp<br/>~50ms]
    Router -->|local| LocalServer[Local server<br/>Ollama<br/>~100-200ms]
    Router -->|cloud| Cloud[OpenRouter<br/>Claude, GPT-4<br/>~500ms-2s]
    Router -->|auto| Smart[Smart routing<br/>by complexity]
    Router -->|hybrid| OnDevice
    Smart --> OnDevice
    Smart --> Cloud
    Local --> OnDevice
    Local --> LocalServer
```

**Routing modes:**

| Mode | Behavior |
|------|----------|
| `local` | Always use on-device or Ollama — never touch cloud |
| `cloud` | Always use cloud (for benchmarking or preference) |
| `auto` | Smart routing based on query complexity and classification |
| `hybrid` | Local first, cloud fallback on failure |

**Classification override:** Regardless of mode, queries classified as **CUI or higher** are **hard-blocked from cloud routing**. The cross-domain guard enforces this at the routing layer — it's not a policy, it's architecture.

---

## Security & Data Retention

RigRun is built for one owner per install. Do not share one server between several people: projects, skills, connectors and server settings are not separated between accounts.

RigRun is built with federal controls in mind; not assessed or certified. For the full unassessed control-mapping design notes, runtime self-check table, and evidence register, see [docs/compliance/README-SECURITY-NOTES.md](compliance/README-SECURITY-NOTES.md), [docs/compliance/COMPLIANCE-NIST-800-53.md](compliance/COMPLIANCE-NIST-800-53.md), and [docs/compliance/CLAIMS-EVIDENCE.md](compliance/CLAIMS-EVIDENCE.md).

### How long your conversations are kept

**Until you delete them. There is no age-based purge, and that is a decision
rather than an omission** (FINISH.md P0-1692). Nothing in RigRun deletes a
conversation because it is old: `internal/chat/store.go` has no TTL, no
scheduled purge and no retention setting, and none is planned. A silent timer
that removes a user's own writing is a worse default than none.

The asymmetry is worth stating plainly, because it is the reason this needed
saying at all: **audit records, API keys and the semantic cache all DO have
retention. User content is the one thing that does not.** So the behaviour was
already chosen — by default, for the whole life of the product — and was simply
never written down.

Two caveats, both of which are about the product as it stands rather than about
the policy:

- **"Delete" in the app permanently deletes the conversation.** Deleting a
  conversation calls `ChatStore.PermanentDelete` after verifying ownership and
  removes `chat/conv_<id>.json`, extracted memory vectors, share links, and
  attached files from disk immediately. Audit log records remain governed by
  audit retention (AU-11).
- **Encryption at rest is off by default**, as noted in [docs/compliance/README-SECURITY-NOTES.md](compliance/README-SECURITY-NOTES.md). Kept
  forever and kept in the clear are two separate facts and both apply on a
  default desktop install.

Your conversations are files under `~/.rigrun/chat`. You can delete them
yourself, and nothing here will put them back.

### Incident Response & Kill Switch

Incidents carry one of four severities — **low / medium / high / critical**
(`internal/security/incident.go`). The kill switch triggers on the CRITICAL
threshold: the server flips to read-only mode (atomic flag checked on every
mutating request) and can escalate to graceful shutdown, preserving the audit
trail. Incident state transitions are written to the audit log.

### Sandbox Classification Enforcement

| Classification | Network | Imports | Execution |
|---------------|---------|---------|-----------|
| **UNCLASSIFIED** | `--network bridge` | All allowed | Full access |
| **CUI / FOUO** | `--network none` | Network modules blocked | Air-gapped |
| **SECRET+** | N/A | N/A | **Blocked** (fail-closed) |

### Classification Routing

Content classification drives routing enforcement:

| Classification | Routing Policy | Enforcement |
|----------------|----------------|-------------|
| **UNCLASSIFIED** | Any tier (local, Ollama, cloud) | Standard routing |
| **CUI / FOUO** | **Local only** — never leaves device | Cross-domain guard hard block |
| **CONFIDENTIAL+** | **Denied** — requires separate system | Immediate rejection |

This isn't a configurable policy. The classification check runs **before** the routing decision. CUI content physically cannot reach a cloud API endpoint.

### Air-Gapped Operation

Both mobile and desktop work completely offline:

- **On-device models** run via llama.cpp with zero network access
- **Local Ollama** communicates over localhost only
- **All cloud endpoints** are blocked in offline/air-gapped mode
- **No analytics** — telemetry is opt-in only via Sentry DSN configuration. **One outbound call is not opt-in:** a packaged desktop build contacts GitHub Releases for an update check at launch and on an interval (`electron/main/updater.ts`), unless `RIGRUN_UPDATER_DISABLED=1` is set. That is opt-*out*, and it is on by default in exactly the build a new user installs

---

## Architecture

```
rigrun/
├── go-server/                        # Go backend server
│   ├── cmd/serve/                 # HTTP server entrypoint
│   ├── internal/
│   │   ├── auth/                  # JWT, MFA, session management
│   │   ├── chat/                  # Conversation service, artifacts
│   │   ├── cloud/                 # OpenRouter client, circuit breaker
│   │   ├── config/                # App configuration
│   │   ├── files/                 # Vision image processing
│   │   ├── imagegen/              # ComfyUI/SD WebUI providers
│   │   ├── ollama/                # Ollama API client, thinking
│   │   ├── research/              # Multi-wave research pipeline
│   │   │   ├── credibility.go     # Source credibility scoring  ⚡
│   │   │   ├── planner.go         # Research strategy generation
│   │   │   └── pdf_compiler.go    # LaTeX → PDF compilation
│   │   ├── router/                # Classification-based routing ⚡
│   │   ├── sandbox/               # Docker code execution        ⚡
│   │   ├── security/              # Security & audit controls    ⚡
│   │   │   ├── classification.go  # AC-4 enforcement
│   │   │   ├── incident.go        # IR-4/IR-6 kill switch
│   │   │   ├── audit/             # HMAC-verified logging
│   │   │   └── crypto/            # FIPS 140-2 wrappers
│   │   ├── server/                # HTTP handlers + SSE streaming
│   │   ├── storage/               # File-based JSON persistence
│   │   └── tools/                 # Tool definitions + execution
│   └── searxng/                   # Search engine config
│
├── rigrun-desktop/                # Electron desktop app
│   ├── electron/                  # Main process + preload
│   ├── apps/desktop/src/
│   │   ├── features/
│   │   │   ├── chat/              # Chat UI, message bubbles, panels
│   │   │   ├── projects/          # Project dashboard, cards, editor
│   │   │   └── sidebar/           # Navigation, settings tabs
│   │   ├── stores/                # 20 Zustand stores
│   │   ├── hooks/                 # Custom React hooks
│   │   └── lib/                   # API client, utilities
│   └── packages/                  # 6 internal packages
│
└── LICENSE                        # GNU AGPL v3 (full text)
```

*Items marked with ⚡ are trade-secret-grade subsystems — admin review required on changes (see [CODEOWNERS](../.github/CODEOWNERS)).*

### Design Principles

| Principle | What It Means |
|-----------|---------------|
| **Local-first** | All queries try on-device or local Ollama before cloud |
| **Privacy by default** | No telemetry and no data collection by default. Not "no phone-home ever": packaged desktop builds run an auto-update check against GitHub Releases unless `RIGRUN_UPDATER_DISABLED=1` is set. See the Air-Gapped Operation section |
| **Security as architecture** | Built with federal controls in mind; not assessed or certified. See [docs/compliance/README-SECURITY-NOTES.md](compliance/README-SECURITY-NOTES.md). |
| **Classification-aware** | CUI content physically cannot route to cloud providers |
| **Multi-platform** | Native mobile and desktop from shared design principles |
| **Zero trust network** | Isolated renderer, and certificate pinning on most -- not yet all -- mobile paths (see SC-17). Storage encryption is implemented but not enabled by default (see SC-28), so this principle is a design target the default install does not yet meet |

---

## Test Suite

Counted in **this repository only**, on 2026-08-26. Every row carries the command
that produces it; run them and they should still agree.

| Category | Tests | Framework | Files | Command |
|----------|-------|-----------|-------|---------|
| Go test functions | 5,217 | `testing` | 837 files, 66 packages | `git ls-files '*_test.go' \| xargs grep -hoE '^func Test[A-Za-z0-9_]*' \| wc -l` (from `go-server/`) |
| Desktop unit cases | 4,333 | Vitest | 562 files | `npx vitest run` — the figure it prints |
| Desktop E2E | 206 | @playwright/test | 26 spec files | `git ls-files 'apps/desktop/e2e/*.spec.ts' \| xargs grep -hcE '^\s*test(\.\w+)?\(' \| awk '{s+=$1} END {print s}'` |
| **Total** | **9,756** | | | |

Table-driven Go tests execute additional `t.Run` subtests at runtime, so 5,217
is a floor, not a ceiling. The Vitest figure is the runtime count over the
**tracked** suite; a static grep of `it(`/`test(` gives 3,865, because `it.each`
and loops mint the rest.

Every figure in this table is gated:
`node .github/scripts/check-readme-counts.mjs` re-derives it from the tree and
fails if the README stops matching. Add a test, update the row — deliberately,
because the alternative is what these numbers were before: unowned, and stale by
as much as 663.

> **This total used to be 6,840 and the badge used to say 6,800+.** Both
> included 2,745 Flutter tests from `rigrun_mobile/`, which has been [its own
> repository](https://github.com/thornveil-ai/rigrun-mobile) since the mobile
> split. A test suite in another repository is not this repository's test count.
> The Go figures were stale in the other direction: 3,409 functions across 270
> files was measured months before the count reached 3,932 across 500.

```bash
# Run all tests
cd go-server && go test -count=1 ./...          # Go (internal/orchestrator alone is ~6m)
cd rigrun-desktop && npm run check              # 25 gates: orphans, wiring, claims, lint, 3x typecheck, vitest, ...
cd rigrun-desktop && npx playwright test        # E2E
# Mobile tests run in the rigrun-mobile repository, not here.
```

`npm run check` is the desktop gate and exits 0. Raw `npm run lint` exits 1 on a
recorded 67-error baseline (`rigrun-desktop/eslint-baseline.json`, `totalErrors`)
— that is expected, not a regression. See
[CONTRIBUTING.md](../CONTRIBUTING.md).

---

## Configuration

### Cloud API (OpenRouter)

1. Get an API key from [openrouter.ai](https://openrouter.ai)
2. Enter it in Settings on either platform
3. Cloud routing becomes available for complex queries

### Local Ollama

The desktop app does all three of these for you on first run — this section is
for a from-source setup, or for pointing RigRun at an Ollama you already have.

1. Install Ollama: [ollama.ai](https://ollama.ai)
2. Pull a model: `ollama pull gemma4:12b`
3. Configure the server URL in Settings → Backend (default: `http://localhost:11434`)

Settings → Models is the wrong place to download one: see
[After installing](#after-installing).

### SearxNG (Research)

```bash
# Start SearxNG for the research pipeline
docker run -d -p 8888:8080 searxng/searxng
```

Configure in app settings or `config.toml`: `searxng_url = "http://localhost:8888"`

### ComfyUI (Image Generation)

```bash
# Start ComfyUI
cd ComfyUI && python main.py --listen 0.0.0.0 --port 8188
```

Configure: `comfyui_url = "http://localhost:8188"`

### Desktop authentication

**The desktop app authenticates.** It used to launch the Go backend with
`--no-auth` and this section used to describe that as the normal mode; both are
gone. On first start the server writes a local owner credential to
`~/.rigrun/local-credential.json` (owner-readable) and the app signs in with it,
so there is nothing for you to type and no account to create — but there is a
real login event behind every request, which is what makes session termination
(AC-12), lockout (AC-7) and JWT authentication (IA-2) mean anything.

`node .github/scripts/check-no-auth-launchers.mjs` scans every launcher in the
repository and fails if any of them starts an unauthenticated server. That gate
is why this paragraph can be stated flatly.

> **The flag still exists on the binary**, for a from-source dev loop where you
> want a server with no identity at all. Understand what you give up before you
> reach for it: with `--no-auth` there is no login event, so there is no session
> to terminate and the server says so at startup — `AC-12 | session idle timeout
> NOT enforced: no authenticated login event to bound` — and routes that require
> a scope refuse rather than being exempted. Ask your own server rather than
> trusting this line: `GET /v1/admin/security/compliance` reports each control
> with the evidence behind it. Do not use the flag on networked or multi-user
> systems. The server deployment (`docker-compose.production.yml`) always
> requires authentication — but note that **the Docker deployment is unsupported
> at launch**: it reports healthy while its published port is never bound, so an
> operator gets a green container serving nobody. The file says so at the top.
> RigRun is a desktop product; use the desktop app.

### Recommended Models

| Model | VRAM | Speed | Quality | Best For |
|-------|------|-------|---------|----------|
| `gemma4:e4b` | 4 GB | Fast | Good | Quick questions, low VRAM |
| `gemma4:12b` | 7.6 GB | Fast | Excellent | **Daily driver** (fits 16GB VRAM) |
| `deepseek-coder-v2:16b` | 10 GB | Medium | Excellent | Complex reasoning |
| `codestral:22b` | 13 GB | Slower | Premium | Best local quality |
| `llama3.1:8b` | 5 GB | Fast | Good | General purpose |

---

## Tech Stack

### Backend (Go)

| Technology | Purpose |
|------------|---------|
| **Go 1.24** | HTTP server, SSE streaming, business logic |
| **Ollama API** | Local LLM inference |
| **OpenRouter** | Cloud model access (100+ models) |
| **SearxNG** | Privacy-respecting metasearch |
| **Brave Search** | HTML fallback when SearxNG unavailable |
| **Docker** | Sandbox execution + PDF compilation |
| **pdflatex** | LaTeX -> PDF research reports |

### Desktop

| Technology | Purpose |
|------------|---------|
| **Electron 40** | Native desktop shell with secure IPC |
| **Next.js 16** | React framework |
| **React 19** | UI library |
| **Tailwind CSS 4** | Utility-first styling |
| **Zustand** | Lightweight state management (20 stores) |
| **Playwright** | End-to-end testing |
| **Vitest** | Unit testing |
| **DOMPurify** | XSS sanitization |
| **Shiki** | Syntax highlighting |
| **KaTeX** | LaTeX math rendering |
| **Mermaid** | Diagram rendering |

### Mobile

Flutter 3.44.4, Riverpod, Freezed, Hive (AES-256), Dio with cert pinning, and
llamadart for on-device llama.cpp inference. The full stack table lives with the
code in [thornveil-ai/rigrun-mobile](https://github.com/thornveil-ai/rigrun-mobile).

---

## Contributing

RigRun welcomes contributions under a Contributor License Agreement. See [CONTRIBUTING.md](../CONTRIBUTING.md) for details.

```bash
# Backend
cd go-server && go test -count=1 ./...

# Desktop
cd rigrun-desktop && npm install && npx tsc --noEmit && npx vitest run

# Mobile: cloned separately — see thornveil-ai/rigrun-mobile
```

All source files require copyright headers:

```
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
```

---

## License

**GNU Affero General Public License, version 3 or later** (`AGPL-3.0-or-later`) —
Copyright (C) 2024-2026 Jesse Morgan.

RigRun is free software. You may use, study, modify and redistribute it —
including commercially — under the terms of the AGPL. The complete licence text
is in [LICENSE](../LICENSE).

Two obligations are worth stating plainly, because they are the ones people miss:

- **If you distribute a modified version, you must release your changes under the
  AGPL too.** Linking RigRun into a closed-source product is not permitted.
- **AGPL section 13:** if you run a modified version and let users interact with
  it *over a network*, you must offer those users the Corresponding Source — even
  though you never handed them a binary. Running RigRun unmodified, or for
  yourself, triggers nothing.

Contributions are accepted under a Contributor License Agreement; see
[CLA.md](../CLA.md) and [CONTRIBUTING.md](../CONTRIBUTING.md).

**Licensing questions:** [licensing@thornveil.ai](mailto:licensing@thornveil.ai)

---

Your hardware. Your data. Your rules. No subscriptions, no compromises.

---

A Thornveil system. See [other Thornveil systems](https://github.com/thornveil-ai).
