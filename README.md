# RigRun

> **v0.3.1 beta** — A local-first desktop AI assistant that runs on your own hardware. No account, no subscription.

[![License](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue)](LICENSE)
[![Status](https://img.shields.io/badge/status-beta-amber)](#status)
[![Go](https://img.shields.io/badge/Go-1.24+-00ADD8.svg?logo=go&logoColor=white)](go-server/go.mod)
[![Electron](https://img.shields.io/badge/Electron-40-2B2E3A.svg?logo=electron&logoColor=9FEAF9)](rigrun-desktop/package.json)

RigRun pairs a native desktop app with a bundled local Go server on top of [Ollama](https://ollama.ai) (**Windows 10/11 x64, driven**. Linux and macOS: build scripts, untested — [OPEN-WORK](docs/OPEN-WORK.md#open-work-18-macos-linux-builds); `llama.cpp` and `vLLM` adapters exist in the Go server and are untested end to end). Conversations, files, semantic memory, artifacts, and logs stay on your machine under `~/.rigrun/` unless you explicitly enable web search or add a cloud API key.

![RigRun asking for approval to run code in a container with no network, with Air-gapped mode on](docs/images/rigrun-chat.png)

---

## Three promises you can check yourself

1. **Provably offline.** Flip **Air-gapped Mode** on (`Settings → Routing` or the sidebar shield) and RigRun forces every turn onto local models, stops cloud health probes and update checks, disables web search and research, and withholds network and host-executing tools from the model. Don't trust the toggle — verify zero non-loopback packets yourself with `pktmon`, `tcpdump`, or Wireshark using [docs/VERIFY-OFFLINE.md](docs/VERIFY-OFFLINE.md).
2. **Tool use you control.** When Tools are enabled, Python and shell code run inside isolated Docker containers (`rigrun-sandbox:latest`, `--network none` when Air-gapped or classified) when a container runtime is present; with no container runtime, code runs on the host and the approval dialog says so before anything executes. You choose the approval posture in `Settings → Capabilities → Tool approvals`: **Ask every time** (default, showing the exact code and isolation level before anything runs), **Don't ask for sandboxed tools**, or **Never ask**. Every call and its output stay visible in the chat.
3. **A tamper-evident audit log of security and tool activity.** Sign-ins, sessions, conversation searches, tool approvals and refusals, tool runs, outbound network calls (web search, web fetch, research, and cloud completions), and Air-gapped toggles are recorded locally in `~/.rigrun/audit.log` with an HMAC-linked SHA-256 hash chain (`~/.rigrun/audit_chain.json`) so modified or deleted entries are detectable. Operational diagnostics and server startup events are written to `%APPDATA%\RigRun\logs\main.log`.

---

## Status

This release (`v0.3.1`) is a **public beta**, structured into **24 Core**, **6 Preview**, and **17 Experimental** features tracked in the app's feature registry and [docs/OPEN-WORK.md](docs/OPEN-WORK.md):

- **Works (24 Core):** Local chat, streaming, search, instant semantic memory across chats, containerized code tools (`--network none` when Air-gapped) with persistent approval modes, Air-gapped mode, web search with provider diagnostics, Quick and Standard research (with Docker-free PDF export), artifacts, projects, templates, styles, file and image attachments, export/import, and tamper-evident audit logs.
- **Preview (6 Preview):** Build (agentic), Deep research, cloud API routing, Skills, Code Mode, and Share — visible in the app with clickable **Preview** tags stating what is still unproven.
- **Experimental (17 Experimental):** Elite training/model pool, image generation, voice input, Remote/Shared modes, LAN/tailnet discovery, Connectors, custom memory server, automatic updates (off by default), Agentic UI QA, project documents, personal API keys, Linux/macOS packaging, additional GPU/CPU-only hardware tiers, and optional enterprise compliance chrome — tagged **Experimental** (hide them in `Settings → Capabilities → Show experimental features`) and listed in [docs/OPEN-WORK.md](docs/OPEN-WORK.md) for contributors to claim.
## How to run

See [docs/INSTALL.md](docs/INSTALL.md) or run the desktop installer (`RigRun-0.3.1-win-x64.exe`), or build `go-server` with `go build ./...` and `rigrun-desktop` with `npm install && npm run build`. Licensed under [AGPL-3.0](LICENSE).

- **Platforms & binaries:** Windows 10/11 x64, driven (NSIS installer bundling the Go server). Linux and macOS: build scripts, untested ([OPEN-WORK](docs/OPEN-WORK.md#open-work-18-macos-linux-builds)). The Windows installer (`RigRun-0.3.1-win-x64.exe`) is **unsigned**, so **Windows SmartScreen will warn** (*More info → Run anyway*); verify `SHA256SUMS` (or `checksums-sha256.txt`) before running. First-run setup can install Ollama and pull a model that fits your GPU VRAM; containerized code execution requires Docker Desktop / Docker Engine, which you install yourself (with no container runtime, code runs on the host and the approval dialog says so).
- **Hardware tested:** Run so far on one PC (a Windows 11 x64 desktop with an AMD Ryzen 9 9950X, 128 GB RAM, and AMD Radeon RX 9070 XT 16 GB GPU); tell us what happens on yours at [github.com/thornveil-ai/rigrun/issues](https://github.com/thornveil-ai/rigrun/issues).

---

## Install

Download `RigRun-0.3.1-win-x64.exe` and `SHA256SUMS` (or `checksums-sha256.txt`) from [GitHub Releases](https://github.com/thornveil-ai/rigrun/releases/latest). Because the Windows installer is **unsigned**, **Windows SmartScreen** will show a warning on first run — verify the SHA-256 digest below first, then choose **More info → Run anyway** if it matches.

| Platform | Status / Asset |
|---|---|
| **Windows 10/11 (x64)** | `RigRun-0.3.1-win-x64.exe` (desktop app + bundled server — driven) |
| **Linux & macOS** | Build scripts exist, untested ([OPEN-WORK](docs/OPEN-WORK.md#open-work-18-macos-linux-builds)); see [Build from source](#build-from-source) |

Verify your download before running it:

```powershell
# Windows PowerShell
Get-FileHash .\RigRun-0.3.1-win-x64.exe -Algorithm SHA256
# Compare against SHA256SUMS (or checksums-sha256.txt) from the same release
```

On first launch, the setup wizard detects your graphics memory, checks or installs Ollama, sizes the model download before transferring anything, and starts chatting locally.

---

## Build from source

Prerequisites: **Go 1.24+**, **Node.js 20+**, and a local **Ollama** daemon (`ollama pull gemma3:4b`).

```bash
git clone https://github.com/thornveil-ai/rigrun.git
cd rigrun/rigrun-desktop
npm ci

# 1. Compile the Go backend into resources/backend/:
npm run build:backend:win     # Windows
# npm run build:backend:mac   # macOS universal binary
# npm run build:backend:linux # Linux x64

# 2. Build the static React UI and Electron main process:
npm run build
npm run build:electron

# 3. Run in development mode (or package an installer with `npm run dist:win`):
npm run dev
```

Run the test suites from a full checkout:

```bash
cd go-server && go test ./...
cd ../rigrun-desktop && npm run check
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for development conventions, gate baselines, and standalone backend flags (`RIGRUN_ALLOW_DEV_AUDIT_WRITE=1`).

---

## Documentation & forking

- **[ARCHITECTURE.md](ARCHITECTURE.md)** — Two-page map of the Electron shell, React UI, Go server, message lifecycle, and `~/.rigrun/` data folder (plus [docs/PACKAGES.md](docs/PACKAGES.md) for all 74 Go packages).
- **[docs/VERIFY-OFFLINE.md](docs/VERIFY-OFFLINE.md)** — Step-by-step packet and socket capture guide for Windows, macOS, and Linux, with a real Windows 11 capture and honest Air-gapped boundaries.
- **[docs/FORKING.md](docs/FORKING.md)** — *"Build your own assistant in an afternoon"*: clone, build, run, customize, and package your own fork.
- **[docs/OPEN-WORK.md](docs/OPEN-WORK.md)** — Unfinished Preview and Experimental features (generated from the app's feature registry), each with its starting file, current state, and what "done" means.
- **[docs/recipes/](docs/recipes/)** — Short file-by-file guides:
  - [Add a tool](docs/recipes/add-a-tool.md)
  - [Add a model engine](docs/recipes/add-a-model-engine.md)
  - [Add a settings tab](docs/recipes/add-a-settings-tab.md)
  - [Change the system prompt](docs/recipes/change-the-system-prompt.md)
  - [Rebrand a fork](docs/recipes/rebrand-a-fork.md)
- **[docs/README-REFERENCE.md](docs/README-REFERENCE.md)** — Full feature matrix, routing architecture, data retention policy, and configuration reference (RigRun holds no third-party security assessment or accreditation).

---

## Licence

Free and open source under AGPL-3.0. Commercial licences for closed-source use: jesse@thornveil.ai

See [LICENSE](LICENSE) for the full GNU Affero General Public License v3.0 text (`AGPL-3.0-or-later`), [TRADEMARKS.md](TRADEMARKS.md) for fork naming rules, and [CLA.md](CLA.md) for contributor terms.
