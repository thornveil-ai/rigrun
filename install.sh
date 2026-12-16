#!/bin/sh
# Copyright (c) 2024-2026 Jesse Morgan
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# rigrun installer for Mac/Linux/WSL
#
# Usage:  sh install.sh          (from a clone of the repository)
#
# There is deliberately no `curl ... | sh` one-liner here. This file used to
# advertise `curl -fsSL https://rigrun.dev/install.sh | sh`; that domain does
# not resolve (NXDOMAIN, checked 2026-08-25) and has never served this script,
# so the line was an instruction that could not work. It is not replaced with
# another URL until one is actually serving.
#
# TWO THINGS A READER SHOULD KNOW BEFORE RUNNING THIS (both checked 2026-08-25):
#
#   1. The repository is PRIVATE, so the GitHub releases API returns 404 to an
#      anonymous caller and this script cannot find anything to download.
#   2. Even once it is public, .github/workflows/release.yml currently
#      publishes DESKTOP installers (.exe / .dmg / .AppImage / .deb) and the
#      electron-updater feeds. It does NOT publish a Linux or macOS server
#      tarball. This script previously built the asset name
#      rigrun_Linux_x86_64.tar.gz from a hardcoded pattern the release
#      workflow never produced, so the download 404'd on a name nothing was
#      ever going to publish.
#
# Rather than guess a filename, the script below asks the release which assets
# it actually has and matches one. If none matches this platform it says so and
# prints the build-from-source path, which is the route that works today:
#
#     cd go-server && go build -o rigrun-server ./cmd/serve

set -e

REPO="thornveil-ai/rigrun"
# The asset this script installs is the SERVER (./cmd/serve), so it goes in under
# the server's name. It used to be copied to $INSTALL_DIR/rigrun -- the
# ADMINISTRATION CLI's name -- so a successful run would have shadowed
# `rigrun audit`, `rigrun consent` and the rest with a binary that refuses every
# subcommand. FINISH.md P0-123.
#
# WAVE 36: the three build-from-source FALLBACKS in this file still said
# `go build -o rigrun ./cmd/serve` -- the same shadowing, handed to the user as
# advice, on the exact paths a reader reaches when the download does NOT work
# (private repo, no matching asset, no assets at all). Those are the paths this
# script is most likely to take today, so it was the wrong sentence in the most
# likely place. From go-server/: `go build -o rigrun .` is the CLI and
# `go build -o rigrun-server ./cmd/serve` is the server, which is what
# go-server/README.md says and what the Makefile does.
NAME="rigrun-server"

echo ""
echo "  \033[36mrigrun installer\033[0m"
echo "  \033[90mYour GPU first. Cloud when needed.\033[0m"
echo ""

# Detect OS and architecture
OS=$(uname -s | tr '[:upper:]' '[:lower:]')
ARCH=$(uname -m)

# Detect WSL
if grep -qi microsoft /proc/version 2>/dev/null; then
    echo "  \033[90mDetected: WSL (Windows Subsystem for Linux)\033[0m"
fi

# Release assets are named GOOS-GOARCH, because that is what the `server` job in
# .github/workflows/release.yml produces:
#
#   rigrun-server-linux-amd64   rigrun-server-darwin-arm64   ...
#
# This block used to normalise to "Darwin" and "x86_64" -- goreleaser's naming,
# for a goreleaser configuration this repository does not have -- so the asset
# match below could never succeed on any platform (FINISH.md P0-123). It failed
# HONESTLY, printing the real asset list and the build-from-source path, which
# is exactly why nobody noticed it had never once installed anything.
case "$OS" in
    darwin|linux) : ;;
    *)
        echo "  \033[31mUnsupported OS: $OS\033[0m"
        echo "  \033[90mFor Windows, download rigrun-server-windows-amd64.exe from the\033[0m"
        echo "  \033[90mreleases page, or build from a clone:\033[0m"
        echo "  \033[90m  cd go-server && go build -o rigrun-server ./cmd/serve\033[0m"
        exit 1
        ;;
esac

case "$ARCH" in
    x86_64|amd64) ARCH="amd64" ;;
    arm64|aarch64) ARCH="arm64" ;;
    *)
        echo "  \033[31mUnsupported architecture: $ARCH\033[0m"
        exit 1
        ;;
esac

# Check for download tool (curl or wget)
DOWNLOAD_TOOL=""
if command -v curl > /dev/null 2>&1; then
    DOWNLOAD_TOOL="curl"
