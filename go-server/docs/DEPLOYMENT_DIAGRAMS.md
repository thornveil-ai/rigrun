# RigRun Deployment Diagrams

**Version:** 0.3.0-wired
**Classification:** UNCLASSIFIED
**Last Updated:** 2026-01-31

---

## 1. NIPR Workstation (Unclassified with Internet)

Standard developer/analyst workstation on an unclassified network with full
internet access. Both local Ollama and cloud OpenRouter are available.

```
┌─────────────────────────────────────────────────────────────────────────┐
│                        NIPR WORKSTATION                                 │
│                                                                         │
│  ┌────────────────────────────────────────────────────────────────┐     │
│  │                      Operating System                          │     │
│  │                  Windows 10/11 or Linux                        │     │
│  │                                                                │     │
│  │  ┌──────────────────────────────────────────────────────────┐  │     │
│  │  │                    RigRun Process                         │  │     │
│  │  │                                                          │  │     │
│  │  │  ┌────────────┐ ┌──────────┐ ┌───────────────────────┐  │  │     │
│  │  │  │ Bubble Tea │ │  CLI     │ │    HTTP API Server    │  │  │     │
│  │  │  │ TUI        │ │ Commands │ │    :8787 (optional)   │  │  │     │
│  │  │  │ (terminal) │ │ (rigrun  │ │    OpenAI-compatible  │  │  │     │
│  │  │  │            │ │  ask/    │ │                       │  │  │     │
│  │  │  │            │ │  status/ │ │                       │  │  │     │
│  │  │  │            │ │  audit)  │ │                       │  │  │     │
│  │  │  └─────┬──────┘ └────┬─────┘ └──────────┬────────────┘  │  │     │
│  │  │        │             │                   │               │  │     │
│  │  │        └─────────────┼───────────────────┘               │  │     │
│  │  │                      │                                   │  │     │
│  │  │              ┌───────┴───────┐                           │  │     │
│  │  │              │    Router     │                           │  │     │
│  │  │              │              │                            │  │     │
│  │  │              │  Classify ──▶ Complexity ──▶ Tier Select  │  │     │
│  │  │              └───────┬───────┘                           │  │     │
│  │  │                      │                                   │  │     │
│  │  │         ┌────────────┼────────────┐                     │  │     │
│  │  │         │            │            │                     │  │     │
│  │  │         ▼            ▼            ▼                     │  │     │
│  │  │  ┌───────────┐ ┌─────────┐ ┌──────────┐               │  │     │
│  │  │  │   Cache   │ │ Ollama  │ │ Cloud    │               │  │     │
│  │  │  │   Layer   │ │ Client  │ │ Client   │               │  │     │
│  │  │  │           │ │         │ │          │               │  │     │
│  │  │  │  Exact    │ │  HTTP   │ │  HTTPS   │               │  │     │
│  │  │  │  Semantic │ │  :11434 │ │  SSE     │               │  │     │
│  │  │  └───────────┘ └────┬────┘ └─────┬────┘               │  │     │
│  │  │                     │            │                     │  │     │
│  │  │  ┌──────────────────┘            │                     │  │     │
│  │  │  │  ┌────────────────────────┐   │                     │  │     │
│  │  │  │  │    Tool Executor       │   │                     │  │     │
│  │  │  │  │    8 agentic tools     │   │                     │  │     │
│  │  │  │  │    (read/write/edit/   │   │                     │  │     │
│  │  │  │  │     bash/glob/grep/    │   │                     │  │     │
│  │  │  │  │     websearch/fetch)   │   │                     │  │     │
│  │  │  │  └────────────────────────┘   │                     │  │     │
│  │  │  │                               │                     │  │     │
│  │  │  │  ┌────────────────────────┐   │                     │  │     │
│  │  │  │  │    Security Layer      │   │                     │  │     │
│  │  │  │  │  11 proven per request │   │                     │  │     │
│  │  │  │  │    Audit logging       │   │                     │  │     │
│  │  │  │  └────────────────────────┘   │                     │  │     │
│  │  │  │                               │                     │  │     │
│  │  └──┼───────────────────────────────┼─────────────────────┘  │     │
│  │     │                               │                        │     │
│  │  ┌──┴────────────────────────┐      │                        │     │
│  │  │     Ollama Runtime        │      │                        │     │
│  │  │     localhost:11434       │      │                        │     │
│  │  │                           │      │                        │     │
│  │  │  Model: gemma4:26b│      │                        │     │
│  │  │  GPU:   NVIDIA (local)    │      │                        │     │
│  │  │  VRAM:  8-24 GB           │      │                        │     │
│  │  └───────────────────────────┘      │                        │     │
│  │                                     │                        │     │
│  │  ┌─────────────────────┐            │                        │     │
│  │  │  ~/.rigrun/          │            │                        │     │
│  │  │  ├── config.toml    │            │                        │     │
│  │  │  ├── audit.log      │            │                        │     │
│  │  │  ├── conversations/ │            │                        │     │
│  │  │  ├── cache/         │            │                        │     │
│  │  │  └── keys/          │            │                        │     │
│  │  └─────────────────────┘            │                        │     │
│  └─────────────────────────────────────┼────────────────────────┘     │
│                                        │                              │
└────────────────────────────────────────┼──────────────────────────────┘
                                         │
                          ┌──────────────┴──────────────┐
                          │        HTTPS / TLS 1.2+     │
                          │     (standard Go crypto)    │
                          ▼                              │
┌─────────────────────────────────────────────────────────────────────────┐
│                           INTERNET                                      │
│                                                                         │
│  ┌───────────────────────────────────────────────────────────────────┐  │
│  │                     OpenRouter API                                │  │
│  │                     https://openrouter.ai/api/v1                  │  │
│  │                                                                   │  │
│  │  ┌─────────────┐ ┌─────────────┐ ┌────────────┐ ┌─────────────┐ │  │
│  │  │ Claude 3.5  │ │ Claude 3.5  │ │ Claude     │ │ GPT-4o      │ │  │
│  │  │ Haiku       │ │ Sonnet      │ │ Opus 4.5   │ │             │ │  │
│  │  │ $0.80/M in  │ │ $3/M in     │ │ $15/M in   │ │ $2.5/M in  │ │  │
│  │  │ $4/M out    │ │ $15/M out   │ │ $75/M out  │ │ $10/M out  │ │  │
│  │  └─────────────┘ └─────────────┘ └────────────┘ └─────────────┘ │  │
│  └───────────────────────────────────────────────────────────────────┘  │
│                                                                         │
│  ┌───────────────────────────────────────────────────────────────────┐  │
│  │                DuckDuckGo (web search/fetch tools)                │  │
│  └───────────────────────────────────────────────────────────────────┘  │
│                                                                         │
└─────────────────────────────────────────────────────────────────────────┘
```

