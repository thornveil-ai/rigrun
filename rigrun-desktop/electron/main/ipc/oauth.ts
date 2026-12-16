// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * OAuth IPC handlers (main process).
 *
 * AUTH-C03: PKCE flow initiation and token exchange with code_verifier
 * AUTH-M05: State nonce generation, kept in this process and validated in
 *           deeplink.ts on the way back
 *
 * Security: the code_verifier never leaves the main process, and since P3-307
 * neither does the authorization URL -- `oauth:start-flow` returns NOTHING,
 * because that URL carries the code_challenge and the state nonce, which are
 * precisely the two values AUTH-C03 and AUTH-M05 exist to withhold from the
 * renderer. This process opens the browser itself with shell.openExternal.
 * Token exchange runs here for the same reason.
 *
 * ===========================================================================
 * THIS FILE IS COMPLETE, AND UNREACHABLE BY DESIGN IN v1. FINISH.md P0-206.
 * DO NOT DELETE IT BECAUSE IT HAS NO CALLER.
 * ===========================================================================
 *
 * WHAT IS TRUE ABOUT IT
 * ---------------------
 * All three channels below -- `oauth:start-flow`, `oauth:exchange-token`,
 * `oauth:cancel-flow` -- are registered, sender-guarded, input-validated,
 * exposed on the preload bridge, and were DRIVEN IN THE PACKAGED APP by 41E:
 * `cancelFlow` resolves, and `exchangeToken` correctly refuses an `http:`
 * endpoint. They also have ZERO renderer callers and have had none since the
 * day they were written. Working is not the same as reachable, and reachable
 * is not the same as wanted.
 *
 * THE DECISION, AND WHY IT IS NOT "DELETE"
 * ----------------------------------------
 * OAuth is not a v1 feature. No connector consumes it: settings-connectors-tab
 * .tsx says in the product's own words that connectors are coming later, and as
 * of P0-206 its six built-ins offer no control that would start a flow. So the
 * launch-correct answer is NOT TO OFFER IT -- which is a statement about the
 * UI, not about this file.
 *
 * Deleting these handlers would delete the AUTH-C03 / AUTH-M05 remediation with
 * them, and that remediation is not theoretical: a sibling review found this
 * very bridge returning `authorizationUrl` to the renderer carrying the
 * code_challenge AND the state nonce -- the exact leak AUTH-C03 exists to
 * prevent -- and P3-307 closed it HERE. A control that has already caught one
 * real defect is not dead weight because the feature it guards is unshipped.
 * deeplink.ts's `validateState` is the other half of the same flow and is
 * reached by the deep-link path, so half of this mechanism is live today.
 *
 * WHAT MUST BE WIRED TO ENABLE IT
 * -------------------------------
 * Four things, in this order, and none of them is in this file:
 *
 *   1. A CONNECTOR THAT MEANS SOMETHING. A built-in in connectorsStore whose
 *      connect path is real -- today `connectConnector` refuses every built-in
 *      by design.
 *   2. A CALLER FOR `startFlow`, passing that connector's authorization
 *      endpoint, client_id and redirect_uri. The redirect_uri must be the
 *      app's registered `rigrun://` deep link, because that is the only route
 *      the code can come back by.
 *   3. THE RETURN LEG. deeplink.ts already parses `rigrun://` and validates the
 *      state nonce; it must hand the authorization code to a caller of
 *      `exchangeToken`, and a user-visible Cancel must call `cancelFlow` so a
 *      half-started flow does not strand a code_verifier in memory.
 *   4. SOMEWHERE FOR THE TOKENS TO GO. `exchangeToken` returns a sanitised
 *      token object and nothing persists it. The `credentials` bridge is the
 *      intended home; see FINISH.md P3-110, which notes that surface is itself
 *      uncalled today.
 *
 * Until all four exist, this file stays exactly as it is: registered, tested,
 * and deliberately not offered. That deliberate zero-caller state is asserted
 * by electron/main/__tests__/p0-206-oauth-is-deliberately-unreachable.test.ts,
 * which FAILS in BOTH directions -- if the handlers are removed, and if a
 * renderer starts calling them without this note being rewritten. The state to
 * avoid is the third one: a security remediation whose only evidence of purpose
 * is that it compiles.
 */

import { ipcMain, shell } from 'electron';
import log from 'electron-log';
import { assertTrustedSender } from './security';
import {
  startOAuthFlow,
  consumeCodeVerifier,
  clearPendingFlow,
} from '../oauth-pkce';
import { pinnedFetch } from '../net-fetch';

/** Maximum allowed length for authorization_endpoint URL */
const MAX_AUTH_URL_LENGTH = 2048;

/** Allowed authorization endpoint URL schemes */
const ALLOWED_SCHEMES = new Set(['https:']);

/**
 * Validate that an authorization endpoint URL is safe to open.
 */
function validateAuthorizationEndpoint(url: string): URL {
  if (url.length > MAX_AUTH_URL_LENGTH) {
    throw new Error('Authorization endpoint URL exceeds maximum length');
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Invalid authorization endpoint URL');
  }

  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    throw new Error(`Unsafe authorization endpoint scheme: ${parsed.protocol}`);
  }

  return parsed;
}

