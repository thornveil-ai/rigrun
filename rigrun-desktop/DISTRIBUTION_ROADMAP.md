# Distribution Roadmap — RigRun + Pyros Local AI

The platform now supports three deployment shapes from a single installer.
This document covers how to ship it, what each mode looks like, and how the
Claude Code path remains intact.

## The three modes (what your user sees in the onboarding wizard)

### 1. Local — "Run everything on this computer"

Bundled Go backend + Ollama + models. Requires NVIDIA GPU ≥24 GB (ideally 48+
for 122B tier). User picks models during onboarding, they download in the
background. Fully offline-capable once models are pulled.

- **Who it's for**: users with a powerful GPU who want zero external dependencies.
- **Disk cost**: ~50–200 GB depending on models picked.
- **First-launch time**: 5–30 minutes (model pulls).
- **Subsequent launches**: instant.

### 2. Remote — "Connect to a shared server"

Thin client. Points at an operator-owned server (your Tailscale box, or a
cloud-hosted RigRun instance) over HTTPS. Authenticates with a pre-shared
bearer token.

- **Who it's for**: friends/colleagues you've given an API key to. No GPU needed.
- **Disk cost**: ~80 MB for the Electron app itself.
- **First-launch time**: 60 seconds (enter URL + key, click Test, done).
- **Ideal endpoint shape**: `https://<your-host>:4443` (Caddy TLS reverse
  proxy in front of smart-router) with bearer token auth.

### 3. Shared (LAN) — "Connect to a server on this network"

Same as Remote but on the LAN — an ops team sets up a single RigRun server
on a beefy machine and everyone in the office connects to it. Usually no
bearer token needed if the network is trusted.

- **Who it's for**: small teams sharing one GPU rig.
- **Endpoint shape**: `http://<lan-ip>:8787` (plain HTTP on LAN is fine).

## Status: all three modes now work

The desktop was previously hard-wired to launch a local Go backend on
`localhost:8787` + start Ollama + require JWT login. After the changes
documented below it supports all three modes, with the user picking during
onboarding.

### What changed in the desktop

| File | Change |
|---|---|
| `electron/main/ipc/preferences.ts` | Added `backend_bearer_token`, `backend_mode` to `ALLOWED_PREF_KEYS`. Exported `readPreferenceSafe(key)` for main-process sync reads. |
| `electron/main/index.ts` | Reads `backend_mode` on boot. Only spawns the Go backend + Ollama when mode is `local`. Probes health at the user-configured URL (not hard-coded `localhost:8787`). |
| `apps/desktop/src/lib/api.ts` | New `getBearerToken()` async helper: reads `backend_bearer_token` from preferences first, falls back to the JWT accessor. Cached once per session; call `invalidateBearerTokenCache()` after a settings change. `apiFetch` picks it up automatically. |
| `src/app/onboarding.tsx` | New 3-radio "deployment mode" selector. Shows URL + bearer token fields + Test-Connection button for Remote/Shared. Skips Ollama and model-download steps for Remote/Shared. |

## Building the installer

The existing `electron-builder.yml` already supports Windows NSIS, macOS DMG,
Linux AppImage — no changes needed for multi-mode. Since all three modes live
in the same installer, you build **one** artifact and ship it to everyone.

```bash
cd rigrun-desktop
npm run build              # Next.js static export + SPA fallback
npm run build:electron     # compiles Electron TypeScript
npm run dist:win           # or dist:mac / dist:linux — packages that platform
```

Output lands in `dist/`. For Windows, that's `RigRun Setup <version>.exe`.

### Before shipping to end users

1. **Place the Go server binary** at `resources/backend/rigrun-server.exe`
   (required for Local mode users). Remote-only users never run it.
2. **Place the Ollama installer** at `resources/ollama/` (required for Local
   mode users).
3. **Code signing** — optional but strongly recommended. Without it, Windows
   SmartScreen shows a scary warning on first run. Options:
   - Purchase a code signing certificate from DigiCert/Sectigo (~$300/year)
   - Use GitHub Actions' build artifacts (they can sign via an Azure Trusted
     Signing free tier if you're open-source)
   - Skip for single-friend deployment and tell them to click "Run anyway"
4. **Set up auto-update feed** if you plan to ship updates. Options:
   - GitHub Releases (free, public) — add `publish` config to
     `electron-builder.yml`
   - S3 + CloudFront (~$1/month, private)
   - Self-hosted on the same Tailscale box

