// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { BrowserWindow, ipcMain, safeStorage, systemPreferences } from 'electron';
import Store from 'electron-store';
import log from 'electron-log';
import { assertTrustedSender } from './security';
import {
  describeLocalCredentialFailure,
  isReissuable,
  loadLocalCredential,
  localCredentialPath,
  quarantineUnusableCredential,
} from '../local-credential';
import { getBackendBaseUrl } from '../constants';
import { pinnedFetch } from '../net-fetch';
import { onBackendRestarted, restartBackendNow } from '../backend-process';
import type {
  LocalCredentialStatus,
  ReissueLocalCredentialResult,
} from '../../preload/api';

const credentialStore = new Store<Record<string, string>>({
  name: 'credentials',
});

// F-42: Credential key allowlist to prevent arbitrary key injection
const ALLOWED_KEYS = new Set([
  'api_key',
  'access_token',
  'refresh_token',
  'encryption_key',
  'username',
  'expires_at',
]);

// F-44: Maximum credential value length (10KB)
const MAX_CREDENTIAL_LENGTH = 10 * 1024;

function validateCredentialKey(key: string): void {
  if (!ALLOWED_KEYS.has(key)) {
    throw new Error('Invalid credential key');
  }
}

function validateCredentialValue(value: string): void {
  if (typeof value !== 'string' || value.length > MAX_CREDENTIAL_LENGTH) {
    throw new Error('Credential value exceeds maximum allowed length');
  }
}

// ---------------------------------------------------------------------------
// Internal helpers for encrypted credential storage
// ---------------------------------------------------------------------------

function storeEncrypted(key: string, value: string): void {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Secure storage not available');
  }
  const encrypted = safeStorage.encryptString(value);
  credentialStore.set(key, encrypted.toString('base64'));
}

function retrieveEncrypted(key: string): string | null {
  const encrypted = credentialStore.get(key);
  if (!encrypted) return null;

  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Secure storage not available');
  }

  try {
    const buffer = Buffer.from(encrypted, 'base64');
    return safeStorage.decryptString(buffer);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// AUTH-IPC: Backend response types (snake_case from Go backend)
// ---------------------------------------------------------------------------

// The body the server actually sends.
//
// FOUND WHILE LANDING P0-112, and only findable then: until the desktop
// authenticated at all, nothing in the product read these fields on a live
// response. `authapi.LoginSuccessResponse` (go-server/internal/server/authapi/
// service.go) is
//
//	{ access_token, refresh_token, token_type, expires_in, user: {id, username, role} }
//
// and this interface declared `user_id`, `role` and `expires_at` at the top
// level. None of the three exists in the response, so every one of them read
// undefined:
//
//   * `session.role` was always '' — and the renderer's RBAC derives from it
//     (`session?.role ?? 'admin'`), where '' is not nullish and so does not
//     take the default either. The role was simply unknown.
//   * `session.userId` was always ''.
//   * `expiresAt` was always 0, and useAuth.ts skips scheduling the proactive
//     refresh when `expiresAt <= 0`. The session then survives only because
//     apiFetch retries a 401 through a refresh — recovery by accident.
//
// `expires_in` is a DURATION in seconds; `expires_at` is an absolute epoch-ms
// instant, which is what the renderer's scheduler subtracts `Date.now()` from.
// The conversion happens once, here, at the boundary.
interface LoginResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  user?: { id?: string; username?: string; role?: string };
  mfa_required?: boolean;
}

/** Refresh returns the same body as login. */
type RefreshResponse = LoginResponse;

/**
 * expires_in seconds -> an absolute epoch-ms instant, or 0 when the server did
 * not say. Zero is propagated rather than invented: useAuth.ts treats
 * expiresAt <= 0 as "no scheduled refresh", and guessing a TTL here would
 * schedule one against a time nobody asserted.
 */
function absoluteExpiry(expiresIn: number | undefined): number {
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) return 0;
  return Date.now() + expiresIn * 1000;
}