**Config:** `deploy/configs/config-unclassified.toml`
**Install:** MSI via SCCM, .deb, .rpm, or direct binary
**Audit:** Enabled, HMAC-signed, halt-on-failure disabled
**Session:** 30 minute timeout, lock enabled, MFA optional

---

## 2. SIPR Air-Gapped Workstation (SECRET / IL5)

Fully air-gapped workstation on a SECRET network. No internet connectivity.
All inference is local via Ollama. Maximum security controls enforced.

```
╔═════════════════════════════════════════════════════════════════════════╗
║                  SIPR WORKSTATION (AIR-GAPPED)                        ║
║                  Classification: SECRET                                ║
║                                                                         ║
║  ┌ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┐  ║
║  │         SC-7 BOUNDARY: ALL EXTERNAL NETWORK BLOCKED             │  ║
║                                                                         ║
║  │  ┌────────────────────────────────────────────────────────────┐ │  ║
║     │              Operating System (STIG Hardened)              │     ║
║  │  │              Windows 10 LTSC or RHEL 8/9                   │ │  ║
║     │                                                            │     ║
║  │  │  ┌────────────────────────────────────────────────────┐   │ │  ║
║     │  │              RigRun Process (FIPS Binary)          │   │     ║
║  │  │  │              GOEXPERIMENT=boringcrypto             │   │ │  ║
║     │  │                                                    │   │     ║
║  │  │  │  ┌─────────────────────────────────────────────┐  │   │ │  ║
║     │  │  │  ██████ SECRET ██████ SECRET ██████████████  │  │   │     ║
║  │  │  │  │  Classification Banner (AC-8 / DoDI 5200.48)│  │   │ │  ║
║     │  │  └─────────────────────────────────────────────┘  │   │     ║
║  │  │  │                                                    │   │ │  ║
║     │  │  ┌────────────┐    ┌───────────────────────────┐  │   │     ║
║  │  │  │  │ Consent    │    │     Chat View             │  │   │ │  ║
║     │  │  │ Banner     │───▶│     Streaming             │  │   │     ║
║  │  │  │  │ (AC-8 req) │    │     Markdown render       │  │   │ │  ║
║     │  │  └────────────┘    └───────────────────────────┘  │   │     ║
║  │  │  │                                                    │   │ │  ║
║     │  │  ┌────────────────────────────────────┐            │   │     ║
║  │  │  │  │  Security Controls (enforced)      │            │   │ │  ║
║     │  │  │                                    │            │   │     ║
║  │  │  │  │  AC-4:  Classification→local only  │            │   │ │  ║
║     │  │  │  AC-7:  3 attempts, 30min lockout  │            │   │     ║
║  │  │  │  │  AC-8:  Consent mandatory          │            │   │ │  ║
║     │  │  │  AC-11: Session lock (15min)       │            │   │     ║
║  │  │  │  │  AC-12: Session timeout (15min)    │            │   │ │  ║
║     │  │  │  AU-5:  Halt on audit failure      │            │   │     ║
║  │  │  │  │  AU-9:  HMAC audit integrity       │            │   │ │  ║
║     │  │  │  IA-2:  Auth + MFA required        │            │   │     ║
║  │  │  │  │  IR-9:  Spillage detection (block) │            │   │ │  ║
║     │  │  │  SC-7:  Offline mode enforced      │            │   │     ║
║  │  │  │  │  SC-13: FIPS 140-2 crypto          │            │   │ │  ║
║     │  │  │  SI-7:  Startup integrity check    │            │   │     ║
║  │  │  │  └────────────────────────────────────┘            │   │ │  ║
║     │  │                                                    │   │     ║
║  │  │  │  ┌────────────────┐                                │   │ │  ║
║     │  │  │  Router         │  Mode: local-only             │   │     ║
║  │  │  │  │  paranoid=true  │  Cloud: BLOCKED               │   │ │  ║
║     │  │  │  offline=true   │  Web tools: DISABLED          │   │     ║
║  │  │  │  └────────┬───────┘                                │   │ │  ║
║     │  │           │ (localhost only)                        │   │     ║
║  │  │  │  ┌────────┴────────────────┐                       │   │ │  ║
║     │  │  │  Cache (encrypted)      │                       │   │     ║
║  │  │  │  │  AES-256-GCM, TTL: 4hr │                       │   │ │  ║
║     │  │  │  Max: 2000 entries      │                       │   │     ║
║  │  │  │  └─────────────────────────┘                       │   │ │  ║
║     │  │                                                    │   │     ║
║  │  │  │  ┌─────────────────────────┐                       │   │ │  ║
║     │  │  │  Tool Executor          │                       │   │     ║
║  │  │  │  │  (web tools disabled)   │                       │   │ │  ║
║     │  │  │  read/write/edit/bash/  │                       │   │     ║
║  │  │  │  │  glob/grep only         │                       │   │ │  ║
║     │  │  └─────────────────────────┘                       │   │     ║
║  │  │  └────────────────────────────────────────────────────┘   │ │  ║
║     │                        │ HTTP (loopback only)              │     ║
║  │  │  ┌─────────────────────┴───────────────────────────────┐  │ │  ║
║     │  │              Ollama Runtime                          │  │     ║
║  │  │  │              localhost:11434                         │  │ │  ║
║     │  │              Model: gemma4:26b               │  │     ║
║  │  │  │              GPU: NVIDIA (CUDA) or CPU              │  │ │  ║
║     │  └─────────────────────────────────────────────────────┘  │     ║
║  │  │                                                            │ │  ║
║     │  ┌─────────────────────────────────────────────────────┐  │     ║
║  │  │  │  ~/.rigrun/ (all encrypted, AES-256-GCM)           │  │ │  ║
║     │  │  ├── config.toml    (encrypt_config = true)         │  │     ║
║  │  │  │  ├── audit.log     (encrypt_audit = true, HMAC)    │  │ │  ║
║     │  │  ├── conversations/ (encrypted at rest)             │  │     ║
║  │  │  │  ├── cache/        (encrypt_cache = true)           │  │ │  ║
║     │  │  └── keys/         (ACL-protected keystore)         │  │     ║
║  │  │  └─────────────────────────────────────────────────────┘  │ │  ║
║     │                                                            │     ║
║  │  └────────────────────────────────────────────────────────────┘ │  ║
║                                                                         ║
║  │  ╳ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ╳ │  ║
║     ╳  NO NETWORK EGRESS   NO CLOUD    NO WEB FETCH    NO API  ╳     ║
║  │  ╳ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ╳ │  ║
║                                                                         ║
║  └ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┘  ║
║                                                                         ║
╚═════════════════════════════════════════════════════════════════════════╝
```

