# RigRun Architecture

RigRun is a desktop AI assistant made of three parts that run on your computer: an Electron shell, a static React user interface, and a local Go HTTP server.

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Electron Shell (rigrun-desktop/electron/main/)                          │
│  Starts/stops Go server, picks localhost port, manages Ollama,          │
│  runs auto-updater, tray/menus, and renderer egress policy.             │
│                                                                         │
│  ┌───────────────────────────────────────────────────────────────────┐  │
│  │ User Interface (rigrun-desktop/src/app/ + apps/desktop/src/)      │  │
│  │  Static Next.js/React export served over app://localhost          │  │
│  └─────────────────────────────────┬─────────────────────────────────┘  │
└────────────────────────────────────┼────────────────────────────────────┘
                                     │ HTTP / SSE on 127.0.0.1 only
                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Go Server (go-server/cmd/serve + 66 packages under internal/)           │
│  Owns chats, files, routing, tool approvals, research, and audit log.   │
└──────────┬─────────────────────────┬─────────────────────────┬──────────┘
           │                         │                         │
           ▼                         ▼                         ▼
    Model Engine              Docker Sandbox             Data Folder
  (Ollama 127.0.0.1:11434,   (rigrun-sandbox:latest,    (~/.rigrun/ or
   llama.cpp, or vLLM)        warm pool of 2,            RIGRUN_DATA_DIR)
                              --network none)
```

## The three parts

| Part | Where | What it does |
|---|---|---|
| Desktop shell | `rigrun-desktop/electron/main/` | Electron main process. Starts and stops the server (`backend-process.ts`, `quit-lifecycle.ts`), picks its port (`backend-port.ts`), manages the local model engine (`ollama-manager.ts`), the updater (`updater.ts`), the tray and menus (`tray.ts`, `menu.ts`), and what the renderer may connect to (`egress-policy.ts`). |
| User interface | `rigrun-desktop/src/app/` and `rigrun-desktop/apps/desktop/src/` | Next.js and React, exported as static files (`out/`) and loaded by the shell over `app://localhost`. `features/` holds one folder per area: `chat`, `conversations`, `sidebar`, `settings`, `artifacts`, `projects`, `discovery`, `elite`, `orchestrator`. Text lives in `locales/en/` (with `locales/ar/` kept in sync). |
| Server | `go-server/` | One HTTP server program (`cmd/serve`), 66 packages under `internal/` (74 Go packages in total; see [docs/PACKAGES.md](docs/PACKAGES.md)). It owns every chat, file, setting, and log. The interface talks to it over HTTP on `127.0.0.1` and nothing else. API schema: `go-server/openapi.yaml`. |

The server talks to a model engine (Ollama by default at `127.0.0.1:11434`, or `llama.cpp` / `vLLM`) and, for containerized code tools, to Docker (`rigrun-sandbox:latest`, a warm pool of two containers with `--network none`). User data is under `~/.rigrun/` (`RIGRUN_DATA_DIR` overrides it); desktop shell preferences and logs live under `%APPDATA%\RigRun` (`~/.config/RigRun` on Linux, `~/Library/Application Support/RigRun` on macOS).

## Follow one message

Each step names the log marker it writes, so you can watch a turn in `logs/main.log`.

1. The interface posts to `POST /v1/chat/completions` (streaming). Core routes are registered in `internal/server/server.go` (~61 `HandleFunc` registrations on the root mux, alongside extracted sub-services under `internal/server/*`).
2. The router picks a model and tier: `ROUTE_DECISION | model=... tier=Local` (`internal/router`). With `auto` routing and Tools on, the agent loop may switch to an installed tool-capable model: `AGENTIC_AUTO_SWITCH_TOOLS`.
3. Context is added: semantic memory and search hits (`internal/memory`, `internal/rag`, `internal/index`), optional file skills (`internal/skills`), and — when `shouldInjectArtifactPrompt` matches a deliverable request — per-turn nonce-bound artifact instructions: `ARTIFACT_PROMPT | injected=true`.
4. Air-gapped mode (`s.paranoidMode` / `offline.IsOfflineMode()`) is applied here: `tools.FilterToolsByClassification` (`internal/tools/classification.go`) withholds network (`WebSearch`, `WebFetch`) and host-executing tools from the tool list, while `offline.ValidateURLForOfflineMode` (`internal/offline/offline.go`) and `security.BoundaryProtection.ValidateDestination` (`internal/security/boundary.go`) refuse non-loopback outbound connections.
5. Without tools, the answer streams straight back. With tools, the agent loop runs (`internal/server/agentic_handlers.go`, tools in `internal/tools`): `AGENTIC_TOOLS | count=...`, then for each call `AGENTIC_TOOL_APPROVAL_NEEDED` or — when `tool_approval_mode` permits — `AGENTIC_TOOL_APPROVED | ... outcome=policy`, followed by `SANDBOX_EXEC` inside a container (`internal/sandbox`).
6. An `<artifact>` tag in the answer is checked against the turn's nonce and saved: `ARTIFACT_PERSISTED` or `ARTIFACT_TAG_REJECTED` (`internal/server/artifact_handlers.go`).
7. The turn is encrypted and saved (`internal/chat`, `internal/storage`) and a signed audit record is appended (`internal/security`, `~/.rigrun/audit.log`), alongside `AUDIT | action=...` log lines.