// ---------------------------------------------------------------------------
// AUTH-IPC: Backend request budgets
// ---------------------------------------------------------------------------
//
// FINISH.md P0-162. There used to be ONE number, 15_000, used for login, for
// unlock and for background refresh alike. Fifteen seconds is not a property of
// authentication; it is a guess about how fast a server answers, and this
// server's cold bind has been measured at 47s and 175s (P0-161). So the guess
// expired mid-verify, the abort surfaced as `This operation was aborted`, and
// the correct password was reported to the user as a failure.
//
// Raising the number is not on its own a fix -- that is just a longer guess --
// so the budgets are split by WHAT THE APP SHOULD DO when the budget runs out,
// which is a different question for each caller:
//
//   VERIFY  A person is sitting there watching. Running out of time here must
//           never be reported as a wrong password, and must never count as a
//           failed attempt, because nothing was checked. The budget is long
//           enough to cover the measured cold bind rather than the warm one;
//           the user watches a live "Unlocking..." for the whole of it instead
//           of a one-second animation followed by silence.
//   LOGIN   Same reasoning. This includes the silent local-owner sign-in at
//           launch, which runs against the coldest backend there is.
//   REFRESH Nobody is watching, the caller retries, and apiFetch recovers a 401
//           through a fresh refresh anyway. A short budget here costs a retry,
//           not a lockout, so it stays where it was.
//
// None of these is a deadline for the SERVER; they are the point at which this
// process stops waiting and says, in those words, that it stopped waiting.
const AUTH_VERIFY_TIMEOUT_MS = 60_000;
const AUTH_LOGIN_TIMEOUT_MS = 60_000;
const AUTH_REFRESH_TIMEOUT_MS = 15_000;

// ---------------------------------------------------------------------------
// AUTH-IPC: what an unlock attempt actually established
// ---------------------------------------------------------------------------
//
// FINISH.md P0-162. The `judged` flag is the whole point of this type.
//
// `judged: true` means THE BACKEND EVALUATED THE PASSWORD and rejected it.
// `judged: false` means nobody evaluated anything -- the request never arrived,
// or never came back, or the server fell over. The old handler collapsed both
// into `{ success: false, error }`, so the lock screen counted "I could not
// check" as "you got it wrong": three of those armed an exponential backoff and
// five signed the user out of the app, as punishment for a backend being slow.
//
// A caller must not have to parse a sentence to tell the two apart, so it does
// not: it reads one boolean. The sentence is for the person.
// FINISH.md P3-1210. This file used to DECLARE UnlockFailureReason with six
// members while apps/desktop/src/hooks/useAuth.ts declared it with seven, and
// nothing compared the two. One declaration now lives in the preload contract
// file -- the same direction every other shape crossing this bridge takes
// (BackendReadiness, PreferenceReadOutcome, LocalSignInFailureReason) -- and
// it carries the note that 'service-unavailable' has no producer in this
// process. Re-exported rather than merely imported so existing
// `from './ipc/auth'` importers keep working.
export type { UnlockFailureReason } from '../../preload/api';
// A re-export does not bind the name locally, and this module uses it in two
// signatures below. FINISH.md P0-3064 is that exact lesson: the ROOT
// `tsc --noEmit` excludes electron/, so only `tsc -p electron/tsconfig.json`
// catches a missing local binding here.
import type { UnlockFailureReason } from '../../preload/api';

export interface UnlockResult {
  success: boolean;
  /** True only when the backend itself accepted or rejected the password. */
  judged: boolean;
  reason?: UnlockFailureReason;
  /** A sentence naming what was OBSERVED. Rendered verbatim by the lock screen. */
  error?: string;
}

/**
 * Describe a thrown transport failure without guessing at its cause.
 *
 * Mirrors go-server/internal/llm/client.go's classifyTransportError (P0-164),
 * which is the same defect on the other side of the IPC: one blanket sentence
 * standing in for five distinct states. `timedOut` is passed in rather than
 * sniffed from the error text, because the only thing that KNOWS this abort was
 * ours is the timer that fired it -- and an AbortError raised for any other
 * reason reads identically.
 */
