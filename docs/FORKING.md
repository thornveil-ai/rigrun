# Build Your Own Assistant in an Afternoon

RigRun is designed to be forked cleanly: one Electron desktop shell (`rigrun-desktop/`), one static React interface (`rigrun-desktop/apps/desktop/src/`), and one local Go server (`go-server/`). Follow the five steps below to clone the repository, run it locally, make a visible customization, and build a standalone desktop installer.

For how the three parts fit together and where each subsystem lives, read [ARCHITECTURE.md](../ARCHITECTURE.md).

## Prerequisites

- **Go 1.24+** (`go version`)
- **Node.js 20+ and npm** (`node -v`, `npm -v`)
- **Ollama** (`ollama --version`, running locally on `127.0.0.1:11434` with at least one chat model pulled, such as `ollama pull gemma3:4b`)
- **Docker Desktop / Docker Engine** *(optional — used for isolated `--network none` code-execution containers)*

## 1. Clone

```bash
git clone https://github.com/thornveil-ai/rigrun.git my-assistant
cd my-assistant/rigrun-desktop
npm ci
```

## 2. Build

Compile the bundled Go server into `rigrun-desktop/resources/backend/`, export the static React frontend, and compile the Electron main process:

```bash
# Pick your host platform for the Go backend:
npm run build:backend:win     # Windows (writes resources/backend/rigrun-server.exe)
# npm run build:backend:mac   # macOS universal binary
# npm run build:backend:linux # Linux amd64 binary

npm run build
npm run build:electron
```

## 3. Run

Start the live Next.js + Electron development loop from `rigrun-desktop/`:

```bash
npm run dev
```

Electron launches the bundled Go server on an unused `127.0.0.1` port, connects to your local Ollama daemon, and opens the assistant window.

## 4. Make one visible change

Try changing both the welcome screen and the assistant's system prompt so you can see the UI and Go server round-trip immediately:

1. **Change the welcome greeting on screen:** open `rigrun-desktop/apps/desktop/src/locales/en/chat.json` and edit `"empty.greeting.goodMorning"`, `"empty.greeting.afternoon"`, and `"empty.greeting.goodEvening"` (for example, `"Welcome to Workshop Desk"`), plus `"empty.suggestion.code.1"` for the first starter card.
2. **Change the assistant's persona:** open `go-server/internal/server/server.go`, find `injectIdentityForModel`, and adjust the opening identity sentence for your target model tier (see [docs/recipes/change-the-system-prompt.md](recipes/change-the-system-prompt.md) for the four model-size branches and the `< 500` character budget on 1B–3B models).
3. **Rebuild the server and reload:**

```bash
npm run build:backend:win   # or :mac / :linux
npm run dev
```

Open a new conversation: your updated greeting appears immediately and your local model answers with the new persona.

## 5. Package an installer

Before distributing a modified build, rename the application, app ID, icons, Go module path, updater feed, and user data folder so it does not collide with an upstream RigRun install (see [docs/recipes/rebrand-a-fork.md](recipes/rebrand-a-fork.md)). Then build a standalone installer from `rigrun-desktop/`:

```bash
npm run dist:win     # Windows NSIS installer under rigrun-desktop/release/
# npm run dist:mac   # macOS DMG/zip
# npm run dist:linux # Linux AppImage/deb
```

To package locally without publishing to GitHub Releases, you can also run `npx electron-builder --win --publish never` after `npm run licences:gate`, `npm run build`, and `npm run build:electron`.

## Recipes for common changes

Each recipe under `docs/recipes/` names the exact files and verification commands:

- [Add a tool the model can call](recipes/add-a-tool.md) — define a classified tool, register it, and test sandbox/offline filtering.
- [Add a model engine](recipes/add-a-model-engine.md) — wire an OpenAI-compatible or custom `StreamingBackend` into `go-server/internal/backend/`.
- [Add a settings tab](recipes/add-a-settings-tab.md) — add a typed pane to Settings while keeping `npm run i18n:gate` green.
- [Change the system prompt](recipes/change-the-system-prompt.md) — edit the four prompt branches in `go-server/internal/server/server.go`.
- [Rebrand a fork](recipes/rebrand-a-fork.md) — change the product name, icons, Go module path, updater feed, data folder, and installer strings.

## Looking for something to build?

See [docs/OPEN-WORK.md](OPEN-WORK.md) for the live list of **Preview** and **Experimental** features in the tree — each row names the starting file, what was observed in review, and the end-to-end check that finishes it.

## Licence and trademarks

RigRun is free and open-source software licensed under the GNU Affero General Public License v3.0 (`AGPL-3.0-or-later`; see [LICENSE](../LICENSE)): if you distribute a modified version or host a modified version for users over a network, you publish your complete corresponding source changes under AGPL-3.0-or-later, and as set out in [TRADEMARKS.md](../TRADEMARKS.md) a modified or hosted fork uses its own name, app ID, and icons rather than RigRun or Thornveil branding; commercial licences on request.