Research mode is a separate pipeline (`internal/research/pipeline.go`): plan, search in waves, parallel digest, gap review, report, and claim verification. Its log lines start with `[research]`.

## The data folder (`~/.rigrun/`)

Every entry under `~/.rigrun/` is enumerated and tested against `internal/security/wipe_manifest.go`.

### User content (removed by a data wipe)

| Entry | What it holds |
|---|---|
| `chat/` | Encrypted chat store (primary record of conversations and artifacts from the desktop app). |
| `conversations/` | Older HTTP conversation store. |
| `memory/`, `conversation_index_state.json` | Vector store embeddings/chunks and per-conversation indexing watermarks. |
| `memory_profiles/` | Facts the assistant was explicitly asked to remember about the user. |
| `cache.json`, `semantic_cache.json` | Exact-match and semantic prompt/response caches. |
| `feedback.db`, `feedback.db-wal`, `feedback.db-shm` | SQLite database of message ratings and feedback. |
| `projects/`, `project_docs/`, `folders/` | Projects, attached project documents, and conversation folders. |
| `research/`, `pdfs/` | Saved research reports and rendered report PDFs. |
| `shares/` | Shared conversation snapshots. |
| `skills/`, `templates/`, `prompt-templates/` | User-authored custom skills and prompt templates. |
| `files/`, `file_metadata/` | Uploaded file bytes and upload metadata. |
| `codebase/` | Extracted symbol/source index for repositories pointed at by the user. |
| `training/`, `builds/` | Fine-tuning datasets built from ratings, and agentic build workspaces. |
| `connectors/`, `tool_settings/`, `costs/` | User-defined connectors, `tool_approval_mode` choices, and per-session token/cost records. |
| `vram-footprints.json` | Measured GPU memory footprints per loaded model digest. |
| `sessions.json`, `session.json`, `current_session.json` | Active login session records and CLI scratch session state. |
| `tmp/`, `backups/` | Per-request audio transcription scratch files and full data-folder backup archives. |

### Keys, configuration, and audit trail (kept across a data wipe)

| Entry | What it holds |
|---|---|
| `config.toml` | User configuration (routing posture, budgets, endpoints). |
| `audit.log`, `audit_chain.json`, `audit_witness.txt`, `.audit_hmac_key`, `.audit_retired_keys.json` | Tamper-evident HMAC hash-chained audit trail and its signing keys (plus legacy `audit/` and `consent.log`). |
| `master.key`, `master.key.salt` | Encryption key and salt protecting encrypted stores on disk. |
| `local-credential.json` | Local-owner bearer credential used by the desktop shell to authenticate to its own server. |
| `auth/`, `mfa.key`, `session_hmac.key`, `.rbac_hmac_key` | User account and API-key records (`users.json`, `apikeys.json`), MFA secrets, and session/RBAC signing keys. |
| `checksums.json`, `.baseline_key` | File-integrity baseline and its signing key. |
| `lockout_state.json` (`.key`), `login_history.json` (`.key`) | Failed-login lockout counters and previous-login records with their HMAC keys. |
| `incidents.json`, `training.json`, `rules.json`, `routing_budget.json` | Security incident records, training/rules acknowledgements, and daily cloud spend counter. |
| `orchestrator/`, `tls/`, `whisper/` | Orchestrator endpoint config (`stack.json`), local TLS cert/key, and local Whisper STT binary/weights. |
| `sandbox/owners/`, `bin/`, `logs/`, `sessions/`, `benchmarks/` | Docker container lease files for crash recovery, CLI installer binaries, operational logs, and hardware benchmarks. |