**Config:** `deploy/configs/config-secret.toml`
**Install:** Offline MSI via SCCM (`deploy/sccm/Install-Rigrun.ps1`) or offline .deb/.rpm
**Binary:** FIPS build (`scripts/build_fips.sh`)
**Admin-locked fields:** 30+ config fields locked to prevent user override
**Audit:** All encrypted, HMAC-signed, halt-on-failure enabled
**Session:** 15 minute timeout, lock mandatory, MFA required, 4hr auth sessions

---

## 3. TOC (Tactical Operations Center) Shared GPU Server

Multi-user deployment where a shared GPU server runs Ollama and RigRun's HTTP API,
serving multiple thin clients on the local network.

```
┌─────────────────────────────────────────────────────────────────────────┐
│                    TACTICAL OPERATIONS CENTER (TOC)                      │
│                    Classification: CUI or SECRET                        │
│                                                                         │
│  ┌─────────────────────────────────────────────────────────────┐       │
│  │                    GPU SERVER                                │       │
│  │                    (rack-mounted)                             │       │
│  │                                                              │       │
│  │  ┌─────────────────────────────────────────────────────┐    │       │
│  │  │                 RigRun Server                        │    │       │
│  │  │                 (FIPS binary)                        │    │       │
│  │  │                                                     │    │       │
│  │  │  ┌─────────────────┐  ┌──────────────────────────┐  │    │       │
│  │  │  │  HTTP API        │  │  Security Layer          │  │    │       │
│  │  │  │  :8787           │  │  Auth (IA-2) per request │  │    │       │
│  │  │  │                  │  │  Audit (AU-2) all reqs   │  │    │       │
│  │  │  │  /v1/chat/       │  │  Classification (AC-4)   │  │    │       │
│  │  │  │  completions     │  │  Rate limiting           │  │    │       │
│  │  │  │  /v1/models      │  │  RBAC (AC-5/AC-6)       │  │    │       │
│  │  │  │  /health         │  │                          │  │    │       │
│  │  │  │  /stats          │  │                          │  │    │       │
│  │  │  └────────┬────────┘  └──────────────────────────┘  │    │       │
│  │  │           │                                          │    │       │
│  │  │  ┌────────┴────────┐  ┌──────────────────────────┐  │    │       │
│  │  │  │  Router + Cache │  │  Tool Executor           │  │    │       │
│  │  │  │  (shared cache  │  │  (server-side tools)     │  │    │       │
│  │  │  │   across users) │  │                          │  │    │       │
│  │  │  └────────┬────────┘  └──────────────────────────┘  │    │       │
│  │  │           │                                          │    │       │
│  │  └───────────┼──────────────────────────────────────────┘    │       │
│  │              │ HTTP (loopback)                               │       │
│  │  ┌───────────┴──────────────────────────────────────────┐   │       │
│  │  │                Ollama Runtime                         │   │       │
│  │  │                localhost:11434                        │   │       │
│  │  │                                                      │   │       │
│  │  │  GPU: NVIDIA A100/H100 or similar                    │   │       │
│  │  │  VRAM: 40-80 GB                                      │   │       │
│  │  │  Models: gemma4:26b, gemma4:e4b, codestral     │   │       │
│  │  │  Concurrent: Multiple simultaneous requests          │   │       │
│  │  └──────────────────────────────────────────────────────┘   │       │
│  │                                                              │       │
│  │  ┌──────────────────────────────────────────────────────┐   │       │
│  │  │  /var/rigrun/ (server data, encrypted)               │   │       │
│  │  │  ├── config.toml    (admin-locked)                   │   │       │
│  │  │  ├── audit.log      (HMAC-signed, centralized)       │   │       │
│  │  │  ├── cache/         (shared, encrypted)              │   │       │
│  │  │  └── keys/          (HSM-backed or ACL keystore)     │   │       │
│  │  └──────────────────────────────────────────────────────┘   │       │
│  └─────────────────────────────────────────────────────────────┘       │
│              │                                                         │
│              │  LAN (TLS 1.2+, certificate pinning)                    │
│              │  Port 8787                                               │
│              │                                                         │
│  ┌───────────┴───────────────────────────────────────────────────┐     │
│  │                                                               │     │
│  │  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐       │     │
│  │  │ WORKSTATION  │  │ WORKSTATION  │  │ WORKSTATION  │  ...  │     │
│  │  │ #1           │  │ #2           │  │ #3           │       │     │
│  │  │              │  │              │  │              │       │     │
│  │  │ ┌──────────┐ │  │ ┌──────────┐ │  │ ┌──────────┐ │       │     │
│  │  │ │ RigRun   │ │  │ │ RigRun   │ │  │ │ RigRun   │ │       │     │
│  │  │ │ TUI      │ │  │ │ TUI      │ │  │ │ TUI      │ │       │     │
│  │  │ │ (thin    │ │  │ │ (thin    │ │  │ │ (thin    │ │       │     │
│  │  │ │  client) │ │  │ │  client) │ │  │ │  client) │ │       │     │
│  │  │ │          │ │  │ │          │ │  │ │          │ │       │     │
│  │  │ │ Points   │ │  │ │ Points   │ │  │ │ Points   │ │       │     │
│  │  │ │ to GPU   │ │  │ │ to GPU   │ │  │ │ to GPU   │ │       │     │
│  │  │ │ server   │ │  │ │ server   │ │  │ │ server   │ │       │     │
│  │  │ │ :8787    │ │  │ │ :8787    │ │  │ │ :8787    │ │       │     │
│  │  │ └──────────┘ │  │ └──────────┘ │  │ └──────────┘ │       │     │
│  │  └──────────────┘  └──────────────┘  └──────────────┘       │     │
│  │                                                               │     │
│  └───────────────────────────────────────────────────────────────┘     │
│                                                                         │
│  ┌───────────────────────────────────────────────────────────────┐     │
│  │  NETWORK BOUNDARY (SC-7)                                      │     │
│  │  ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─  │     │
│  │  If SECRET: Air-gapped, no external connectivity              │     │
│  │  If CUI:    Restricted egress, cloud limited to Sonnet max    │     │
│  └───────────────────────────────────────────────────────────────┘     │
│                                                                         │
└─────────────────────────────────────────────────────────────────────────┘
```

