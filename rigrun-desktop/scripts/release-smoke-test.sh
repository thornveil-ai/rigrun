#!/bin/bash
# Copyright (c) 2024-2026 Jesse Morgan
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Release Smoke Test
#
# Post-build verification script that checks:
#   1. Built artifacts exist in dist/ or release/
#   2. App can launch on the current platform
#   3. Next.js dev server (or Electron renderer) becomes reachable
#   4. Health/page endpoint responds correctly
#   5. Backend API is reachable (if available)
#   6. Clean shutdown
#
# Usage: bash scripts/release-smoke-test.sh
# Exit:  0 on success, 1 on failure
#
# This script is idempotent and safe to run multiple times.

set -uo pipefail

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
RELEASE_DIR="$PROJECT_DIR/release"
NEXT_PORT="${SMOKE_TEST_PORT:-3456}"
BACKEND_PORT="${SMOKE_TEST_BACKEND_PORT:-8787}"
STARTUP_TIMEOUT="${SMOKE_TEST_TIMEOUT:-30}"
APP_PID=""

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

PASS_COUNT=0
FAIL_COUNT=0

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "  [PASS] $1"
}

fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  echo "  [FAIL] $1"
}

warn() {
  echo "  [WARN] $1"
}

info() {
  echo "  [INFO] $1"
}

cleanup() {
  if [ -n "$APP_PID" ] && kill -0 "$APP_PID" 2>/dev/null; then
    info "Stopping app (PID $APP_PID)..."
    kill "$APP_PID" 2>/dev/null || true
    # Wait briefly for graceful shutdown
    for i in $(seq 1 5); do
      if ! kill -0 "$APP_PID" 2>/dev/null; then
        break
      fi
      sleep 1
    done
    # Force kill if still running
    if kill -0 "$APP_PID" 2>/dev/null; then
      kill -9 "$APP_PID" 2>/dev/null || true
    fi
  fi
}

trap cleanup EXIT

detect_os() {
  case "$(uname -s)" in
    Linux*)   echo "linux" ;;
    Darwin*)  echo "mac" ;;
    MINGW*|MSYS*|CYGWIN*) echo "win" ;;
    *)        echo "unknown" ;;
  esac
}

wait_for_port() {
  local port="$1"
  local timeout="$2"
  local elapsed=0

  while [ "$elapsed" -lt "$timeout" ]; do
    if curl -s -o /dev/null -w '' "http://127.0.0.1:${port}" 2>/dev/null; then
      return 0
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  return 1
}

# ---------------------------------------------------------------------------
# Step 0: Detect platform
# ---------------------------------------------------------------------------

echo ""
echo "============================================"
echo "  RigRun Release Smoke Test"
echo "============================================"
echo ""

OS=$(detect_os)
info "Detected platform: $OS"
info "Project directory: $PROJECT_DIR"
echo ""

# ---------------------------------------------------------------------------
# Step 1: Check that built artifacts exist
# ---------------------------------------------------------------------------

echo "--- Step 1: Check build artifacts ---"

ARTIFACT_FOUND=false