## Where to change things

| I want to... | Start here |
|---|---|
| Add a tool the model can call | Define a `*tools.Tool` (with `RiskLevel`, `Permission`, `Isolation`, `RunsCodeOnHost`, `NetworkEgress`, and `Executor`) in `go-server/internal/tools/definitions.go` and register it in `NewRegistry()`. See [docs/recipes/add-a-tool.md](docs/recipes/add-a-tool.md). |
| Change when the app asks before running a tool | `go-server/internal/server/tool_approval.go` (`evaluateToolApprovalPolicy`), setting `tool_approval_mode`. |
| Add a model engine | Add a `BackendType` and implement `StreamingBackend` (plus optional `ModelManager`) in `go-server/internal/backend/`, wire it in `backend.New` (`factory.go`), using `internal/llm/types.go`. See [docs/recipes/add-a-model-engine.md](docs/recipes/add-a-model-engine.md). |
| Change model choice | `go-server/internal/router`, hardware detection and VRAM fit catalogue in `go-server/internal/detect/modelfit.go`. |
| Add a settings tab | Add a pane in `rigrun-desktop/apps/desktop/src/features/settings/` and wire its tab key in `features/sidebar/settings-dialog.tsx` and `stores/sidebarStore.ts`. See [docs/recipes/add-a-settings-tab.md](docs/recipes/add-a-settings-tab.md). |
| Change the system prompt | `injectIdentityForModel` and `reasoningSystemPrompt` in `go-server/internal/server/server.go`. See [docs/recipes/change-the-system-prompt.md](docs/recipes/change-the-system-prompt.md). |
| Change any text on screen | `rigrun-desktop/apps/desktop/src/locales/en/*.json` (keep `locales/ar/*.json` keys matched for `npm run i18n:gate`). |
| Change what the app may connect to | `go-server/internal/offline` and `internal/security/boundary.go` (server), `rigrun-desktop/electron/main/egress-policy.ts` (shell). |
| Rename it for a fork | App ID, `productName`, and GitHub `publish` block (`rigrun-desktop/electron-builder.yml`, `rigrun-desktop/package.json`), icons (`rigrun-desktop/resources/icon.ico`, `icon-512.png`, `public/favicon.svg`), Go module path (`go-server/go.mod` and imports, CLI updater repo in `go-server/internal/updater/updater.go`), public repo constant (`rigrun-desktop/apps/desktop/src/lib/public-repo.ts`), and data directory (`go-server/internal/envutil/datadir.go`, `go-server/internal/config/config.go`, `rigrun-desktop/electron/main/data-dir.ts`, `rigrun-desktop/resources/installer/installer.nsh`). See [TRADEMARKS.md](TRADEMARKS.md) and [docs/recipes/rebrand-a-fork.md](docs/recipes/rebrand-a-fork.md). |

## Touch with care

- `internal/security` (~31,800 lines, imported by 18 packages): the audit log, HMAC chain verification, and the wipe manifest (`TestWipeManifestNamesEveryDataDirEntry`).
- `internal/server/server.go` (~9,900 lines): root route table and core handlers. Prefer adding new routes in an extracted sub-package (`internal/server/<area>api/`).
- `internal/tools` permission code: read the `P0-34` (`definitions.go`, `executor.go`) and `P0-77` (`definitions.go`, `grants.go`) comments first; both document past authorization holes.
- Anything in the Air-gapped or outbound HTTP path: run `TestEgressCensus_WhichClientsReachTheEnforcementPoint` in `go-server/internal/security/egresscensus/egress_census_test.go` alongside the `TestEgressComposed` checks in `internal/cloud`, `internal/tools`, and `internal/discovery`.

## Build and run

- **Desktop (`rigrun-desktop/`):** `npm ci`, `npm run build:backend:win` (or `:mac` / `:linux`), `npm run build`, `npm run build:electron`, `npx electron-builder --win --publish never`.
- **Server tests (`go-server/`):** `go test ./...` (run from a full repository checkout; several contract tests inspect files at the repo root and under `rigrun-desktop/`).
- **Interface tests (`rigrun-desktop/`):** `npx vitest run --project unit` and `npm run typecheck`.