export function registerOAuthHandlers(): void {
  /**
   * oauth:start-flow
   *
   * Called by the renderer to initiate an OAuth authorization flow.
   * Accepts the authorization endpoint base URL and client_id.
   * Returns the full authorization URL with PKCE and state parameters.
   *
   * The renderer should then open this URL in the system browser.
   */
  ipcMain.handle(
    'oauth:start-flow',
    async (
      event,
      authorizationEndpoint: string,
      clientId: string,
      redirectUri: string,
      scope?: string,
    ) => {
      assertTrustedSender(event);

      // Validate inputs
      if (typeof clientId !== 'string' || clientId.length === 0 || clientId.length > 256) {
        throw new Error('Invalid client_id');
      }
      if (typeof redirectUri !== 'string' || redirectUri.length === 0 || redirectUri.length > 512) {
        throw new Error('Invalid redirect_uri');
      }

      const endpointUrl = validateAuthorizationEndpoint(authorizationEndpoint);

      // Generate PKCE parameters and state nonce (stored in main process)
      const { codeChallenge, codeChallengeMethod, state } = startOAuthFlow();

      // Build the authorization URL
      endpointUrl.searchParams.set('response_type', 'code');
      endpointUrl.searchParams.set('client_id', clientId);
      endpointUrl.searchParams.set('redirect_uri', redirectUri);
      endpointUrl.searchParams.set('code_challenge', codeChallenge);
      endpointUrl.searchParams.set('code_challenge_method', codeChallengeMethod);
      endpointUrl.searchParams.set('state', state);

      if (scope && typeof scope === 'string' && scope.length <= 512) {
        endpointUrl.searchParams.set('scope', scope);
      }

      const authorizationUrl = endpointUrl.toString();

      log.info('OAuth: authorization URL built, opening in system browser');

      // Open in the system default browser (not in Electron)
      await shell.openExternal(authorizationUrl);

      // P3-307: return NOTHING. This used to resolve `{authorizationUrl, state}`
      // to the renderer. The URL carries the code_challenge and the state nonce,
      // which are precisely the values AUTH-C03/AUTH-M05 keep in this process,
      // and the browser is already open by the time this line runs -- so the
      // renderer had no use for either, and read neither. Narrowing the return
      // is not a behaviour change for any caller; it is the removal of an
      // export nobody imported.
    },
  );

  /**
   * oauth:exchange-token
   *
   * Called by the renderer after receiving the OAuth callback with an
   * authorization code. Performs the token exchange in the main process
   * so the code_verifier never reaches the renderer.
   *
   * The state has already been validated in the deep link handler
   * (see deeplink.ts), so by the time this handler is called, the
   * code is known to be from a legitimate flow.
   */
  ipcMain.handle(
    'oauth:exchange-token',
    async (
      event,
      tokenEndpoint: string,
      code: string,
      clientId: string,
      redirectUri: string,
    ) => {
      assertTrustedSender(event);

      // Validate inputs
      if (typeof tokenEndpoint !== 'string' || tokenEndpoint.length === 0) {
        throw new Error('Invalid token endpoint');
      }
      if (typeof code !== 'string' || code.length === 0 || code.length > 2048) {
        throw new Error('Invalid authorization code');
      }
      if (typeof clientId !== 'string' || clientId.length === 0 || clientId.length > 256) {
        throw new Error('Invalid client_id');
      }
      if (typeof redirectUri !== 'string' || redirectUri.length === 0 || redirectUri.length > 512) {
        throw new Error('Invalid redirect_uri');
      }

      // Validate token endpoint URL
      let parsedEndpoint: URL;
      try {
        parsedEndpoint = new URL(tokenEndpoint);
      } catch {
        throw new Error('Invalid token endpoint URL');
      }

      if (!ALLOWED_SCHEMES.has(parsedEndpoint.protocol)) {
        throw new Error(`Unsafe token endpoint scheme: ${parsedEndpoint.protocol}`);
      }

      // Consume the code_verifier — this clears it from memory
      const codeVerifier = consumeCodeVerifier();
      if (!codeVerifier) {
        throw new Error('No pending OAuth flow — code_verifier not available');
      }

      try {
        // Perform token exchange with PKCE code_verifier
        const response = await pinnedFetch(tokenEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: redirectUri,
            client_id: clientId,
            code_verifier: codeVerifier,
          }).toString(),
        });

        if (!response.ok) {
          const errorBody = await response.text().catch(() => 'unknown');
          log.error(`OAuth: token exchange failed — HTTP ${response.status}: ${errorBody}`);
          throw new Error(`Token exchange failed: HTTP ${response.status}`);
        }

        const tokenData = (await response.json()) as Record<string, unknown>;

        // Sanitize the response — only forward expected fields
        const sanitized: Record<string, unknown> = {};
        if (typeof tokenData.access_token === 'string') {
          sanitized.access_token = tokenData.access_token;
        }
        if (typeof tokenData.refresh_token === 'string') {
          sanitized.refresh_token = tokenData.refresh_token;
        }
        if (typeof tokenData.token_type === 'string') {
          sanitized.token_type = tokenData.token_type;
        }
        if (typeof tokenData.expires_in === 'number') {
          sanitized.expires_in = tokenData.expires_in;
        }
        if (typeof tokenData.scope === 'string') {
          sanitized.scope = tokenData.scope;
        }

        log.info('OAuth: token exchange successful');
        return sanitized;
      } catch (err) {
        // Ensure flow is cleaned up on any error
        clearPendingFlow();
        throw err;
      }
    },
  );

  /**
   * oauth:cancel-flow
   *
   * Explicitly cancel a pending OAuth flow (e.g., user clicks "Cancel").
   * Clears all stored PKCE and state values.
   */
  ipcMain.handle('oauth:cancel-flow', async (event) => {
    assertTrustedSender(event);
    clearPendingFlow();
    log.info('OAuth: flow cancelled by renderer');
  });
}
