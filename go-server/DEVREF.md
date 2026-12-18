# RigRun backend - Developer Reference

**What:** Go HTTP/SSE server plus a terminal client and NIST 800-53 administration CLI
**License:** AGPL-3.0-or-later (see [../LICENSE](../LICENSE))
**Module:** github.com/thornveil-ai/rigrun
**Front door:** [README.md](README.md)

> Two lines here were wrong until 2026-08-26 (FINISH.md P0-123), and both
> shipped to anyone who cloned the repository. The licence said **Proprietary
> (Thornveil LLC)** in a tree whose every source file carries an
> `SPDX-License-Identifier: AGPL-3.0-or-later` header; and the title said
> **TUI**, describing a full-screen Bubble Tea application retired under P3-6.
> The Architecture section below still describes that application and is
> historical: `main.go` is a Cobra-style command dispatcher now, and the state
> machine it documents no longer exists.

## Quick Commands

Build: `go build -o rigrun.exe .`
Test: `go test ./...`
Test package: `go test ./internal/security/...`
Race: `go test -race ./...`
Fuzz: `go test -fuzz=FuzzAuditEntryParsing -fuzztime=30s ./internal/security`
Vet: `go vet ./...`
Cross-compile: `make build-all`
FIPS: `scripts/build_fips.sh`

**Packaging:** scripts/build-msi.ps1 (Windows/WiX), scripts/build-deb.sh (Debian), scripts/build-rpm.sh (RPM), scripts/sign-{windows,linux,macos}.*

## Architecture

**Entry:** main.go - Bubble Tea TUI with state machine
**States:** StateConsent → StateWelcome → StateChat | StateLocked | StateError

**State Machine:**
- StateConsent: IL5 AC-8 consent banner
- StateWelcome: Initial welcome screen
- StateChat: Main chat (Bubble Tea Model/Update/View)
- StateLocked: IL5 AC-11 session lock (15min)
- StateError: Error display

### Key Packages

| Package | Purpose |
|---------|---------|
| internal/security/ | 43 NIST 800-53 control IDs referenced (AC, AT, AU, CA, CM, CP, IA, IR, MA, MP, PL, PS, RA, SA, SC, SI) |
| internal/tools/ | 8 agentic tools: read, write, edit, glob, grep, bash, websearch, webfetch |
| internal/cli/ | 40+ CLI commands |
| internal/ui/ | Bubble Tea components |
| internal/config/ | Config cascade |
| internal/router/ | Query routing (classification-aware) |
| internal/ollama/ | Ollama client (local LLM) |
| internal/cache/ | Caching (exact + semantic) |
| internal/cloud/ | OpenRouter client |
| internal/httputil/ | Shared HTTP helpers: WriteJSON, WriteProblem, ProblemDetails, GetUserID |
| internal/metrics/ | HTTP request metrics, LLM cost tracking (local-only, no external telemetry) |

### Extracted HTTP Services

Each service owns its handlers, route registration, and request/response types.
Wired in `cmd/serve/main.go` via `svc.RegisterRoutes(srv.Mux())`.

| Package | Domain | Routes |
|---------|--------|--------|
| internal/server/projects/ | Project CRUD + docs | 14 |
| internal/server/folders/ | Folder management | 5 |
| internal/server/skillsapi/ | Skills CRUD | 5 |
| internal/server/connectors/ | Connector CRUD | 5 |
| internal/server/memoryprofile/ | Memory profiles | 3 |
| internal/server/elite/ | Elite training, eval, A/B | 22 |
| internal/server/imagegenapi/ | Image generation | 14 |
| internal/server/sandboxapi/ | Docker sandbox | 7 |
| internal/server/fileapi/ | File upload/download | 9 |
| internal/server/authapi/ | Auth, login, MFA, API keys | 31 |
| internal/server/routingapi/ | Routing config/analytics | 12 |

The remaining ~60 handlers on `Server` are core chat engine concerns
(streaming, codegen, research, admin, share, memory). See `chat_engine_iface.go`.

## Security (NIST 800-53) - 43 control IDs referenced in `internal/security/`

Derived by `node .github/scripts/check-nist-counts.mjs` (label `security_package_referenced`).
A reference is a mention, not an implementation. Note also that controls are **not**
all in this package: 51 distinct IDs appear across non-test Go source, including
`internal/server/`, `internal/router/` and `internal/config/`.

### Access Control (AC)
- AC-4: classification.go (marking, validation, audit logging), server.go:routeRequest() (routing enforcement) - CUI/Secret stays local
- AC-5: access/rbac.go - Separation of duties
- AC-6: access/rbac.go - Least privilege
- AC-7: access/lockout.go - Account lockout
- AC-8: banner.go - Consent banner
- AC-9: previous_logon.go - Previous logon notification
- AC-11: session.go - Session lock (15min)
- AC-12: session.go - Session termination

