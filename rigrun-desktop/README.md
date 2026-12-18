# RigRun Desktop

Desktop application for RigRun — a professional AI chat platform with IL5 security compliance and 7 advanced capabilities.

Built with Electron, Next.js 15, React 19, and Tailwind CSS 4.

## Features

### Core
- **Full chat interface** with streaming responses, syntax highlighting, LaTeX, and Mermaid diagrams
- **Extended thinking** with depth control (Quick / Standard / Deep)
- **Speculative streaming** for instant-feel response initiation
- **Conversation sidebar** with search, folders, and context menus
- **Keyboard-first design** — 20+ shortcuts (Ctrl+N, Ctrl+K, Ctrl+Enter)
- **Dark/light themes** with system preference detection

### Vision & Image Analysis
- Attach images (PNG, JPEG, WebP, GIF) directly in chat
- Multi-image conversations with horizontal thumbnail strip
- Vision-capable model detection with capability badges

### Agentic Tool Use
- Multi-step tool calling with real-time progress indicators
- Tool approval flow for sensitive operations
- Collapsible tool call blocks with timing data

### Artifacts
- Versioned code, documents, Mermaid diagrams, and HTML previews
- Side panel with syntax highlighting, copy, download, fullscreen
- Streaming creation with shimmer animation

### Projects & Workspaces
- Color-coded project cards with classification floor enforcement
- Custom instructions and context documents per project
- Project-scoped conversation filtering

### Deep Research
- Multi-wave research with credibility scoring (domain tier + recency + cross-refs)
- LaTeX-to-PDF report generation
- Follow-up question generation

### Code Interpreter
- Docker-sandboxed Python/JavaScript execution
- Classification-aware security (CUI = air-gapped)
- Terminal-style output with file download support

### Local Image Generation
- ComfyUI and Stable Diffusion WebUI integration
- Real-time progress with parameter controls
- Gallery view with metadata

### Security
- **Content Security Policy** enforced in Electron main process
- **Context isolation** — renderer has no Node.js access
- **DOMPurify** sanitizes all rendered HTML/markdown
- **Certificate pinning** for backend connections
- **Encrypted IndexedDB** for tokens and credentials
- **Telemetry opt-in only** — Sentry crash reporting activates only when `NEXT_PUBLIC_SENTRY_DSN` is configured; no data is sent by default

## Prerequisites

- [Node.js](https://nodejs.org/) 20+
- npm 10+
- [RigRun Go backend](../go-server/) running on port 8080

## Development

```bash
# Install dependencies
npm install

# Run in development mode (Next.js on port 3456)
npm run dev

# Type check (both Next.js and Electron configs)
npx tsc --noEmit
npx tsc -p electron/tsconfig.json --noEmit

# Run unit tests
npx vitest run

# Run E2E tests (requires dev server running)
npx playwright test

# Lint
npm run lint
```

## Build

```bash
# Build for production
npm run build

# Package for distribution (builds the Go backend, gates licences, then packs)
npm run dist:win   # or dist:mac / dist:linux
```

## Project Structure

```
rigrun-desktop/
├── electron/                    # Electron main process
│   ├── main/                    # App lifecycle, IPC, menu, tray
│   └── preload/                 # Context bridge (renderer ↔ main)
├── src/                         # Next.js app shell
│   └── app/                     # Pages, layout, global styles
├── apps/desktop/src/            # Application features
│   ├── features/
│   │   ├── chat/                # Chat UI, message bubbles
│   │   │   └── components/      # 25+ components (artifacts, tools, research, etc.)
│   │   ├── projects/            # Project dashboard, cards, editor
│   │   └── sidebar/             # Navigation, settings tabs
│   ├── stores/                  # 15 Zustand stores
│   ├── hooks/                   # Auth, backend status, preferences
│   ├── components/              # Error boundaries, shared UI
│   └── lib/                     # API client, utilities
├── apps/desktop/e2e/            # Playwright E2E tests (67 tests)
└── packages/                    # 11 internal packages
    ├── auth/                    # Auth FSM, OAuth PKCE, sessions
    ├── crypto/                  # AES-256-GCM, PBKDF2, FIPS wrappers
    ├── network/                 # HTTP client, cert pinning
    ├── chat-engine/             # Message processing, SSE streaming
    ├── shared/                  # Classification enums, sanitization
    ├── storage/                 # IndexedDB encrypted schemas
    ├── validators/              # Zod request/response validation
    ├── markdown-renderer/       # Unified/remark/rehype + Mermaid
    ├── syntax-highlighter/      # Shiki code highlighting
    ├── latex-renderer/          # KaTeX with DOMPurify
    └── token-counter/           # Tiktoken pricing tiers
```

## Test Suite

| Category | Tests | Framework |
|----------|-------|-----------|
| Unit tests | 166 | Vitest |
| E2E tests | 67 | Playwright |
| **Total** | **233** | |

## License

**AGPL-3.0-or-later** — Copyright (C) 2024-2026 Jesse Morgan.

RigRun is free software under the GNU Affero General Public License, version 3 or
later. The complete licence text is in [LICENSE](LICENSE) — that same file is the
EULA the Windows installer presents (`electron-builder.yml` -> `nsis.license`).

See the [parent README](../README.md) for full feature documentation, security details, and architecture overview.