**Key Features:**
- Single GPU server handles inference for all workstation clients
- Shared cache reduces redundant inference across users
- RBAC (AC-5/AC-6) controls per-user permissions
- Centralized audit log for all user activity
- TLS 1.2+ with certificate pinning on the LAN segment
- Workstations run RigRun TUI configured to point Ollama URL at the server

**Workstation Config Override:**
```toml
[local]
ollama_url = "http://gpu-server.toc.local:8787"
```

---

## 4. Mobile Companion (Flutter) with Local RigRun

A Flutter mobile application connects to a local RigRun instance running the
OpenAI-compatible HTTP API server. The RigRun instance can be on the same
device (localhost) or on a nearby workstation accessible over the local network.

```
┌─────────────────────────────────────────────────────────────────────────┐
│                                                                         │
│  ┌───────────────────────────────────────┐                             │
│  │          MOBILE DEVICE                │                             │
│  │          (Android / iOS)              │                             │
│  │                                       │                             │
│  │  ┌─────────────────────────────────┐  │                             │
│  │  │     Flutter Companion App       │  │                             │
│  │  │                                 │  │                             │
│  │  │  ┌───────────┐ ┌────────────┐  │  │                             │
│  │  │  │  Chat     │ │  Model     │  │  │                             │
│  │  │  │  Screen   │ │  Picker    │  │  │                             │
│  │  │  │           │ │            │  │  │                             │
│  │  │  │  Markdown │ │  /v1/models│  │  │                             │
│  │  │  │  Render   │ │  endpoint  │  │  │                             │
│  │  │  │           │ │            │  │  │                             │
│  │  │  │  Stream   │ │            │  │  │                             │
│  │  │  │  Display  │ │            │  │  │                             │
│  │  │  └─────┬─────┘ └─────┬──────┘  │  │                             │
│  │  │        │             │          │  │                             │
│  │  │        └──────┬──────┘          │  │                             │
│  │  │               │                 │  │                             │
│  │  │  ┌────────────┴──────────────┐  │  │                             │
│  │  │  │  OpenAI-Compatible       │  │  │                             │
│  │  │  │  HTTP Client (Dart)      │  │  │                             │
│  │  │  │                          │  │  │                             │
│  │  │  │  POST /v1/chat/          │  │  │                             │
│  │  │  │       completions        │  │  │                             │
│  │  │  │  (SSE streaming)         │  │  │                             │
│  │  │  │                          │  │  │                             │
│  │  │  │  GET /v1/models          │  │  │                             │
│  │  │  │  GET /health             │  │  │                             │
│  │  │  │  GET /stats              │  │  │                             │
│  │  │  └────────────┬─────────────┘  │  │                             │
│  │  │               │                 │  │                             │
│  │  │  ┌────────────┴──────────────┐  │  │                             │
│  │  │  │  Connection Settings     │  │  │                             │
│  │  │  │                          │  │  │                             │
│  │  │  │  Host: workstation.local │  │  │                             │
│  │  │  │  Port: 8787              │  │  │                             │
│  │  │  │  TLS:  enabled           │  │  │                             │
│  │  │  └──────────────────────────┘  │  │                             │
│  │  └─────────────────────────────────┘  │                             │
│  │                                       │                             │
│  └───────────────────────┬───────────────┘                             │
│                          │                                              │
│                          │  HTTP / HTTPS                                │
│                          │  Port 8787                                   │
│                          │  (WiFi / USB tether / localhost)             │
│                          │                                              │
│  ┌───────────────────────┴───────────────────────────────────────────┐ │
│  │                  RigRun HOST                                      │ │
│  │                  (Workstation or same device)                     │ │
│  │                                                                   │ │
│  │  ┌───────────────────────────────────────────────────────────┐   │ │
│  │  │               RigRun Server Process                       │   │ │
│  │  │               internal/server/                            │   │ │
│  │  │                                                           │   │ │
│  │  │  ┌──────────────┐ ┌──────────┐ ┌──────────┐             │   │ │
│  │  │  │ HTTP Handler │ │ Router   │ │ Security │             │   │ │
│  │  │  │ :8787        │ │ + Cache  │ │ + Audit  │             │   │ │
│  │  │  │ Middleware:  │ │          │ │          │             │   │ │
│  │  │  │  Auth        │ │          │ │          │             │   │ │
│  │  │  │  Rate limit  │ │          │ │          │             │   │ │
│  │  │  │  CORS        │ │          │ │          │             │   │ │
│  │  │  └──────┬───────┘ └─────┬────┘ └──────────┘             │   │ │
│  │  │         │               │                                │   │ │
│  │  │         └───────┬───────┘                                │   │ │
│  │  │                 │                                        │   │ │
│  │  └─────────────────┼────────────────────────────────────────┘   │ │
│  │                    │ HTTP (loopback)                             │ │
│  │  ┌─────────────────┴────────────────────────────────────────┐   │ │
│  │  │              Ollama Runtime                               │   │ │
│  │  │              localhost:11434                               │   │ │
│  │  │              GPU inference                                │   │ │
│  │  └──────────────────────────────────────────────────────────┘   │ │
│  │                                                                   │ │
│  └───────────────────────────────────────────────────────────────────┘ │
│                                                                         │
└─────────────────────────────────────────────────────────────────────────┘
```