elif command -v wget > /dev/null 2>&1; then
    DOWNLOAD_TOOL="wget"
else
    echo "  \033[31mError: Neither curl nor wget found.\033[0m"
    echo "  \033[90mInstall curl or wget and re-run this installer.\033[0m"
    exit 1
fi

# Get latest release
echo "\033[33m[1/4] Finding latest release...\033[0m"
RELEASE_URL="https://api.github.com/repos/$REPO/releases/latest"

if [ "$DOWNLOAD_TOOL" = "curl" ]; then
    RELEASE=$(curl -sL "$RELEASE_URL")
else
    RELEASE=$(wget -qO- "$RELEASE_URL")
fi

VERSION=$(echo "$RELEASE" | grep '"tag_name"' | head -1 | cut -d '"' -f 4)

if [ -z "$VERSION" ]; then
    echo ""
    echo "      \033[31mError: could not determine the latest release.\033[0m"
    echo "      \033[90mIf the repository is private, releases are not visible to\033[0m"
    echo "      \033[90manonymous installers. Download a release manually from:\033[0m"
    echo "      https://github.com/$REPO/releases"
    echo ""
    exit 1
fi

echo "      Found $VERSION"

# Ask the release what it actually publishes rather than guessing a filename.
# The previous version hardcoded "${NAME}_${OS}_${ARCH}.tar.gz", which the
# release workflow has never produced -- a name that goes stale silently is
# exactly what this avoids.
ASSETS=$(echo "$RELEASE" | grep '"browser_download_url"' | cut -d '"' -f 4)

if [ -z "$ASSETS" ]; then
    echo ""
    echo "      \033[31mError: release $VERSION publishes no downloadable assets.\033[0m"
    echo ""
    echo "      \033[90mBuild from source instead:\033[0m"
    echo "        cd go-server && go build -o rigrun-server ./cmd/serve"
    echo ""
    exit 1
fi

# Match the server binary for this platform. The release publishes BARE
# executables, not archives; the previous version required a `.tar.gz` suffix and
# so matched nothing the workflow has ever uploaded.
DOWNLOAD_URL=$(echo "$ASSETS" | grep "rigrun-server-${OS}-${ARCH}$" | head -1)

if [ -z "$DOWNLOAD_URL" ]; then
    echo ""
    echo "      \033[31mError: release $VERSION has no ${OS}/${ARCH} server binary.\033[0m"
    echo ""
    echo "      \033[90mIt publishes:\033[0m"
    echo "$ASSETS" | sed 's|.*/|        |'
    echo ""
        echo "      \033[90mNothing there matches rigrun-server-${OS}-${ARCH}.\033[0m"
    echo "      \033[90mBuild the server from source instead:\033[0m"
    echo "        cd go-server && go build -o rigrun-server ./cmd/serve"
    echo ""
    exit 1
fi

ASSET_NAME=$(basename "$DOWNLOAD_URL")

# Create temp directory
TMP_DIR=$(mktemp -d)
trap "rm -rf $TMP_DIR" EXIT

# Download
echo "\033[33m[2/4] Downloading $ASSET_NAME...\033[0m"
if [ "$DOWNLOAD_TOOL" = "curl" ]; then
    HTTP_CODE=$(curl -sL -w "%{http_code}" "$DOWNLOAD_URL" -o "$TMP_DIR/$ASSET_NAME")
else
    wget -q "$DOWNLOAD_URL" -O "$TMP_DIR/$ASSET_NAME" && HTTP_CODE="200" || HTTP_CODE="404"
fi

if [ "$HTTP_CODE" != "200" ]; then
    echo ""
    echo "      \033[31mError: download failed for $ASSET_NAME (HTTP $HTTP_CODE).\033[0m"
    echo "      \033[90mCheck that a ${OS}/${ARCH} asset exists on the release page:\033[0m"
    echo "      https://github.com/$REPO/releases/tag/$VERSION"
    echo ""
    exit 1
fi

# Nothing to extract: the asset IS the executable. This step used to run
# `tar -xzf` on it unconditionally, which would have failed on the first byte
# even if the match above had ever found a file.
echo "\033[33m[3/4] Checking download...\033[0m"
chmod +x "$TMP_DIR/$ASSET_NAME"

