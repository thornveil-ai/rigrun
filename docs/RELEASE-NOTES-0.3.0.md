# RigRun v0.3.0 — Release Notes

**Public beta** — local-first desktop AI assistant for Windows 10/11 x64, pairing a native Electron UI with a bundled Go server on top of Ollama. Source and issue tracker: [github.com/thornveil-ai/rigrun](https://github.com/thornveil-ai/rigrun).

---

## Release assets (Windows-only, unsigned)

This release publishes:

- `RigRun-0.3.0-win-x64.exe` — Windows 10/11 x64 NSIS desktop installer bundling `rigrun-server.exe` (**unsigned**)
- Standalone `rigrun-server-*` binaries (Windows, Linux, macOS)
- `SHA256SUMS` and identical `checksums-sha256.txt`

> **Unsigned installer notice:** No Authenticode code-signing certificate is configured for this release. **Windows SmartScreen will warn** when you launch `RigRun-0.3.0-win-x64.exe`. Verify the SHA-256 checksum against `SHA256SUMS` before choosing **More info → Run anyway**:
>
> ```powershell
> Get-FileHash .\RigRun-0.3.0-win-x64.exe -Algorithm SHA256
> ```

Linux and macOS desktop installers are **Experimental** — their build scripts stay in the repository ([docs/OPEN-WORK.md](OPEN-WORK.md#open-work-18-macos-linux-builds)), and no untested Linux or macOS desktop installer is published on this release.

---

## Feature scope (D21)

Every feature in RigRun is registered in `feature-registry.json` and tagged in the UI:

- **24 Core features (driven):** Local chat and streaming, model selection and VRAM recommendations (defaulting to Gemma 4 12B on 12–16 GB cards), Air-gapped mode, containerized Python code execution (`--network none` in Air-gapped mode) with persistent approval modes (**Ask every time**, **Don't ask for sandboxed tools**, **Never ask**), fixed not-run notice with one-click **Run with Tools** when Tools are off, web search with live provider diagnostics and explicit failure reporting, Quick and Standard research with Docker-free local PDF export, artifacts, projects, templates, styles, file and image attachments, instant semantic memory indexing across chats, conversation search/folders/pinning/rename/regeneration, Markdown/JSON/PDF export and import, and tamper-evident HMAC-chained audit logging (`~/.rigrun/audit.log` + `audit_chain.json`).
- **6 Preview features (tagged Preview in UI):** Build (agentic), Deep research, cloud API routing, Skills, Code Mode, and Share.
- **17 Experimental features (tagged Experimental in UI, hideable in `Settings → Capabilities`):** Elite training/model pool, image generation, voice input, Remote/Shared modes, LAN/tailnet discovery, Connectors, custom memory server, automatic updates (off by default on unsigned builds), Agentic UI QA, project documents, personal API keys, macOS/Linux desktop builds, untested GPU/CPU hardware tiers, and optional enterprise compliance chrome. Each links directly to its row in [docs/OPEN-WORK.md](OPEN-WORK.md).

---

## Hardware tested & known limitations

- **Tested hardware:** Run so far on one PC (a Windows 11 x64 desktop with an AMD Ryzen 9 9950X, 128 GB RAM, and AMD Radeon RX 9070 XT 16 GB GPU); tell us what happens on yours at [github.com/thornveil-ai/rigrun/issues](https://github.com/thornveil-ai/rigrun/issues).
- **Containerized tools require Docker:** Install Docker Desktop or Docker Engine yourself for container-isolated Python execution (`rigrun-sandbox:latest`). When no container runtime is present, Tools-on code execution runs on the host (with a clear warning in the approval dialog) and host code execution is blocked completely when Air-gapped mode is on.
- **Automatic updates are off by default:** Unsigned beta builds do not check for updates automatically; check [GitHub Releases](https://github.com/thornveil-ai/rigrun/releases) or trigger a manual check in `Settings → Backend`.
- **Single-owner local install:** RigRun is built for one owner per install. Chat files under `~/.rigrun/chat/*.json` are encrypted at rest (`ENC:`), while semantic memory facts (`memory/vectors.json`) and uploaded attachments (`files/`) are currently stored in plain text ([docs/OPEN-WORK.md](OPEN-WORK.md#open-work-24-encrypt-memory-and-uploads)). RigRun holds no third-party security assessment or accreditation.
- **Alternative inference engines:** Ollama is the driven local engine; `llama.cpp` and `vLLM` adapters exist in `go-server` and are untested end to end.

---

## Licence & contact

Free and open source under **AGPL-3.0-or-later** ([LICENSE](../LICENSE)). Commercial licences for closed-source use: `jesse@thornveil.ai`.

Security reports: use GitHub private vulnerability reporting at [github.com/thornveil-ai/rigrun/security](https://github.com/thornveil-ai/rigrun/security) or email `jesse@thornveil.ai` (see [SECURITY.md](../SECURITY.md)).