**Communication Protocol:**
- OpenAI-compatible REST API over HTTP/HTTPS
- Streaming via Server-Sent Events (SSE) for real-time token delivery
- Health endpoint for connection status monitoring

**Connection Scenarios:**
1. **Same device:** Flutter app connects to `localhost:8787` (on-device Ollama + RigRun)
2. **LAN workstation:** Flutter app connects to `workstation.local:8787` over WiFi
3. **USB tether:** Direct USB connection for field scenarios without WiFi

**Security Considerations:**
- TLS recommended for LAN connections
- Authentication required per request (IA-2)
- All requests audited server-side (AU-2/AU-3)
- Mobile app does not store conversation data locally (server-side only)
- Classification enforcement (AC-4) applies at the server layer

---

## 5. Network Flow Summary

```
┌──────────────────────────────────────────────────────────────────┐
│                     NETWORK FLOW MATRIX                         │
├──────────┬───────────────┬────────────────┬─────────────────────┤
│ Topology │ Outbound      │ Ports          │ Protocols           │
├──────────┼───────────────┼────────────────┼─────────────────────┤
│ NIPR     │ Internet      │ 443 (HTTPS)    │ TLS 1.2+, SSE      │
│          │ OpenRouter    │ 11434 (local)  │ HTTP (loopback)     │
│          │ DuckDuckGo    │ 8787 (API)     │ HTTP/HTTPS          │
├──────────┼───────────────┼────────────────┼─────────────────────┤
│ SIPR     │ NONE          │ 11434 (local)  │ HTTP (loopback)     │
│          │ (air-gapped)  │                │ FIPS ciphers only   │
├──────────┼───────────────┼────────────────┼─────────────────────┤
│ CUI      │ OpenRouter    │ 443 (HTTPS)    │ TLS 1.2+, FIPS     │
│          │ (restricted)  │ 11434 (local)  │ HTTP (loopback)     │
│          │               │ 8787 (API)     │ HTTP/HTTPS          │
├──────────┼───────────────┼────────────────┼─────────────────────┤
│ TOC      │ Depends on    │ 8787 (server)  │ TLS 1.2+, cert pin │
│          │ enclave class │ 11434 (local)  │ HTTP (loopback)     │
├──────────┼───────────────┼────────────────┼─────────────────────┤
│ Mobile   │ LAN only      │ 8787 (to host) │ HTTPS recommended   │
│          │ (to RigRun)   │                │ SSE streaming       │
└──────────┴───────────────┴────────────────┴─────────────────────┘
```