# Install - try /usr/local/bin first, fallback to ~/.local/bin
INSTALL_DIR="/usr/local/bin"
if [ ! -w "$INSTALL_DIR" ] && [ "$(id -u)" != "0" ]; then
    if command -v sudo > /dev/null 2>&1; then
        echo "\033[33m[4/4] Installing to $INSTALL_DIR (requires sudo)...\033[0m"
    else
        INSTALL_DIR="$HOME/.local/bin"
        echo "\033[33m[4/4] Installing to $INSTALL_DIR...\033[0m"
        mkdir -p "$INSTALL_DIR"
    fi
else
    echo "\033[33m[4/4] Installing to $INSTALL_DIR...\033[0m"
fi

BINARY_PATH="$TMP_DIR/$ASSET_NAME"
if [ ! -f "$BINARY_PATH" ]; then
    echo "      \033[31mError: downloaded file $ASSET_NAME is missing\033[0m"
    exit 1
fi

# Copy with sudo if needed
if [ -w "$INSTALL_DIR" ]; then
    cp "$BINARY_PATH" "$INSTALL_DIR/$NAME"
    chmod +x "$INSTALL_DIR/$NAME"
else
    sudo cp "$BINARY_PATH" "$INSTALL_DIR/$NAME"
    sudo chmod +x "$INSTALL_DIR/$NAME"
fi

# Verify installation
if [ ! -x "$INSTALL_DIR/$NAME" ]; then
    echo "      \033[31mError: Installation failed\033[0m"
    exit 1
fi

# Add to PATH only if using ~/.local/bin
if [ "$INSTALL_DIR" = "$HOME/.local/bin" ]; then
    case ":$PATH:" in
        *":$INSTALL_DIR:"*)
            # Already in PATH
            ;;
        *)
            # Not in PATH, try to add it
            SHELL_NAME=$(basename "$SHELL")
            PROFILE=""

            case "$SHELL_NAME" in
                bash)
                    if [ -f "$HOME/.bashrc" ]; then
                        PROFILE="$HOME/.bashrc"
                    elif [ -f "$HOME/.bash_profile" ]; then
                        PROFILE="$HOME/.bash_profile"
                    fi
                    ;;
                zsh)
                    PROFILE="$HOME/.zshrc"
                    ;;
                fish)
                    PROFILE="$HOME/.config/fish/config.fish"
                    ;;
            esac

            if [ -n "$PROFILE" ]; then
                if ! grep -q "$INSTALL_DIR" "$PROFILE" 2>/dev/null; then
                    echo "" >> "$PROFILE"
                    echo "# rigrun" >> "$PROFILE"
                    echo "export PATH=\"$INSTALL_DIR:\$PATH\"" >> "$PROFILE"
                    echo "      Added to PATH in $PROFILE"
                    PATH_UPDATED=1
                fi
            fi
            ;;
    esac
fi

# Check for Ollama
echo ""
if ! command -v ollama > /dev/null 2>&1; then
    echo "  \033[33m⚠ Ollama not found (required for local inference)\033[0m"
    echo ""
    printf "  Install Ollama now? (Y/n) "
    read -r INSTALL_OLLAMA
    if [ "$INSTALL_OLLAMA" != "n" ] && [ "$INSTALL_OLLAMA" != "N" ]; then
        echo "  Installing Ollama..."
        curl -fsSL https://ollama.com/install.sh | sh
        echo "  \033[32mOllama installed!\033[0m"
    else
        echo "  \033[90mInstall Ollama later: https://ollama.com/download\033[0m"
    fi
fi

echo ""
echo "  \033[32mDone!\033[0m"
echo ""
echo "  \033[90mInstalled: $INSTALL_DIR/$NAME\033[0m"
echo ""
echo "  \033[36mGet started:\033[0m"
echo "    rigrun-server -port 8787          # Serve the HTTP API"
echo "    curl localhost:8787/health        # Confirm it answers"
echo ""
echo "  \033[90mThe administration CLI (audit, verify, consent, classify) is a\033[0m"
echo "  \033[90mSEPARATE binary, built from the module root:\033[0m"
echo "  \033[90m  cd go-server && go build -o rigrun .\033[0m"
echo ""

# Only show PATH note if we updated it
if [ -n "$PATH_UPDATED" ] && [ "$PATH_UPDATED" = "1" ]; then
    echo "  \033[33mNote: Run 'source $PROFILE' or restart your terminal for PATH changes.\033[0m"
    echo ""
fi