if [ -d "$RELEASE_DIR" ]; then
  case "$OS" in
    win)
      # Look for NSIS installer or unpacked exe
      if ls "$RELEASE_DIR"/*.exe 1>/dev/null 2>&1; then
        ARTIFACT="$(ls -t "$RELEASE_DIR"/*.exe 2>/dev/null | head -1)"
        pass "Found Windows installer: $(basename "$ARTIFACT")"
        ARTIFACT_FOUND=true
      fi
      ;;
    mac)
      if ls "$RELEASE_DIR"/*.dmg 1>/dev/null 2>&1; then
        ARTIFACT="$(ls -t "$RELEASE_DIR"/*.dmg 2>/dev/null | head -1)"
        pass "Found macOS DMG: $(basename "$ARTIFACT")"
        ARTIFACT_FOUND=true
      fi
      ;;
    linux)
      if ls "$RELEASE_DIR"/*.AppImage 1>/dev/null 2>&1; then
        ARTIFACT="$(ls -t "$RELEASE_DIR"/*.AppImage 2>/dev/null | head -1)"
        pass "Found Linux AppImage: $(basename "$ARTIFACT")"
        ARTIFACT_FOUND=true
      elif ls "$RELEASE_DIR"/*.deb 1>/dev/null 2>&1; then
        ARTIFACT="$(ls -t "$RELEASE_DIR"/*.deb 2>/dev/null | head -1)"
        pass "Found Linux .deb: $(basename "$ARTIFACT")"
        ARTIFACT_FOUND=true
      fi
      ;;
  esac
fi

# Also check for unpacked Electron app (useful during dev)
if [ "$ARTIFACT_FOUND" = false ]; then
  case "$OS" in
    win)
      if [ -d "$RELEASE_DIR/win-unpacked" ]; then
        pass "Found unpacked Windows build: release/win-unpacked/"
        ARTIFACT_FOUND=true
      fi
      ;;
    mac)
      if [ -d "$RELEASE_DIR/mac" ] || [ -d "$RELEASE_DIR/mac-arm64" ]; then
        pass "Found unpacked macOS build"
        ARTIFACT_FOUND=true
      fi
      ;;
    linux)
      if [ -d "$RELEASE_DIR/linux-unpacked" ]; then
        pass "Found unpacked Linux build: release/linux-unpacked/"
        ARTIFACT_FOUND=true
      fi
      ;;
  esac
fi

# Check for Next.js output as minimum viable build
if [ "$ARTIFACT_FOUND" = false ]; then
  if [ -d "$PROJECT_DIR/out" ] || [ -d "$PROJECT_DIR/.next" ]; then
    warn "No packaged installer found, but Next.js build output exists."
    warn "Run 'npm run dist:win' (or dist:mac/dist:linux) to create an installer."
    ARTIFACT_FOUND=true
    pass "Next.js build output present"
  fi
fi

if [ "$ARTIFACT_FOUND" = false ]; then
  fail "No build artifacts found in $RELEASE_DIR"
  echo ""
  echo "  To build, run one of:"
  echo "    npm run dist:win     (Windows NSIS installer)"
  echo "    npm run dist:mac     (macOS DMG)"
  echo "    npm run dist:linux   (Linux AppImage + deb)"
  echo ""
fi
echo ""

# ---------------------------------------------------------------------------
# Step 2: Launch the app (dev mode with Next.js)
# ---------------------------------------------------------------------------

echo "--- Step 2: Launch app ---"

# For smoke testing we use the Next.js dev server since we may not have
# a full Electron build available. The key goal is to verify the web
# layer renders and the backend (if running) is reachable.
if command -v npx &>/dev/null; then
  info "Starting Next.js dev server on port $NEXT_PORT..."
  cd "$PROJECT_DIR"
  npx next dev -p "$NEXT_PORT" &>/dev/null &
  APP_PID=$!
  info "Started with PID $APP_PID"
  pass "App process launched"
else
  fail "npx not found — cannot start dev server"
  echo ""
  echo "  Ensure Node.js and npm are installed."
  echo ""
fi
echo ""

# ---------------------------------------------------------------------------
# Step 3: Wait for app to become reachable
# ---------------------------------------------------------------------------

echo "--- Step 3: Wait for app startup ---"

if [ -n "$APP_PID" ]; then
  info "Waiting up to ${STARTUP_TIMEOUT}s for port $NEXT_PORT..."
  if wait_for_port "$NEXT_PORT" "$STARTUP_TIMEOUT"; then
    pass "App is listening on port $NEXT_PORT"
  else
    fail "App did not start within ${STARTUP_TIMEOUT}s on port $NEXT_PORT"
  fi
else
  warn "Skipping — no app process"
fi
echo ""

# ---------------------------------------------------------------------------
# Step 4: Check page loads
# ---------------------------------------------------------------------------

echo "--- Step 4: Health check ---"

if curl -s -o /dev/null -w '' "http://127.0.0.1:${NEXT_PORT}" 2>/dev/null; then
  HTTP_STATUS=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${NEXT_PORT}")
  if [ "$HTTP_STATUS" = "200" ] || [ "$HTTP_STATUS" = "304" ]; then
    pass "GET / returned HTTP $HTTP_STATUS"
  else
    fail "GET / returned HTTP $HTTP_STATUS (expected 200 or 304)"
  fi

  # Check that the response contains RigRun branding
  BODY=$(curl -s "http://127.0.0.1:${NEXT_PORT}" 2>/dev/null || true)
  if echo "$BODY" | grep -qi "rigrun"; then
    pass "Page contains 'RigRun' branding"
  else
    warn "Page does not contain 'RigRun' — may be a loading state"
  fi
else
  fail "Could not reach http://127.0.0.1:${NEXT_PORT}"
fi
echo ""

# ---------------------------------------------------------------------------
# Step 5: Check backend API (if available)
# ---------------------------------------------------------------------------

echo "--- Step 5: Backend API check ---"

BACKEND_URL="http://127.0.0.1:${BACKEND_PORT}"

if curl -s -o /dev/null -w '' "$BACKEND_URL/v1/desktop/config" 2>/dev/null; then
  BACKEND_STATUS=$(curl -s -o /dev/null -w "%{http_code}" "$BACKEND_URL/v1/desktop/config")
  if [ "$BACKEND_STATUS" = "200" ]; then
    pass "Backend /v1/desktop/config returned HTTP 200"
  else
    warn "Backend returned HTTP $BACKEND_STATUS (may require auth)"
  fi
else
  warn "Backend not reachable at $BACKEND_URL — skipping API tests"
  info "Start the Go backend separately to test API integration."
fi
echo ""

# ---------------------------------------------------------------------------
# Step 6: Verify backend response (if reachable)
# ---------------------------------------------------------------------------

echo "--- Step 6: Verify backend response ---"

if curl -s -o /dev/null -w '' "$BACKEND_URL/v1/desktop/config" 2>/dev/null; then
  CONFIG_BODY=$(curl -s "$BACKEND_URL/v1/desktop/config" 2>/dev/null || true)
  if echo "$CONFIG_BODY" | grep -q "auth_enabled"; then
    pass "Backend config response contains expected 'auth_enabled' field"
  else
    warn "Backend config response does not contain 'auth_enabled' — may be different format"
  fi
else
  warn "Backend not reachable — skipping response verification"
fi
echo ""

# ---------------------------------------------------------------------------
# Step 7: Kill the app process
# ---------------------------------------------------------------------------

echo "--- Step 7: Shutdown ---"

if [ -n "$APP_PID" ] && kill -0 "$APP_PID" 2>/dev/null; then
  kill "$APP_PID" 2>/dev/null || true
  sleep 2
  if kill -0 "$APP_PID" 2>/dev/null; then
    kill -9 "$APP_PID" 2>/dev/null || true
    warn "Had to force-kill app process"
  else
    pass "App shut down cleanly"
  fi
  APP_PID=""
else
  if [ -n "$APP_PID" ]; then
    pass "App already exited"
    APP_PID=""
  else
    warn "No app process to stop"
  fi
fi
echo ""

# ---------------------------------------------------------------------------
# Step 8: Report
# ---------------------------------------------------------------------------

echo "============================================"
echo "  Smoke Test Results"
echo "============================================"
echo ""
echo "  Passed: $PASS_COUNT"
echo "  Failed: $FAIL_COUNT"
echo ""

if [ "$FAIL_COUNT" -gt 0 ]; then
  echo "  RESULT: FAIL"
  echo ""
  exit 1
else
  echo "  RESULT: PASS"
  echo ""
  exit 0
fi
