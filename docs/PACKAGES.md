# Go Package Inventory (`go-server/`)

Generated inventory of the Go packages in `go-server/` (sorted by non-test line count), with package descriptions verified against the source.

| Package | Files | Lines | Test lines | Biggest file | Used by | Says of itself |
|---|---|---|---|---|---|---|
| `internal/server` | 88 | 39698 | 53149 | `server.go` (9921) | 2 | HTTP API server with OpenAI-compatible chat/streaming endpoints, agentic tool loop, artifact persistence, and route wiring. |
| `internal/security` | 47 | 31776 | 27204 | `auditprotect.go` (1828) | 18 | Security primitives: HMAC-chained audit log, AES-256-GCM store encryption, boundary transport, and data-wipe manifest. |
| `internal/cli` | 45 | 30142 | 6919 | `audit_cmd.go` (2124) | 2 | Command-line interface parsing and subcommand execution for the `rigrun` terminal binary. |
| `internal/orchestrator` | 30 | 14785 | 13279 | `run.go` (2584) | 2 | Agentic multi-file Build orchestrator coordinating a cloud architect over the local model stack. |
| `internal/tools` | 25 | 14389 | 7068 | `ollama.go` (1338) | 5 | Agentic tool definitions, risk/permission/isolation gates, classification/air-gap filtering, and tool executors for the server and CLI. |
| `internal/research` | 12 | 8969 | 3423 | `pipeline.go` (3676) | 1 | Multi-wave web research pipeline: query planning, parallel search, digest synthesis, gap review, report writing, and claim verification. |
| `internal/router` | 17 | 5790 | 7512 | `router_v2.go` (662) | 5 | Query routing across cache, local, and cloud tiers with health checks, classification boundaries, and daily spend budgets. |
| `internal/chat` | 19 | 5372 | 5603 | `service.go` (980) | 4 | Encrypted conversation, message, branching, template, and artifact persistence engine (`~/.rigrun/chat`). |
| `internal/sandbox` | 12 | 5210 | 4456 | `manager.go` (1836) | 5 | Isolated Docker container pool (`rigrun-sandbox:latest`, `--network none`) and host-execution authorization gates for code execution. |
| `internal/auth` | 20 | 5086 | 3429 | `oauth.go` (813) | 4 | JWT RS256 authentication, refresh-token rotation, active session tracking, OAuth PKCE, and API-key validation. |
| `internal/storage` | 14 | 4870 | 4179 | `conversations.go` (1122) | 10 | On-disk stores for conversations, projects, folders, research reports, shares, skills, templates, connectors, memory profiles, and tool settings. |
| `internal/detect` | 10 | 4660 | 3215 | `detect.go` (1537) | 5 | GPU/VRAM hardware detection, measured model footprint store, and unified VRAM-fit model catalogue (`modelfit.go`). |
| `internal/llm` | 11 | 3903 | 3587 | `client.go` (1579) | 13 | Backend-neutral LLM message, option, tool, vision, and stream types plus the Ollama HTTP client. |
| `internal/confidence` | 10 | 3549 | 1400 | `module.go` (568) | 2 | Multi-signal response confidence analyzer combining self-consistency, grounding, claim dependency graphs, and hesitation metrics. |
| `internal/backend` | 14 | 3247 | 3094 | `llamacpp_client.go` (801) | 7 | Tiered interfaces (`InferenceBackend`, `StreamingBackend`, `ModelManager`) and adapters for Ollama, `llama.cpp`, and `vLLM`. |
| `internal/cloud` | 6 | 2874 | 2442 | `client.go` (1323) | 3 | OpenRouter client for optional cloud LLM inference and model listing. |
| `internal/config` | 4 | 2854 | 2816 | `config.go` (2321) | 12 | Unified configuration schema, defaults, and `config.toml` / environment cascade loading. |
| `internal/imagegen` | 7 | 2567 | 1380 | `comfyui.go` (698) | 2 | Local image generation client supporting ComfyUI and Stable Diffusion WebUI backends. |
| `cmd/serve` | 4 | 2538 | 2934 | `main.go` (1948) | 0 | Main `rigrun-server` executable: loads config, provisions keys/stores/router/sandbox pool, and serves the HTTP API. |
| `internal/index` | 7 | 2467 | 559 | `index.go` (525) | 2 | Local codebase indexing for symbol and file search (`~/.rigrun/codebase`). |
| `internal/server/authapi` | 4 | 2456 | 2765 | `service.go` (2113) | 1 | Extracted HTTP handlers for login, logout, token refresh, MFA, sessions, and API keys. |
| `internal/cache` | 9 | 2448 | 3005 | `semantic.go` (532) | 3 | Exact-match and embedding-backed semantic response caching. |
| `internal/plan` | 5 | 2420 | 2687 | `codemode.go` (1192) | 1 | Multi-step plan generation and execution engine for Code Mode tasks. |
| `internal/context` | 6 | 2361 | 2253 | `fetchers.go` (885) | 1 | `@`-mention resolution and attachment/context assembly for chat messages. |
| `cmd/installer` | 6 | 2360 | 0 | `installer.go` (1501) | 0 | Standalone CLI setup and benchmark installer binary. |
| `internal/training` | 7 | 2246 | 728 | `modelfile.go` (471) | 3 | Dataset builder and Unsloth/Modelfile fine-tuning pipeline for Elite continuous improvement. |
| `internal/discovery` | 7 | 2113 | 1675 | `report.go` (581) | 3 | Probes local, LAN, and Tailscale inference endpoints and verifies which advertised models actually answer. |
| `internal/memory` | 7 | 2092 | 1452 | `indexer.go` (800) | 3 | Vector store, Ollama embedding client (`nomic-embed-text`), and background conversation indexer for semantic memory. |
| `internal/files` | 7 | 2087 | 1694 | `extract.go` (899) | 4 | Uploaded file validation, text extraction, and metadata persistence. |
| `internal/server/fileapi` | 2 | 1851 | 1310 | `service.go` (1579) | 1 | Extracted HTTP handlers for file upload, download, extraction, and deletion. |
| `internal/streaming` | 11 | 1690 | 2996 | `registry.go` (346) | 4 | Active SSE stream registry, event buffering, token batching, cancellation, and stream metrics. |
| `internal/server/routingapi` | 1 | 1477 | 2276 | `service.go` (1477) | 1 | Extracted Routing HTTP service: routing decisions, analytics, health/circuit-breaker overrides, per-user config, and dry-run route explanation. |
| `internal/security/audit` | 9 | 1464 | 126 | `review.go` (658) | 2 | Audit event writer, log reviewer, and file-permission primitives. |
| `internal/httputil` | 7 | 1435 | 2247 | `problems.go` (606) | 14 | Shared RFC 7807 problem-detail and JSON HTTP response helpers. |
| `internal/server/sandboxapi` | 1 | 1330 | 2220 | `service.go` (1330) | 1 | Extracted Sandbox v1 HTTP service for container lifecycle and code execution endpoints. |
| `internal/model` | 4 | 1283 | 487 | `conversation.go` (511) | 1 | Shared data structures and static model capability tables for conversations and messages. |
| `internal/ui/styles` | 4 | 1272 | 1550 | `theme.go` (626) | 2 | Terminal color and Lip Gloss visual styling helpers for CLI output. |
| `internal/envutil` | 4 | 1092 | 1744 | `profileguard.go` (453) | 16 | Shared environment-variable registry (`envvars.go`), boolean flag parser, and `RIGRUN_DATA_DIR` resolver (`datadir.go`). |
| `internal/server/elite` | 1 | 1019 | 975 | `service.go` (1019) | 1 | Extracted Elite-mode HTTP service: model pool status, feedback/corrections, dataset building, training jobs, and quality evaluation runs. |
| `internal/server/projects` | 1 | 942 | 478 | `service.go` (942) | 1 | Extracted Projects HTTP service for creating, updating, listing, and attaching documents to projects. |
| `internal/metrics` | 4 | 900 | 665 | `cost.go` (361) | 1 | Per-request token/cost accounting and server observability metrics. |
| `internal/server/imagegenapi` | 2 | 843 | 849 | `service.go` (625) | 1 | Extracted ImageGen v1 HTTP service for local image generation jobs and status. |
| `internal/rag` | 4 | 644 | 306 | `pipeline.go` (384) | 1 | Retrieval-augmented generation wrapper over `internal/memory` (VectorStore, EmbeddingService, Reranker) with classification filtering. |
| `cmd/confidence-eval` | 1 | 622 | 0 | `main.go` (622) | 0 | Developer CLI tool for evaluating `internal/confidence` against live Ollama or OpenRouter backends. |
| `internal/updater` | 1 | 511 | 681 | `updater.go` (511) | 2 | GitHub Releases update check and SHA-256-verified self-update for the CLI binary (respects offline mode). |
| `internal/server/folders` | 1 | 489 | 502 | `service.go` (489) | 1 | Extracted HTTP handlers for conversation folder CRUD and assignment. |
| `internal/session` | 2 | 488 | 1053 | `manager.go` (450) | 0 | Idle/absolute session timeout manager. |
| `cmd/p0126seal` | 1 | 472 | 0 | `main.go` (472) | 0 | One-off migration utility to seal plaintext pre-auth chat backups. |
| `internal/server/skillsapi` | 1 | 471 | 568 | `service.go` (471) | 1 | Extracted Skills v1 HTTP service for listing, toggling, and managing user/built-in skills. |
| `internal/diff` | 2 | 457 | 429 | `diff.go` (431) | 2 | Unified diff computation and formatting for file edits. |
| `internal/modelpool` | 2 | 447 | 237 | `pool.go` (320) | 2 | VRAM-aware model preload and eviction manager for Elite mode. |
| `internal/security/auditrecord` | 1 | 423 | 0 | `record.go` (423) | 2 | Canonical on-disk audit record format: field set, escaping, column order, and HMAC chain suffix. |
| `internal/testhome` | 2 | 419 | 471 | `testhome.go` (273) | 0 | Test helper redirecting `HOME` / `USERPROFILE` so Go tests never touch a developer's real `~/.rigrun`. |
| `internal/util` | 4 | 366 | 375 | `atomic.go` (169) | 11 | Atomic file-write and filesystem helper utilities. |
| `internal/feedback` | 1 | 364 | 354 | `store.go` (364) | 3 | SQLite-backed message rating and correction store (`~/.rigrun/feedback.db`). |
| `cmd/p03003seal` | 1 | 363 | 0 | `main.go` (363) | 0 | One-off migration utility to seal legacy plaintext records in `~/.rigrun/chat`. |
| `internal/pricing` | 2 | 340 | 751 | `pricing.go` (314) | 0 | Model token-pricing table for cloud cost estimation. |
| `internal/server/connectors` | 1 | 340 | 360 | `service.go` (340) | 1 | Extracted Connectors HTTP service for listing and configuring external data-source connectors. |
| `internal/offline` | 2 | 247 | 441 | `offline.go` (212) | 11 | Process-wide offline / Air-gapped state (`IsOfflineMode`) and loopback-only URL validation (`ValidateURLForOfflineMode`). |
| `.` | 1 | 246 | 0 | `main.go` (246) | 0 | Terminal `rigrun` CLI entrypoint (`rigrun ask`, `rigrun chat`, and security/audit administration subcommands). |
| `internal/auditid` | 1 | 236 | 241 | `auditid.go` (236) | 5 | Request-context actor attribution helper answering who caused an audited action. |
| `internal/server/localowner` | 1 | 197 | 116 | `localowner.go` (197) | 1 | Provisions `~/.rigrun/local-credential.json` so the desktop shell can authenticate to its own local server. |
| `internal/security/crypto` | 4 | 184 | 356 | `fips.go` (113) | 0 | Self-assessed cryptographic cipher/TLS helpers. |
| `internal/server/memoryprofile` | 1 | 146 | 266 | `service.go` (146) | 1 | Extracted HTTP handlers for reading and editing user memory profiles. |
| `internal/skills` | 1 | 146 | 138 | `registry.go` (146) | 2 | Embedded markdown skill definitions (`//go:embed *.md`) and thread-safe in-memory skill registry. |
| `cmd/keyexport` | 1 | 97 | 0 | `main.go` (97) | 0 | CLI utility to export or re-import the raw master encryption key from the platform keystore. |
| `internal/security/auth` | 3 | 83 | 345 | `doc.go` (44) | 0 | Authentication and session policy helpers. |
| `internal/security/network` | 3 | 81 | 452 | `doc.go` (57) | 0 | Network boundary and TLS configuration helpers. |
| `internal/security/access` | 3 | 75 | 197 | `doc.go` (51) | 0 | Role-based access control and account-lockout helpers. |
| `internal/security/classification` | 2 | 61 | 55 | `doc.go` (49) | 0 | Data-classification label parsing and marking helpers. |
| `internal/tokens` | 2 | 59 | 132 | `tokens.go` (44) | 1 | BPE token counting (`cl100k_base`, `o200k_base`) via `tiktoken-go` for `/v1/tokens/count`. |
| `cmd/healthcheck` | 1 | 38 | 0 | `main.go` (38) | 0 | Minimal static binary for Docker `HEALTHCHECK` in distroless server images. |