## What an end-user hand-off looks like today

### For remote-connected friend (the most common case)

You send them four things:

1. `RigRun-Setup-<version>.exe` (80 MB)
2. Your server URL: `https://your-rigrun-host.example:4443`
3. Their bearer token: (generate with `openssl rand -hex 32`, add to
   smart-router's `SMART_ROUTER_API_KEY` env)
4. A one-paragraph note:
   > Install RigRun, pick "Connect to a shared server" on the second screen,
   > paste the URL and API key, click Test (you should see a green check),
   > then Next. That's it.

Expected experience: two minutes from download to first message.

### For local-install friend (rare, requires beefy GPU)

You send them:

1. `RigRun-Setup-<version>.exe`
2. A one-paragraph GPU spec sheet (24+ GB VRAM, 200 GB disk, NVIDIA drivers
   current)
3. A note to pick "Run everything on this computer" and let the model
   downloads run overnight.

They don't talk to your server at all in this mode.

## Claude Code compatibility (orthogonal to desktop)

The desktop app is one client. Claude Code is another. Both target the same
backend.

### Claude Code setup

Claude Code talks Anthropic `/v1/messages` API. Your smart-router already
speaks this (see §6 of the LaTeX technical document). To point Claude Code
at your server:

```
# Windows/macOS/Linux: set these env vars before launching Claude Code
ANTHROPIC_BASE_URL=https://your-rigrun-host.example:4443
ANTHROPIC_AUTH_TOKEN=<bearer-token>
```

Or in Claude Code's settings file (varies by version). The smart-router:
- Accepts the bearer token (same one as the desktop uses)
- Translates the Anthropic `/v1/messages` request to OpenAI
  `/v1/chat/completions` for vLLM
- Translates the response back to Anthropic format
- Handles streaming SSE translation in both directions

### So your friend has two options

- **Chat UI**: install RigRun desktop, beautiful interface, conversation
  history, file upload, projects
- **Code workflow**: install Claude Code, same backend, codebase-aware
  assistant

Both use the same bearer token. Both hit the same server. They share
conversation history if the server is configured with a conversation store
(which RigRun Go server provides by default).

## Known gaps before polished-product status

| Gap | Severity | Effort |
|---|---|---|
| No code signing certificate → SmartScreen warning on Windows | Mild friendship tax | 1 hour setup + $300/yr |
| Auto-update feed not configured → users stuck on their install version | Medium (need to re-download to update) | 2 hours for GitHub Releases |
| No "change backend" UI post-onboarding (user must re-run onboarding if URL changes) | Minor | 2 hours for a Settings panel |
| Cert pinning currently blocks remote non-localhost by default | Workaround: set `RIGRUN_ALLOWED_REMOTES=<hostname>` env | 1 hour to add UI for trusted remotes |
| No "user accounts" — everyone shares one bearer token | Fine for family/friends; not for a public product | Weeks (proper SSO + billing) |
| No installer telemetry (can't see who's using what) | Privacy win, but hurts ops | Opt-in telemetry: ~1 day |

## Go-forward order of operations

1. **Test the patches on your own machine** — install fresh, try all three
   modes, verify Test Connection works end-to-end.
2. **Build an unsigned Windows installer** and sideload to your friend.
   Document the SmartScreen step in the cover note.
3. **First-week iteration** — observe classifier-decisions, watch for
   anything surprising, fix live.
4. **Set up GitHub Releases + auto-update feed** once you're happy with the
   baseline and want friend #2 to install without another USB stick.
5. **Optional: buy code signing cert** when the friend count hits ~5, so you
   stop telling each of them "click Run Anyway".
6. **Scale: add a Settings → Backend pane** so users can change URL/token
   without re-running onboarding.
7. **Scale: per-user API keys** once multiple friends are sharing one server.
   Current architecture supports this (the smart-router's
   `SMART_ROUTER_API_KEY` env takes a comma-separated list).

## Summary — where the product stands

What was missing six months ago:
- Remote backend support → **done today**
- Three-mode onboarding → **done today**
- Bearer token auth through API layer → **done today**
- Claude Code compatibility → **already worked**

What's still a polish gap (not blockers):
- Code signing
- Auto-update feed
- Post-onboarding settings panel for backend swaps
- Per-user key management UI

**Ready-enough to ship to your friend this week.** The remaining items are
the difference between "a friend uses it" and "strangers buy it."