function describeRequestFailure(
  err: unknown,
  timedOut: boolean,
  budgetMs: number,
): { reason: UnlockFailureReason; message: string } {
  if (timedOut) {
    return {
      reason: 'timeout',
      message:
        `The backend did not answer within ${Math.round(budgetMs / 1000)} seconds, ` +
        'so your password was never checked. It may still be starting up. Try again.',
    };
  }

  // undici/Chromium report a connect failure as a generic fetch error with the
  // real reason on `cause`. Naming the code is the difference between "the app
  // is broken" and "nothing is listening on that port".
  const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
  const code = typeof cause?.code === 'string' ? cause.code : undefined;
  const detail = code ?? (err instanceof Error ? err.message : String(err));

  return {
    reason: 'unreachable',
    message:
      `Could not reach the RigRun backend (${detail}), so your password was ` +
      'never checked. This is not a rejected password.',
  };
}

// ---------------------------------------------------------------------------
// THE SESSION THIS PROCESS DESTROYED, ANNOUNCED BEFORE IT COSTS A MESSAGE
//
// FINISH.md P0-1762, and the half of P0-1659 that needs no posture decision.
//
// `cmd/serve/main.go` builds its JWT service with no PrivateKeyPath, so
// `rsa.GenerateKey` runs on every process start: a restarted backend verifies
// NOTHING signed by the one before it, access token and refresh token alike.
// The desktop's own supervisor (backend-process.ts) restarts the backend on any
// crash, so RigRun guarantees this sign-out to itself.
//
// Measured on the packaged app, 63D: `/health` answered again from the new
// process and `main.log` shows NO second `auth:login-local`. The window kept
// showing the composer with no gate, the next message 401'd, the app fell to
// "Signed out on this computer", and the typed message was lost.
//
// The main process is the one party that KNOWS the restart happened, so it says
// so. Nothing secret crosses -- a generation number and a word -- and the
// renderer answers by re-running the ordinary `auth:login-local` round trip.
// Performing the login here and pushing a session down instead would be a
// SECOND implementation of the sign-in path, which is this repository's
// signature defect; the existing one already works and is already audited.
//
// Sent only to the trusted main window, never broadcast -- same rule as
// ipc/readiness.ts, and for the same reason.
// ---------------------------------------------------------------------------

export const BACKEND_RESTARTED_CHANNEL = 'auth:backend-restarted';

let authPushTarget: BrowserWindow | null = null;
let restartUnsubscribe: (() => void) | null = null;

/** Point the restart pushes at a window. Called by index.ts once it exists. */
export function setAuthPushTarget(win: BrowserWindow | null): void {
  authPushTarget = win;
  if (restartUnsubscribe) {
    restartUnsubscribe();
    restartUnsubscribe = null;
  }
  if (!win) return;

  restartUnsubscribe = onBackendRestarted((event) => {
    const target = authPushTarget;
    if (!target || target.isDestroyed()) return;
    log.warn(
      `auth: the local server was restarted (generation ${event.generation}, ${event.reason}); ` +
        'every token signed by the previous process is now unverifiable, so the window ' +
        'is being told to re-establish its local-owner session',
    );
    try {
      target.webContents.send(BACKEND_RESTARTED_CHANNEL, event);
    } catch (err) {
      log.warn('could not deliver the backend-restart notice to the window:', err);
    }
  });
}

/** Test-only: module state outlives a suite. */
export function __resetAuthPushTargetForTests(): void {
  if (restartUnsubscribe) restartUnsubscribe();
  restartUnsubscribe = null;
  authPushTarget = null;
}

