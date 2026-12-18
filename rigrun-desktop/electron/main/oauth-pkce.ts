// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * OAuth PKCE (RFC 7636) + state nonce management.
 *
 * Security invariants:
 * - code_verifier and state are generated and stored ONLY in the main process
 * - code_verifier is never exposed to the renderer process
 * - state is validated in the main process before any callback data reaches the renderer
 * - All values are cleared after use (success or failure)
 * - Uses Node.js crypto module (CSPRNG) — never Math.random
 *
 * AUTH-C03: PKCE prevents authorization code interception
 * AUTH-M05: State nonce prevents CSRF on OAuth callbacks
 */

import crypto from 'node:crypto';
import log from 'electron-log';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OAuthPendingFlow {
  codeVerifier: string;
  state: string;
  createdAt: number;
}

export interface OAuthTokenExchangeParams {
  code: string;
  codeVerifier: string;
  redirectUri: string;
}

// ---------------------------------------------------------------------------
// Module-level storage (main process only — never serialized to disk)
// ---------------------------------------------------------------------------

let pendingFlow: OAuthPendingFlow | null = null;

/** Active timer handle for auto-clearing stale flows */
let flowExpiryTimer: ReturnType<typeof setTimeout> | null = null;

/** Maximum age of a pending OAuth flow before it's considered stale (10 minutes) */
const MAX_FLOW_AGE_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------------------
// PKCE helpers (RFC 7636)
// ---------------------------------------------------------------------------

/**
 * Generate a cryptographically random code_verifier.
 * RFC 7636 Section 4.1: 43-128 characters from the unreserved charset
 * [A-Z] / [a-z] / [0-9] / "-" / "." / "_" / "~"
 *
 * We generate 32 random bytes and base64url-encode them, producing a
 * 43-character string that meets the spec requirements.
 */
function generateCodeVerifier(): string {
  // 32 bytes -> 43 base64url characters (no padding)
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Compute code_challenge = base64url(SHA-256(code_verifier))
 * RFC 7636 Section 4.2, method S256
 */
function computeCodeChallenge(codeVerifier: string): string {
  return crypto
    .createHash('sha256')
    .update(codeVerifier, 'ascii')
    .digest('base64url');
}

/**
 * Generate a cryptographically random state nonce for CSRF protection.
 * 32 bytes -> 64 hex characters
 */
function generateState(): string {
  return crypto.randomBytes(32).toString('hex');
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Start a new OAuth flow by generating PKCE and state parameters.
 *
 * Returns the code_challenge and state to include in the authorization URL.
 * The code_verifier is stored internally and never leaves the main process.
 *
 * If a previous flow is pending, it is discarded (only one flow at a time).
 */
export function startOAuthFlow(): {
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  state: string;
} {
  // Discard any stale pending flow
  if (pendingFlow) {
    log.info('OAuth: discarding previous pending flow');
    clearPendingFlow();
  }

  const codeVerifier = generateCodeVerifier();
  const codeChallenge = computeCodeChallenge(codeVerifier);
  const state = generateState();

  pendingFlow = {
    codeVerifier,
    state,
    createdAt: Date.now(),
  };

  // Set an active timer to clear the flow after MAX_FLOW_AGE_MS.
  // This ensures the code_verifier and state do not linger in memory
  // indefinitely if the callback never arrives.
  flowExpiryTimer = setTimeout(() => {
    if (pendingFlow) {
      log.warn('OAuth: pending flow expired after timeout — clearing');
      clearPendingFlow();
    }
  }, MAX_FLOW_AGE_MS);

  log.info('OAuth: new PKCE flow started');

  return {
    codeChallenge,
    codeChallengeMethod: 'S256',
    state,
  };
}

/**
 * Validate the state parameter from an OAuth callback.
 *
 * Returns true only if:
 * - There is a pending flow
 * - The flow has not expired
 * - The provided state matches the stored state (constant-time comparison)
 *
 * Does NOT clear the flow — call consumeCodeVerifier() after successful
 * token exchange, or clearPendingFlow() on any failure.
 */
export function validateState(receivedState: string): boolean {
  if (!pendingFlow) {
    log.warn('OAuth: state validation failed — no pending flow');
    return false;
  }

  // Check flow age
  const age = Date.now() - pendingFlow.createdAt;
  if (age > MAX_FLOW_AGE_MS) {
    log.warn('OAuth: state validation failed — flow expired');
    clearPendingFlow();
    return false;
  }

  // Constant-time comparison to prevent timing attacks
  const storedBuffer = Buffer.from(pendingFlow.state, 'utf-8');
  const receivedBuffer = Buffer.from(receivedState, 'utf-8');

  if (storedBuffer.length !== receivedBuffer.length) {
    log.warn('OAuth: state validation failed — length mismatch');
    clearPendingFlow();
    return false;
  }

  const isValid = crypto.timingSafeEqual(storedBuffer, receivedBuffer);

  if (!isValid) {
    log.warn('OAuth: state validation failed — value mismatch (possible CSRF)');
    clearPendingFlow();
    return false;
  }

  log.info('OAuth: state validated successfully');
  return true;
}

/**
 * Consume the code_verifier for the token exchange request.
 *
 * Returns the code_verifier and clears the pending flow.
 * This must only be called AFTER state validation succeeds.
 *
 * Returns null if no pending flow exists (already consumed or never started).
 */
export function consumeCodeVerifier(): string | null {
  if (!pendingFlow) {
    log.warn('OAuth: no code_verifier to consume — flow already cleared');
    return null;
  }

  const { codeVerifier } = pendingFlow;

  // Clear immediately — code_verifier is single-use
  clearPendingFlow();

  log.info('OAuth: code_verifier consumed and cleared');
  return codeVerifier;
}

/**
 * Explicitly clear any pending OAuth flow.
 * Called on errors, timeouts, or when discarding a stale flow.
 * Also cancels the active expiry timer to prevent stale callbacks.
 */
export function clearPendingFlow(): void {
  pendingFlow = null;

  if (flowExpiryTimer !== null) {
    clearTimeout(flowExpiryTimer);
    flowExpiryTimer = null;
  }
}

/**
 * Check whether an OAuth flow is currently pending (for diagnostics only).
 */
export function hasPendingFlow(): boolean {
  if (!pendingFlow) return false;

  // Auto-expire stale flows
  const age = Date.now() - pendingFlow.createdAt;
  if (age > MAX_FLOW_AGE_MS) {
    clearPendingFlow();
    return false;
  }

  return true;
}
