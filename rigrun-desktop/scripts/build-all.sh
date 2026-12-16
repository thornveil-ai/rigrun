#!/bin/bash
# Copyright (c) 2024-2026 Jesse Morgan
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Build Go backend + Electron desktop app into a single installer.
# Usage: ./scripts/build-all.sh [win|mac|linux]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
GO_SERVER_DIR="$(dirname "$PROJECT_DIR")/go-server"

PLATFORM="${1:-win}"

echo "=== RigRun Build Pipeline ==="
echo "Platform: $PLATFORM"
echo "Go server: $GO_SERVER_DIR"
echo "Desktop:   $PROJECT_DIR"
echo ""

# Step 1: Build Go backend
echo ">>> Building Go backend..."
mkdir -p "$PROJECT_DIR/resources/backend"

case "$PLATFORM" in
  win)
    GOOS=windows GOARCH=amd64 go build -ldflags "-s -w" \
      -o "$PROJECT_DIR/resources/backend/rigrun-server.exe" \
      "$GO_SERVER_DIR/cmd/serve/"
    echo "  Built: resources/backend/rigrun-server.exe"
    ;;
  mac)
    GOOS=darwin GOARCH=arm64 go build -ldflags "-s -w" \
      -o "$PROJECT_DIR/resources/backend/rigrun-server" \
      "$GO_SERVER_DIR/cmd/serve/"
    echo "  Built: resources/backend/rigrun-server (arm64)"
    ;;
  linux)
    GOOS=linux GOARCH=amd64 go build -ldflags "-s -w" \
      -o "$PROJECT_DIR/resources/backend/rigrun-server" \
      "$GO_SERVER_DIR/cmd/serve/"
    echo "  Built: resources/backend/rigrun-server (amd64)"
    ;;
  *)
    echo "Unknown platform: $PLATFORM (use win, mac, or linux)"
    exit 1
    ;;
esac

# Step 2: Build Electron app + create installer
echo ""
echo ">>> Building Electron app..."
cd "$PROJECT_DIR"
npm run build

echo ""
echo ">>> Creating installer..."
case "$PLATFORM" in
  win)   npx electron-builder --win ;;
  mac)   npx electron-builder --mac ;;
  linux) npx electron-builder --linux ;;
esac

echo ""
echo "=== Build complete! ==="
echo "Installer output: $PROJECT_DIR/release/"
ls -la "$PROJECT_DIR/release/" 2>/dev/null || echo "(check release/ directory)"