### Audit (AU)
- AU-2: audit.go - Audit events
- AU-3: audit.go - Audit content
- AU-5: audit.go - Failure response
- AU-6: auditreview.go - Review/analysis
- AU-9: auditprotect.go, audit_hmac_key.go - HMAC integrity

### Authentication (IA)
- IA-2: auth.go - Authentication
- IA-2(1): mfa_enrollment.go - MFA (TOTP)
- IA-5: auth.go - Authenticator management
- IA-7: crypto.go - Crypto module auth

### Communications (SC)
- SC-7: boundary.go, offline/ - Boundary protection
- SC-8: transport.go - TLS 1.2 floor, 1.3 maximum
- SC-12: crypto.go - Key establishment
- SC-13: crypto.go, encrypt.go - AES-256-GCM
- SC-17: pki.go - PKI certificates

### Other: CP (backup.go), PS (agreements.go), CM (configmgmt.go), MA (maintenance.go), CA (conmon.go), SI (vulnscan.go, integrity.go), AT (training.go), PE (remoteaccess.go), MP (sanitize.go), RA (vulnscan.go), SA (sectest.go), PL/PM (rulesofbehavior.go), IR (incident.go, spillage.go)

**FIPS 140-2:** fips_boring.go, fips_notboring.go, scripts/build_fips.sh

## Config

**Cascade:** Defaults → /etc/rigrun/config.toml → ~/.rigrun/config.toml → env vars
**Env Vars:** OPENROUTER_API_KEY, RIGRUN_OFFLINE_MODE=1, RIGRUN_PARANOID_MODE=1

**Key Fields:**
[routing] default_mode="auto", paranoid_mode=false, offline_mode=false
[security] session_timeout="15m", mfa_required=false, audit_enabled=true
[cache] enabled=true, max_entries=10000

## Conventions

**Tests:** Table-driven, fuzzing (internal/security/fuzz_test.go), race detector
**Import Cycles:** Use structural typing (interfaces)
**Errors:** Sentinel errors, wrapped errors, context propagation
**Naming:** Packages=lowercase, Exported=PascalCase, unexported=camelCase

## Key Patterns

**1. Classification-First:**
if classification >= CUI { return TierLocal }

**2. Audit State Changes:**
logger.Log(AuditEvent{...})
defer logger.Log(AuditEvent{...})

**3. Context Timeouts:**
ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
defer cancel()

**4. Input Validation:**
Validate required params before execution

**5. Secure Keys:**
key, err := LoadKeyFromConfig()

## File Organization

go-server/
├── main.go (entry, state machine)
├── go.mod, Makefile
├── internal/ (security/, tools/, cli/, ui/, config/, router/, model/, ollama/, cache/, cloud/, etc.)
├── scripts/ (build/sign scripts)
├── build/ (packaging: WiX, deb, rpm)
├── deploy/ (enterprise configs)
└── .github/workflows/ (CI/CD)

## Dependencies

Go 1.24+, bubbletea, lipgloss, golang.org/x/crypto, pquerna/otp, modernc.org/sqlite

## Common Gotchas

1. Import cycles - structural typing
2. Audit HMAC key required for AU-9
3. Classification check BEFORE complexity
4. Session timeout: IL5 requires 15min
5. Offline mode: localhost:11434 only
6. FIPS: Linux-only, BoringCrypto

## Testing

Unit: *_test.go, Integration: integration_test.go, Fuzz: fuzz_test.go, Race: -race

## Build

Standard: `go build .`
FIPS: `GOEXPERIMENT=boringcrypto go build -tags=goexperiment.boringcrypto .`
Version: `go build -ldflags \x27-X main.Version=v1.0.0\x27 .`

## Deployment

Windows: build-msi.ps1 → sign → SCCM
Debian: build-deb.sh → sign → dpkg -i
RPM: build-rpm.sh → sign → rpm -i
macOS: go build → sign-macos.sh → notarize

## Performance

Cache: 60%+ exact, 20%+ semantic
Local: ~500ms (Llama 3.2), Cloud: 1-8s
Concurrent: 10 queries max

## Troubleshooting

Audit: Check audit_enabled, HMAC key, perms
Session lock: Verify session_lock_enabled, timeout
Cloud blocked: Check classification (CUI+), paranoid/offline mode
MFA: Check mfa_required, time sync
Ollama: Verify running, test with curl

## Token Optimization

This file saves tokens via:
1. Dense tables
2. Direct file paths
3. No fluff
4. Grouped controls
5. Clear patterns

**Quick Nav:** New→Architecture, Security→NIST section, Features→Conventions, Build→Quick Commands, Debug→Troubleshooting

---

**Last Updated:** 2026-01-29
**Version:** 0.3.0-wired
**Maintainer:** Jesse Morgan
**Location:** go-server/DEVREF.md