---

## 6. Installation Artifacts

```
┌────────────────────────────────────────────────────────────────────┐
│                    BUILD → PACKAGE → DEPLOY                        │
│                                                                    │
│  Source Code                                                       │
│       │                                                            │
│       ├──▶ go build ──────────────────▶ rigrun binary              │
│       │    (standard crypto)             (all platforms)            │
│       │                                                            │
│       ├──▶ GOEXPERIMENT=boringcrypto ─▶ rigrun-fips binary         │
│       │    scripts/build_fips.sh         (Linux only)              │
│       │                                                            │
│       ├──▶ scripts/build-msi.ps1 ─────▶ rigrun.msi                │
│       │    build/windows/rigrun.wxs      (Windows installer)       │
│       │                                                            │
│       ├──▶ scripts/build-deb.sh ──────▶ rigrun_*.deb               │
│       │    build/linux/debian/           (Debian/Ubuntu)            │
│       │                                                            │
│       ├──▶ scripts/build-rpm.sh ──────▶ rigrun-*.rpm               │
│       │    build/linux/rigrun.spec       (RHEL/CentOS)             │
│       │                                                            │
│       └──▶ scripts/sign-*.sh/ps1 ─────▶ Signed artifacts          │
│            (code signing)                                          │
│                                                                    │
│  Deployment Configs                                                │
│       │                                                            │
│       ├──▶ deploy/configs/config-unclassified.toml                 │
│       ├──▶ deploy/configs/config-cui.toml                          │
│       ├──▶ deploy/configs/config-secret.toml                       │
│       │                                                            │
│       └──▶ deploy/sccm/Install-Rigrun.ps1  (SCCM deployment)      │
│                                                                    │
│  Target: /etc/rigrun/config.toml (Linux)                           │
│          %PROGRAMDATA%\rigrun\config.toml (Windows)                │
└────────────────────────────────────────────────────────────────────┘
```
