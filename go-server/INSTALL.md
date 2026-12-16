<!-- Copyright (c) 2024-2026 Jesse Morgan -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->

# Installing the RigRun backend

Start at [README.md](README.md) if you have not: this page is only about getting
a built binary onto a machine. The desktop app bundles and starts the server for
you, so most people need none of this.

---

## Download

Release assets come from the [latest
release](https://github.com/thornveil-ai/rigrun/releases/latest).

| Platform | Asset |
|----------|-------|
| Linux x64 / arm64 | `rigrun-server-linux-amd64`, `rigrun-server-linux-arm64` |
| macOS Intel / Apple Silicon | `rigrun-server-darwin-amd64`, `rigrun-server-darwin-arm64` |
| Windows x64 / arm64 | `rigrun-server-windows-amd64.exe`, `rigrun-server-windows-arm64.exe` |
| Checksums | `checksums-sha256.txt` |

```bash
curl -fsSLO https://github.com/thornveil-ai/rigrun/releases/latest/download/rigrun-server-linux-amd64
curl -fsSLO https://github.com/thornveil-ai/rigrun/releases/latest/download/checksums-sha256.txt
sha256sum -c checksums-sha256.txt --ignore-missing
chmod +x rigrun-server-linux-amd64
```

These binaries are **unsigned**. On Windows SmartScreen will warn; on macOS a
browser download is quarantined and needs
`xattr -d com.apple.quarantine <file>`, while a `curl` download is not. See
[the root README](../README.md#read-this-before-you-run-it).

<!--
  WHAT THIS SECTION USED TO SAY, and why none of it worked. FINISH.md P0-123.

  It offered five `rigrun-installer_<OS>_<ARCH>` download links, a
  `curl -fsSL https://rigrun.dev/install.sh | bash` one-liner, a PowerShell
  `iwr -useb https://rigrun.dev/install.ps1 | iex`, and a paragraph describing a
  guided installer that "downloads a recommended AI model" and finished "in
  under 60 seconds". Checked 2026-08-26:

    * rigrun.dev does not resolve. NXDOMAIN, both scripts, both platforms. It
      was left in place under P5-14 on the argument that it is a launch-day
      switch for an address intended to resolve. That argument does not survive
      the launch itself: the page a stranger reads on day one cannot instruct
      them to pipe a 404 into a shell.
    * .github/workflows/release.yml publishes `rigrun-server-<goos>-<goarch>`
      plus the desktop installers. It has never published anything named
      `rigrun-installer_*`, so all five links 404 on a filename nothing produces.
    * The page also opened with <img src="docs/logo.png">, and go-server/docs/
      contains no logo.png -- so the first thing on it was a broken image.

  The tagline was "The AI coding assistant that respects your terminal", which
  described the full-screen Bubble Tea TUI retired under P3-6.

  Kept as a comment rather than deleted, so that the next person to add a
  download table checks the workflow actually produces the filenames they are
  about to publish. Every one of these was written against an intention rather
  than against release.yml.
-->

<!--
  "What the Installer Does" sat here and described a guided setup that checks
  your system, installs Ollama, downloads a model, writes a config and adds
  rigrun to PATH, "all in under 60 seconds". go-server/cmd/installer exists and
  does some of that, but .github/workflows/release.yml has never published its
  binary, so no reader of this page has ever been able to run it. Removed rather
  than rewritten: describing the behaviour of an artefact nobody can obtain is
  the same defect as the download table above it. FINISH.md P0-123.
-->

---

## Manual Install

### From Source

There are **two** binaries and they are not interchangeable. `rigrun-server` is
the HTTP API the desktop and mobile apps talk to. `rigrun` is the administration
CLI (`audit`, `verify`, `consent`, `classify`, `backup`, `doctor`). The server
refuses a subcommand rather than ignoring it, so building only `rigrun-server`
and typing `rigrun-server audit verify-integrity` tells you what to build next
instead of quietly starting a second server against your profile.

The Go module root is `go-server/`, not the repository root — `go build` from the
repository root fails with "cannot find main module".

```bash
# Clone the repository
git clone https://github.com/thornveil-ai/rigrun.git
cd rigrun/go-server

# Build both binaries
go build -o rigrun-server ./cmd/serve
go build -o rigrun .

# Move them to your PATH
mv rigrun rigrun-server ~/.local/bin/

# Create config directory
mkdir -p ~/.rigrun
```

A binary built inside the source checkout will not append to a real profile's
audit log unless you say so — see the Quick Start in the repository README for
`RIGRUN_ALLOW_DEV_AUDIT_WRITE=1` and what it means. Binaries moved onto your
PATH, and the pre-built releases below, are not affected.

The server provisions its own AU-9 audit signing key on first start
(`~/.rigrun/.audit_hmac_key`, owner-only), so there is nothing to configure. If
you do set `RIGRUN_AUDIT_HMAC_KEY`, set it *permanently*: a key that changes
between sessions makes every record of the previous session fail its integrity
check and report itself as forged.

### Pre-built Binaries

Download from [Releases](https://github.com/thornveil-ai/rigrun/releases):

| Platform | Architecture | Download |
|----------|--------------|----------|
| macOS    | Apple Silicon | [rigrun_Darwin_arm64.tar.gz](https://github.com/thornveil-ai/rigrun/releases/latest/download/rigrun_Darwin_arm64.tar.gz) |
| macOS    | Intel | [rigrun_Darwin_x86_64.tar.gz](https://github.com/thornveil-ai/rigrun/releases/latest/download/rigrun_Darwin_x86_64.tar.gz) |
| Linux    | x86_64 | [rigrun_Linux_x86_64.tar.gz](https://github.com/thornveil-ai/rigrun/releases/latest/download/rigrun_Linux_x86_64.tar.gz) |
| Linux    | ARM64 | [rigrun_Linux_arm64.tar.gz](https://github.com/thornveil-ai/rigrun/releases/latest/download/rigrun_Linux_arm64.tar.gz) |
| Windows  | x86_64 | [rigrun_Windows_x86_64.zip](https://github.com/thornveil-ai/rigrun/releases/latest/download/rigrun_Windows_x86_64.zip) |

---

## Requirements

### Required

- **Ollama** - Local LLM runtime
  - Install from [ollama.ai](https://ollama.ai)
  - Start with: `ollama serve`

### Recommended

- **Go 1.21+** - Only needed for building from source
- **Git** - For version control features
- **A modern terminal** - With Unicode and 256-color support

### Supported Platforms

| Platform | Status | Notes |
|----------|--------|-------|
| macOS 12+ | ✅ Full support | Apple Silicon recommended |
| Linux (glibc) | ✅ Full support | Ubuntu 20.04+, Debian 11+ |
| Linux (musl) | ✅ Full support | Alpine 3.14+ |
| Windows 10+ | ✅ Full support | Windows Terminal recommended |
| WSL2 | ✅ Full support | Same as Linux |

---

## First Run

After installation, start rigrun:

```bash
rigrun
```

You'll see an interactive tutorial that teaches you:

1. **💬 Ask Anything** - Natural language questions about code
2. **📁 File Context** - Use `@file:path` to include files
3. **⌨️ Command Palette** - Press `Ctrl+P` for fuzzy search
4. **❓ Help** - Type `/help` for all commands

### Quick Tips

```
Ctrl+P      Open command palette
@file:      Include file in context
/help       Show help
/save       Save conversation
/model      Switch models
```

---

## Configuration

After installation, your config is at:

- **macOS/Linux**: `~/.rigrun/config.toml`
- **Windows**: `%USERPROFILE%\.rigrun\config.toml`

### Essential Settings

```toml
[ollama]
url = "http://localhost:11434"
model = "gemma4:e4b"

[routing]
default_mode = "auto" # auto, local, or cloud
```

Every key above is written into that file with its default and a comment the
first time the server runs, so the generated file is the option reference.
(This line used to link a Configuration Guide that has never existed --
FINISH.md P0-153.)

### Serving over HTTPS (TLS)

The server listens on plaintext HTTP at `127.0.0.1:8787` by default. That is
deliberate: the default deployment never leaves your machine, and a
self-signed certificate you have to tell every client to ignore is worse than
an honest plaintext loopback socket. In that posture the server does **not**
send an HSTS header, because it would be claiming a protection it is not
providing.

Turn TLS on with one environment variable:

```bash
# Generates ~/.rigrun/tls/server.{crt,key} on first start and reuses it after.
RIGRUN_TLS=1 ./rigrun-server -port 8787
```

Then connect with `https://`. The generated certificate covers `localhost`,
`127.0.0.1`, `::1`, and your bind address; add `~/.rigrun/tls/server.crt` to
your OS or browser trust store and it verifies without any exception. The
private key is written owner-only.

To use your own certificate instead (a real CA-issued one, or your
organisation's internal PKI):

```bash
RIGRUN_TLS_CERT=/etc/rigrun/tls/server.crt \
RIGRUN_TLS_KEY=/etc/rigrun/tls/server.key \
./rigrun-server -port 8787
```

Both are required together — setting only one refuses to start rather than
quietly serving plaintext.

Every start prints which of these you are in:

```
SERVER_TRANSPORT | TLS off: serving plaintext HTTP, and therefore NOT sending HSTS. ...
```

| Variable | Effect |
|---|---|
| *(none)* | Plaintext HTTP, no HSTS. Loopback only unless authentication is enabled. |
| `RIGRUN_TLS=1` | HTTPS with a self-signed certificate generated under `~/.rigrun/tls/`. |
| `RIGRUN_TLS_CERT` + `RIGRUN_TLS_KEY` | HTTPS with your own certificate. Overrides `RIGRUN_TLS`. |

TLS 1.2 is the floor in every case. `GET /v1/admin/security/compliance`
reports SC-8 (`transport-encryption`) from the connection the request actually
arrived on, so it will tell you the truth about what you configured.

---

## Verify Installation

```bash
# Check version
rigrun --version

# Run diagnostics
rigrun doctor

# Test connection to Ollama
rigrun --check-ollama
```

---

## Troubleshooting

### "Command not found: rigrun"

Your PATH may not include the install directory. Add it:

```bash
# macOS/Linux
export PATH="$PATH:$HOME/.local/bin"

# Or add to ~/.bashrc or ~/.zshrc permanently
echo 'export PATH="$PATH:$HOME/.local/bin"' >> ~/.bashrc
```

### "Connection refused" to Ollama

Make sure Ollama is running:

```bash
ollama serve
```

### "Model not found"

Download a model first:

```bash
ollama pull gemma4:e4b
```

### Need more help?

- Run `rigrun doctor` for diagnostics
- Read [DEVREF.md](DEVREF.md) for the operational detail behind these commands
- Open an [issue](https://github.com/thornveil-ai/rigrun/issues)

---

## Uninstall

### macOS/Linux

```bash
rm ~/.local/bin/rigrun
rm -rf ~/.rigrun
```

### Windows

```powershell
Remove-Item $env:USERPROFILE\.local\bin\rigrun.exe
Remove-Item -Recurse $env:USERPROFILE\.rigrun
```

---

## Next Steps

- [README.md](README.md) — the backend front door: the two binaries, signing in,
  and the compliance endpoint
- [DEVREF.md](DEVREF.md) — package map and developer reference
- [openapi.yaml](openapi.yaml) — the HTTP contract, gated against the routes the
  server registers
- [../README.md](../README.md) — the product, the desktop app, and the security
  posture

<!--
  ref-absent: docs/user-guide.md — never existed; named here as a record.
  ref-absent: docs/shortcuts.md — never existed; named here as a record.
  ref-absent: docs/security.md — never existed; named here as a record. This is
    the same missing file go-server/cmd/serve/main.go still points an operator at
    (FINISH.md P0-153).
  This list used to link docs/user-guide.md, docs/tutorials/, docs/shortcuts.md
  and docs/security.md. None of the four exists anywhere in the repository
  (checked 2026-08-26, P0-123), and a `brew uninstall rigrun` section sat above
  it for a Homebrew tap that has never existed -- see the note further up this
  file. Four dead links and a dead command, in the closing section of the
  install guide.
-->

```bash
./rigrun-server -port 8787
```