export function registerAuthHandlers(): void {
  // =========================================================================
  // Credential storage handlers (existing)
  // =========================================================================

  ipcMain.handle('credentials:store', async (event, key: string, value: string) => {
    assertTrustedSender(event);
    validateCredentialKey(key);
    validateCredentialValue(value);

    if (!safeStorage.isEncryptionAvailable()) {
      log.error('safeStorage encryption not available on this platform');
      throw new Error('Secure storage not available');
    }

    const encrypted = safeStorage.encryptString(value);
    credentialStore.set(key, encrypted.toString('base64'));
    // F-43: Do not log credential key names
    log.info('Credential stored');
  });

  ipcMain.handle('credentials:retrieve', async (event, key: string) => {
    assertTrustedSender(event);
    validateCredentialKey(key);

    const encrypted = credentialStore.get(key);
    if (!encrypted) return null;

    if (!safeStorage.isEncryptionAvailable()) {
      log.error('safeStorage encryption not available');
      throw new Error('Secure storage not available');
    }

    try {
      const buffer = Buffer.from(encrypted, 'base64');
      return safeStorage.decryptString(buffer);
    } catch (err) {
      // F-43: Do not log credential key names.
      // ELEC-MED04: and do not log the raw error object either. A
      // safeStorage decrypt failure carries OS-level detail — key
      // identifiers, keychain paths, the ciphertext prefix in some
      // backends — straight into a log file that is not treated as
      // sensitive. The message alone says what went wrong; the rest is
      // material this process should not be writing down.
      log.error('Failed to decrypt credential:', err instanceof Error ? err.message : 'unknown error');
      return null;
    }
  });

  ipcMain.handle('credentials:delete', async (event, key: string) => {
    assertTrustedSender(event);
    validateCredentialKey(key);
    credentialStore.delete(key);
    // F-43: Do not log credential key names
    log.info('Credential deleted');
  });

  ipcMain.handle('credentials:has', async (event, key: string) => {
    assertTrustedSender(event);
    validateCredentialKey(key);
    return credentialStore.has(key);
  });

  // =========================================================================
  // Auth flow handlers (proxy to the Go backend at getBackendBaseUrl())
  // =========================================================================

  // AUTH-IPC-01: Login via Go backend
  ipcMain.handle('auth:login', async (event, email: string, password: string) => {
    assertTrustedSender(event);
    return performLogin(email, password);
  });

  // Sign in as the local owner of this machine, with no typing.
  //
  // The server provisions a credential on first run and writes it to
  // <dataDir>/local-credential.json, readable only by this user. Without this
  // handler, turning authentication on greets someone with a login form for a
  // server running on their own computer -- which is why authentication was
  // simply left off, and why the API served real chat history to anyone who
  // asked.
  //
  // The password is read and used entirely in the main process. The renderer
  // receives a session, never the credential: a compromised renderer should not
  // be able to walk away with a permanent admin password.
  //
  // WHERE IT LOOKS (FINISH.md P3-160). Through the shared resolver, which
  // honours RIGRUN_DATA_DIR exactly as the server's envutil.DataDir() does.
  // This used to hardcode join(homedir(), '.rigrun', ...), so an install that
  // redirected the data directory provisioned a credential at one path and
  // searched another -- and the failure was a quiet "no", which reads
  // identically to "this server does not use authentication".
  //
  // WHY EVERY FAILURE IS NOW LOUD (FINISH.md P0-112). The quiet "no" was
  // correct while the desktop forced -no-auth: no credential was ever written,
  // so its absence said nothing. The desktop now starts its own server with
  // authentication ON, so on a local install the file is either present or
  // something is wrong, and reporting the two the same way is how an install
  // ends up with no authority and no explanation. index.ts additionally checks
  // for the credential after startup and puts a dialog in front of the user;
  // this logs at error level and returns a message that names the path.
  ipcMain.handle('auth:login-local', async (event) => {
    assertTrustedSender(event);

    const credential = loadLocalCredential();
    if (!credential.ok) {
      const message = describeLocalCredentialFailure(credential);
      log.error(`auth:login-local: ${message} (reason=${credential.reason})`);
      return { success: false, error: message, reason: credential.reason };
    }

    log.info(`auth:login-local: signing in as the local owner using ${credential.path}`);
    return performLogin(credential.username, credential.password);
  });

  // What the credential file looks like, with NO login attempted.
  //
  // FINISH.md P0-1761. A credential the server cannot parse is not a sign-in
  // failure the renderer can observe, because the server never finishes
  // starting: `localowner.Ensure` returns an error rather than re-minting over
  // a file that may be paired with a phone, `cmd/serve/main.go` log.Fatalf()s,
  // and the supervisor crash-loops and gives up. What the user gets is the
  // screen for a server that is not running -- true, and it sends them to look
  // at a port or a missing binary. This is how the renderer tells that wall
  // apart from the others: by asking the same file, through the same reader the
  // sign-in uses, so the two can never disagree.
  ipcMain.handle('auth:local-credential-status', async (event): Promise<LocalCredentialStatus> => {
    assertTrustedSender(event);

    const credential = loadLocalCredential();
    if (credential.ok) {
      return { ok: true, path: credential.path };
    }
    return {
      ok: false,
      path: credential.path,
      reason: credential.reason,
      message: describeLocalCredentialFailure(credential),
      reissuable: isReissuable(credential.reason),
    };
  });

  // Move an unusable credential aside and restart the server so it issues one.
  //
  // FINISH.md P0-1761. "The log has the reason. Restart RigRun to try again."
  // is homework by this repository's own standard, and homework the app does
  // not need to set: it knows the path, it knows the reason, and it knows the
  // cure, because go-server's own error line states it -- "exists but could not
  // be read (delete it to reissue)".
  //
  // WHAT IT REFUSES, AND WHY THAT IS THE LOAD-BEARING PART.
  // `quarantineUnusableCredential` re-reads the file and gives up unless it is
  // `malformed` or `incomplete`. A credential that reads correctly is never
  // touched -- destroying a working secret because a screen was stale is a
  // worse outcome than the wall this repairs.
  ipcMain.handle(
    'auth:reissue-local-credential',
    async (event): Promise<ReissueLocalCredentialResult> => {
      assertTrustedSender(event);

      const outcome = quarantineUnusableCredential();
      if (!outcome.ok) {
        log.error(`auth:reissue-local-credential refused: ${outcome.error}`);
        return { ok: false, error: outcome.error };
      }

      log.warn(
        `auth:reissue-local-credential: moved the unusable credential at ` +
          `${localCredentialPath()} to ${outcome.quarantinedTo}; restarting the local server ` +
          'so it issues a new one',
      );

      // The supervisor has already given up by the time a user can press this
      // (that is what the screen they are looking at means), so its restart
      // budget has to be returned before the restart will be attempted.
      const backendRestarted = restartBackendNow('credential-reissued');
      if (!backendRestarted) {
        log.error(
          'auth:reissue-local-credential: the credential was moved aside but the server ' +
            'could not be restarted from here',
        );
      }
      return { ok: true, quarantinedTo: outcome.quarantinedTo, backendRestarted };
    },
  );

  async function performLogin(email: string, password: string) {
    // P0-162: `timedOut` rather than matching on the AbortError's text. The
    // string 'This operation was aborted' is what reached the user's screen
    // before this change, and it is also what any OTHER abort would say.
    let timedOut = false;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, AUTH_LOGIN_TIMEOUT_MS);

      const response = await pinnedFetch(`${getBackendBaseUrl()}/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: email, password }),
        signal: controller.signal,
      });

      clearTimeout(timeout);

      if (!response.ok) {
        // Log full body for debugging but return only generic message to renderer
        const body = await response.text().catch(() => '');
        log.warn('auth:login failed with status', response.status, body ? `body=${body}` : '');
        // P0-1760: `rejected` -- the credential was read and the SERVER would
        // not take it. Without a reason here this outcome reached the gate
        // screen as the `missing`-credential sentence, which tells the user to
        // wait for provisioning that has already happened. Nothing about the
        // body is returned; the status is the whole of what the renderer needs.
        return {
          success: false,
          reason: 'rejected' as const,
          error: `Login failed (HTTP ${response.status})`,
        };
      }

      const data = (await response.json()) as LoginResponse;
      const expiresAt = absoluteExpiry(data.expires_in);

      // Store tokens and username in encrypted credential store
      if (data.access_token) storeEncrypted('access_token', data.access_token);
      if (data.refresh_token) storeEncrypted('refresh_token', data.refresh_token);
      if (expiresAt) storeEncrypted('expires_at', String(expiresAt));
      storeEncrypted('username', email);

      // F-43: Do not log tokens or credentials
      log.info(`auth:login succeeded (role=${data.user?.role ?? 'unknown'})`);

      return {
        success: true,
        session: {
          accessToken: data.access_token ?? '',
          refreshToken: data.refresh_token ?? '',
          userId: data.user?.id ?? '',
          role: data.user?.role ?? '',
          expiresAt,
          mfaRequired: data.mfa_required ?? false,
        },
      };
    } catch (err) {
      // P0-162: name what was observed, not the exception's own words.
      const { reason, message } = describeRequestFailure(err, timedOut, AUTH_LOGIN_TIMEOUT_MS);
      log.error(`auth:login error: reason=${reason} ${message}`);
      return { success: false, reason, error: message };
    }
  }

  // AUTH-IPC-02: Verify password for lock screen unlock
  // The Go backend does not expose a "verify-only" endpoint, so we retrieve
  // the stored username and attempt a full login. On success, tokens are
  // refreshed as a side effect.
  ipcMain.handle('auth:verify-password', async (event, password: string): Promise<UnlockResult> => {
    assertTrustedSender(event);

    let timedOut = false;
    try {
      // P0-162: when there is nothing stored to check against, NO password can
      // succeed. Saying "Incorrect password" there is the confident wrong
      // answer that keeps a user retyping forever; saying what is actually
      // missing points them at Sign out, which is the way back in.
      let storedUsername: string | null;
      try {
        storedUsername = retrieveEncrypted('username');
      } catch (storageErr) {
        log.error(
          'auth:verify-password: credential store unreadable:',
          storageErr instanceof Error ? storageErr.message : 'unknown error',
        );
        return {
          success: false,
          judged: false,
          reason: 'storage-unavailable',
          error:
            'The secure credential store on this computer is unavailable, so there ' +
            'is nothing to check your password against. No password will unlock ' +
            'this screen until that is fixed \u2014 use Sign out and sign in again.',
        };
      }

      if (!storedUsername) {
        return {
          success: false,
          judged: false,
          reason: 'no-stored-session',
          error:
            'There is no saved sign-in on this profile to check your password ' +
            'against, so no password can unlock this screen. Use Sign out and ' +
            'sign in again.',
        };
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, AUTH_VERIFY_TIMEOUT_MS);

      let response: Response;
      try {
        response = await pinnedFetch(`${getBackendBaseUrl()}/v1/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: storedUsername, password }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }

      if (!response.ok) {
        // P0-162: this branch used to answer 'Incorrect password' for EVERY
        // non-2xx status. A backend returning 500, 502 or 503 therefore told
        // the user their password was wrong -- a confident answer to a question
        // the server never answered. Only the statuses that MEAN "credentials
        // rejected" are a judgement on the password.
        const judged = response.status === 401 || response.status === 403;
        log.warn('auth:verify-password failed with status', response.status, `judged=${judged}`);
        if (judged) {
          return {
            success: false,
            judged: true,
            reason: 'incorrect-password',
            error: 'That password does not match the saved sign-in for this profile.',
          };
        }
        return {
          success: false,
          judged: false,
          reason: 'server-error',
          error:
            `The backend answered HTTP ${response.status} instead of checking your ` +
            'password, so nothing was verified. This is not a rejected password.',
        };
      }

      const data = (await response.json()) as LoginResponse;

      // Update stored tokens with the fresh ones from the re-login
      const verifiedExpiry = absoluteExpiry(data.expires_in);
      if (data.access_token) storeEncrypted('access_token', data.access_token);
      if (data.refresh_token) storeEncrypted('refresh_token', data.refresh_token);
      if (verifiedExpiry) storeEncrypted('expires_at', String(verifiedExpiry));

      log.info('auth:verify-password succeeded');
      return { success: true, judged: true };
    } catch (err) {
      const { reason, message } = describeRequestFailure(err, timedOut, AUTH_VERIFY_TIMEOUT_MS);
      log.error(`auth:verify-password error: reason=${reason} ${message}`);
      return { success: false, judged: false, reason, error: message };
    }
  });

  // AUTH-IPC-03: Biometric verification
  // Uses systemPreferences.promptTouchID on macOS to prompt for Touch ID.
  // On other platforms it refuses outright and asks for the password.
  //
  // THERE IS NO REPLAY PREVENTION HERE, and this comment used to say there
  // was — FINISH.md P0-1693. It read "The challenge token is validated to
  // prevent replay attacks"; the validation is a LENGTH CHECK, and the sole
  // caller (`useAuth.ts:781`) passes the literal string 'biometric-unlock'
  // every time. A constant is not a nonce. Nothing issues one, nothing
  // retires one, and the same value verifies on every call by construction.
  //
  // It is not a live hole: the handler answers `success: false` on Windows and
  // Linux — an honest fail-closed — and the macOS branch's real authentication
  // is the Touch ID prompt itself, which the token plays no part in. So this is
  // a FALSE CLAIM rather than an exposure, and it is corrected rather than
  // implemented: building a nonce store for a parameter with one constant
  // caller would be inventing a protocol to justify a sentence.
  //
  // WHAT REAL REPLAY PREVENTION WOULD NEED, so the next reader does not have to
  // re-derive it: main issues a single-use, expiring challenge over its own
  // channel, the renderer echoes it back here, and this handler retires it on
  // use and refuses an unknown or spent one. That is a channel, a store and an
  // expiry — none of which exist — and it is worth building only when a
  // platform gets a biometric path that actually succeeds.
  ipcMain.handle('auth:verify-biometric', async (event, challengeToken: string) => {
    assertTrustedSender(event);

    try {
      if (!safeStorage.isEncryptionAvailable()) {
        return { success: false, error: 'Biometric verification unavailable' };
      }

      // A SHAPE CHECK on the argument, and nothing more. It rejects undefined,
      // a non-string and an empty-ish value from a caller that got the IPC
      // signature wrong. It does not establish freshness.
      if (!challengeToken || typeof challengeToken !== 'string' || challengeToken.length < 8) {
        return { success: false, error: 'Invalid challenge token' };
      }

      // macOS: Use Touch ID prompt for actual biometric verification
      if (process.platform === 'darwin' && typeof systemPreferences.promptTouchID === 'function') {
        try {
          await systemPreferences.promptTouchID('authenticate with RigRun');
          log.info('auth:verify-biometric succeeded via Touch ID');
          return { success: true };
        } catch {
          log.warn('auth:verify-biometric Touch ID prompt failed or was cancelled');
          return { success: false, error: 'Biometric verification failed or was cancelled' };
        }
      }

      // Windows/Linux: Electron does not provide native biometric prompting
      // APIs for these platforms. Rather than silently succeeding (which gives
      // users a false sense of security), we disable biometric verification
      // and require password re-entry instead.
      log.warn('auth:verify-biometric not available on this platform (Windows/Linux)');
      return {
        success: false,
        error: 'Biometric verification is not available on this platform. Please use your password.',
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Biometric verification failed';
      log.error('auth:verify-biometric error:', message);
      return { success: false, error: message };
    }
  });

  // AUTH-IPC-04: Token refresh via Go backend
  ipcMain.handle('auth:refresh', async (event) => {
    assertTrustedSender(event);

    try {
      const storedRefreshToken = retrieveEncrypted('refresh_token');
      if (!storedRefreshToken) {
        return { success: false, error: 'No refresh token available' };
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), AUTH_REFRESH_TIMEOUT_MS);

      const response = await pinnedFetch(`${getBackendBaseUrl()}/v1/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: storedRefreshToken }),
        signal: controller.signal,
      });

      clearTimeout(timeout);

      if (!response.ok) {
        log.warn('auth:refresh failed with status', response.status);
        return { success: false, error: `Token refresh failed (HTTP ${response.status})` };
      }

      const data = (await response.json()) as RefreshResponse;
      const expiresAt = absoluteExpiry(data.expires_in);

      // Update stored tokens
      if (data.access_token) storeEncrypted('access_token', data.access_token);
      if (data.refresh_token) storeEncrypted('refresh_token', data.refresh_token);
      if (expiresAt) storeEncrypted('expires_at', String(expiresAt));

      log.info('auth:refresh succeeded');

      return {
        success: true,
        accessToken: data.access_token ?? undefined,
        refreshToken: data.refresh_token ?? undefined,
        expiresAt: expiresAt || undefined,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Token refresh failed';
      log.error('auth:refresh error:', message);
      return { success: false, error: message };
    }
  });

  // AUTH-IPC-05: Retrieve stored tokens from encrypted credential store
  ipcMain.handle('auth:get-stored-tokens', async (event) => {
    assertTrustedSender(event);

    try {
      const accessToken = retrieveEncrypted('access_token');
      const refreshToken = retrieveEncrypted('refresh_token');
      const expiresAtStr = retrieveEncrypted('expires_at');

      if (!accessToken || !refreshToken) {
        return null;
      }

      return {
        accessToken,
        refreshToken,
        expiresAt: expiresAtStr ? Number(expiresAtStr) : 0,
      };
    } catch (err) {
      log.error('auth:get-stored-tokens error:', err instanceof Error ? err.message : err);
      return null;
    }
  });
}
